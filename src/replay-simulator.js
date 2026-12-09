import { extractLockKeys } from './lock-keys.js';

const RETRYABLE_CODES = new Set([
  '1213',
  '40001',
  '40P01',
  '1205',
  'ER_LOCK_WAIT_TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EHOSTUNREACH',
]);
const DEADLOCK_CODES = new Set(['1213', '40001', '40P01']);
const TIMEOUT_CODES = new Set(['1205', 'ER_LOCK_WAIT_TIMEOUT', 'ETIMEDOUT']);
const CONNECTION_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'EHOSTUNREACH']);

const DEFAULT_OPTIONS = Object.freeze({
  tickMs: 1,
  maxTicks: 100000,
  lockTimeoutMs: 40,
  maxRetries: 3,
  retryBaseMs: 4,
  retryMaxMs: 64,
  maxStatementMs: 250,
  seed: 20261209,
  chaos: [],
});

function mergeOptions(options) {
  return { ...DEFAULT_OPTIONS, ...options, chaos: options.chaos ?? DEFAULT_OPTIONS.chaos };
}

function seededRandom(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6D2B79F5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function serviceDurationMs(request, config) {
  const recorded = Number(request.durationMs);
  if (Number.isFinite(recorded) && recorded >= 0) {
    return Math.min(recorded, config.maxStatementMs);
  }
  if (request.kind === 'tx-begin' || request.kind === 'tx-commit' || request.kind === 'tx-rollback') {
    return 0;
  }
  if (request.kind === 'read') return 2;
  if (request.kind === 'ddl') return 20;
  return 5;
}

function outcomeCode(request) {
  return String(request.expectedOutcome?.code ?? '');
}

function isRetryableRecordedFailure(request) {
  const outcome = request.expectedOutcome;
  if (!outcome || outcome.status !== 'error') return false;
  if (outcome.abortTransaction === true) return true;
  const code = outcomeCode(request);
  if (RETRYABLE_CODES.has(code)) return true;
  const sqlState = String(outcome.sqlState ?? '');
  return sqlState.startsWith('40') || sqlState === '25P02';
}

function failureCategory(code) {
  if (DEADLOCK_CODES.has(code)) return 'deadlock';
  if (TIMEOUT_CODES.has(code)) return 'timeout';
  if (CONNECTION_CODES.has(code)) return 'connection';
  return 'transaction';
}

function findCycle(graph) {
  const visited = new Set();
  const stack = [];
  const positions = new Map();

  function visit(node) {
    visited.add(node);
    positions.set(node, stack.length);
    stack.push(node);

    for (const next of [...(graph.get(node) ?? [])].sort()) {
      if (!visited.has(next)) {
        const cycle = visit(next);
        if (cycle) return cycle;
      } else if (positions.has(next)) {
        return [...stack.slice(positions.get(next)), next];
      }
    }

    stack.pop();
    positions.delete(node);
    return null;
  }

  for (const node of [...graph.keys()].sort()) {
    if (!visited.has(node)) {
      const cycle = visit(node);
      if (cycle) return cycle;
    }
  }
  return null;
}

export function simulateReplay(plan, options = {}) {
  const config = mergeOptions(options);
  const random = seededRandom(config.seed);
  const requestsById = new Map((plan.requests ?? []).map((request) => [request.id, request]));

  const connections = (plan.connections ?? []).map((connection, index) => {
    const queue = (connection.executableOrder?.length ? connection.executableOrder : connection.requestOrder ?? [])
      .filter((id) => requestsById.has(id) && requestsById.get(id)?.replay?.allowed !== false);
    return {
      id: connection.connectionId ?? `connection-${index}`,
      pool: connection.pool ?? 'mixed',
      queue,
      cursor: 0,
      status: 'idle',
      currentRequestId: null,
      currentTxnId: null,
      startedAt: 0,
      completesAt: 0,
      lockKeys: [],
      lockIndex: 0,
      acquiredKeys: [],
      waitKey: null,
      waitSince: 0,
      waitDeadline: 0,
      retryAt: 0,
      attempts: new Map(),
      completedRequests: 0,
      reconnects: 0,
    };
  });

  const lockOwners = new Map();
  const lockWaiters = new Map();
  const abortEvents = [];
  const retryEvents = [];
  const metrics = {
    now: 0,
    ticks: 0,
    allocatedConnections: connections.length,
    peakActiveConnections: 0,
    peakLockOwners: 0,
    completedRequests: 0,
    transactionAttempts: 0,
    committedTransactions: 0,
    rolledBackTransactions: 0,
    failedTransactions: 0,
    retries: 0,
    deadlocks: 0,
    lockTimeouts: 0,
    connectionFailures: 0,
    aborts: 0,
    lockWaitMs: 0,
    serviceMs: 0,
    maxRequestMs: 0,
  };

  let terminated = false;
  let stopReason = null;

  function ownersFor(key) {
    let owners = lockOwners.get(key);
    if (!owners) {
      owners = new Map();
      lockOwners.set(key, owners);
    }
    return owners;
  }

  function waitersFor(key) {
    let waiters = lockWaiters.get(key);
    if (!waiters) {
      waiters = new Map();
      lockWaiters.set(key, waiters);
    }
    return waiters;
  }

  function hasConflict(key, mode, transactionId) {
    for (const [ownerTransactionId, owner] of ownersFor(key)) {
      if (ownerTransactionId === transactionId) continue;
      if (mode === 'X' || owner.mode === 'X') return true;
    }
    return false;
  }

  function releaseTransaction(transactionId) {
    for (const [key, owners] of lockOwners) {
      owners.delete(transactionId);
      if (owners.size === 0) lockOwners.delete(key);
    }
    for (const [key, waiters] of lockWaiters) {
      waiters.delete(transactionId);
      if (waiters.size === 0) lockWaiters.delete(key);
    }
  }

  function removeConnectionWait(connection) {
    if (!connection.waitKey) return;
    waitersFor(connection.waitKey).delete(connection.currentTxnId);
  }

  function firstCursorForTransaction(connection, transactionId) {
    const index = connection.queue.findIndex((id) => requestsById.get(id)?.txnId === transactionId);
    return index < 0 ? connection.cursor : index;
  }

  function backoffDelay(attempt) {
    const exponential = Math.min(config.retryMaxMs, config.retryBaseMs * 2 ** Math.max(0, attempt - 1));
    return exponential + Math.floor(random() * config.retryBaseMs);
  }

  function serializeConnection(connection) {
    return {
      connectionId: connection.id,
      pool: connection.pool,
      status: connection.status,
      queueLength: connection.queue.length,
      cursor: connection.cursor,
      completedRequests: connection.completedRequests,
      reconnects: connection.reconnects,
      attempts: Object.fromEntries(connection.attempts),
    };
  }

  function failTransaction(connection, reason, transactionId = connection.currentTxnId, requestId = connection.currentRequestId) {
    metrics.failedTransactions += 1;
    connection.status = 'failed';
    connection.cursor = connection.queue.length;
    connection.currentRequestId = null;
    connection.currentTxnId = null;
    abortEvents.push({
      atMs: metrics.now,
      connectionId: connection.id,
      txnId: transactionId,
      requestId,
      category: 'terminal',
      reason,
    });
  }

  function abortCurrent(connection, { category = 'transaction', code = null, reason = 'transaction-abort', retryable = true } = {}) {
    const request = requestsById.get(connection.currentRequestId);
    const transactionId = connection.currentTxnId ?? request?.txnId
      ?? `autocommit:${connection.id}:${connection.currentRequestId ?? 'unknown'}`;

    removeConnectionWait(connection);
    releaseTransaction(transactionId);
    metrics.aborts += 1;
    if (category === 'deadlock') metrics.deadlocks += 1;
    if (category === 'timeout') metrics.lockTimeouts += 1;
    if (category === 'connection') metrics.connectionFailures += 1;

    abortEvents.push({
      atMs: metrics.now,
      connectionId: connection.id,
      txnId: transactionId,
      requestId: connection.currentRequestId,
      category,
      code,
      reason,
    });

    const isTransactional = Boolean(request?.txnId);
    const attempt = isTransactional ? connection.attempts.get(transactionId) ?? 1 : 1;
    const canRetry = retryable && isTransactional && attempt - 1 < config.maxRetries;

    if (!canRetry) {
      failTransaction(connection, reason, transactionId, connection.currentRequestId);
      return;
    }

    const delayMs = backoffDelay(attempt);
    metrics.retries += 1;
    connection.attempts.set(transactionId, attempt + 1);
    retryEvents.push({
      atMs: metrics.now,
      connectionId: connection.id,
      txnId: transactionId,
      attempt,
      nextAttempt: attempt + 1,
      delayMs,
      category,
      code,
    });

    connection.status = 'backoff';
    connection.retryAt = metrics.now + delayMs;
    connection.cursor = firstCursorForTransaction(connection, transactionId);
    connection.currentRequestId = null;
    connection.currentTxnId = null;
    connection.lockKeys = [];
    connection.lockIndex = 0;
    connection.acquiredKeys = [];
    connection.waitKey = null;
    connection.waitSince = 0;
    connection.waitDeadline = 0;
  }

  function beginRunning(connection, request) {
    const durationMs = serviceDurationMs(request, config);
    connection.status = 'running';
    connection.startedAt = metrics.now;
    connection.completesAt = metrics.now + durationMs;
    metrics.serviceMs += durationMs;
  }

  function acquireNextKey(connection, request) {
    const lockReference = connection.lockKeys[connection.lockIndex];
    if (!lockReference) {
      beginRunning(connection, request);
      return;
    }

    const key = lockReference.key;
    const mode = lockReference.mode;
    const transactionId = connection.currentTxnId;

    if (!hasConflict(key, mode, transactionId)) {
      ownersFor(key).set(transactionId, {
        transactionId,
        mode,
        connectionId: connection.id,
        requestId: connection.currentRequestId,
        acquiredAtMs: metrics.now,
      });
      connection.acquiredKeys.push(key);
      connection.lockIndex += 1;

      if (connection.lockIndex >= connection.lockKeys.length) {
        if (connection.waitSince > 0) metrics.lockWaitMs += Math.max(0, metrics.now - connection.waitSince);
        connection.waitKey = null;
        connection.waitSince = 0;
        connection.waitDeadline = 0;
        beginRunning(connection, request);
      } else {
        acquireNextKey(connection, request);
      }
      return;
    }

    waitersFor(key).set(transactionId, {
      transactionId,
      connectionId: connection.id,
      requestId: connection.currentRequestId,
      key,
      mode,
      sinceMs: metrics.now,
    });
    connection.status = 'waiting-lock';
    connection.waitKey = key;
    connection.waitSince = metrics.now;
    connection.waitDeadline = metrics.now + config.lockTimeoutMs;
  }

  function startNext(connection) {
    const requestId = connection.queue[connection.cursor];
    if (!requestId) {
      connection.status = 'done';
      return;
    }
    const request = requestsById.get(requestId);
    if (!request) {
      connection.cursor += 1;
      startNext(connection);
      return;
    }

    connection.currentRequestId = requestId;
    const transactionId = request.txnId ?? `autocommit:${connection.id}:${requestId}`;
    connection.currentTxnId = transactionId;

    const firstTransactionIndex = request.txnId
      ? connection.queue.findIndex((queuedId) => requestsById.get(queuedId)?.txnId === request.txnId)
      : -1;
    const isFirstRequestInTransaction = request.txnId && firstTransactionIndex === connection.cursor;
    if (request.txnId && !connection.attempts.has(request.txnId)) {
      connection.attempts.set(request.txnId, 1);
    }
    if (isFirstRequestInTransaction) {
      metrics.transactionAttempts += 1;
    }
    const attempt = request.txnId ? connection.attempts.get(request.txnId) ?? 1 : 1;
    const chaos = config.chaos.find((item) => item.requestId === requestId && Number(item.onAttempt ?? 1) === attempt);
    if (chaos) {
      connection.reconnects += 1;
      abortCurrent(connection, {
        category: 'connection',
        code: chaos.code ?? 'ECONNRESET',
        reason: chaos.message ?? 'simulated-connection-fault',
        retryable: true,
      });
      return;
    }

    connection.lockKeys = extractLockKeys(request);
    connection.lockIndex = 0;
    connection.acquiredKeys = [];
    connection.waitKey = null;
    connection.waitSince = 0;
    connection.waitDeadline = 0;

    if (connection.lockKeys.length === 0) {
      beginRunning(connection, request);
    } else {
      acquireNextKey(connection, request);
    }
  }

  function progressWaitingLock(connection) {
    if (connection.status !== 'waiting-lock') return;
    const lockReference = connection.lockKeys[connection.lockIndex];
    if (!lockReference) return;

    const key = lockReference.key;
    if (hasConflict(key, lockReference.mode, connection.currentTxnId)) return;

    lockWaiters.get(key)?.delete(connection.currentTxnId);
    ownersFor(key).set(connection.currentTxnId, {
      transactionId: connection.currentTxnId,
      mode: lockReference.mode,
      connectionId: connection.id,
      requestId: connection.currentRequestId,
      acquiredAtMs: metrics.now,
    });
    connection.acquiredKeys.push(key);
    connection.lockIndex += 1;

    if (connection.lockIndex >= connection.lockKeys.length) {
      if (connection.waitSince > 0) metrics.lockWaitMs += Math.max(0, metrics.now - connection.waitSince);
      connection.waitKey = null;
      connection.waitSince = 0;
      connection.waitDeadline = 0;
      beginRunning(connection, requestsById.get(connection.currentRequestId));
    } else {
      connection.waitKey = null;
      acquireNextKey(connection, requestsById.get(connection.currentRequestId));
    }
  }

  function completeCurrent(connection) {
    const request = requestsById.get(connection.currentRequestId);
    const latencyMs = Math.max(0, metrics.now - connection.startedAt);
    metrics.completedRequests += 1;
    metrics.maxRequestMs = Math.max(metrics.maxRequestMs, latencyMs);

    const attempt = request?.txnId ? connection.attempts.get(request.txnId) ?? 1 : 1;
    if (isRetryableRecordedFailure(request) && attempt === 1) {
      const code = outcomeCode(request);
      abortCurrent(connection, {
        category: failureCategory(code),
        code,
        reason: `recorded-failure-${code}`,
        retryable: true,
      });
      return;
    }

    if (request?.kind === 'tx-commit') {
      releaseTransaction(connection.currentTxnId);
      metrics.committedTransactions += 1;
    } else if (request?.kind === 'tx-rollback') {
      releaseTransaction(connection.currentTxnId);
      metrics.rolledBackTransactions += 1;
    } else if (!request?.txnId) {
      releaseTransaction(connection.currentTxnId);
    }

    connection.completedRequests += 1;
    connection.currentRequestId = null;
    connection.currentTxnId = null;
    connection.cursor += 1;
    connection.status = connection.cursor >= connection.queue.length ? 'done' : 'idle';
  }

  function buildWaitForGraph() {
    const graph = new Map();
    for (const [key, waiters] of lockWaiters) {
      const ownerTransactions = [...ownersFor(key).entries()];
      for (const waiter of waiters.values()) {
        if (!graph.has(waiter.transactionId)) graph.set(waiter.transactionId, new Set());
        for (const [ownerTransactionId, owner] of ownerTransactions) {
          if (ownerTransactionId === waiter.transactionId) continue;
          const conflicts = waiter.mode === 'X' || owner.mode === 'X';
          if (conflicts) graph.get(waiter.transactionId).add(ownerTransactionId);
          if (!graph.has(ownerTransactionId)) graph.set(ownerTransactionId, new Set());
        }
      }
    }
    return graph;
  }

  function resolveDeadlocks() {
    let resolvedCycles = 0;
    const maxResolutions = connections.length + 1;
    while (resolvedCycles < maxResolutions) {
      const graph = buildWaitForGraph();
      const cycle = findCycle(graph);
      if (!cycle) break;
      const victimTransactionId = [...cycle].sort()[0];
      const victim = connections.find((connection) => connection.currentTxnId === victimTransactionId)
        ?? connections.find((connection) => connection.attempts.has(victimTransactionId));
      if (!victim) break;
      abortCurrent(victim, {
        category: 'deadlock',
        code: '1213',
        reason: 'wait-for-graph-cycle',
        retryable: true,
      });
      resolvedCycles += 1;
    }
  }

  for (let tick = 0; tick < config.maxTicks; tick += 1) {
    metrics.ticks = tick + 1;
    metrics.now = tick * config.tickMs;

    for (const connection of connections) {
      if (connection.status === 'backoff' && connection.retryAt <= metrics.now) {
        connection.status = 'idle';
        startNext(connection);
      }
    }

    for (const connection of connections) {
      if (connection.status === 'running' && connection.completesAt <= metrics.now) {
        completeCurrent(connection);
      }
    }

    for (const connection of connections) {
      if (connection.status === 'waiting-lock' && connection.waitDeadline <= metrics.now) {
        abortCurrent(connection, {
          category: 'timeout',
          code: '1205',
          reason: 'lock-wait-timeout',
          retryable: true,
        });
      }
    }

    resolveDeadlocks();

    for (const connection of connections) {
      if (connection.status === 'idle' && connection.cursor < connection.queue.length) {
        startNext(connection);
      } else if (connection.status === 'waiting-lock') {
        progressWaitingLock(connection);
      }
    }

    metrics.peakActiveConnections = Math.max(
      metrics.peakActiveConnections,
      connections.filter((connection) => ['running', 'waiting-lock', 'backoff'].includes(connection.status)).length,
    );
    let ownerCount = 0;
    for (const owners of lockOwners.values()) ownerCount += owners.size;
    metrics.peakLockOwners = Math.max(metrics.peakLockOwners, ownerCount);

    if (connections.every((connection) => connection.status === 'done' || connection.status === 'failed')) {
      terminated = true;
      break;
    }
  }

  if (!terminated) stopReason = 'max-ticks-exceeded';

  return {
    ok: terminated && connections.every((connection) => connection.status === 'done'),
    terminated,
    stopReason,
    config: {
      lockTimeoutMs: config.lockTimeoutMs,
      maxRetries: config.maxRetries,
      retryBaseMs: config.retryBaseMs,
      seed: config.seed,
    },
    metrics: { ...metrics },
    connections: connections.map(serializeConnection),
    abortEvents,
    retryEvents,
  };
}

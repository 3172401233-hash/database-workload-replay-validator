import { allocateConnections } from './allocate.js';
import {
  classifySql,
  classifyFingerprint,
  poolForKind,
  synthesizeControlSql,
  normalizeIsolation,
  ISOLATION_LEVELS,
} from './classify.js';
import { createMarkerBag, summarizeMarkers, MarkerCode as C } from './markers.js';
import { buildParameterProfiles, detectParameterIssues } from './parameters.js';
import { orderEvents } from './trace.js';

const TRANSACTION_ABORTING_CODES = new Set(['1213', '40001', '40P01', '25P02']);

function truncate(value, max = 160) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function resolveOptions(options, trace) {
  return {
    hotKeyMinCalls: options.hotKeyMinCalls ?? 5,
    hotKeyShareThreshold: options.hotKeyShareThreshold ?? 0.8,
    parameterShiftThreshold: options.parameterShiftThreshold ?? 0.2,
    fingerprintRegistry: options.fingerprintRegistry ?? trace.fingerprintRegistry ?? null,
    parameterBaseline: options.parameterBaseline ?? trace.parameterBaseline ?? null,
  };
}

function normalizeRegistry(registry) {
  if (!registry) return null;
  if (registry instanceof Map) return registry;
  return new Map(Object.entries(registry));
}

function normalizeEventType(type) {
  return String(type ?? '').toLowerCase().replace(/[\s_-]+/g, '');
}

function boundaryHintOf(event, classification) {
  const type = normalizeEventType(event.type);
  if (type === 'transactionstart' || type === 'txnstart' || type === 'begin' || type === 'start') {
    return 'begin';
  }
  if (type === 'transactionend' || type === 'txnend' || type === 'end') {
    const endKind = String(event.endKind ?? event.termination ?? '').toLowerCase();
    if (endKind.includes('rollback')) return 'rollback';
    if (endKind.includes('commit')) return 'commit';
    if (event.outcome === 'rolled-back' || event.status === 'rolled-back' || event.status === 'rollback') {
      return 'rollback';
    }
    return 'commit';
  }
  if (classification?.kind === 'tx-begin') return 'begin';
  if (classification?.kind === 'tx-commit') return 'commit';
  if (classification?.kind === 'tx-rollback') return 'rollback';
  return null;
}

function extractOutcome(event) {
  const error = event.error ?? event.failure ?? null;
  const status = String(event.status ?? '').toLowerCase();
  const hasError = status === 'error' || status === 'failed' || Boolean(error);
  if (!hasError) return { status: 'ok' };
  const code = error?.code ?? event.errorCode ?? null;
  return {
    status: 'error',
    code: code === null || code === undefined ? null : String(code),
    sqlState: error?.sqlState ?? event.sqlState ?? null,
    message: error?.message ?? event.errorMessage ?? null,
    abortTransaction: typeof error?.abortTransaction === 'boolean' ? error.abortTransaction : null,
  };
}

function failureAbortsTransaction(outcome) {
  if (!outcome || outcome.status !== 'error') return false;
  if (typeof outcome.abortTransaction === 'boolean') return outcome.abortTransaction;
  if (outcome.code && TRANSACTION_ABORTING_CODES.has(outcome.code)) return true;
  if (outcome.sqlState && (outcome.sqlState.startsWith('40') || outcome.sqlState === '25P02')) {
    return true;
  }
  return false;
}

function normalizeFailure(event, entry) {
  const error = event.error ?? event.failure ?? {};
  return {
    id: entry.eventId,
    order: entry.order,
    seq: entry.seq,
    kind: 'failure-event',
    scope: event.scope ?? (event.sessionId ? 'session' : 'statement'),
    refRequestId: event.refRequestId ?? event.requestId ?? null,
    refSeq: event.refSeq ?? null,
    txnId: event.txnId !== undefined && event.txnId !== null ? String(event.txnId) : null,
    sessionId: event.sessionId ?? null,
    code: error.code ?? event.errorCode ?? null,
    sqlState: error.sqlState ?? event.sqlState ?? null,
    message: error.message ?? event.message ?? null,
    abortTransaction: typeof error.abortTransaction === 'boolean' ? error.abortTransaction : null,
  };
}

function buildRequest(entry, registry, bag) {
  const event = entry.raw;
  const id = entry.eventId;
  const fingerprint = event.fingerprint ?? event.fp ?? event.sqlFingerprint ?? null;
  const inlineSql = typeof event.sql === 'string'
    ? event.sql
    : (typeof event.query === 'string' ? event.query : null);

  let sql = inlineSql;
  let sqlSource = inlineSql ? 'inline' : null;
  if (!sql && fingerprint && registry) {
    const registryEntry = registry.get(String(fingerprint)) ?? null;
    if (typeof registryEntry === 'string') {
      sql = registryEntry;
    } else if (registryEntry && typeof registryEntry.sql === 'string') {
      sql = registryEntry.sql;
    }
    if (sql) sqlSource = 'registry';
  }

  const hint = boundaryHintOf(event, sql ? classifySql(sql) : null);
  let classification = sql ? classifySql(sql) : classifyFingerprint(fingerprint);
  if (hint === 'begin' && classification.kind !== 'tx-begin') {
    classification = { ...classification, kind: 'tx-begin' };
  }
  if (hint === 'commit' && classification.kind !== 'tx-commit') {
    classification = { ...classification, kind: 'tx-commit' };
  }
  if (hint === 'rollback' && classification.kind !== 'tx-rollback') {
    classification = { ...classification, kind: 'tx-rollback' };
  }

  const isolationRaw = event.isolation ?? classification.isolation ?? null;
  const isolation = isolationRaw ? normalizeIsolation(isolationRaw) : null;
  let readonly = typeof event.readonly === 'boolean' ? event.readonly : classification.readOnlyMode;
  const durationMs = Number.isFinite(Number(event.durationMs)) ? Number(event.durationMs) : null;
  const lockHints = Array.isArray(event.locks)
    ? event.locks
    : (Array.isArray(event.lockKeys) ? event.lockKeys : null);

  if (!sql && hint) {
    sql = synthesizeControlSql(hint, { isolation, readonly });
    sqlSource = 'synthetic';
  }

  const markerCodes = [];
  const reasons = [];
  let allowed = true;

  if (!sql) {
    allowed = false;
    if (fingerprint) {
      reasons.push(C.FINGERPRINT_NOT_RESOLVED);
      markerCodes.push(C.FINGERPRINT_NOT_RESOLVED);
      bag.add(
        C.FINGERPRINT_NOT_RESOLVED,
        'error',
        `Fingerprint "${fingerprint}" on request ${id} has no inline SQL and no registry entry; the request is excluded from execution.`,
        { scope: 'request', refId: id, fingerprint: String(fingerprint) },
      );
    } else {
      reasons.push(C.MISSING_SQL);
      markerCodes.push(C.MISSING_SQL);
      bag.add(
        C.MISSING_SQL,
        'error',
        `Event ${id} has neither SQL text nor SQL fingerprint; the request is excluded from execution and must be supplied before replay.`,
        { scope: 'request', refId: id },
      );
    }
  } else if (classification.kind === 'unknown') {
    markerCodes.push(C.UNKNOWN_SQL_KIND);
    bag.add(
      C.UNKNOWN_SQL_KIND,
      'warning',
      `Could not classify statement on request ${id} (${truncate(sql)}); it is routed conservatively to the write pool.`,
      { scope: 'request', refId: id, sql: truncate(sql, 240) },
    );
  }

  if (classification.kind === 'locking-read') {
    markerCodes.push(C.LOCKING_READ);
    bag.add(
      C.LOCKING_READ,
      'info',
      `Request ${id} is a locking read (FOR UPDATE / FOR SHARE); despite being a SELECT it takes locks and is routed to the write pool.`,
      { scope: 'request', refId: id },
    );
  }

  if (classification.kind === 'ddl') {
    markerCodes.push(C.DDL_IMPLICIT_COMMIT);
    bag.add(
      C.DDL_IMPLICIT_COMMIT,
      'warning',
      `Request ${id} is DDL; many engines perform an implicit commit, so transaction boundary timing may differ on the test database.`,
      { scope: 'request', refId: id },
    );
  }

  if (event.sampled === true) {
    markerCodes.push(C.SAMPLED_EVENT);
    bag.add(
      C.SAMPLED_EVENT,
      'info',
      `Request ${id} is explicitly marked as coming from a sampled subset; its parameters may not cover the full distribution.`,
      { scope: 'request', refId: id },
    );
  }

  const outcome = extractOutcome(event);
  if (outcome.status === 'error') markerCodes.push(C.FAILURE_RECORDED);

  return {
    id,
    requestId: event.requestId ?? null,
    seq: entry.seq,
    order: entry.order,
    ts: event.ts ?? null,
    sessionId: event.sessionId ?? null,
    fingerprint: fingerprint ? String(fingerprint) : null,
    sql,
    sqlSource,
    params: event.params ?? null,
    kind: classification.kind,
    route: poolForKind(classification.kind) ?? (hint ? 'tx' : 'none'),
    txnId: event.txnId !== undefined && event.txnId !== null ? String(event.txnId) : null,
    txnSeq: event.txnSeq ?? event.positionInTransaction ?? event.txnPosition ?? null,
    isolation,
    isolationRaw: isolationRaw ? String(isolationRaw) : null,
    readonly,
    durationMs,
    lockHints,
    positionInTxn: null,
    pool: null,
    connectionId: null,
    markerCodes,
    replay: { allowed, action: allowed ? 'execute' : 'skip', reasons },
    expectedOutcome: outcome,
    postAbort: false,
  };
}

function reconstructTransactions(requests, requestById, bag) {
  const transactionMap = new Map();
  const sessionOpen = new Map();

  const getTransaction = (id, seed = {}) => {
    let transaction = transactionMap.get(id);
    if (!transaction) {
      transaction = {
        txnId: id,
        sessionId: seed.sessionId ?? null,
        isolation: null,
        isolationRaw: null,
        isolationKnown: true,
        readonly: null,
        readonlyExplicit: null,
        outcome: 'unknown',
        startOrder: null,
        endOrder: null,
        startRequestId: null,
        endRequestId: null,
        requestIds: [],
        failureIds: [],
        gapPositions: [],
        sampled: false,
        hasWrite: false,
        abortingFailureAtOrder: null,
      };
      transactionMap.set(id, transaction);
    }
    return transaction;
  };

  const applyIsolation = (transaction, request) => {
    if (request.isolationRaw && !transaction.isolationRaw) {
      transaction.isolationRaw = request.isolationRaw;
      transaction.isolation = request.isolation;
    }
    if (typeof request.readonly === 'boolean' && transaction.readonlyExplicit === null) {
      transaction.readonlyExplicit = request.readonly;
    }
  };

  for (const request of requests) {
    if (request.kind === 'tx-begin') {
      let txnId = request.txnId;
      if (!txnId) {
        txnId = `auto:${request.sessionId ?? 'default-session'}:${request.seq ?? request.order}`;
        request.txnId = txnId;
      }
      const transaction = getTransaction(txnId, { sessionId: request.sessionId });
      if (transaction.startOrder !== null) {
        bag.add(
          C.TXN_BEGIN_WHILE_OPEN,
          'warning',
          `Transaction ${txnId} receives another BEGIN at request ${request.id} before its previous boundary closed.`,
          { scope: 'transaction', refId: txnId, requestId: request.id },
        );
      }
      transaction.startOrder = request.order;
      transaction.startRequestId = request.id;
      transaction.outcome = 'open';
      if (request.sessionId) transaction.sessionId = request.sessionId;
      applyIsolation(transaction, request);
      transaction.requestIds.push(request.id);
      if (request.sessionId) sessionOpen.set(request.sessionId, txnId);
      continue;
    }

    if (request.kind === 'tx-commit' || request.kind === 'tx-rollback') {
      let txnId = request.txnId
        ?? (request.sessionId ? sessionOpen.get(request.sessionId) : null);
      if (!txnId) {
        txnId = `auto:${request.sessionId ?? 'default-session'}:end:${request.order}`;
        request.txnId = txnId;
        getTransaction(txnId);
        bag.add(
          C.TXN_END_WITHOUT_BEGIN,
          'warning',
          `Boundary request ${request.id} (${request.kind === 'tx-commit' ? 'COMMIT' : 'ROLLBACK'}) has no matching BEGIN; a transaction record was synthesized.`,
          { scope: 'transaction', refId: txnId, requestId: request.id },
        );
      }
      const transaction = getTransaction(txnId, { sessionId: request.sessionId });
      transaction.endOrder = request.order;
      transaction.endRequestId = request.id;
      transaction.outcome = request.kind === 'tx-commit' ? 'committed' : 'rolled-back';
      applyIsolation(transaction, request);
      transaction.requestIds.push(request.id);
      if (request.sessionId) sessionOpen.delete(request.sessionId);
      continue;
    }

    let txnId = request.txnId;
    if (!txnId && request.sessionId && sessionOpen.has(request.sessionId)) {
      txnId = sessionOpen.get(request.sessionId);
      request.txnId = txnId;
    }
    if (txnId) {
      const transaction = getTransaction(txnId, { sessionId: request.sessionId });
      if (transaction.requestIds.length === 0 && transaction.startOrder === null && transaction.endOrder === null) {
        bag.add(
          C.TXN_BOUNDARY_INFERRED,
          'info',
          `Transaction ${txnId} is referenced by statements but has no explicit boundary events; boundaries are inferred from txnId/session.`,
          { scope: 'transaction', refId: txnId },
        );
      }
      applyIsolation(transaction, request);
      transaction.requestIds.push(request.id);
    }
  }

  const transactions = [...transactionMap.values()];
  for (const transaction of transactions) {
    transaction.requestIds.forEach((id, index) => {
      const request = requestById.get(id);
      if (request) request.positionInTxn = index + 1;
    });

    if (transaction.outcome === 'open') {
      transaction.outcome = 'unclosed';
      bag.add(
        C.TXN_UNCLOSED,
        'warning',
        `Transaction ${transaction.txnId} has a BEGIN but no COMMIT/ROLLBACK in the trace; the replay runner should close it explicitly (for example ROLLBACK).`,
        { scope: 'transaction', refId: transaction.txnId },
      );
    }

    if (transaction.isolationRaw && !ISOLATION_LEVELS.includes(transaction.isolation)) {
      transaction.isolationKnown = false;
      bag.add(
        C.UNKNOWN_ISOLATION_LEVEL,
        'warning',
        `Isolation level "${transaction.isolationRaw}" on transaction ${transaction.txnId} is not one of the four standard levels; the raw value is preserved.`,
        { scope: 'transaction', refId: transaction.txnId, isolation: transaction.isolationRaw },
      );
    }

    const positioned = transaction.requestIds
      .map((id) => requestById.get(id))
      .filter((request) => typeof request?.txnSeq === 'number' && Number.isFinite(request.txnSeq));
    if (positioned.length >= 2) {
      const positions = positioned.map((request) => request.txnSeq);
      const present = new Set(positions);
      const min = Math.min(...positions);
      const max = Math.max(...positions);
      const missingPositions = [];
      for (let position = min; position <= max; position += 1) {
        if (!present.has(position)) missingPositions.push(position);
      }
      if (missingPositions.length > 0) {
        transaction.gapPositions = missingPositions;
        bag.add(
          C.TXN_EVENT_GAP,
          'warning',
          `Transaction ${transaction.txnId} has missing in-transaction sequence position(s) ${missingPositions.join(', ')}; sampling or dropped events may have removed statements.`,
          { scope: 'transaction', refId: transaction.txnId, missingPositions },
        );
      }
    }

    const memberRequests = transaction.requestIds.map((id) => requestById.get(id)).filter(Boolean);
    transaction.hasWrite = memberRequests.some(
      (request) => request.kind === 'write' || request.kind === 'ddl' || request.kind === 'locking-read',
    );
    if (transaction.readonlyExplicit === true && transaction.hasWrite) {
      transaction.readonly = false;
      bag.add(
        C.READONLY_MODE_CONFLICT,
        'warning',
        `Transaction ${transaction.txnId} is declared read-only but contains write, locking-read or DDL statement(s); the actual statement kinds win and the whole transaction is pinned to the write pool so writes can never share a read-pool connection.`,
        {
          scope: 'transaction',
          refId: transaction.txnId,
          declaredReadonly: true,
          hasWrite: true,
          writeRequestIds: memberRequests
            .filter((request) => request.kind === 'write' || request.kind === 'ddl' || request.kind === 'locking-read')
            .map((request) => request.id),
        },
      );
    } else if (transaction.readonlyExplicit === true) {
      transaction.readonly = true;
    } else if (transaction.readonlyExplicit === false) {
      transaction.readonly = false;
    } else {
      transaction.readonly = transaction.hasWrite
        ? false
        : (memberRequests.some((request) => request.kind === 'read') ? true : null);
    }
    transaction.routePool = transaction.readonly === true ? 'read' : 'write';
  }

  return transactions;
}

function createSyntheticBoundaryRequest({ id, transaction, kind, order }) {
  const hint = kind === 'tx-begin' ? 'begin' : kind === 'tx-commit' ? 'commit' : 'rollback';
  const sql = synthesizeControlSql(hint, {
    isolation: transaction.isolation,
    readonly: transaction.readonly,
  });

  return {
    id,
    requestId: id,
    seq: null,
    order,
    ts: null,
    sessionId: transaction.sessionId,
    fingerprint: null,
    sql,
    sqlSource: 'synthetic-boundary',
    params: null,
    kind,
    route: 'tx',
    txnId: transaction.txnId,
    txnSeq: null,
    isolation: transaction.isolation,
    isolationRaw: transaction.isolationRaw,
    readonly: typeof transaction.readonlyExplicit === 'boolean'
      ? transaction.readonlyExplicit
      : transaction.readonly,
    durationMs: 0,
    lockHints: null,
    positionInTxn: null,
    pool: null,
    connectionId: null,
    markerCodes: [C.TXN_BOUNDARY_SYNTHESIZED],
    replay: { allowed: true, action: 'execute', reasons: [] },
    expectedOutcome: { status: 'ok' },
    postAbort: false,
    syntheticBoundary: true,
  };
}

function synthesizeMissingBoundaries(requests, requestById, transactions, bag) {
  const transactionsById = new Map(transactions.map((transaction) => [transaction.txnId, transaction]));
  const boundaryPlans = new Map();

  for (const transaction of transactions) {
    const members = transaction.requestIds
      .map((id) => requestById.get(id))
      .filter(Boolean);
    const hasBegin = members.some((request) => request.kind === 'tx-begin');
    const hasTerminal = members.some(
      (request) => request.kind === 'tx-commit' || request.kind === 'tx-rollback',
    );
    const addBegin = !hasBegin;
    const addTerminal = !hasTerminal;
    const terminalKind = hasBegin ? 'tx-rollback' : 'tx-commit';

    boundaryPlans.set(transaction.txnId, { addBegin, addTerminal, terminalKind });

    if (addBegin || addTerminal) {
      bag.add(
        C.TXN_BOUNDARY_SYNTHESIZED,
        'info',
        `Transaction ${transaction.txnId} is missing ${[
          addBegin ? 'a BEGIN' : null,
          addTerminal ? `a ${terminalKind === 'tx-commit' ? 'COMMIT' : 'ROLLBACK'}` : null,
        ].filter(Boolean).join(' and ')} in the recovered trace; executable boundary request(s) are synthesized on the pinned connection so transaction state and locks close exactly once.`,
        {
          scope: 'transaction',
          refId: transaction.txnId,
          synthesizedBegin: addBegin,
          synthesizedTerminal: addTerminal,
          terminalKind: addTerminal ? terminalKind : null,
        },
      );
    }
  }

  const orderedRequests = [];
  for (const request of requests) {
    const transaction = request.txnId ? transactionsById.get(request.txnId) : null;
    const boundaryPlan = transaction ? boundaryPlans.get(transaction.txnId) : null;
    const isFirstMember = Boolean(transaction && request.id === transaction.requestIds[0]);
    const isLastMember = Boolean(
      transaction && request.id === transaction.requestIds[transaction.requestIds.length - 1],
    );

    if (transaction && boundaryPlan?.addBegin && isFirstMember) {
      const syntheticId = `__synthetic-boundary__:${transaction.txnId}:begin`;
      const syntheticRequest = createSyntheticBoundaryRequest({
        id: syntheticId,
        transaction,
        kind: 'tx-begin',
        order: request.order,
      });
      requestById.set(syntheticId, syntheticRequest);
      orderedRequests.push(syntheticRequest);
    }

    orderedRequests.push(request);

    if (transaction && boundaryPlan?.addTerminal && isLastMember) {
      const terminalSuffix = boundaryPlan.terminalKind === 'tx-commit' ? 'commit' : 'rollback';
      const syntheticId = `__synthetic-boundary__:${transaction.txnId}:${terminalSuffix}`;
      const syntheticRequest = createSyntheticBoundaryRequest({
        id: syntheticId,
        transaction,
        kind: boundaryPlan.terminalKind,
        order: request.order,
      });
      requestById.set(syntheticId, syntheticRequest);
      orderedRequests.push(syntheticRequest);
    }
  }

  orderedRequests.forEach((request, index) => {
    request.order = index;
  });

  requests.length = 0;
  requests.push(...orderedRequests);

  for (const transaction of transactions) {
    const members = requests.filter((request) => request.txnId === transaction.txnId);
    transaction.requestIds = members.map((request) => request.id);
    transaction.startOrder = members[0]?.order ?? null;
    transaction.endOrder = members.length > 0 ? members[members.length - 1].order : null;
    transaction.startRequestId = members.find((request) => request.kind === 'tx-begin')?.id
      ?? transaction.startRequestId;
    transaction.endRequestId = members.find(
      (request) => request.kind === 'tx-commit' || request.kind === 'tx-rollback',
    )?.id ?? transaction.endRequestId;

    members.forEach((request, index) => {
      request.positionInTxn = index + 1;
    });

    const boundaryPlan = boundaryPlans.get(transaction.txnId);
    if (boundaryPlan?.addTerminal) {
      transaction.outcome = boundaryPlan.terminalKind === 'tx-commit' ? 'committed' : 'rolled-back';
      transaction.boundarySynthesized = true;
    }
    if (boundaryPlan?.addBegin) transaction.beginSynthesized = true;
  }
}

function markAbortingFailure(transaction, atRequest, requestById, bag) {
  if (!transaction) return;
  const atOrder = atRequest ? atRequest.order : transaction.abortingFailureAtOrder;
  if (transaction.abortingFailureAtOrder === null) transaction.abortingFailureAtOrder = atOrder;

  const laterRequests = transaction.requestIds
    .map((id) => requestById.get(id))
    .filter((request) => request && request.order > atOrder);
  for (const request of laterRequests) request.postAbort = true;

  bag.add(
    C.TXN_ABORTING_FAILURE,
    'warning',
    `Transaction ${transaction.txnId} contains a failure that likely aborts the transaction; ${laterRequests.length} later request(s) are marked post-abort so the runner can apply rollback/retry semantics.`,
    {
      scope: 'transaction',
      refId: transaction.txnId,
      atRequestId: atRequest?.id ?? null,
      subsequentRequestIds: laterRequests.map((request) => request.id),
    },
  );
}

function attachFailures(failureRecords, requests, requestById, transactions, bag) {
  const transactionById = new Map(transactions.map((transaction) => [transaction.txnId, transaction]));
  const referencedRequestIds = new Set();

  const resolveRequest = (record) => {
    if (record.refRequestId) {
      const direct = requestById.get(record.refRequestId) ?? requestById.get(`request:${record.refRequestId}`);
      if (direct) return direct;
    }
    if (record.refSeq !== null && record.refSeq !== undefined) {
      return requestById.get(`seq:${record.refSeq}`) ?? null;
    }
    return null;
  };

  for (const record of failureRecords) {
    const target = resolveRequest(record);
    if (target) {
      referencedRequestIds.add(target.id);
      if (target.expectedOutcome?.status !== 'error') {
        target.expectedOutcome = {
          status: 'error',
          code: record.code === null || record.code === undefined ? null : String(record.code),
          sqlState: record.sqlState ?? null,
          message: record.message ?? null,
          abortTransaction: record.abortTransaction,
        };
      }
      if (!target.markerCodes.includes(C.FAILURE_RECORDED)) target.markerCodes.push(C.FAILURE_RECORDED);
      bag.add(
        C.FAILURE_RECORDED,
        'info',
        `Failure event ${record.id} references request ${target.id}${record.code ? ` (code ${record.code})` : ''}; replay should assert the expected error.`,
        { scope: 'request', refId: target.id, errorCode: record.code === null ? null : String(record.code), sqlState: record.sqlState },
      );
      if (failureAbortsTransaction(target.expectedOutcome) && target.txnId) {
        markAbortingFailure(transactionById.get(target.txnId), target, requestById, bag);
      }
    } else if (record.txnId && transactionById.has(record.txnId)) {
      const transaction = transactionById.get(record.txnId);
      transaction.failureIds.push(record.id);
      bag.add(
        C.FAILURE_RECORDED,
        'info',
        `Failure event ${record.id} is attached to transaction ${record.txnId}.`,
        { scope: 'transaction', refId: record.txnId, errorCode: record.code === null ? null : String(record.code) },
      );
      if (failureAbortsTransaction({ status: 'error', code: record.code, sqlState: record.sqlState, abortTransaction: record.abortTransaction })) {
        markAbortingFailure(transaction, null, requestById, bag);
      }
    } else {
      bag.add(
        C.ORPHAN_FAILURE,
        'warning',
        `Failure event ${record.id} does not reference any known request or transaction; it is preserved but cannot be correlated.`,
        { scope: 'trace', refId: record.id },
      );
    }

    const codeText = String(record.code ?? '');
    if (record.scope === 'connection' || /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|CONNECTION/i.test(codeText)) {
      bag.add(
        C.CONNECTION_FAILURE,
        'warning',
        `Connection-level failure recorded in event ${record.id} (${codeText || record.scope}); the replay runner must reconnect instead of reusing the dead connection.`,
        { scope: 'trace', refId: record.id, errorCode: record.code === null ? null : String(record.code) },
      );
    }
  }

  for (const request of requests) {
    if (request.expectedOutcome?.status !== 'error') continue;
    if (!referencedRequestIds.has(request.id)) {
      bag.add(
        C.FAILURE_RECORDED,
        'info',
        `Request ${request.id} was recorded as failed${request.expectedOutcome.code ? ` (code ${request.expectedOutcome.code})` : ''}; replay should assert the expected error.`,
        { scope: 'request', refId: request.id, errorCode: request.expectedOutcome.code, sqlState: request.expectedOutcome.sqlState },
      );
    }
    if (request.txnId && failureAbortsTransaction(request.expectedOutcome)) {
      markAbortingFailure(transactionById.get(request.txnId), request, requestById, bag);
    }
  }
}

function applySampling(trace, transactions, bag) {
  const sampling = trace.sampling ?? {};
  const rate = typeof sampling.rate === 'number'
    ? sampling.rate
    : (typeof sampling.sampleRate === 'number'
      ? sampling.sampleRate
      : (typeof sampling.ratio === 'number' ? sampling.ratio : null));

  if (rate !== null && rate > 0 && rate < 1) {
    bag.add(
      C.SAMPLING_BIAS,
      'warning',
      `Trace is sampled at rate ${rate} (method: ${sampling.method ?? sampling.mode ?? 'unknown'}). Order and transaction boundaries are preserved, but lock contention and wait intensity cannot reproduce the unsampled production load.`,
      {
        scope: 'trace',
        rate,
        estimatedMultiplier: Number((1 / rate).toFixed(4)),
        method: sampling.method ?? sampling.mode ?? null,
        note: sampling.note ?? null,
      },
    );
    for (const transaction of transactions) transaction.sampled = true;
  }
}

function serializeTransaction(transaction) {
  return {
    txnId: transaction.txnId,
    sessionId: transaction.sessionId,
    isolation: transaction.isolation,
    isolationRaw: transaction.isolationRaw,
    isolationKnown: transaction.isolationKnown,
    readonly: transaction.readonly,
    readonlyDeclared: transaction.readonlyExplicit,
    routePool: transaction.routePool,
    outcome: transaction.outcome,
    startRequestId: transaction.startRequestId,
    endRequestId: transaction.endRequestId,
    orderSpan: [transaction.startOrder, transaction.endOrder],
    requestIds: transaction.requestIds,
    statementCount: transaction.requestIds.length,
    beginSynthesized: Boolean(transaction.beginSynthesized),
    boundarySynthesized: Boolean(transaction.boundarySynthesized),
    gapPositions: transaction.gapPositions,
    sampled: transaction.sampled,
    hasWrite: transaction.hasWrite,
    abortingFailureAtOrder: transaction.abortingFailureAtOrder,
    failureIds: transaction.failureIds,
  };
}

export function planReplay(input, options = {}) {
  const trace = typeof input === 'string' ? JSON.parse(input) : input;
  if (!trace || typeof trace !== 'object' || !Array.isArray(trace.events)) {
    throw new TypeError('planReplay expects a trace object with an "events" array');
  }

  const resolved = resolveOptions(options, trace);
  const registry = normalizeRegistry(resolved.fingerprintRegistry);
  const bag = createMarkerBag();
  const { entries, ordering } = orderEvents(trace.events, bag);

  const requests = [];
  const requestById = new Map();
  const failureRecords = [];

  for (const entry of entries) {
    if (normalizeEventType(entry.raw.type) === 'failure' && typeof entry.raw.sql !== 'string' && typeof entry.raw.query !== 'string') {
      failureRecords.push(normalizeFailure(entry.raw, entry));
      continue;
    }
    const request = buildRequest(entry, registry, bag);
    requests.push(request);
    requestById.set(request.id, request);
    if (request.requestId) requestById.set(`request:${request.requestId}`, request);
    if (request.seq !== null) requestById.set(`seq:${request.seq}`, request);
  }

  const transactions = reconstructTransactions(requests, requestById, bag);
  synthesizeMissingBoundaries(requests, requestById, transactions, bag);
  attachFailures(failureRecords, requests, requestById, transactions, bag);
  applySampling(trace, transactions, bag);

  const parameterProfiles = buildParameterProfiles(requests);
  detectParameterIssues(parameterProfiles, resolved.parameterBaseline, resolved, bag);

  const { connections } = allocateConnections(requests, transactions);
  const markers = bag.list;
  const markerSummary = summarizeMarkers(markers);

  const outcomeCounts = transactions.reduce((acc, transaction) => {
    acc[transaction.outcome] = (acc[transaction.outcome] ?? 0) + 1;
    return acc;
  }, {});

  const plan = {
    planVersion: '1.0',
    generatedAt: new Date().toISOString(),
    mode: 'offline-replay-planning',
    databaseConnected: false,
    chaos: Array.isArray(trace.chaos) ? trace.chaos : [],
    resourceBudget: trace.resourceBudget ?? trace.budget ?? null,
    acceptanceThresholds: trace.acceptanceThresholds ?? null,
    ordering: {
      key: ordering.key,
      reordered: ordering.reordered,
      movedEvents: ordering.movedEvents,
      duplicateSeqs: ordering.duplicateSeqs,
    },
    options: {
      hotKeyMinCalls: resolved.hotKeyMinCalls,
      hotKeyShareThreshold: resolved.hotKeyShareThreshold,
      parameterShiftThreshold: resolved.parameterShiftThreshold,
      fingerprintRegistryEntries: registry ? registry.size : 0,
      parameterBaselineFingerprints: resolved.parameterBaseline
        ? (Array.isArray(resolved.parameterBaseline)
          ? resolved.parameterBaseline.length
          : Object.keys(resolved.parameterBaseline).length)
        : 0,
    },
    summary: {
      events: entries.length,
      requests: requests.length,
      executableRequests: requests.filter((request) => request.replay.allowed).length,
      skippedRequests: requests.filter((request) => !request.replay.allowed).length,
      readPoolRequests: requests.filter((request) => request.pool === 'read').length,
      writePoolRequests: requests.filter((request) => request.pool === 'write').length,
      transactions: transactions.length,
      transactionOutcomes: outcomeCounts,
      readOnlyTransactions: transactions.filter((transaction) => transaction.readonly === true).length,
      readWriteTransactions: transactions.filter((transaction) => transaction.readonly === false).length,
      connections: {
        read: connections.filter((connection) => connection.pool === 'read').length,
        write: connections.filter((connection) => connection.pool === 'write').length,
        total: connections.length,
      },
      failureEvents: failureRecords.length,
      failedRequests: requests.filter((request) => request.expectedOutcome?.status === 'error').length,
      markers: markerSummary,
    },
    markers,
    transactions: transactions.map(serializeTransaction),
    requests,
    connections,
    failureEvents: failureRecords,
    parameterProfiles: Object.fromEntries(parameterProfiles),
    blockers: requests
      .filter((request) => !request.replay.allowed)
      .map((request) => ({
        requestId: request.id,
        seq: request.seq,
        fingerprint: request.fingerprint,
        codes: request.replay.reasons,
      })),
  };

  return plan;
}

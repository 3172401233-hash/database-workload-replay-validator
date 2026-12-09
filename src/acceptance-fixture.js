function seededRandom(seed) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6D2B79F5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(array, random) {
  const result = [...array];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

export function buildAcceptanceTrace(options = {}) {
  const replicas = Math.max(1, Math.floor(Number(options.replicas ?? 4) || 4));
  const seed = Number(options.seed ?? 20261209);
  const random = seededRandom(seed);
  const waves = new Map();
  const chaos = [];

  const emit = (wave, event) => {
    if (!waves.has(wave)) waves.set(wave, []);
    waves.get(wave).push(event);
  };

  for (let replica = 0; replica < replicas; replica += 1) {
    const suffix = `r${replica}`;
    const cycleAccountA = 100000 + replica * 10;
    const cycleAccountB = cycleAccountA + 1;
    const timeoutAccount = 200000 + replica;
    const resetAccountOne = 300000 + replica;
    const resetAccountTwo = 310000 + replica;
    const session = (name) => `session-${name}-${suffix}`;

    emit(0, {
      requestId: `ca-begin-${suffix}`,
      type: 'transaction_start',
      sessionId: session('cycle-a'),
      txnId: `cycle-a-${suffix}`,
      isolation: 'READ COMMITTED',
      readonly: false,
    });
    emit(0, {
      requestId: `cb-begin-${suffix}`,
      type: 'transaction_start',
      sessionId: session('cycle-b'),
      txnId: `cycle-b-${suffix}`,
      isolation: 'READ COMMITTED',
      readonly: false,
    });
    emit(0, {
      requestId: `to-holder-begin-${suffix}`,
      type: 'transaction_start',
      sessionId: session('timeout-holder'),
      txnId: `timeout-holder-${suffix}`,
      isolation: 'READ COMMITTED',
      readonly: false,
    });
    emit(0, {
      requestId: `to-waiter-begin-${suffix}`,
      type: 'transaction_start',
      sessionId: session('timeout-waiter'),
      txnId: `timeout-waiter-${suffix}`,
      isolation: 'READ COMMITTED',
      readonly: false,
    });
    emit(0, {
      requestId: `cr-begin-${suffix}`,
      type: 'transaction_start',
      sessionId: session('connection-reset'),
      txnId: `connection-reset-${suffix}`,
      isolation: 'READ COMMITTED',
      readonly: false,
    });
    emit(0, {
      requestId: `ro-a-begin-${suffix}`,
      type: 'transaction_start',
      sessionId: session('read-a'),
      txnId: `read-only-a-${suffix}`,
      isolation: 'REPEATABLE READ',
      readonly: true,
    });
    emit(0, {
      requestId: `ro-b-begin-${suffix}`,
      type: 'transaction_start',
      sessionId: session('read-b'),
      txnId: `read-only-b-${suffix}`,
      isolation: 'REPEATABLE READ',
      readonly: true,
    });

    emit(1, {
      requestId: `ca-update-a-${suffix}`,
      type: 'query',
      sessionId: session('cycle-a'),
      txnId: `cycle-a-${suffix}`,
      txnSeq: 1,
      sql: 'UPDATE accounts SET balance = balance - 10 WHERE id = ?',
      params: [cycleAccountA],
      durationMs: 8,
      status: 'ok',
    });
    emit(1, {
      requestId: `cb-lock-b-${suffix}`,
      type: 'query',
      sessionId: session('cycle-b'),
      txnId: `cycle-b-${suffix}`,
      txnSeq: 1,
      sql: 'SELECT id, balance FROM accounts WHERE id = ? FOR UPDATE',
      params: [cycleAccountB],
      durationMs: 8,
      status: 'ok',
    });
    emit(1, {
      requestId: `ro-a-count-${suffix}`,
      type: 'query',
      sessionId: session('read-a'),
      txnId: `read-only-a-${suffix}`,
      txnSeq: 1,
      sql: 'SELECT COUNT(*) FROM orders WHERE user_id = ?',
      params: [400000 + replica],
      durationMs: 2,
      status: 'ok',
    });
    emit(1, {
      requestId: `ro-b-users-${suffix}`,
      type: 'query',
      sessionId: session('read-b'),
      txnId: `read-only-b-${suffix}`,
      txnSeq: 1,
      sql: 'SELECT id, name FROM users WHERE active = ? ORDER BY id',
      params: [true],
      durationMs: 2,
      status: 'ok',
    });

    emit(2, {
      requestId: `ca-update-b-${suffix}`,
      type: 'query',
      sessionId: session('cycle-a'),
      txnId: `cycle-a-${suffix}`,
      txnSeq: 2,
      sql: 'UPDATE accounts SET balance = balance - 5 WHERE id = ?',
      params: [cycleAccountB],
      durationMs: 8,
      status: 'ok',
    });
    emit(2, {
      requestId: `cb-update-a-${suffix}`,
      type: 'query',
      sessionId: session('cycle-b'),
      txnId: `cycle-b-${suffix}`,
      txnSeq: 2,
      sql: 'UPDATE accounts SET balance = balance + ? WHERE id = ?',
      params: [20, cycleAccountA],
      durationMs: 8,
      status: 'ok',
    });
    emit(2, {
      requestId: `ro-a-users-${suffix}`,
      type: 'query',
      sessionId: session('read-a'),
      txnId: `read-only-a-${suffix}`,
      txnSeq: 2,
      sql: 'SELECT id, name FROM users WHERE active = ? ORDER BY id',
      params: [true],
      durationMs: 2,
      status: 'ok',
    });
    emit(2, {
      requestId: `ro-b-count-${suffix}`,
      type: 'query',
      sessionId: session('read-b'),
      txnId: `read-only-b-${suffix}`,
      txnSeq: 2,
      sql: 'SELECT COUNT(*) FROM orders WHERE user_id = ?',
      params: [400000 + replica],
      durationMs: 2,
      status: 'ok',
    });

    emit(3, {
      requestId: `ca-commit-${suffix}`,
      type: 'transaction_end',
      sessionId: session('cycle-a'),
      txnId: `cycle-a-${suffix}`,
      endKind: 'commit',
    });
    emit(3, {
      requestId: `cb-commit-${suffix}`,
      type: 'transaction_end',
      sessionId: session('cycle-b'),
      txnId: `cycle-b-${suffix}`,
      endKind: 'commit',
    });
    emit(3, {
      requestId: `ro-a-commit-${suffix}`,
      type: 'transaction_end',
      sessionId: session('read-a'),
      txnId: `read-only-a-${suffix}`,
      endKind: 'commit',
    });
    emit(3, {
      requestId: `ro-b-commit-${suffix}`,
      type: 'transaction_end',
      sessionId: session('read-b'),
      txnId: `read-only-b-${suffix}`,
      endKind: 'commit',
    });

    emit(11, {
      requestId: `to-holder-update-${suffix}`,
      type: 'query',
      sessionId: session('timeout-holder'),
      txnId: `timeout-holder-${suffix}`,
      txnSeq: 1,
      sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = ?',
      params: [timeoutAccount],
      durationMs: 60,
      status: 'ok',
    });
    emit(11, {
      requestId: `to-waiter-lock-${suffix}`,
      type: 'query',
      sessionId: session('timeout-waiter'),
      txnId: `timeout-waiter-${suffix}`,
      txnSeq: 1,
      sql: 'SELECT id, balance FROM accounts WHERE id = ? FOR UPDATE',
      params: [timeoutAccount],
      durationMs: 5,
      status: 'ok',
    });
    emit(12, {
      requestId: `to-holder-commit-${suffix}`,
      type: 'transaction_end',
      sessionId: session('timeout-holder'),
      txnId: `timeout-holder-${suffix}`,
      endKind: 'commit',
    });
    emit(12, {
      requestId: `to-waiter-commit-${suffix}`,
      type: 'transaction_end',
      sessionId: session('timeout-waiter'),
      txnId: `timeout-waiter-${suffix}`,
      endKind: 'commit',
    });

    chaos.push({
      requestId: `cr-update-one-${suffix}`,
      code: 'ECONNRESET',
      onAttempt: 1,
      message: 'simulated connection reset before first write',
    });
    emit(20, {
      requestId: `cr-update-one-${suffix}`,
      type: 'query',
      sessionId: session('connection-reset'),
      txnId: `connection-reset-${suffix}`,
      txnSeq: 1,
      sql: 'UPDATE accounts SET balance = balance - 7 WHERE id = ?',
      params: [resetAccountOne],
      durationMs: 5,
      status: 'ok',
    });
    emit(21, {
      requestId: `cr-update-two-${suffix}`,
      type: 'query',
      sessionId: session('connection-reset'),
      txnId: `connection-reset-${suffix}`,
      txnSeq: 2,
      sql: 'UPDATE accounts SET balance = balance + 7 WHERE id = ?',
      params: [resetAccountTwo],
      durationMs: 5,
      status: 'ok',
    });
    emit(22, {
      requestId: `cr-commit-${suffix}`,
      type: 'transaction_end',
      sessionId: session('connection-reset'),
      txnId: `connection-reset-${suffix}`,
      endKind: 'commit',
    });

    emit(30, {
      requestId: `auto-read-${suffix}`,
      type: 'query',
      sessionId: `session-autocommit-read-${suffix}`,
      sql: 'SELECT id, name FROM users WHERE id = ?',
      params: [500000 + replica],
      durationMs: 1,
      status: 'ok',
    });
  }

  const orderedEvents = [...waves.keys()]
    .sort((left, right) => left - right)
    .flatMap((wave) => waves.get(wave));
  orderedEvents.forEach((event, index) => {
    event.seq = index + 1;
  });

  return {
    schemaVersion: '1.0',
    tool: 'database-workload-replay-validator',
    description: 'Deterministic out-of-order transaction trace with deadlock cycles, lock waits, connection faults and concurrent replicas.',
    seed,
    replicas,
    resourceBudget: {
      maxConnections: Math.max(32, replicas * 8),
      maxRssMb: 256,
    },
    acceptanceThresholds: {
      maxDeadlockIncreaseRatio: 0.1,
      minDeadlockAllowance: 1,
      maxThroughputDropRatio: 0.1,
      minSuccessRate: 1,
    },
    chaos,
    events: shuffle(orderedEvents, random),
  };
}

export function buildSessionReferencePlan(trace, plan) {
  const requestsById = new Map(plan.requests.map((request) => [request.id, request]));
  const sessions = new Map();

  for (const request of plan.requests) {
    if (!request.connectionId && request.replay?.allowed === false) continue;
    const sessionId = request.sessionId ?? `anonymous-${request.id}`;
    if (!sessions.has(sessionId)) sessions.set(sessionId, []);
    sessions.get(sessionId).push(request.id);
  }

  const requests = plan.requests.map((request) => ({ ...request }));
  const connections = [...sessions.entries()].map(([sessionId, requestIds], index) => {
    const orderedIds = requestIds
      .map((id) => requestsById.get(id))
      .filter(Boolean)
      .sort((left, right) => left.order - right.order)
      .map((request) => request.id);
    const connectionId = `original-session-${index}:${sessionId}`;
    for (const id of orderedIds) {
      const request = requests.find((candidate) => candidate.id === id);
      if (request) request.connectionId = connectionId;
    }
    return {
      connectionId,
      pool: 'reference',
      unitCount: 1,
      txnIds: [...new Set(orderedIds.map((id) => requestsById.get(id)?.txnId).filter(Boolean))],
      requestOrder: orderedIds,
      executableOrder: orderedIds,
      expectedFaults: [],
    };
  });

  return { ...plan, planVersion: `${plan.planVersion ?? '1.0'}-session-reference`, requests, connections };
}

export function buildLegacySharedPlan(trace, plan, connectionCount = 3) {
  const plannedIds = new Set(plan.requests.filter((request) => request.replay?.allowed !== false).map((request) => request.id));
  const rawIds = trace.events
    .map((event) => event.requestId ?? event.id ?? event.eventId)
    .filter((id) => id && plannedIds.has(id));

  const queues = Array.from({ length: connectionCount }, () => []);
  rawIds.forEach((id, index) => {
    queues[index % connectionCount].push(id);
  });

  const assignment = new Map();
  const connections = queues.map((queue, index) => {
    const connectionId = `legacy-shared-${index}`;
    queue.forEach((id) => assignment.set(id, connectionId));
    return {
      connectionId,
      pool: 'mixed',
      unitCount: queue.length,
      txnIds: [],
      requestOrder: queue,
      executableOrder: queue,
      expectedFaults: [],
    };
  });

  const requests = plan.requests.map((request) => assignment.has(request.id)
    ? { ...request, connectionId: assignment.get(request.id), pool: 'mixed' }
    : request);

  return { ...plan, planVersion: `${plan.planVersion ?? '1.0'}-legacy-mixed`, requests, connections };
}

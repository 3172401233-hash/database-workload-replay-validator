import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planReplay,
  validateReplayPlan,
  simulateReplay,
  MarkerCode,
} from '../src/index.js';

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(events, random) {
  const result = [...events];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(random() * (index + 1));
    [result[index], result[swapIndex]] = [result[swapIndex], result[index]];
  }
  return result;
}

test('txnId-only shuffled transactions receive synthetic commit boundaries', () => {
  const trace = {
    schemaVersion: '1.0',
    events: [
      { seq: 4, requestId: 't2-write', type: 'query', txnId: 't2', sql: 'UPDATE accounts SET balance = balance + 1 WHERE id = ?', params: [7], durationMs: 3 },
      { seq: 1, requestId: 't1-write', type: 'query', txnId: 't1', sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = ?', params: [7], durationMs: 3 },
      { seq: 3, requestId: 't2-lock', type: 'query', txnId: 't2', sql: 'SELECT id FROM accounts WHERE id = ? FOR UPDATE', params: [7], durationMs: 2 },
      { seq: 2, requestId: 't1-lock', type: 'query', txnId: 't1', sql: 'SELECT id FROM accounts WHERE id = ? FOR UPDATE', params: [7], durationMs: 2 },
      { seq: 5, requestId: 'read-one', type: 'query', sql: 'SELECT id FROM accounts WHERE id = ?', params: [7] },
    ],
  };

  const plan = planReplay(trace);
  assert.equal(validateReplayPlan(plan).valid, true, JSON.stringify(validateReplayPlan(plan).violations, null, 2));

  const t1 = plan.transactions.find((transaction) => transaction.txnId === 't1');
  const t2 = plan.transactions.find((transaction) => transaction.txnId === 't2');
  assert.deepEqual(t1.requestIds, [
    '__synthetic-boundary__:t1:begin',
    't1-write',
    't1-lock',
    '__synthetic-boundary__:t1:commit',
  ]);
  assert.deepEqual(t2.requestIds, [
    '__synthetic-boundary__:t2:begin',
    't2-lock',
    't2-write',
    '__synthetic-boundary__:t2:commit',
  ]);
  assert.equal(t1.beginSynthesized, true);
  assert.equal(t1.boundarySynthesized, true);
  assert.equal(t2.beginSynthesized, true);
  assert.equal(t2.boundarySynthesized, true);

  const requestsById = new Map(plan.requests.map((request) => [request.id, request]));
  const begin = requestsById.get('__synthetic-boundary__:t1:begin');
  const commit = requestsById.get('__synthetic-boundary__:t1:commit');
  assert.equal(begin.kind, 'tx-begin');
  assert.equal(begin.sqlSource, 'synthetic-boundary');
  assert.match(begin.sql, /^(?:BEGIN|START TRANSACTION(?: READ (?:ONLY|WRITE))?)$/);
  assert.equal(commit.kind, 'tx-commit');
  assert.equal(commit.sql, 'COMMIT');
  assert.equal(begin.connectionId, t1.requestIds.map((id) => requestsById.get(id).connectionId)[0]);

  const marker = plan.markers.find((item) => item.code === MarkerCode.TXN_BOUNDARY_SYNTHESIZED && item.refId === 't1');
  assert.ok(marker);
  assert.equal(marker.synthesizedBegin, true);
  assert.equal(marker.synthesizedTerminal, true);

  const simulation = simulateReplay(plan, { seed: 20261209, lockTimeoutMs: 5, maxRetries: 3 });
  assert.equal(simulation.terminated, true, simulation.stopReason);
  assert.equal(simulation.ok, true, JSON.stringify(simulation.metrics));
  assert.equal(simulation.metrics.failedTransactions, 0);
  assert.equal(simulation.metrics.committedTransactions, 2);
});

test('an explicitly opened but unclosed transaction gets a synthetic rollback', () => {
  const plan = planReplay({
    events: [
      { seq: 1, requestId: 'open-begin', type: 'transaction_start', txnId: 'open-tx', sessionId: 'session-open' },
      { seq: 2, requestId: 'open-write', type: 'query', txnId: 'open-tx', sessionId: 'session-open', sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = ?', params: [9], durationMs: 4 },
    ],
  });

  assert.equal(validateReplayPlan(plan).valid, true);
  const transaction = plan.transactions.find((item) => item.txnId === 'open-tx');
  assert.deepEqual(transaction.requestIds, [
    'open-begin',
    'open-write',
    '__synthetic-boundary__:open-tx:rollback',
  ]);
  assert.equal(transaction.outcome, 'rolled-back');
  assert.equal(transaction.boundarySynthesized, true);

  const rollback = plan.requests.find((request) => request.id === '__synthetic-boundary__:open-tx:rollback');
  assert.equal(rollback.kind, 'tx-rollback');
  assert.equal(rollback.sql, 'ROLLBACK');
  assert.equal(rollback.connectionId, plan.requests.find((request) => request.id === 'open-write').connectionId);

  const simulation = simulateReplay(plan, { seed: 31, lockTimeoutMs: 10, maxRetries: 2 });
  assert.equal(simulation.terminated, true, simulation.stopReason);
  assert.equal(simulation.ok, true);
  assert.equal(simulation.metrics.failedTransactions, 0);
  assert.equal(simulation.metrics.rolledBackTransactions, 1);
  assert.equal(simulation.metrics.committedTransactions, 0);
});

test('retry attempts stop at maxRetries when a plan has no explicit BEGIN request', () => {
  const plan = {
    planVersion: 'test-no-boundaries',
    requests: [
      {
        id: 'holder-write',
        requestId: 'holder-write',
        order: 0,
        seq: 1,
        txnId: 'holder',
        kind: 'write',
        sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = ?',
        params: [99],
        durationMs: 100,
        pool: 'write',
        connectionId: 'write-conn-0',
        replay: { allowed: true },
        expectedOutcome: { status: 'ok' },
        markerCodes: [],
      },
      {
        id: 'waiter-lock',
        requestId: 'waiter-lock',
        order: 1,
        seq: 2,
        txnId: 'waiter',
        kind: 'locking-read',
        sql: 'SELECT id FROM accounts WHERE id = ? FOR UPDATE',
        params: [99],
        durationMs: 1,
        pool: 'write',
        connectionId: 'write-conn-1',
        replay: { allowed: true },
        expectedOutcome: { status: 'ok' },
        markerCodes: [],
      },
    ],
    transactions: [
      { txnId: 'holder', requestIds: ['holder-write'] },
      { txnId: 'waiter', requestIds: ['waiter-lock'] },
    ],
    connections: [
      {
        connectionId: 'write-conn-0',
        pool: 'write',
        requestOrder: ['holder-write'],
        executableOrder: ['holder-write'],
        txnIds: ['holder'],
      },
      {
        connectionId: 'write-conn-1',
        pool: 'write',
        requestOrder: ['waiter-lock'],
        executableOrder: ['waiter-lock'],
        txnIds: ['waiter'],
      },
    ],
    chaos: [],
  };

  const simulation = simulateReplay(plan, {
    seed: 7,
    lockTimeoutMs: 5,
    maxRetries: 2,
    retryBaseMs: 1,
    retryMaxMs: 2,
    maxTicks: 1000,
  });

  assert.equal(simulation.terminated, true, simulation.stopReason);
  assert.equal(simulation.metrics.lockTimeouts, 3);
  assert.equal(simulation.retryEvents.length, 2);
  assert.deepEqual(simulation.retryEvents.map((event) => event.attempt), [1, 2]);
  assert.deepEqual(simulation.retryEvents.map((event) => event.nextAttempt), [2, 3]);
  assert.equal(simulation.metrics.failedTransactions, 1);
  assert.ok(simulation.abortEvents.some((event) => event.category === 'terminal' && event.txnId === 'waiter'));
});

test('randomly shuffled boundary-less traces preserve invariants and recover all transactions', () => {
  const random = seededRandom(72016);
  for (let seed = 1; seed <= 30; seed += 1) {
    const caseRandom = seededRandom(seed * 991 + 72016);
    const events = [];
    let seq = 1;
    const transactionCount = 2 + Math.floor(caseRandom() * 5);

    for (let transactionIndex = 0; transactionIndex < transactionCount; transactionIndex += 1) {
      const txnId = `random-tx-${transactionIndex}`;
      const firstKey = 1 + Math.floor(caseRandom() * 4);
      const secondKey = 1 + Math.floor(caseRandom() * 4);
      events.push({
        seq: seq++,
        requestId: `${txnId}-update-1`,
        type: 'query',
        txnId,
        sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = ?',
        params: [firstKey],
        durationMs: 2 + Math.floor(caseRandom() * 12),
      });
      if (caseRandom() < 0.8) {
        events.push({
          seq: seq++,
          requestId: `${txnId}-lock`,
          type: 'query',
          txnId,
          sql: 'SELECT id FROM accounts WHERE id = ? FOR UPDATE',
          params: [secondKey],
          durationMs: 2 + Math.floor(caseRandom() * 12),
        });
      }
      events.push({
        seq: seq++,
        requestId: `${txnId}-update-2`,
        type: 'query',
        txnId,
        sql: 'UPDATE accounts SET balance = balance + 1 WHERE id = ?',
        params: [secondKey],
        durationMs: 2 + Math.floor(caseRandom() * 12),
      });
    }

    events.push({
      seq: seq++,
      requestId: 'random-holder',
      type: 'query',
      txnId: 'random-holder',
      sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = ?',
      params: [99],
      durationMs: 30 + Math.floor(caseRandom() * 30),
    });
    events.push({
      seq: seq++,
      requestId: 'random-waiter',
      type: 'query',
      txnId: 'random-waiter',
      sql: 'SELECT id FROM accounts WHERE id = ? FOR UPDATE',
      params: [99],
      durationMs: 1 + Math.floor(caseRandom() * 4),
    });

    const plan = planReplay({ events: shuffle(events, random) });
    const validation = validateReplayPlan(plan);
    assert.equal(validation.valid, true, `seed ${seed}: ${JSON.stringify(validation.violations.slice(0, 5))}`);

    const simulation = simulateReplay(plan, {
      seed: seed + 1000,
      lockTimeoutMs: 8 + Math.floor(caseRandom() * 20),
      maxRetries: 5,
      retryBaseMs: 1,
      retryMaxMs: 8,
      maxTicks: 5000,
    });

    assert.equal(simulation.terminated, true, `seed ${seed}: ${simulation.stopReason}`);
    assert.equal(simulation.ok, true, `seed ${seed}: ${JSON.stringify(simulation.metrics)}`);
    assert.equal(simulation.metrics.failedTransactions, 0, `seed ${seed}`);
    assert.equal(
      simulation.metrics.committedTransactions,
      transactionCount + 2,
      `seed ${seed}: committed ${simulation.metrics.committedTransactions} expected ${transactionCount + 2}`,
    );
  }
});

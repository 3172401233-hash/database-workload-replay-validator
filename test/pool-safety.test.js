import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  planReplay,
  validateReplayPlan,
  simulateReplay,
} from '../src/index.js';

test('a read-only-declared transaction containing writes is pinned to the write pool', () => {
  const events = [
    { seq: 1, requestId: 'ro-begin', type: 'transaction_start', txnId: 'tro', isolation: 'REPEATABLE READ', readonly: true },
    { seq: 2, requestId: 'ro-select', type: 'query', txnId: 'tro', sql: 'SELECT id FROM users WHERE id = ?', params: [1] },
    { seq: 3, requestId: 'ro-write', type: 'query', txnId: 'tro', sql: 'UPDATE users SET name = ? WHERE id = ?', params: ['x', 1] },
    { seq: 4, requestId: 'ro-lock', type: 'query', txnId: 'tro', sql: 'SELECT id FROM accounts WHERE id = ? FOR UPDATE', params: [7] },
    { seq: 5, requestId: 'ro-commit', type: 'transaction_end', txnId: 'tro', endKind: 'commit' },
  ];

  const plan = planReplay({ events });
  const validation = validateReplayPlan(plan);
  assert.equal(validation.valid, true, JSON.stringify(validation.violations, null, 2));

  const conflict = plan.markers.find((marker) => marker.code === 'READONLY_MODE_CONFLICT');
  assert.ok(conflict, 'contradictory readonly flag must be marked');
  assert.deepEqual(conflict.writeRequestIds.sort(), ['ro-lock', 'ro-write']);

  const transaction = plan.transactions.find((item) => item.txnId === 'tro');
  assert.equal(transaction.readonly, false);
  assert.equal(transaction.readonlyDeclared, true);
  assert.equal(transaction.routePool, 'write');

  const writeRequest = plan.requests.find((request) => request.id === 'ro-write');
  const lockingRequest = plan.requests.find((request) => request.id === 'ro-lock');
  assert.equal(writeRequest.pool, 'write');
  assert.equal(lockingRequest.pool, 'write');
  const connection = plan.connections.find((item) => item.connectionId === writeRequest.connectionId);
  assert.equal(connection.pool, 'write');
  assert.equal(lockingRequest.connectionId, writeRequest.connectionId, 'transaction stays pinned to one connection');

  const simulation = simulateReplay(plan, { seed: 11, lockTimeoutMs: 25 });
  assert.equal(simulation.ok, true);
  assert.equal(simulation.metrics.failedTransactions, 0);
  assert.equal(simulation.metrics.committedTransactions, 1);
});

test('validator rejects a write-classified request placed on a read-pool connection', () => {
  const plan = planReplay({
    events: [
      { seq: 1, requestId: 'read-one', type: 'query', sql: 'SELECT id FROM users WHERE id = ?', params: [1] },
      { seq: 2, requestId: 'write-one', type: 'query', sql: 'UPDATE users SET name = ? WHERE id = ?', params: ['y', 2] },
    ],
  });
  const readConnection = plan.connections.find((connection) => connection.pool === 'read');
  const writeRequest = plan.requests.find((request) => request.id === 'write-one');
  writeRequest.connectionId = readConnection.connectionId;
  writeRequest.pool = 'read';
  readConnection.requestOrder.push('write-one');
  readConnection.executableOrder.push('write-one');

  const validation = validateReplayPlan(plan);
  assert.equal(validation.valid, false);
  assert.ok(
    validation.violations.some((violation) => violation.code === 'WRITE_ON_READ_POOL'),
    `expected WRITE_ON_READ_POOL, got ${validation.violations.map((v) => v.code).join(', ')}`,
  );
});

test('a hand-built overlapping deadlock and lock-timeout trace recovers via whole-transaction retries', () => {
  const events = [
    { seq: 1, requestId: 'a-begin', type: 'transaction_start', txnId: 'ta' },
    { seq: 2, requestId: 'b-begin', type: 'transaction_start', txnId: 'tb' },
    { seq: 3, requestId: 'h-begin', type: 'transaction_start', txnId: 'th' },
    { seq: 4, requestId: 'w-begin', type: 'transaction_start', txnId: 'tw' },
    { seq: 5, requestId: 'a-1', type: 'query', txnId: 'ta', sql: 'UPDATE acct SET bal = bal - 1 WHERE id = ?', params: [1], durationMs: 10 },
    { seq: 6, requestId: 'b-1', type: 'query', txnId: 'tb', sql: 'SELECT bal FROM acct WHERE id = ? FOR UPDATE', params: [2], durationMs: 10 },
    { seq: 7, requestId: 'a-2', type: 'query', txnId: 'ta', sql: 'UPDATE acct SET bal = bal - 2 WHERE id = ?', params: [2], durationMs: 10 },
    { seq: 8, requestId: 'b-2', type: 'query', txnId: 'tb', sql: 'UPDATE acct SET bal = bal + 20 WHERE id = ?', params: [1], durationMs: 10 },
    { seq: 9, requestId: 'a-commit', type: 'transaction_end', txnId: 'ta', endKind: 'commit' },
    { seq: 10, requestId: 'b-commit', type: 'transaction_end', txnId: 'tb', endKind: 'commit' },
    { seq: 11, requestId: 'h-upd', type: 'query', txnId: 'th', sql: 'UPDATE acct SET bal = bal - 1 WHERE id = ?', params: [9], durationMs: 80 },
    { seq: 12, requestId: 'w-lock', type: 'query', txnId: 'tw', sql: 'SELECT id FROM acct WHERE id = ? FOR UPDATE', params: [9], durationMs: 2 },
    { seq: 13, requestId: 'h-commit', type: 'transaction_end', txnId: 'th', endKind: 'commit' },
    { seq: 14, requestId: 'w-commit', type: 'transaction_end', txnId: 'tw', endKind: 'commit' },
  ];
  const shuffled = [events[13], events[0], events[10], events[4], events[9], events[12], events[2], events[7], events[11], events[5], events[8], events[1], events[6], events[3]];

  const plan = planReplay({ events: shuffled });
  assert.equal(validateReplayPlan(plan).valid, true);

  const result = simulateReplay(plan, { seed: 123, lockTimeoutMs: 20, maxRetries: 4 });
  assert.equal(result.terminated, true, result.stopReason);
  assert.equal(result.ok, true);
  assert.equal(result.metrics.failedTransactions, 0);
  assert.equal(result.metrics.committedTransactions, 4);
  assert.ok(result.metrics.deadlocks >= 1);
  assert.ok(result.metrics.lockTimeouts >= 1);
  assert.ok(result.retryEvents.every((event) => event.attempt >= 1));
  const retriedTxns = new Set(result.retryEvents.map((event) => event.txnId));
  assert.ok(retriedTxns.has('ta'));
  assert.ok(retriedTxns.has('tw'));
});

test('read-only transactions and autocommit reads never share a connection with write traffic', () => {
  const events = [
    { seq: 1, requestId: 'ro-begin', type: 'transaction_start', txnId: 'ro1', isolation: 'REPEATABLE READ', readonly: true },
    { seq: 2, requestId: 'ro-q', type: 'query', txnId: 'ro1', sql: 'SELECT COUNT(*) FROM orders WHERE user_id = ?', params: [1] },
    { seq: 3, requestId: 'ro-commit', type: 'transaction_end', txnId: 'ro1', endKind: 'commit' },
    { seq: 4, requestId: 'wr-begin', type: 'transaction_start', txnId: 'wr1', readonly: false },
    { seq: 5, requestId: 'wr-q', type: 'query', txnId: 'wr1', sql: 'UPDATE orders SET status = ? WHERE id = ?', params: ['done', 9] },
    { seq: 6, requestId: 'wr-commit', type: 'transaction_end', txnId: 'wr1', endKind: 'commit' },
    { seq: 7, requestId: 'auto-read', type: 'query', sql: 'SELECT id FROM users WHERE id = ?', params: [3] },
  ];
  const plan = planReplay({ events });
  assert.equal(validateReplayPlan(plan).valid, true);

  const readConnections = plan.connections.filter((connection) => connection.pool === 'read');
  const writeConnections = plan.connections.filter((connection) => connection.pool === 'write');
  assert.ok(readConnections.length >= 1 && writeConnections.length >= 1);
  for (const connection of readConnections) {
    for (const id of connection.requestOrder) {
      const request = plan.requests.find((item) => item.id === id);
      assert.notEqual(request.kind, 'write');
      assert.notEqual(request.kind, 'ddl');
      assert.notEqual(request.kind, 'locking-read');
    }
  }
  const roRequest = plan.requests.find((request) => request.id === 'ro-q');
  const wrRequest = plan.requests.find((request) => request.id === 'wr-q');
  const autoRequest = plan.requests.find((request) => request.id === 'auto-read');
  assert.equal(roRequest.pool, 'read');
  assert.equal(autoRequest.pool, 'read');
  assert.equal(wrRequest.pool, 'write');
  assert.notEqual(roRequest.connectionId, wrRequest.connectionId);
});

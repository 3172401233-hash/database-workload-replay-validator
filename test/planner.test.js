import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planReplay } from '../src/index.js';

function plan(events, traceExtra = {}, options = {}) {
  return planReplay({ schemaVersion: '1.0', events, ...traceExtra }, options);
}

function byId(planObject) {
  return new Map(planObject.requests.map((request) => [request.id, request]));
}

function markerCodes(planObject) {
  return new Set(planObject.markers.map((marker) => marker.code));
}

test('reorders an out-of-order trace by seq and restores per-transaction order', () => {
  const events = [
    { seq: 1, requestId: 'b-begin', type: 'transaction_start', txnId: 'txn-b' },
    { seq: 2, requestId: 'a-begin', type: 'transaction_start', txnId: 'txn-a', isolation: 'READ COMMITTED' },
    { seq: 3, requestId: 'b-q1', type: 'query', txnId: 'txn-b', sql: 'SELECT id FROM users WHERE id = 2' },
    { seq: 4, requestId: 'a-q1', type: 'query', txnId: 'txn-a', sql: 'SELECT id FROM accounts WHERE id = 1 FOR UPDATE' },
    { seq: 5, requestId: 'a-q2', type: 'query', txnId: 'txn-a', sql: 'UPDATE accounts SET balance = balance - 1 WHERE id = 1' },
    { seq: 6, requestId: 'b-q2', type: 'query', txnId: 'txn-b', sql: 'INSERT INTO logs (msg) VALUES (?)', params: ['x'] },
    { seq: 7, requestId: 'a-commit', type: 'transaction_end', txnId: 'txn-a', endKind: 'commit' },
    { seq: 8, requestId: 'b-commit', type: 'transaction_end', txnId: 'txn-b', endKind: 'commit' },
  ];
  const shuffled = [events[6], events[0], events[5], events[2], events[7], events[1], events[4], events[3]];

  const result = plan(shuffled);
  const requests = byId(result);

  assert.equal(result.ordering.key, 'seq');
  assert.equal(result.ordering.reordered, true);
  assert.ok(markerCodes(result).has('TRACE_REORDERED'));
  assert.deepEqual(result.requests.map((request) => request.seq), [1, 2, 3, 4, 5, 6, 7, 8]);

  const txnA = result.transactions.find((transaction) => transaction.txnId === 'txn-a');
  const txnB = result.transactions.find((transaction) => transaction.txnId === 'txn-b');
  assert.deepEqual(txnA.requestIds, ['a-begin', 'a-q1', 'a-q2', 'a-commit']);
  assert.deepEqual(txnB.requestIds, ['b-begin', 'b-q1', 'b-q2', 'b-commit']);

  assert.equal(requests.get('a-q1').positionInTxn, 2);
  assert.equal(requests.get('a-q2').positionInTxn, 3);
  assert.equal(requests.get('b-q2').positionInTxn, 3);
  assert.equal(requests.get('a-begin').sqlSource, 'synthetic');
  assert.match(requests.get('a-begin').sql, /^START TRANSACTION/);
  assert.equal(requests.get('a-begin').isolation, 'READ COMMITTED');
});

test('allocates interleaved transactions to distinct connections and reuses sequential ones', () => {
  const events = [
    { seq: 1, requestId: 'a-begin', type: 'transaction_start', txnId: 'txn-a', readonly: false },
    { seq: 2, requestId: 'a-q', type: 'query', txnId: 'txn-a', sql: 'UPDATE accounts SET v = 1 WHERE id = 1' },
    { seq: 3, requestId: 'b-begin', type: 'transaction_start', txnId: 'txn-b', readonly: false },
    { seq: 4, requestId: 'b-q', type: 'query', txnId: 'txn-b', sql: 'SELECT id FROM users WHERE id = 2' },
    { seq: 5, requestId: 'a-commit', type: 'transaction_end', txnId: 'txn-a', endKind: 'commit' },
    { seq: 6, requestId: 'b-commit', type: 'transaction_end', txnId: 'txn-b', endKind: 'commit' },
    { seq: 7, requestId: 'c-begin', type: 'transaction_start', txnId: 'txn-c', readonly: false },
    { seq: 8, requestId: 'c-q', type: 'query', txnId: 'txn-c', sql: 'UPDATE accounts SET v = 2 WHERE id = 3' },
    { seq: 9, requestId: 'c-commit', type: 'transaction_end', txnId: 'txn-c', endKind: 'commit' },
  ];

  const result = plan(events);
  const requests = byId(result);
  const connectionById = new Map(result.connections.map((connection) => [connection.connectionId, connection]));

  const connOf = (id) => requests.get(id).connectionId;
  assert.equal(connOf('a-begin'), 'write-conn-0');
  assert.deepEqual(
    ['a-begin', 'a-q', 'a-commit'].map(connOf),
    ['write-conn-0', 'write-conn-0', 'write-conn-0'],
  );
  assert.equal(connOf('b-begin'), 'write-conn-1');
  assert.deepEqual(
    ['b-begin', 'b-q', 'b-commit'].map(connOf),
    ['write-conn-1', 'write-conn-1', 'write-conn-1'],
  );
  assert.equal(connOf('c-begin'), 'write-conn-0', 'sequential txn C reuses A connection');

  assert.deepEqual(result.summary.connections, { read: 0, write: 2, total: 2 });

  assert.deepEqual(connectionById.get('write-conn-0').requestOrder, [
    'a-begin', 'a-q', 'a-commit', 'c-begin', 'c-q', 'c-commit',
  ]);
  assert.deepEqual(connectionById.get('write-conn-1').requestOrder, [
    'b-begin', 'b-q', 'b-commit',
  ]);

  for (const connection of result.connections) {
    const orders = connection.requestOrder.map((id) => requests.get(id).order);
    assert.deepEqual(orders, [...orders].sort((x, y) => x - y), 'connection request order is monotonic');
    for (const id of connection.requestOrder) {
      assert.equal(requests.get(id).connectionId, connection.connectionId);
    }
  }

  const txnA = result.transactions.find((transaction) => transaction.txnId === 'txn-a');
  const txnB = result.transactions.find((transaction) => transaction.txnId === 'txn-b');
  assert.notEqual(connOf('a-q'), connOf('b-q'));
});

test('routes plain reads to the read pool and writes, locking reads and write txns to the write pool', () => {
  const events = [
    { seq: 1, requestId: 'r-select', type: 'query', sql: 'SELECT id, name FROM users WHERE id = ?', params: [1] },
    { seq: 2, requestId: 'r-for-update', type: 'query', sql: 'SELECT * FROM orders WHERE user_id = ? FOR UPDATE', params: [1] },
    { seq: 3, requestId: 'w-insert', type: 'query', sql: 'INSERT INTO logs (msg) VALUES (?)', params: ['hi'] },
    { seq: 4, requestId: 'rt-begin', type: 'transaction_start', txnId: 'txn-read', isolation: 'REPEATABLE READ', readonly: true },
    { seq: 5, requestId: 'rt-q1', type: 'query', txnId: 'txn-read', sql: 'SELECT COUNT(*) FROM orders' },
    { seq: 6, requestId: 'rt-q2', type: 'query', txnId: 'txn-read', sql: 'SELECT id FROM users WHERE active = 1' },
    { seq: 7, requestId: 'rt-commit', type: 'transaction_end', txnId: 'txn-read', endKind: 'commit' },
    { seq: 8, requestId: 'it-begin', type: 'transaction_start', txnId: 'txn-inferred-read' },
    { seq: 9, requestId: 'it-q', type: 'query', txnId: 'txn-inferred-read', sql: 'SELECT 1' },
    { seq: 10, requestId: 'it-commit', type: 'transaction_end', txnId: 'txn-inferred-read', endKind: 'commit' },
    { seq: 11, requestId: 'wt-begin', type: 'transaction_start', txnId: 'txn-write', isolation: 'READ COMMITTED', readonly: false },
    { seq: 12, requestId: 'wt-q', type: 'query', txnId: 'txn-write', sql: 'UPDATE users SET name = ? WHERE id = ?', params: ['x', 1] },
    { seq: 13, requestId: 'wt-commit', type: 'transaction_end', txnId: 'txn-write', endKind: 'commit' },
  ];

  const result = plan(events);
  const requests = byId(result);
  const poolOfConnection = new Map(result.connections.map((connection) => [connection.connectionId, connection.pool]));

  assert.equal(requests.get('r-select').pool, 'read');
  assert.equal(requests.get('r-select').connectionId, 'read-conn-0');
  assert.equal(requests.get('r-for-update').pool, 'write');
  assert.equal(requests.get('r-for-update').markerCodes.includes('LOCKING_READ'), true);
  assert.ok(markerCodes(result).has('LOCKING_READ'));
  assert.equal(requests.get('w-insert').pool, 'write');

  for (const id of ['rt-begin', 'rt-q1', 'rt-q2', 'rt-commit']) {
    assert.equal(requests.get(id).pool, 'read', `${id} stays on read pool`);
    assert.equal(requests.get(id).connectionId, 'read-conn-0');
  }
  const readTxn = result.transactions.find((transaction) => transaction.txnId === 'txn-read');
  assert.equal(readTxn.readonly, true);
  assert.equal(readTxn.routePool, 'read');
  assert.equal(readTxn.outcome, 'committed');

  for (const id of ['it-begin', 'it-q', 'it-commit']) {
    assert.equal(requests.get(id).pool, 'read', `${id} inferred read-only`);
  }
  const inferredReadTxn = result.transactions.find((transaction) => transaction.txnId === 'txn-inferred-read');
  assert.equal(inferredReadTxn.readonly, true);

  for (const id of ['wt-begin', 'wt-q', 'wt-commit']) {
    assert.equal(requests.get(id).pool, 'write');
    assert.equal(requests.get(id).connectionId, 'write-conn-0');
  }
  const writeTxn = result.transactions.find((transaction) => transaction.txnId === 'txn-write');
  assert.equal(writeTxn.readonly, false);
  assert.equal(writeTxn.routePool, 'write');

  for (const request of result.requests) {
    if (!request.connectionId) continue;
    assert.equal(
      poolOfConnection.get(request.connectionId),
      request.pool,
      `${request.id} pool matches its connection`,
    );
  }
  for (const connection of result.connections) {
    assert.match(connection.connectionId, new RegExp(`^${connection.pool}-conn-\\d+$`));
  }

  assert.deepEqual(result.summary.connections, { read: 1, write: 1, total: 2 });
  assert.equal(result.databaseConnected, false);
});

test('marks sampling bias, in-transaction gaps, missing SQL and unresolved fingerprints', () => {
  const events = [
    { seq: 1, requestId: 'standalone-read', type: 'query', sql: 'SELECT 1' },
    { seq: 2, requestId: 'gap-begin', type: 'transaction_start', txnId: 'txn-gap' },
    { seq: 3, requestId: 'gap-q1', type: 'query', txnId: 'txn-gap', txnSeq: 1, sql: 'UPDATE accounts SET x = 1 WHERE id = 1' },
    { seq: 5, requestId: 'gap-q2', type: 'query', txnId: 'txn-gap', txnSeq: 3, sql: 'UPDATE accounts SET x = 2 WHERE id = 1' },
    { seq: 6, requestId: 'gap-commit', type: 'transaction_end', txnId: 'txn-gap', endKind: 'commit' },
    { seq: 7, requestId: 'missing-sql', type: 'query' },
    { seq: 8, requestId: 'unresolved-fp', type: 'query', fingerprint: 'fp_unknown_hash' },
    { seq: 9, requestId: 'resolved-fp', type: 'query', fingerprint: 'fp_known', params: [42] },
  ];

  const result = plan(
    events,
    { sampling: { rate: 0.25, method: 'random-query' } },
    { fingerprintRegistry: { fp_known: 'SELECT * FROM t WHERE id = ?' } },
  );
  const requests = byId(result);
  const codes = markerCodes(result);

  assert.ok(codes.has('SAMPLING_BIAS'));
  const samplingMarker = result.markers.find((marker) => marker.code === 'SAMPLING_BIAS');
  assert.equal(samplingMarker.rate, 0.25);
  assert.equal(samplingMarker.estimatedMultiplier, 4);
  assert.equal(result.transactions.find((t) => t.txnId === 'txn-gap').sampled, true);

  assert.ok(codes.has('TXN_EVENT_GAP'));
  const gapMarker = result.markers.find((marker) => marker.code === 'TXN_EVENT_GAP');
  assert.deepEqual(gapMarker.missingPositions, [2]);
  assert.deepEqual(result.transactions.find((t) => t.txnId === 'txn-gap').gapPositions, [2]);

  assert.ok(codes.has('MISSING_SQL'));
  assert.equal(requests.get('missing-sql').replay.allowed, false);
  assert.equal(requests.get('missing-sql').replay.action, 'skip');
  assert.deepEqual(requests.get('missing-sql').replay.reasons, ['MISSING_SQL']);
  assert.equal(requests.get('missing-sql').connectionId, null);

  assert.ok(codes.has('FINGERPRINT_NOT_RESOLVED'));
  assert.equal(requests.get('unresolved-fp').replay.allowed, false);
  assert.equal(requests.get('unresolved-fp').connectionId, null);

  assert.equal(requests.get('resolved-fp').replay.allowed, true);
  assert.equal(requests.get('resolved-fp').sql, 'SELECT * FROM t WHERE id = ?');
  assert.equal(requests.get('resolved-fp').sqlSource, 'registry');

  assert.equal(result.summary.skippedRequests, 2);
  assert.equal(result.blockers.length, 2);
});

test('detects parameter distribution shift and hot-key skew against a baseline', () => {
  const baseline = {
    fp_user_by_id: [
      { params: [1], share: 0.5 },
      { params: [2], share: 0.5 },
    ],
  };
  const events = Array.from({ length: 10 }, (_, index) => ({
    seq: index + 1,
    requestId: `param-${index}`,
    type: 'query',
    fingerprint: 'fp_user_by_id',
    sql: 'SELECT * FROM users WHERE id = ?',
    params: [index < 9 ? 1 : 2],
  }));

  const result = plan(events, { parameterBaseline: baseline });
  const codes = markerCodes(result);
  assert.ok(codes.has('PARAMETER_DISTRIBUTION_SHIFT'));
  assert.ok(codes.has('PARAMETER_HOT_SKEW'));

  const shift = result.markers.find((marker) => marker.code === 'PARAMETER_DISTRIBUTION_SHIFT');
  assert.ok(shift.totalVariation >= 0.39 && shift.totalVariation <= 0.41);
  const skew = result.markers.find((marker) => marker.code === 'PARAMETER_HOT_SKEW');
  assert.equal(skew.topShare, 0.9);
  assert.equal(skew.calls, 10);
  assert.equal(result.parameterProfiles.fp_user_by_id.distinctParamSets, 2);
});

test('correlates failure events and marks transaction-aborting failures', () => {
  const events = [
    { seq: 1, requestId: 'f-begin', type: 'transaction_start', txnId: 'txn-fail', isolation: 'READ COMMITTED' },
    { seq: 2, requestId: 'f-q1', type: 'query', txnId: 'txn-fail', sql: 'UPDATE accounts SET v = v - 1 WHERE id = 1', status: 'error', error: { code: 1213, sqlState: '40001', message: 'Deadlock found' } },
    { seq: 3, requestId: 'f-q2', type: 'query', txnId: 'txn-fail', sql: 'UPDATE accounts SET v = v + 1 WHERE id = 2' },
    { seq: 4, requestId: 'f-rollback', type: 'transaction_end', txnId: 'txn-fail', endKind: 'rollback' },
    { seq: 5, requestId: 'failure-record', type: 'failure', refRequestId: 'f-q1', txnId: 'txn-fail', error: { code: 1213, sqlState: '40001' } },
    { seq: 6, requestId: 'orphan-failure', type: 'failure', error: { code: 'EHOSTUNREACH', message: 'no route' } },
  ];

  const result = plan(events);
  const requests = byId(result);
  const codes = markerCodes(result);

  assert.equal(requests.get('f-q1').expectedOutcome.status, 'error');
  assert.equal(requests.get('f-q1').expectedOutcome.code, '1213');
  assert.equal(requests.get('f-q2').postAbort, true);
  assert.equal(requests.get('f-rollback').postAbort, true);

  const abortMarker = result.markers.find((marker) => marker.code === 'TXN_ABORTING_FAILURE' && marker.refId === 'txn-fail');
  assert.ok(abortMarker);
  assert.deepEqual(abortMarker.subsequentRequestIds, ['f-q2', 'f-rollback']);
  assert.ok(codes.has('ORPHAN_FAILURE'));

  const connection = result.connections.find((candidate) => candidate.connectionId === 'write-conn-0');
  assert.equal(connection.expectedFaults.length, 1);
  assert.equal(connection.expectedFaults[0].requestId, 'f-q1');
  assert.equal(connection.expectedFaults[0].code, '1213');
  assert.equal(result.failureEvents.length, 2);
  assert.equal(result.summary.failedRequests, 1);
});

test('normalizes isolation aliases and flags unknown isolation levels', () => {
  const events = [
    { seq: 1, requestId: 't1-begin', type: 'transaction_start', txnId: 'txn-rc', isolation: 'rc' },
    { seq: 2, requestId: 't1-q', type: 'query', txnId: 'txn-rc', sql: 'SELECT 1' },
    { seq: 3, requestId: 't1-commit', type: 'transaction_end', txnId: 'txn-rc', endKind: 'commit' },
    { seq: 4, requestId: 't2-begin', type: 'transaction_start', txnId: 'txn-snapshot', isolation: 'SNAPSHOT' },
    { seq: 5, requestId: 't2-q', type: 'query', txnId: 'txn-snapshot', sql: 'UPDATE x SET y = 1' },
    { seq: 6, requestId: 't2-commit', type: 'transaction_end', txnId: 'txn-snapshot', endKind: 'commit' },
  ];

  const result = plan(events);
  const rcTxn = result.transactions.find((t) => t.txnId === 'txn-rc');
  const snapshotTxn = result.transactions.find((t) => t.txnId === 'txn-snapshot');
  assert.equal(rcTxn.isolation, 'READ COMMITTED');
  assert.equal(rcTxn.isolationKnown, true);
  assert.equal(snapshotTxn.isolationRaw, 'SNAPSHOT');
  assert.equal(snapshotTxn.isolationKnown, false);
  assert.ok(markerCodes(result).has('UNKNOWN_ISOLATION_LEVEL'));
});

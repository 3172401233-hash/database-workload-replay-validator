import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  planReplay,
  simulateReplay,
  runAcceptance,
  buildAcceptanceTrace,
  validateReplayPlan,
  extractLockKeys,
} from '../src/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('acceptance report passes transaction, recovery, performance and budget gates', () => {
  const report = runAcceptance({ replicas: 4 });

  assert.equal(report.ok, true, report.checks.filter((check) => !check.pass).map((check) => check.detail).join('\n'));
  assert.equal(report.scenario.shuffledInput, true);
  assert.equal(report.scenario.transactions, 28);

  const metrics = report.comparison.transactionAwareReplay.metrics;
  assert.equal(metrics.failedTransactions, 0);
  assert.equal(metrics.committedTransactions, 28);
  assert.ok(metrics.deadlocks >= 4);
  assert.ok(metrics.lockTimeouts >= 4);
  assert.ok(metrics.connectionFailures >= 4);
  assert.ok(metrics.retries >= 12);

  assert.equal(report.comparison.deadlocks.delta, 0);
  assert.ok(report.comparison.deadlocks.delta <= report.comparison.deadlocks.allowance);
  assert.ok(report.comparison.throughput.dropRatio <= 0.1);
  assert.ok(report.resourceUsage.allocatedConnections <= report.thresholds.maxConnections);
  assert.ok(report.resourceUsage.rssMb <= report.thresholds.maxRssMb);
  assert.ok(report.legacyValidation.violationCount > 0);
  assert.ok(report.legacyValidation.codes.includes('TXN_CONNECTION_SPLIT'));
});

test('single-replica simulation deterministically recovers from all required fault classes', () => {
  const trace = buildAcceptanceTrace({ replicas: 1, seed: 20261209 });
  const plan = planReplay(trace);
  const options = { seed: 20261209, chaos: plan.chaos, lockTimeoutMs: 25 };

  const first = simulateReplay(plan, options);
  const second = simulateReplay(plan, options);

  assert.equal(first.terminated, true);
  assert.equal(first.ok, true);
  assert.equal(first.metrics.failedTransactions, 0);
  assert.equal(first.metrics.committedTransactions, 7);
  assert.equal(first.metrics.deadlocks, 1);
  assert.equal(first.metrics.lockTimeouts, 2);
  assert.equal(first.metrics.connectionFailures, 1);
  assert.equal(first.metrics.retries, 4);
  assert.deepEqual(second.metrics, first.metrics);
  assert.ok(first.retryEvents.every((event) => event.attempt >= 1 && event.delayMs >= 0));
});

test('simulator reproduces a recorded MySQL deadlock and retries the whole transaction', async () => {
  const trace = JSON.parse(await readFile(path.join(root, 'examples', 'workload-trace.json'), 'utf8'));
  const plan = planReplay(trace);
  const validation = validateReplayPlan(plan);

  assert.equal(validation.valid, true, JSON.stringify(validation.violations, null, 2));

  const result = simulateReplay(plan, { seed: 7, lockTimeoutMs: 50, maxRetries: 3 });
  assert.equal(result.terminated, true);
  assert.equal(result.metrics.failedTransactions, 0);
  assert.ok(result.metrics.deadlocks >= 1);
  assert.equal(result.metrics.committedTransactions, 2);
  assert.equal(result.metrics.rolledBackTransactions, 1);
  assert.ok(result.abortEvents.some((event) => event.code === '1213'));
  assert.ok(result.retryEvents.some((event) => event.code === '1213'));
});

test('lock key extraction maps placeholders after SET clauses to the WHERE key', () => {
  const update = extractLockKeys({
    kind: 'write',
    sql: 'UPDATE accounts SET balance = balance + ? WHERE id = ?',
    params: [20, 9100],
  });
  assert.deepEqual(update, [{ key: 'accounts:id=9100', mode: 'X' }]);

  const lockingRead = extractLockKeys({
    kind: 'locking-read',
    sql: 'SELECT id FROM accounts WHERE id = ? FOR UPDATE',
    params: [42],
  });
  assert.deepEqual(lockingRead, [{ key: 'accounts:id=42', mode: 'X' }]);

  const plainRead = extractLockKeys({
    kind: 'read',
    sql: 'SELECT id FROM accounts WHERE id = ?',
    params: [42],
  });
  assert.deepEqual(plainRead, []);
});

test('runAcceptance aligns replica gates with a supplied trace metadata', () => {
  const trace = buildAcceptanceTrace({ replicas: 2, seed: 20261209 });
  const report = runAcceptance({ trace });
  assert.equal(report.ok, true, report.checks.filter((check) => !check.pass).map((check) => check.detail).join('\n'));
  assert.equal(report.scenario.replicas, 2);
  assert.equal(report.scenario.events, 54);
  assert.equal(report.comparison.deadlocks.baseline, 2);
  assert.equal(report.comparison.transactionAwareReplay.metrics.retries, 8);
});

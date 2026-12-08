import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(root, 'src', 'cli.js');
const examplePath = path.join(root, 'examples', 'workload-trace.json');
const node = process.execPath;

test('cli renders a plan for the example trace without touching a database', async () => {
  const { stdout } = await execFileAsync(node, [cliPath, examplePath], { cwd: root });
  const plan = JSON.parse(stdout);

  assert.equal(plan.planVersion, '1.0');
  assert.equal(plan.databaseConnected, false);
  assert.equal(plan.summary.events, 18);
  assert.equal(plan.summary.skippedRequests, 2);
  assert.deepEqual(plan.summary.connections, { read: 1, write: 2, total: 3 });
  assert.ok(plan.markers.some((marker) => marker.code === 'SAMPLING_BIAS'));
  assert.ok(plan.markers.some((marker) => marker.code === 'MISSING_SQL'));
  assert.ok(plan.markers.some((marker) => marker.code === 'FINGERPRINT_NOT_RESOLVED'));
  assert.ok(plan.markers.some((marker) => marker.code === 'TXN_ABORTING_FAILURE'));
  assert.ok(plan.connections.every((connection) => Array.isArray(connection.requestOrder)));
});

test('cli --strict exits non-zero when requests are blocked', async () => {
  await assert.rejects(
    execFileAsync(node, [cliPath, examplePath, '--strict'], { cwd: root }),
    (error) => error.code === 1 && /blocked/.test(error.stderr ?? ''),
  );
});

test('cli --help prints usage and the no-database guarantee', async () => {
  const { stdout } = await execFileAsync(node, [cliPath, '--help'], { cwd: root });
  assert.match(stdout, /replay-plan/);
  assert.match(stdout, /never opens a socket or connects to a database/);
});

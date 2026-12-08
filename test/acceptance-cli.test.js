import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;

test('cli acceptance command returns a passing JSON report', async () => {
  const { stdout } = await execFileAsync(
    node,
    [path.join(root, 'src', 'cli.js'), 'acceptance', '--replicas', '2', '--json'],
    { cwd: root, timeout: 30000 },
  );
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true);
  assert.equal(report.scenario.replicas, 2);
  assert.equal(report.checks.length >= 12, true);
});

test('acceptance npm script prints the human gate summary and exits zero', async () => {
  const { stdout } = await execFileAsync(
    node,
    [path.join(root, 'scripts', 'acceptance.mjs'), '--replicas', '1'],
    { cwd: root, timeout: 30000 },
  );
  assert.match(stdout, /Database workload replay acceptance: PASS/);
  assert.match(stdout, /PASS\s+transaction-semantics/);
  assert.match(stdout, /PASS\s+throughput-drop-within-10-percent/);
});

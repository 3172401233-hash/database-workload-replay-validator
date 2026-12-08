import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const srcDir = path.join(import.meta.dirname, '..', 'src');

function listJsFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory)) {
    const fullPath = path.join(directory, entry);
    if (statSync(fullPath).isDirectory()) files.push(...listJsFiles(fullPath));
    else if (entry.endsWith('.js')) files.push(fullPath);
  }
  return files;
}

const forbiddenPatterns = [
  /from ['"]mysql2?['"]/,
  /require\(['"]mysql2?['"]\)/,
  /from ['"]pg['"]/,
  /require\(['"]pg['"]\)/,
  /from ['"]mongodb['"]/,
  /from ['"]redis['"]/,
  /node:net/,
  /node:tls/,
  /\bconnect\s*\(/,
  /createConnection/,
  /createPool/,
];

test('source tree contains no database drivers or socket connection APIs', () => {
  const files = listJsFiles(srcDir);
  assert.ok(files.length >= 5, 'expected the planner source files to exist');
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    for (const pattern of forbiddenPatterns) {
      assert.doesNotMatch(source, pattern, `${path.relative(srcDir, file)} matches forbidden pattern ${pattern}`);
    }
  }
});

test('package.json declares node:test script and no runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node --test');
  assert.equal(pkg.type, 'module');
  assert.equal('dependencies' in pkg, false);
  assert.equal('devDependencies' in pkg, false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const readme = readFileSync(path.join(import.meta.dirname, '..', 'README.md'), 'utf8');

test('README documents the no-database guarantee and the test command', () => {
  assert.match(readme, /node --test/);
  assert.match(readme, /不连接(?:任何)?数据库|不会连接(?:任何)?数据库|never connects? to a database/i);
  assert.match(readme, /乱序/);
  assert.match(readme, /事务穿插|交织/);
  assert.match(readme, /只读路由|只读查询/);
});

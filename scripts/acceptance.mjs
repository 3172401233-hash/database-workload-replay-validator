#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { runAcceptance, formatAcceptanceReport } from '../src/acceptance.js';

function parseOption(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index === -1) return fallback;
  return process.argv[index + 1] ?? fallback;
}

const replicas = Number(parseOption('--replicas', '4'));
const seed = Number(parseOption('--seed', '20261209'));
const outPath = parseOption('--out', null);
const jsonOutput = process.argv.includes('--json');

const report = runAcceptance({ replicas, seed });

if (outPath) {
  await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
}

if (jsonOutput || outPath) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  process.stdout.write(`${formatAcceptanceReport(report)}\n`);
}

if (!report.ok) {
  process.stderr.write('acceptance: one or more gates failed; see checks in the JSON report\n');
  process.exitCode = 1;
}

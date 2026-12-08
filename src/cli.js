#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { planReplay } from './index.js';
import { runAcceptance, formatAcceptanceReport } from './acceptance.js';

function parseArgs(argv) {
  const positional = [];
  const flags = {
    strict: false,
    help: false,
    json: false,
    out: null,
    registry: null,
    baseline: null,
    replicas: null,
    seed: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      flags.help = true;
    } else if (arg === '--strict') {
      flags.strict = true;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--replicas') {
      flags.replicas = argv[++index] ?? null;
    } else if (arg === '--seed') {
      flags.seed = argv[++index] ?? null;
    } else if (arg === '--out') {
      flags.out = argv[++index] ?? null;
    } else if (arg === '--registry') {
      flags.registry = argv[++index] ?? null;
    } else if (arg === '--baseline') {
      flags.baseline = argv[++index] ?? null;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp() {
  process.stdout.write(`replay-plan — offline workload trace replay planner (no database connection)

Usage:
  node src/cli.js <trace.json> [options]
  node src/cli.js acceptance [--replicas N] [--seed N] [--json] [--out file]

Options:
  --registry <file>   JSON mapping fingerprint -> SQL string or { "sql": "..." }
  --baseline <file>    JSON parameter distribution baseline keyed by fingerprint
  --out <file>         Write plan JSON to file (default: stdout)
  --strict             Exit with code 1 when any request is blocked/skipped
  acceptance           Run deterministic transaction/lock/retry acceptance gates
  -h, --help           Show this help

The planner only reads the trace and writes a connection allocation plan;
it never opens a socket or connects to a database.
`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (positional[0] === 'acceptance') {
    const args = process.argv.slice(2);
    const optionValue = (name, fallback) => {
      const index = args.indexOf(name);
      return index === -1 ? fallback : Number(args[index + 1] ?? fallback);
    };
    const report = runAcceptance({
      replicas: Number(flags.replicas ?? optionValue('--replicas', 4)),
      seed: Number(flags.seed ?? optionValue('--seed', 20261209)),
    });
    const outIndex = args.indexOf('--out');
    if (outIndex !== -1 && args[outIndex + 1]) {
      await writeFile(args[outIndex + 1], `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } else if (flags.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatAcceptanceReport(report)}\n`);
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (flags.help || positional.length === 0) {
    printHelp();
    if (!flags.help && positional.length === 0) process.exitCode = 1;
    return;
  }

  const tracePath = positional[0];
  const trace = JSON.parse(await readFile(tracePath, 'utf8'));
  const fingerprintRegistry = flags.registry
    ? JSON.parse(await readFile(flags.registry, 'utf8'))
    : null;
  const parameterBaseline = flags.baseline
    ? JSON.parse(await readFile(flags.baseline, 'utf8'))
    : null;

  const plan = planReplay(trace, { fingerprintRegistry, parameterBaseline });
  const output = `${JSON.stringify(plan, null, 2)}\n`;

  if (flags.out) {
    await writeFile(flags.out, output, 'utf8');
  } else {
    process.stdout.write(output);
  }

  if (flags.strict && plan.summary.skippedRequests > 0) {
    process.stderr.write(`replay-plan: ${plan.summary.skippedRequests} request(s) blocked; see plan.blockers\n`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  process.stderr.write(`replay-plan: ${error?.stack ?? error}\n`);
  process.exitCode = 1;
});

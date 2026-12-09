import { planReplay } from './planner.js';
import { validateReplayPlan } from './plan-validator.js';
import { simulateReplay } from './replay-simulator.js';
import {
  buildAcceptanceTrace,
  buildLegacySharedPlan,
  buildSessionReferencePlan,
} from './acceptance-fixture.js';

export const ACCEPTANCE_DEFAULTS = Object.freeze({
  replicas: 4,
  seed: 20261209,
  maxDeadlockIncreaseRatio: 0.1,
  minDeadlockAllowance: 1,
  maxThroughputDropRatio: 0.1,
  maxConnections: 32,
  maxRssMb: 256,
  legacyConnections: 3,
  simulation: Object.freeze({
    tickMs: 1,
    maxTicks: 100000,
    lockTimeoutMs: 25,
    maxRetries: 3,
    retryBaseMs: 4,
    retryMaxMs: 64,
    maxStatementMs: 250,
  }),
});

function summarizeSimulation(result) {
  return {
    terminated: result.terminated,
    stopReason: result.stopReason,
    metrics: result.metrics,
    connections: result.connections,
    abortCount: result.abortEvents.length,
    retryCount: result.retryEvents.length,
  };
}

function throughputTps(metrics) {
  return metrics.now > 0 ? metrics.committedTransactions / (metrics.now / 1000) : 0;
}

export function runAcceptance(options = {}) {
  const config = {
    ...ACCEPTANCE_DEFAULTS,
    ...options,
    simulation: { ...ACCEPTANCE_DEFAULTS.simulation, ...(options.simulation ?? {}) },
  };

  const trace = options.trace
    ?? buildAcceptanceTrace({ replicas: config.replicas, seed: config.seed });
  if (options.trace && options.replicas === undefined
    && Number.isInteger(trace.replicas) && trace.replicas > 0) {
    config.replicas = trace.replicas;
  }
  const plan = planReplay(trace);
  const validation = validateReplayPlan(plan);

  if (!validation.valid) {
    throw new Error(`Transaction-aware plan failed semantic validation: ${validation.violations
      .map((violation) => `${violation.code}:${violation.refId}`)
      .join(', ')}`);
  }

  const simulationConfig = {
    ...config.simulation,
    seed: config.seed,
    chaos: plan.chaos.length > 0 ? plan.chaos : (trace.chaos ?? []),
  };

  const replay = simulateReplay(plan, simulationConfig);
  const referencePlan = buildSessionReferencePlan(trace, plan);
  const reference = simulateReplay(referencePlan, simulationConfig);

  const legacyPlan = buildLegacySharedPlan(trace, plan, config.legacyConnections);
  const legacyValidation = validateReplayPlan(legacyPlan);

  const replayMetrics = replay.metrics;
  const referenceMetrics = reference.metrics;
  const replayTps = throughputTps(replayMetrics);
  const referenceTps = throughputTps(referenceMetrics);
  const throughputDropRatio = referenceTps > 0
    ? Math.max(0, 1 - replayTps / referenceTps)
    : 0;
  const deadlockDelta = Math.max(0, replayMetrics.deadlocks - referenceMetrics.deadlocks);
  const deadlockAllowance = Math.max(
    config.minDeadlockAllowance,
    Math.ceil(referenceMetrics.deadlocks * config.maxDeadlockIncreaseRatio),
  );
  const budget = trace.resourceBudget ?? {
    maxConnections: config.maxConnections,
    maxRssMb: config.maxRssMb,
  };
  const rssMb = Number((process.memoryUsage().rss / 1024 / 1024).toFixed(2));
  const successRate = plan.summary.transactions > 0
    ? replayMetrics.committedTransactions / plan.summary.transactions
    : 0;

  const checks = [
    {
      id: 'transaction-semantics',
      pass: validation.valid,
      detail: `${validation.violationCount} invariant violations`,
    },
    {
      id: 'simulation-terminated',
      pass: replay.terminated && replay.ok,
      detail: replay.stopReason ?? 'all connections reached terminal state',
    },
    {
      id: 'all-transactions-committed',
      pass: replayMetrics.failedTransactions === 0
        && replayMetrics.committedTransactions === plan.summary.transactions,
      detail: `committed ${replayMetrics.committedTransactions}/${plan.summary.transactions}; terminal failures ${replayMetrics.failedTransactions}`,
    },
    {
      id: 'transaction-success-rate',
      pass: successRate >= (trace.acceptanceThresholds?.minSuccessRate ?? config.minSuccessRate ?? 1),
      detail: `success rate ${successRate.toFixed(4)}`,
    },
    {
      id: 'deadlock-retry-recovery',
      pass: replayMetrics.deadlocks >= config.replicas && replayMetrics.retries >= config.replicas,
      detail: `deadlocks ${replayMetrics.deadlocks}; retries ${replayMetrics.retries}`,
    },
    {
      id: 'lock-timeout-handled',
      pass: replayMetrics.lockTimeouts >= config.replicas,
      detail: `lock timeouts ${replayMetrics.lockTimeouts}; retried as whole transactions`,
    },
    {
      id: 'connection-fault-retry',
      pass: replayMetrics.connectionFailures >= config.replicas,
      detail: `connection faults ${replayMetrics.connectionFailures}; reconnects ${replay.connections.reduce((sum, item) => sum + item.reconnects, 0)}`,
    },
    {
      id: 'deadlock-increase-within-baseline',
      pass: deadlockDelta <= deadlockAllowance,
      detail: `baseline ${referenceMetrics.deadlocks}, replay ${replayMetrics.deadlocks}, delta ${deadlockDelta}, allowance ${deadlockAllowance}`,
    },
    {
      id: 'throughput-drop-within-10-percent',
      pass: throughputDropRatio <= config.maxThroughputDropRatio,
      detail: `reference ${referenceTps.toFixed(2)} txn/s, replay ${replayTps.toFixed(2)} txn/s, drop ${(throughputDropRatio * 100).toFixed(2)}%`,
    },
    {
      id: 'connection-budget',
      pass: plan.summary.connections.total <= budget.maxConnections,
      detail: `connections ${plan.summary.connections.total}/${budget.maxConnections}; peak active ${replayMetrics.peakActiveConnections}`,
    },
    {
      id: 'memory-budget',
      pass: rssMb <= budget.maxRssMb,
      detail: `process RSS ${rssMb} MB/${budget.maxRssMb} MB`,
    },
    {
      id: 'legacy-mixed-topology-rejected',
      pass: !legacyValidation.valid && legacyValidation.violationCount > 0,
      detail: `${legacyValidation.violationCount} semantic violations in shared/split topology`,
    },
  ];

  return {
    reportVersion: '1.0',
    ok: checks.every((check) => check.pass),
    scenario: {
      replicas: config.replicas,
      seed: config.seed,
      events: trace.events.length,
      transactions: plan.summary.transactions,
      requests: plan.summary.requests,
      shuffledInput: plan.ordering.reordered,
    },
    thresholds: {
      maxDeadlockIncreaseRatio: config.maxDeadlockIncreaseRatio,
      minDeadlockAllowance: config.minDeadlockAllowance,
      maxThroughputDropRatio: config.maxThroughputDropRatio,
      maxConnections: budget.maxConnections,
      maxRssMb: budget.maxRssMb,
    },
    comparison: {
      reference: summarizeSimulation(reference),
      transactionAwareReplay: summarizeSimulation(replay),
      throughput: {
        referenceTps: Number(referenceTps.toFixed(4)),
        replayTps: Number(replayTps.toFixed(4)),
        dropRatio: Number(throughputDropRatio.toFixed(6)),
      },
      deadlocks: {
        baseline: referenceMetrics.deadlocks,
        replayed: replayMetrics.deadlocks,
        delta: deadlockDelta,
        allowance: deadlockAllowance,
      },
    },
    resourceUsage: {
      allocatedConnections: replayMetrics.allocatedConnections,
      peakActiveConnections: replayMetrics.peakActiveConnections,
      peakLockOwners: replayMetrics.peakLockOwners,
      rssMb,
    },
    validation,
    legacyValidation: {
      valid: legacyValidation.valid,
      violationCount: legacyValidation.violationCount,
      codes: [...new Set(legacyValidation.violations.map((violation) => violation.code))],
      violations: legacyValidation.violations.slice(0, 30),
    },
    checks,
    planSummary: plan.summary,
  };
}

export function formatAcceptanceReport(report) {
  const lines = [
    `Database workload replay acceptance: ${report.ok ? 'PASS' : 'FAIL'}`,
    `Scenario: ${report.scenario.replicas} concurrent replica(s), ${report.scenario.events} events, ${report.scenario.transactions} transactions, shuffled=${report.scenario.shuffledInput}`,
    `Connections: ${report.resourceUsage.allocatedConnections} allocated, ${report.resourceUsage.peakActiveConnections} peak active; RSS ${report.resourceUsage.rssMb} MB`,
    `Deadlocks: baseline ${report.comparison.deadlocks.baseline}, replay ${report.comparison.deadlocks.replayed}, delta ${report.comparison.deadlocks.delta}/${report.comparison.deadlocks.allowance}`,
    `Throughput: baseline ${report.comparison.throughput.referenceTps} txn/s, replay ${report.comparison.throughput.replayTps} txn/s, drop ${(report.comparison.throughput.dropRatio * 100).toFixed(2)}%`,
    `Recovery: retries ${report.comparison.transactionAwareReplay.metrics.retries}, lock timeouts ${report.comparison.transactionAwareReplay.metrics.lockTimeouts}, connection faults ${report.comparison.transactionAwareReplay.metrics.connectionFailures}, terminal failures ${report.comparison.transactionAwareReplay.metrics.failedTransactions}`,
    `Legacy topology violations: ${report.legacyValidation.violationCount} (${report.legacyValidation.codes.join(', ')})`,
    '',
    ...report.checks.map((check) => `${check.pass ? 'PASS' : 'FAIL'}  ${check.id} — ${check.detail}`),
  ];
  return lines.join('\n');
}

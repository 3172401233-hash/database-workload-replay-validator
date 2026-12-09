function requestMapOf(plan) {
  return new Map((plan.requests ?? []).map((request) => [request.id, request]));
}

function isSortedAscending(values) {
  return values.every((value, index) => index === 0 || values[index - 1] <= value);
}

export function validateReplayPlan(plan) {
  const violations = [];
  const requestsById = requestMapOf(plan);
  const connectionsById = new Map((plan.connections ?? []).map((connection) => [connection.connectionId, connection]));

  for (const request of plan.requests ?? []) {
    if (request.replay?.allowed && !request.connectionId) {
      violations.push({
        code: 'REQUEST_UNASSIGNED',
        severity: 'error',
        refId: request.id,
        message: `Allowed request ${request.id} has no connection assignment.`,
      });
    }

    const connection = connectionsById.get(request.connectionId);
    if (request.connectionId && !connection) {
      violations.push({
        code: 'CONNECTION_MISSING',
        severity: 'error',
        refId: request.id,
        message: `Request ${request.id} references unknown connection ${request.connectionId}.`,
      });
    } else if (connection && request.pool && connection.pool !== 'mixed' && connection.pool !== request.pool) {
      violations.push({
        code: 'POOL_MISMATCH',
        severity: 'error',
        refId: request.id,
        message: `Request ${request.id} is in pool ${request.pool} but connection ${connection.connectionId} belongs to ${connection.pool}.`,
      });
    }

    const writeLikeKind = request.kind === 'write'
      || request.kind === 'ddl'
      || request.kind === 'locking-read';
    if (connection && connection.pool === 'read' && writeLikeKind) {
      violations.push({
        code: 'WRITE_ON_READ_POOL',
        severity: 'error',
        refId: request.id,
        message: `Write/locking statement ${request.id} (kind ${request.kind}) is assigned to read-pool connection ${connection.connectionId}; read and write traffic must stay isolated.`,
        details: { kind: request.kind, connectionId: connection.connectionId },
      });
    }
  }

  for (const transaction of plan.transactions ?? []) {
    const members = transaction.requestIds
      .map((id) => requestsById.get(id))
      .filter(Boolean);
    const connectionIds = new Set(members.map((request) => request.connectionId).filter(Boolean));

    if (connectionIds.size > 1) {
      violations.push({
        code: 'TXN_CONNECTION_SPLIT',
        severity: 'error',
        refId: transaction.txnId,
        message: `Transaction ${transaction.txnId} is split across connections: ${[...connectionIds].join(', ')}.`,
        details: { connectionIds: [...connectionIds] },
      });
    }

    const canonicalOrders = members.map((request) => request.order);
    if (!isSortedAscending(canonicalOrders)) {
      violations.push({
        code: 'TXN_ORDER_NOT_CANONICAL',
        severity: 'error',
        refId: transaction.txnId,
        message: `Transaction ${transaction.txnId} members are not in recovered capture order.`,
      });
    }

    for (const connectionId of connectionIds) {
      const connection = connectionsById.get(connectionId);
      if (!connection) continue;
      const queue = connection.executableOrder?.length ? connection.executableOrder : connection.requestOrder ?? [];
      const transactionQueue = queue
        .map((id) => requestsById.get(id))
        .filter((request) => request?.txnId === transaction.txnId);
      const queueOrders = transactionQueue.map((request) => request.order);
      if (!isSortedAscending(queueOrders)) {
        violations.push({
          code: 'TXN_QUEUE_ORDER_SPLIT',
          severity: 'error',
          refId: transaction.txnId,
          message: `Transaction ${transaction.txnId} is reordered inside connection ${connectionId}.`,
        });
      }
    }

    const pools = new Set(members.map((request) => request.pool).filter(Boolean));
    if (transaction.readonly === true && pools.has('write')) {
      violations.push({
        code: 'READ_WRITE_MIXED',
        severity: 'error',
        refId: transaction.txnId,
        message: `Read-only transaction ${transaction.txnId} contains write-pool statements.`,
      });
    }
    if (transaction.readonly === false && pools.has('read') && !pools.has('write')) {
      violations.push({
        code: 'WRITE_TXN_ON_READ_POOL',
        severity: 'error',
        refId: transaction.txnId,
        message: `Read-write transaction ${transaction.txnId} is only assigned to the read pool.`,
      });
    }
  }

  for (const connection of plan.connections ?? []) {
    const queue = connection.executableOrder?.length ? connection.executableOrder : connection.requestOrder ?? [];
    const orders = queue
      .map((id) => requestsById.get(id)?.order)
      .filter((order) => Number.isFinite(order));
    if (!isSortedAscending(orders)) {
      violations.push({
        code: 'CONNECTION_ORDER_NOT_MONOTONIC',
        severity: 'error',
        refId: connection.connectionId,
        message: `Connection ${connection.connectionId} request order is not monotonic.`,
      });
    }

    const transactionSpans = new Map();
    for (const id of queue) {
      const request = requestsById.get(id);
      if (!request?.txnId) continue;
      const span = transactionSpans.get(request.txnId) ?? { start: request.order, end: request.order };
      span.start = Math.min(span.start, request.order);
      span.end = Math.max(span.end, request.order);
      transactionSpans.set(request.txnId, span);
    }

    const spans = [...transactionSpans.entries()]
      .map(([txnId, span]) => ({ txnId, ...span }))
      .sort((a, b) => a.start - b.start || a.end - b.end);
    for (let index = 1; index < spans.length; index += 1) {
      if (spans[index - 1].end >= spans[index].start) {
        violations.push({
          code: 'CONNECTION_INTERVAL_OVERLAP',
          severity: 'warning',
          refId: connection.connectionId,
          message: `Connection ${connection.connectionId} hosts overlapping transactions ${spans[index - 1].txnId} and ${spans[index].txnId}.`,
        });
      }
    }
  }

  return {
    valid: violations.length === 0,
    violationCount: violations.length,
    violations,
  };
}

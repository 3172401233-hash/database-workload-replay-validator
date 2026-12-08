export function allocateConnections(requests, transactions) {
  const requestById = new Map(requests.map((request) => [request.id, request]));
  const transactionById = new Map(transactions.map((transaction) => [transaction.txnId, transaction]));
  const units = [];

  for (const transaction of transactions) {
    const transactionRequests = transaction.requestIds
      .map((id) => requestById.get(id))
      .filter(Boolean);
    const start = transaction.startOrder ?? Math.min(...transactionRequests.map((request) => request.order));
    const end = transaction.endOrder ?? Math.max(...transactionRequests.map((request) => request.order));
    units.push({
      unitId: `txn:${transaction.txnId}`,
      kind: 'transaction',
      pool: transaction.routePool,
      txnId: transaction.txnId,
      start,
      end,
      connectionId: null,
    });
  }

  for (const request of requests) {
    if (request.txnId) continue;
    if (!request.replay.allowed) continue;
    const pool = request.route === 'read'
      ? 'read'
      : (request.route === 'write' || request.route === 'session-control' ? 'write' : null);
    if (!pool) continue;
    units.push({
      unitId: `req:${request.id}`,
      kind: 'autocommit',
      pool,
      reqId: request.id,
      start: request.order,
      end: request.order,
      connectionId: null,
    });
  }

  const slots = [];
  for (const pool of ['read', 'write']) {
    const poolUnits = units
      .filter((unit) => unit.pool === pool)
      .sort((a, b) => a.start - b.start || a.end - b.end || a.unitId.localeCompare(b.unitId));

    for (const unit of poolUnits) {
      let slot = slots.find((candidate) => candidate.pool === pool && candidate.lastEnd < unit.start);
      if (!slot) {
        slot = {
          connectionId: `${pool}-conn-${slots.filter((candidate) => candidate.pool === pool).length}`,
          pool,
          lastEnd: -1,
          units: [],
        };
        slots.push(slot);
      }
      slot.units.push(unit);
      slot.lastEnd = Math.max(slot.lastEnd, unit.end);
      unit.connectionId = slot.connectionId;
    }
  }

  for (const unit of units) {
    if (unit.kind === 'transaction') {
      const transaction = transactionById.get(unit.txnId);
      for (const id of transaction.requestIds) {
        const request = requestById.get(id);
        if (request) {
          request.connectionId = unit.connectionId;
          request.pool = unit.pool;
        }
      }
    } else {
      const request = requestById.get(unit.reqId);
      if (request) {
        request.connectionId = unit.connectionId;
        request.pool = unit.pool;
      }
    }
  }

  const connections = slots.map((slot) => {
    const memberIds = new Set();
    for (const unit of slot.units) {
      if (unit.kind === 'transaction') {
        const transaction = transactionById.get(unit.txnId);
        for (const id of transaction.requestIds) memberIds.add(id);
      } else {
        memberIds.add(unit.reqId);
      }
    }
    const orderedRequests = [...memberIds]
      .map((id) => requestById.get(id))
      .filter(Boolean)
      .sort((a, b) => a.order - b.order);

    return {
      connectionId: slot.connectionId,
      pool: slot.pool,
      unitCount: slot.units.length,
      txnIds: slot.units.filter((unit) => unit.kind === 'transaction').map((unit) => unit.txnId),
      requestOrder: orderedRequests.map((request) => request.id),
      executableOrder: orderedRequests.filter((request) => request.replay.allowed).map((request) => request.id),
      expectedFaults: orderedRequests
        .filter((request) => request.expectedOutcome?.status === 'error')
        .map((request) => ({
          requestId: request.id,
          seq: request.seq,
          code: request.expectedOutcome.code,
          sqlState: request.expectedOutcome.sqlState,
          message: request.expectedOutcome.message,
        })),
    };
  });

  return { connections, units };
}

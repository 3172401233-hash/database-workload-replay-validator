export const ISOLATION_LEVELS = Object.freeze([
  'READ UNCOMMITTED',
  'READ COMMITTED',
  'REPEATABLE READ',
  'SERIALIZABLE',
]);

const ISOLATION_PATTERN = /ISOLATION\s+LEVEL\s+(READ\s+UNCOMMITTED|READ\s+COMMITTED|REPEATABLE\s+READ|SERIALIZABLE)/;

const ISOLATION_ALIASES = Object.freeze({
  RU: 'READ UNCOMMITTED',
  RC: 'READ COMMITTED',
  RR: 'REPEATABLE READ',
  SI: 'SERIALIZABLE',
});

export function normalizeIsolation(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const normalized = String(raw)
    .toUpperCase()
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (ISOLATION_ALIASES[normalized]) return ISOLATION_ALIASES[normalized];
  const known = ISOLATION_LEVELS.find((level) => normalized.includes(level));
  return known ?? normalized;
}

export function stripSqlComments(sql) {
  return String(sql)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n\r]*/g, ' ');
}

export function classifySql(rawSql) {
  const sql = stripSqlComments(rawSql).trim();
  if (!sql) {
    return { kind: 'unknown', locking: false, isolation: null, readOnlyMode: null };
  }
  const upper = sql.toUpperCase();
  const isolationMatch = upper.match(ISOLATION_PATTERN);
  const isolation = isolationMatch ? normalizeIsolation(isolationMatch[1]) : null;
  const readOnlyMode = /\bREAD\s+ONLY\b/.test(upper)
    ? true
    : /\bREAD\s+WRITE\b/.test(upper)
      ? false
      : null;
  const neutral = { locking: false, isolation: null, readOnlyMode: null };

  if (/^(?:BEGIN|START\s+TRANSACTION)\b/.test(upper)) {
    return { kind: 'tx-begin', locking: false, isolation, readOnlyMode };
  }
  if (/^COMMIT\b/.test(upper)) return { ...neutral, kind: 'tx-commit' };
  if (/^ROLLBACK\b/.test(upper)) return { ...neutral, kind: 'tx-rollback' };
  if (/^SET\s+TRANSACTION\b/.test(upper) || /^SET\s+(?:SESSION\s+)?CHARACTERISTICS\b/.test(upper)) {
    return { kind: 'tx-control', locking: false, isolation, readOnlyMode };
  }

  const locking = /\bFOR\s+UPDATE\b/.test(upper)
    || /\bFOR\s+SHARE\b/.test(upper)
    || /\bLOCK\s+IN\s+SHARE\s+MODE\b/.test(upper);

  if (/^(?:SELECT|WITH)\b/.test(upper)) {
    const lockingClauseStripped = upper
      .replace(/\bFOR\s+UPDATE\b/g, ' ')
      .replace(/\bFOR\s+SHARE\b/g, ' ')
      .replace(/\bLOCK\s+IN\s+SHARE\s+MODE\b/g, ' ');
    const hasDataModifyingCte = /^WITH\b/.test(upper)
      && /\b(?:INSERT|REPLACE|UPDATE|DELETE|MERGE)\b/.test(lockingClauseStripped);
    if (hasDataModifyingCte) return { kind: 'write', locking: false, isolation: null, readOnlyMode: null, dml: true };
    return { kind: locking ? 'locking-read' : 'read', locking, isolation: null, readOnlyMode: null };
  }
  if (/^(?:INSERT|REPLACE|UPDATE|DELETE|MERGE)\b/.test(upper)) {
    return { kind: 'write', locking: false, isolation: null, readOnlyMode: null, dml: true };
  }
  if (/^(?:CREATE|ALTER|DROP|TRUNCATE|RENAME)\b/.test(upper)) {
    return { kind: 'ddl', locking: false, isolation: null, readOnlyMode: null };
  }
  if (/^(?:SHOW|EXPLAIN|DESCRIBE|DESC|HELP)\b/.test(upper)) {
    return { kind: 'read', locking: false, isolation: null, readOnlyMode: null };
  }
  if (/^(?:SET|USE|RESET)\b/.test(upper)) {
    return { kind: 'session-control', locking: false, isolation: null, readOnlyMode: null };
  }
  return { kind: 'unknown', locking: false, isolation: null, readOnlyMode: null };
}

export function classifyFingerprint(fingerprint) {
  const fp = String(fingerprint ?? '').toLowerCase();
  if (!fp) return { kind: 'unknown' };
  if (/begin|start[_\s-]?transaction|txn[_\s-]?start/.test(fp)) return { kind: 'tx-begin' };
  if (/commit/.test(fp)) return { kind: 'tx-commit' };
  if (/rollback/.test(fp)) return { kind: 'tx-rollback' };
  if (/for[_\s-]?update|for[_\s-]?share|lock/.test(fp)) return { kind: 'locking-read' };
  if (/insert|replace|update|delete|merge|upsert|write/.test(fp)) return { kind: 'write' };
  if (/create|alter|drop|truncate|rename|ddl/.test(fp)) return { kind: 'ddl' };
  if (/select|get|find|fetch|query|list|count|exists|show|explain|describe/.test(fp)) return { kind: 'read' };
  return { kind: 'unknown' };
}

export function poolForKind(kind) {
  switch (kind) {
    case 'read':
      return 'read';
    case 'locking-read':
    case 'write':
    case 'ddl':
    case 'session-control':
      return 'write';
    default:
      return null;
  }
}

export function synthesizeControlSql(hint, { isolation = null, readonly = null } = {}) {
  if (hint === 'begin') {
    const clauses = [];
    if (isolation) clauses.push(`ISOLATION LEVEL ${isolation}`);
    if (readonly === true) clauses.push('READ ONLY');
    else if (readonly === false) clauses.push('READ WRITE');
    return clauses.length > 0 ? `START TRANSACTION ${clauses.join(' ')}` : 'BEGIN';
  }
  if (hint === 'commit') return 'COMMIT';
  if (hint === 'rollback') return 'ROLLBACK';
  return null;
}

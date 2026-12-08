import { stableParamKey } from './parameters.js';

const CONTROL_KINDS = new Set(['tx-begin', 'tx-commit', 'tx-rollback', 'tx-control']);

function plainIdentifier(value) {
  return String(value ?? 'unknown')
    .replace(/[`"[\]]/g, '')
    .split('.')
    .pop() || 'unknown';
}

function parameterKey(value) {
  if (value === undefined) return 'missing';
  if (value !== null && typeof value === 'object') return stableParamKey(value);
  return JSON.stringify(value);
}

function countQuestionMarks(text) {
  return (text.match(/\?/g) ?? []).length;
}

function tableFromSql(sql, kind) {
  const patterns = [
    /\bUPDATE\s+(?:ONLY\s+)?([`"[\]A-Za-z0-9_.]+)/i,
    /\bINSERT\s+INTO\s+([`"[\]A-Za-z0-9_.]+)/i,
    /\bREPLACE\s+INTO\s+([`"[\]A-Za-z0-9_.]+)/i,
    /\bDELETE\s+FROM\s+([`"[\]A-Za-z0-9_.]+)/i,
    /\bFROM\s+([`"[\]A-Za-z0-9_.]+)/i,
    /\bINTO\s+([`"[\]A-Za-z0-9_.]+)/i,
  ];
  for (const pattern of patterns) {
    const match = sql.match(pattern);
    if (match) return plainIdentifier(match[1]);
  }
  return kind ? `kind:${kind}` : 'unknown-table';
}

function predicateLockKeys(sql, params, table) {
  const whereMatch = sql.match(
    /\bWHERE\b([\s\S]*?)(?:\bGROUP\s+BY\b|\bORDER\s+BY\b|\bLIMIT\b|\bFOR\s+(?:UPDATE|SHARE)\b|$)/i,
  );
  if (!whereMatch) return [];

  const whereKeyword = sql.match(/\bWHERE\b/i);
  const whereBase = whereKeyword ? whereKeyword.index + whereKeyword[0].length : 0;
  const predicatePattern = /(?:[`"[]?([A-Za-z_][\w]*)[`"\]]?\s*=\s*\?)|(?:[`"[]?([A-Za-z_][\w]*)[`"\]]?\s+IN\s*\(([^)]*)\))/gi;
  const keys = [];
  let match;

  while ((match = predicatePattern.exec(whereMatch[1])) !== null) {
    const column = plainIdentifier(match[1] ?? match[2]);
    const absoluteIndex = whereBase + match.index;
    const placeholderBase = countQuestionMarks(sql.slice(0, absoluteIndex));

    if (match[1] !== undefined) {
      const value = Array.isArray(params) ? params[placeholderBase] : params?.[column];
      keys.push(`${table}:${column}=${parameterKey(value)}`);
    } else {
      const placeholderCount = countQuestionMarks(match[3]);
      for (let offset = 0; offset < placeholderCount; offset += 1) {
        const value = Array.isArray(params) ? params[placeholderBase + offset] : undefined;
        keys.push(`${table}:${column}=${parameterKey(value)}`);
      }
    }
  }

  return keys;
}

export function normalizeLockHint(hint) {
  if (typeof hint === 'string') return { key: hint, mode: 'X' };
  const key = hint.key
    ?? (hint.table && hint.column ? `${hint.table}:${hint.column}=${parameterKey(hint.value)}` : hint.table);
  return {
    key: String(key ?? 'unresolved-lock'),
    mode: String(hint.mode ?? 'X').toUpperCase() === 'S' ? 'S' : 'X',
  };
}

export function extractLockKeys(request) {
  const hints = request.lockHints ?? request.locks;
  if (Array.isArray(hints) && hints.length > 0) {
    return hints.map(normalizeLockHint);
  }

  const sql = typeof request.sql === 'string' ? request.sql : '';
  if (!sql || CONTROL_KINDS.has(request.kind)) return [];

  const upper = sql.toUpperCase();
  const table = tableFromSql(sql, request.kind);
  const sharedLock = /\bFOR\s+SHARE\b|\bLOCK\s+IN\s+SHARE\s+MODE\b/.test(upper);

  if (request.kind === 'read' && !/\bFOR\s+UPDATE\b/.test(upper) && !sharedLock) {
    return [];
  }

  const mode = request.kind === 'read' && sharedLock ? 'S' : 'X';

  if (request.kind === 'ddl') {
    return [{ key: `${table}:ddl`, mode: 'X' }];
  }

  const predicateKeys = predicateLockKeys(sql, request.params, table);
  if (predicateKeys.length > 0) {
    return predicateKeys.map((key) => ({ key, mode }));
  }

  if (/^\s*(?:INSERT|REPLACE)\b/i.test(sql)) {
    return [{ key: `${table}:insert:${parameterKey(request.params ?? [])}`, mode: 'X' }];
  }
  if (/^\s*DELETE\b/i.test(sql)) {
    return [{ key: `${table}:delete`, mode: 'X' }];
  }
  return [{ key: `${table}:row`, mode }];
}

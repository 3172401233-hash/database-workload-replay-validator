export const MarkerCode = Object.freeze({
  TRACE_REORDERED: 'TRACE_REORDERED',
  DUPLICATE_SEQ: 'DUPLICATE_SEQ',
  SAMPLING_BIAS: 'SAMPLING_BIAS',
  SAMPLED_EVENT: 'SAMPLED_EVENT',
  TXN_EVENT_GAP: 'TXN_EVENT_GAP',
  TXN_UNCLOSED: 'TXN_UNCLOSED',
  TXN_END_WITHOUT_BEGIN: 'TXN_END_WITHOUT_BEGIN',
  TXN_BEGIN_WHILE_OPEN: 'TXN_BEGIN_WHILE_OPEN',
  TXN_BOUNDARY_INFERRED: 'TXN_BOUNDARY_INFERRED',
  TXN_BOUNDARY_SYNTHESIZED: 'TXN_BOUNDARY_SYNTHESIZED',
  UNKNOWN_ISOLATION_LEVEL: 'UNKNOWN_ISOLATION_LEVEL',
  READONLY_MODE_CONFLICT: 'READONLY_MODE_CONFLICT',
  MISSING_SQL: 'MISSING_SQL',
  FINGERPRINT_NOT_RESOLVED: 'FINGERPRINT_NOT_RESOLVED',
  UNKNOWN_SQL_KIND: 'UNKNOWN_SQL_KIND',
  LOCKING_READ: 'LOCKING_READ',
  DDL_IMPLICIT_COMMIT: 'DDL_IMPLICIT_COMMIT',
  PARAMETER_DISTRIBUTION_SHIFT: 'PARAMETER_DISTRIBUTION_SHIFT',
  PARAMETER_HOT_SKEW: 'PARAMETER_HOT_SKEW',
  FAILURE_RECORDED: 'FAILURE_RECORDED',
  TXN_ABORTING_FAILURE: 'TXN_ABORTING_FAILURE',
  ORPHAN_FAILURE: 'ORPHAN_FAILURE',
  CONNECTION_FAILURE: 'CONNECTION_FAILURE',
});

export function createMarkerBag() {
  const markers = [];
  const seen = new Set();
  return {
    add(code, severity, message, details = {}) {
      const key = `${code}|${details.scope ?? ''}|${details.refId ?? ''}|${message}`;
      if (seen.has(key)) return;
      seen.add(key);
      markers.push({ ...details, code, severity, message });
    },
    list: markers,
  };
}

export function summarizeMarkers(markers) {
  const byCode = {};
  let errors = 0;
  let warnings = 0;
  let infos = 0;
  for (const marker of markers) {
    byCode[marker.code] = (byCode[marker.code] ?? 0) + 1;
    if (marker.severity === 'error') errors += 1;
    else if (marker.severity === 'warning') warnings += 1;
    else infos += 1;
  }
  return { total: markers.length, byCode, errors, warnings, infos };
}

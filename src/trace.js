import { MarkerCode } from './markers.js';

export function eventIdOf(event, order) {
  return event?.id ?? event?.requestId ?? event?.eventId ?? `evt-${order}`;
}

export function parseTimeMs(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function hasUsableSeq(event) {
  return event?.seq !== null
    && event?.seq !== undefined
    && event?.seq !== ''
    && Number.isFinite(Number(event.seq));
}

export function orderEvents(events, bag) {
  const indexed = events.map((raw, originalIndex) => ({ raw, originalIndex }));
  const seqCount = indexed.filter(({ raw }) => hasUsableSeq(raw)).length;
  const useSeq = seqCount >= Math.max(1, Math.ceil(events.length * 0.8));
  const key = useSeq ? 'seq' : 'timestamp';

  const sorted = [...indexed].sort((a, b) => {
    if (useSeq) {
      const seqA = hasUsableSeq(a.raw) ? Number(a.raw.seq) : Number.MAX_SAFE_INTEGER;
      const seqB = hasUsableSeq(b.raw) ? Number(b.raw.seq) : Number.MAX_SAFE_INTEGER;
      if (seqA !== seqB) return seqA - seqB;
    } else {
      const timeA = parseTimeMs(a.raw.ts) ?? Number.POSITIVE_INFINITY;
      const timeB = parseTimeMs(b.raw.ts) ?? Number.POSITIVE_INFINITY;
      if (timeA !== timeB) return timeA - timeB;
    }
    return a.originalIndex - b.originalIndex;
  });

  let movedEvents = 0;
  sorted.forEach((entry, order) => {
    if (entry.originalIndex !== order) movedEvents += 1;
  });

  if (movedEvents > 0) {
    bag.add(
      MarkerCode.TRACE_REORDERED,
      'info',
      `Input trace was out of order; ${movedEvents} event(s) reordered by ${key}. Transaction-local order is restored from the capture sequence.`,
      { scope: 'trace', orderingKey: key, movedEvents, totalEvents: events.length },
    );
  }

  const duplicateSeqs = [];
  if (useSeq) {
    const counts = new Map();
    for (const entry of sorted) {
      if (!hasUsableSeq(entry.raw)) continue;
      const seq = Number(entry.raw.seq);
      counts.set(seq, (counts.get(seq) ?? 0) + 1);
    }
    for (const [seq, count] of counts) {
      if (count > 1) duplicateSeqs.push({ seq, count });
    }
    if (duplicateSeqs.length > 0) {
      bag.add(
        MarkerCode.DUPLICATE_SEQ,
        'warning',
        `Duplicate sequence numbers found: ${duplicateSeqs.map((d) => d.seq).join(', ')}. Tie-breaking falls back to original array order.`,
        { scope: 'trace', duplicateSeqs },
      );
    }
  }

  const entries = sorted.map((entry, order) => ({
    raw: entry.raw,
    originalIndex: entry.originalIndex,
    order,
    eventId: eventIdOf(entry.raw, order),
    seq: hasUsableSeq(entry.raw) ? Number(entry.raw.seq) : null,
    tsMs: parseTimeMs(entry.raw.ts),
  }));

  return { entries, ordering: { key, reordered: movedEvents > 0, movedEvents, duplicateSeqs } };
}

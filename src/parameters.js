import { MarkerCode } from './markers.js';

export function stableParamKey(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableParamKey(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableParamKey(value[key])}`).join(',')}}`;
}

export function buildParameterProfiles(requests) {
  const profiles = new Map();
  for (const request of requests) {
    if (request.params === undefined || request.params === null) continue;
    const fingerprint = request.fingerprint ?? request.sql ?? 'unknown';
    let profile = profiles.get(fingerprint);
    if (!profile) {
      profile = { fingerprint, calls: 0, keyCounts: new Map() };
      profiles.set(fingerprint, profile);
    }
    const key = stableParamKey(request.params);
    const current = profile.keyCounts.get(key);
    if (current) current.count += 1;
    else profile.keyCounts.set(key, { key, count: 1 });
    profile.calls += 1;
  }

  const serialized = new Map();
  for (const [fingerprint, profile] of profiles) {
    const top = [...profile.keyCounts.values()]
      .map((entry) => ({ key: entry.key, count: entry.count, share: Number((entry.count / profile.calls).toFixed(4)) }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key))
      .slice(0, 10);
    serialized.set(fingerprint, {
      fingerprint,
      calls: profile.calls,
      distinctParamSets: profile.keyCounts.size,
      top,
    });
  }
  return serialized;
}

export function normalizeBaseline(baseline) {
  const map = new Map();
  if (!baseline) return map;

  const distFrom = (entries) => (Array.isArray(entries)
    ? entries.map((entry) => {
        if (entry !== null && typeof entry === 'object') {
          const raw = entry.params !== undefined ? entry.params : (entry.value !== undefined ? entry.value : entry.key);
          const key = entry.params !== undefined || entry.value !== undefined ? stableParamKey(raw) : String(raw);
          return { key, share: Number(entry.share ?? entry.weight ?? 0) };
        }
        return { key: stableParamKey(entry), share: 1 };
      })
    : []);

  if (Array.isArray(baseline)) {
    for (const item of baseline) {
      if (item?.fingerprint) {
        map.set(String(item.fingerprint), distFrom(item.distribution ?? item.entries ?? item.values ?? []));
      }
    }
    return map;
  }

  for (const [fingerprint, value] of Object.entries(baseline)) {
    const distribution = Array.isArray(value)
      ? value
      : (value?.distribution ?? value?.entries ?? value?.values ?? []);
    map.set(fingerprint, distFrom(distribution));
  }
  return map;
}

export function detectParameterIssues(profiles, baseline, options, bag) {
  const baselineMap = normalizeBaseline(baseline);

  for (const profile of profiles.values()) {
    const fullShares = new Map();
    for (const entry of profile.top) {
      fullShares.set(entry.key, entry.share);
    }

    const top = profile.top[0];
    if (profile.calls >= options.hotKeyMinCalls && top && top.share >= options.hotKeyShareThreshold) {
      bag.add(
        MarkerCode.PARAMETER_HOT_SKEW,
        'info',
        `Fingerprint ${profile.fingerprint} has a dominant parameter set at share ${top.share} over ${profile.calls} calls; hot-key lock contention can diverge from production.`,
        {
          scope: 'trace',
          fingerprint: profile.fingerprint,
          topKey: top.key,
          topShare: top.share,
          calls: profile.calls,
        },
      );
    }

    const baselineEntries = baselineMap.get(profile.fingerprint);
    if (baselineEntries && baselineEntries.length > 0) {
      const baselineShares = new Map(baselineEntries.map((entry) => [entry.key, entry.share]));
      const allKeys = new Set([...fullShares.keys(), ...baselineShares.keys()]);
      let totalVariation = 0;
      for (const key of allKeys) {
        totalVariation += Math.abs((fullShares.get(key) ?? 0) - (baselineShares.get(key) ?? 0));
      }
      totalVariation /= 2;

      if (totalVariation >= options.parameterShiftThreshold) {
        bag.add(
          MarkerCode.PARAMETER_DISTRIBUTION_SHIFT,
          'warning',
          `Parameter distribution for ${profile.fingerprint} differs from the production baseline (total variation ${totalVariation.toFixed(3)} >= ${options.parameterShiftThreshold}); replay lock-wait patterns may not match the sampled source.`,
          {
            scope: 'trace',
            fingerprint: profile.fingerprint,
            totalVariation: Number(totalVariation.toFixed(4)),
            threshold: options.parameterShiftThreshold,
            currentTop: profile.top.slice(0, 3).map((entry) => ({ key: entry.key, share: entry.share })),
            baselineTop: baselineEntries.slice(0, 3).map((entry) => ({ key: entry.key, share: entry.share })),
          },
        );
      }
    }
  }
}

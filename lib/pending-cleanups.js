// Pure helpers for the per-domain grace-period cleanup queue — NO chrome.*
// dependencies so scheduling, coalescing, reopen cancellation, due
// partitioning, incognito isolation, and session sanitization can be
// unit-tested directly.

// Key entries by context + target so an Incognito tab and a normal tab on the
// same site never collide or cancel each other's pending cleanup.
export function pendingKey(target, incognito = false) {
  return incognito ? `inc:${target}` : target;
}

// Normalize raw session-storage data into a clean
// { [key]: { target, realHost, dueAt, incognito } } map.
// Accepts both the current shape (with explicit `target`/`incognito`) and the
// legacy shape where the object key itself was `target`.
export function sanitizePendingMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, entry] of Object.entries(raw)) {
    if (!key || typeof key !== 'string') continue;
    if (!entry || typeof entry !== 'object') continue;
    const dueAt = Number(entry.dueAt);
    if (!Number.isFinite(dueAt)) continue;
    const incognito = !!entry.incognito || key.startsWith('inc:');
    const target = typeof entry.target === 'string' && entry.target
      ? entry.target
      : (key.startsWith('inc:') ? key.slice(4) : key);
    if (!target) continue;
    const realHost = typeof entry.realHost === 'string' && entry.realHost ? entry.realHost : target;
    const normKey = pendingKey(target, incognito);
    out[normKey] = { target, realHost, dueAt, incognito };
  }
  return out;
}

// Upsert a pending per-domain cleanup. Re-closing the same target in the same
// context refreshes its dueAt so an accidental close always gets the full grace
// period.
export function upsertPending(map, target, realHost, dueAt, incognito = false) {
  if (!target) return map;
  const key = pendingKey(target, incognito);
  return {
    ...map,
    [key]: { target, realHost: realHost || target, dueAt, incognito: !!incognito },
  };
}

// Drop a single pending target in the given context if present.
export function removePending(map, target, incognito = false) {
  const key = pendingKey(target, incognito);
  if (!target || !Object.prototype.hasOwnProperty.call(map, key)) {
    return { map, changed: false };
  }
  const next = { ...map };
  delete next[key];
  return { map: next, changed: true };
}

// Drop any pending cleanup in the matching incognito context whose target is
// now open again (openHost === target or openHost is a subdomain of target —
// matching isHostnameStillOpen).
export function cancelMatchingPending(map, openHost, incognito = false) {
  if (!openHost) return { map, changed: false };
  const inc = !!incognito;
  let changed = false;
  const next = {};
  for (const [key, entry] of Object.entries(map)) {
    const t = entry.target || (key.startsWith('inc:') ? key.slice(4) : key);
    const entryInc = !!entry.incognito;
    if (entryInc === inc && (openHost === t || openHost.endsWith('.' + t))) {
      changed = true;
    } else {
      next[key] = entry;
    }
  }
  return { map: changed ? next : map, changed };
}

// Split entries into `due` (dueAt <= now) and `remaining` (dueAt > now).
export function partitionDue(map, now) {
  const due = [];
  const remaining = {};
  for (const [key, entry] of Object.entries(map)) {
    if (entry.dueAt <= now) {
      const target = entry.target || (key.startsWith('inc:') ? key.slice(4) : key);
      due.push({ target, realHost: entry.realHost, dueAt: entry.dueAt, incognito: !!entry.incognito });
    } else {
      remaining[key] = entry;
    }
  }
  due.sort((a, b) => a.dueAt - b.dueAt);
  return { due, remaining };
}

// Milliseconds until the earliest remaining entry is due, or null if empty.
export function nextDelayMs(map, now) {
  let earliest = Infinity;
  for (const entry of Object.values(map)) {
    if (entry.dueAt < earliest) earliest = entry.dueAt;
  }
  if (!Number.isFinite(earliest)) return null;
  return Math.max(0, earliest - now);
}

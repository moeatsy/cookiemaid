// Pure helpers for the per-domain grace-period cleanup queue — NO chrome.*
// dependencies so scheduling, coalescing, reopen cancellation, due
// partitioning, and session sanitization can be unit-tested directly.

// Normalize raw session-storage data into a clean { [target]: { realHost, dueAt } } map.
export function sanitizePendingMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [target, entry] of Object.entries(raw)) {
    if (!target || typeof target !== 'string') continue;
    if (!entry || typeof entry !== 'object') continue;
    const dueAt = Number(entry.dueAt);
    if (!Number.isFinite(dueAt)) continue;
    const realHost = typeof entry.realHost === 'string' && entry.realHost ? entry.realHost : target;
    out[target] = { realHost, dueAt };
  }
  return out;
}

// Upsert a pending per-domain cleanup. Re-closing the same target refreshes its
// dueAt to the latest deadline so an accidental close always gets the full
// grace period.
export function upsertPending(map, target, realHost, dueAt) {
  if (!target) return map;
  return {
    ...map,
    [target]: { realHost: realHost || target, dueAt },
  };
}

// Drop a single pending target if present.
export function removePending(map, target) {
  if (!target || !Object.prototype.hasOwnProperty.call(map, target)) {
    return { map, changed: false };
  }
  const next = { ...map };
  delete next[target];
  return { map: next, changed: true };
}

// Drop any pending cleanup whose target is now open again (openHost === target
// or openHost is a subdomain of target — matching isHostnameStillOpen).
export function cancelMatchingPending(map, openHost) {
  if (!openHost) return { map, changed: false };
  let changed = false;
  const next = {};
  for (const [target, entry] of Object.entries(map)) {
    if (openHost === target || openHost.endsWith('.' + target)) {
      changed = true;
    } else {
      next[target] = entry;
    }
  }
  return { map: changed ? next : map, changed };
}

// Split entries into `due` (dueAt <= now) and `remaining` (dueAt > now).
export function partitionDue(map, now) {
  const due = [];
  const remaining = {};
  for (const [target, entry] of Object.entries(map)) {
    if (entry.dueAt <= now) {
      due.push({ target, realHost: entry.realHost, dueAt: entry.dueAt });
    } else {
      remaining[target] = entry;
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

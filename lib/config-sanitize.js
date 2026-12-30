// Pure import sanitizer + sync-storage byte-budget helper — NO chrome.*
// dependencies so quota protection, domain normalization, and range clamping
// can be unit-tested directly.
import { MULTI_SUFFIXES } from './registrable-domain.js';
import { normalizeDomainInput, isValidDomain } from './domains.js';
import { coversHost } from './whitelist.js';
import { GLOBAL_RULES_KEY } from './cookie-rules.js';

export const SYNC_BOOL_KEYS = [
  'cleanOnTabClose', 'cleanOnNavigation', 'cleanOnStartup', 'cleanThirdParty',
  'cleanLocalStorage', 'cleanIndexedDB', 'cleanCache', 'cleanServiceWorkers',
];

export const SYNC_ITEM_MAX_BYTES = 7500;
export const COOKIE_RULES_MAX_BYTES = 7000;
export const WHITELIST_MAX_ENTRIES = 500;
export const GREYLIST_MAX_ENTRIES = 150;
export const COOKIE_RULES_MAX_DOMAINS = 50;
export const COOKIE_RULES_MAX_PER_DOMAIN = 20;

const encoder = new TextEncoder();

export function utf8JsonBytes(value) {
  try { return encoder.encode(JSON.stringify(value)).length; }
  catch { return Infinity; }
}

function clampInt(val, min, max) {
  return Math.max(min, Math.min(max, Math.round(val)));
}

export function sanitizeSyncConfig(obj, now = Date.now()) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;

  for (const k of [...SYNC_BOOL_KEYS, 'enabled', 'enableCookieRules']) {
    if (typeof obj[k] === 'boolean') out[k] = obj[k];
  }

  if (Number.isFinite(obj.cleanupDelaySeconds)) {
    out.cleanupDelaySeconds = clampInt(obj.cleanupDelaySeconds, 0, 300);
  }
  if (Number.isFinite(obj.scheduledCleanupMinutes)) {
    out.scheduledCleanupMinutes = clampInt(obj.scheduledCleanupMinutes, 0, 10080);
  }
  if (Number.isFinite(obj.greylistDurationDays)) {
    out.greylistDurationDays = clampInt(obj.greylistDurationDays, 1, 365);
  }

  // Wildcard whitelist: normalize (lowercase, strip www. / trailing dot),
  // drop invalid hosts and bare public suffixes, dedupe, and honor BOTH the
  // count cap AND chrome.storage.sync's 8 KB/item byte budget.
  if (Array.isArray(obj.whitelist)) {
    const wl = [];
    const seen = new Set();
    for (const raw of obj.whitelist) {
      if (wl.length >= WHITELIST_MAX_ENTRIES) break;
      const d = normalizeDomainInput(raw);
      if (!d || !isValidDomain(d) || MULTI_SUFFIXES.has(d)) continue;
      if (seen.has(d)) continue;
      wl.push(d);
      if (utf8JsonBytes(wl) > SYNC_ITEM_MAX_BYTES) { wl.pop(); break; }
      seen.add(d);
    }
    out.whitelist = wl;
  }

  // Exact whitelist: normalize, drop entries already covered by an imported
  // wildcard, dedupe, and enforce count + byte caps.
  if (Array.isArray(obj.whitelistExact)) {
    const wild = out.whitelist || [];
    const ex = [];
    const seen = new Set();
    for (const raw of obj.whitelistExact) {
      if (ex.length >= WHITELIST_MAX_ENTRIES) break;
      const d = normalizeDomainInput(raw);
      if (!d || !isValidDomain(d)) continue;
      if (seen.has(d) || coversHost(d, wild, [])) continue;
      ex.push(d);
      if (utf8JsonBytes(ex) > SYNC_ITEM_MAX_BYTES) { ex.pop(); break; }
      seen.add(d);
    }
    out.whitelistExact = ex;
  }

  // Greylist: normalize keys, drop expired / >1y timestamps, keep entries with
  // the longest remaining protection if over cap, and enforce count + byte caps.
  if (obj.greylist && typeof obj.greylist === 'object' && !Array.isArray(obj.greylist)) {
    const maxExp = now + 365 * 86400 * 1000;
    const candidates = new Map();
    for (const [raw, exp] of Object.entries(obj.greylist)) {
      const d = normalizeDomainInput(raw);
      if (!d || !isValidDomain(d)) continue;
      if (!Number.isFinite(exp) || exp <= now || exp > maxExp) continue;
      const prev = candidates.get(d);
      if (!prev || exp > prev) candidates.set(d, exp);
    }
    const sorted = [...candidates.entries()].sort((a, b) => b[1] - a[1]);
    const grey = {};
    let count = 0;
    for (const [d, exp] of sorted) {
      if (count >= GREYLIST_MAX_ENTRIES) break;
      grey[d] = exp;
      if (utf8JsonBytes(grey) > SYNC_ITEM_MAX_BYTES) { delete grey[d]; break; }
      count++;
    }
    out.greylist = grey;
  }

  // Cookie rules: normalize domain keys, keep '*' global bucket outside the
  // 50-domain cap, dedupe case-insensitively per domain, and cap UTF-8 bytes.
  if (obj.cookieRules && typeof obj.cookieRules === 'object' && !Array.isArray(obj.cookieRules)) {
    const cr = {};
    let domains = 0;
    const entries = Object.entries(obj.cookieRules);
    // Process global '*' first so a full 50-domain import never drops global rules.
    entries.sort(([a], [b]) => (a === GLOBAL_RULES_KEY ? -1 : b === GLOBAL_RULES_KEY ? 1 : 0));
    for (const [rawKey, list] of entries) {
      if (!Array.isArray(list)) continue;
      const isGlobal = rawKey === GLOBAL_RULES_KEY;
      if (!isGlobal && domains >= COOKIE_RULES_MAX_DOMAINS) continue;
      const d = isGlobal ? GLOBAL_RULES_KEY : normalizeDomainInput(rawKey);
      if (!isGlobal && (!d || !isValidDomain(d))) continue;
      const rules = [];
      for (const r of list) {
        if (rules.length >= COOKIE_RULES_MAX_PER_DOMAIN) break;
        if (!r || typeof r.name !== 'string') continue;
        const name = r.name.trim();
        if (!name || name.length > 64 || /[\s;=]/.test(name)) continue;
        if (rules.some(x => x.name.toLowerCase() === name.toLowerCase())) continue;
        rules.push({ name, keep: !!r.keep });
      }
      const candidate = { ...cr, [d]: rules };
      if (utf8JsonBytes(candidate) > COOKIE_RULES_MAX_BYTES) break;
      cr[d] = rules;
      if (!isGlobal) domains++;
    }
    out.cookieRules = cr;
  }

  return out;
}

export function sanitizeLocalConfig(obj) {
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  if (Array.isArray(obj.deletionLog)) {
    out.deletionLog = obj.deletionLog
      .filter(e => e && typeof e === 'object'
        && typeof e.domain === 'string' && e.domain.length > 0 && e.domain.length <= 253
        && Number.isFinite(e.timestamp) && Number.isFinite(e.count))
      .slice(0, 200);
  }
  if (Number.isFinite(obj.totalCleaned) && obj.totalCleaned >= 0) {
    out.totalCleaned = Math.floor(obj.totalCleaned);
  }
  if (Number.isFinite(obj.cleanedToday) && obj.cleanedToday >= 0) {
    out.cleanedToday = Math.floor(obj.cleanedToday);
  }
  if (typeof obj.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(obj.dayKey)) {
    out.dayKey = obj.dayKey;
  }
  return out;
}

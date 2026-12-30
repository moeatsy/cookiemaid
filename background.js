import './lib/rating-widget.js';
import { registrableDomain, MULTI_SUFFIXES } from './lib/registrable-domain.js';
import { isHostWhitelisted, planAddWildcard, planAddExact, planRemove } from './lib/whitelist.js';
import {
  stripWww,
  httpHostname,
  isValidDomain,
  normalizeDomainInput,
  storageOrigins,
} from './lib/domains.js';
import { cookiePartitionSite, cookieGoverningHost, isFirstPartyPartitioned } from './lib/cookies.js';
import { GLOBAL_RULES_KEY, rulesForHost, ruleVerdict } from './lib/cookie-rules.js';
import {
  sanitizePendingMap,
  upsertPending,
  removePending,
  cancelMatchingPending,
  partitionDue,
  nextDelayMs,
} from './lib/pending-cleanups.js';
import {
  SYNC_ITEM_MAX_BYTES,
  COOKIE_RULES_MAX_BYTES,
  WHITELIST_MAX_ENTRIES,
  GREYLIST_MAX_ENTRIES,
  COOKIE_RULES_MAX_DOMAINS,
  COOKIE_RULES_MAX_PER_DOMAIN,
  utf8JsonBytes,
} from './lib/config-sanitize.js';

// === STORAGE LAYOUT ===
// storage.sync  — settings + whitelist + greylist (cross-device, low write rate)
// storage.local — deletionLog + totalCleaned + cleanedToday + dayKey
// storage.local — rwUseCount + rwDone (rating widget — see lib/rating-widget.js)

const SYNC_DEFAULTS = {
  enabled: true,
  whitelist: [],       // wildcard entries: cover the host AND all its subdomains
  whitelistExact: [],  // exact entries: cover ONLY that host, not its subdomains
  greylist: {},
  greylistDurationDays: 7,
  cleanOnTabClose: true,
  cleanOnNavigation: false,
  cleanOnStartup: false,
  cleanThirdParty: true,      // default: store-wide sweep on close (3rd-party cookies, CAD-style)
  scheduledCleanupMinutes: 0,
  cleanupDelaySeconds: 10,    // grace period before tab-close / navigation cleanup
  cleanLocalStorage: false,   // off by default — JIT permission in welcome flow
  cleanIndexedDB: false,
  cleanCache: false,
  cleanServiceWorkers: false, // off by default — JIT browsingData permission like the others
  enableCookieRules: false,   // advanced opt-in: per-cookie keep/delete rules (see rulesForHost)
  cookieRules: {},            // { domain: [{ name: '<pattern>', keep: true|false }] }
};

const LOCAL_DEFAULTS = {
  deletionLog: [],
  totalCleaned: 0,
  cleanedToday: 0,
  dayKey: '',                  // YYYY-MM-DD for badge reset
};

const LOG_MAX_ENTRIES = 200;
const BADGE_DISABLED_COLOR = '#dc2626';

// === RATING WIDGET ===

function ratingMsg(key, fallback) {
  try { return chrome.i18n.getMessage(key) || fallback; } catch { return fallback; }
}

const RATING_OPTS = {
  appName: ratingMsg('shortName', 'CookieMaid'),
  threshold: 5,
  scale: 'emoji',
  i18n: {
    prompt: ratingMsg('ratingPrompt', 'How is {app} working out?'),
    five: ratingMsg('ratingFive', 'Glad to hear it. A quick rating helps others find {app}.'),
    fivePrimary: ratingMsg('ratingFivePrimary', 'Leave a quick review'),
    four: ratingMsg('ratingFour', 'Thanks for the kind word.'),
    low: ratingMsg('ratingLow', 'Thanks for letting us know.'),
    thanks: ratingMsg('ratingThanks', 'Thanks for letting us know!'),
    notNow: ratingMsg('ratingNotNow', 'Maybe later'),
  },
};

async function maybeShowRating(tabId) {
  try {
    if (!globalThis.RatingWidget) return;
    let id = tabId;
    if (!id) {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      id = tab?.id;
    }
    if (!id) return;
    await globalThis.RatingWidget.bg.maybeShowAfterUse(id, RATING_OPTS);
  } catch { /* tab gone, no perm, etc. */ }
}

// === UTILS ===
// stripWww / httpHostname / isValidDomain / storageOrigins live in lib/domains.js
// (imported above) so they can be unit-tested and reused across the extension.

// Maps the user's storage toggles to chrome.browsingData data types. "Cache"
// covers the HTTP cache (cache), the Cache API service workers use (cacheStorage),
// and the FileSystem API (fileSystems) — sites like mega.nz stash large blobs
// there and never clean up, so it's all "cached data" a non-whitelisted site has
// no business keeping.
function browsingDataTypes(settings) {
  const dataTypes = {};
  if (settings.cleanLocalStorage) dataTypes.localStorage = true;
  if (settings.cleanIndexedDB) dataTypes.indexedDB = true;
  if (settings.cleanCache) {
    dataTypes.cache = true;
    dataTypes.cacheStorage = true;
    dataTypes.fileSystems = true;
  }
  if (settings.cleanServiceWorkers) dataTypes.serviceWorkers = true;
  return dataTypes;
}

function anyStorageToggleOn(settings) {
  return !!(settings.cleanLocalStorage || settings.cleanIndexedDB ||
            settings.cleanCache || settings.cleanServiceWorkers);
}

// === PARTITIONED-COOKIE GOVERNANCE ===
//
// A partitioned (CHIPS) cookie only exists inside ONE top-level site's browsing
// context. A youtube.com cookie set by an embed on whosampled.com is stored with
// host_key=.youtube.com but partition (top_frame_site) https://whosampled.com.
// For whitelist + open-tab decisions that cookie belongs to whosampled, NOT
// youtube: it must be cleaned when the last whosampled tab closes, and
// whitelisting youtube.com must NOT protect it. Only when partition === host
// (youtube embedded in youtube) does the whitelist for youtube keep it.
// Unpartitioned cookies are governed by their own host, as before.
//
// cookiePartitionSite / cookieGoverningHost / isFirstPartyPartitioned live in
// lib/cookies.js (imported above) — pure and unit-tested.

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

let writeQueue = Promise.resolve();
function serializeWrite(fn) {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.then(() => undefined, () => undefined);
  return next;
}

// === SETTINGS HELPERS ===

async function getSyncSettings() {
  const stored = await chrome.storage.sync.get(Object.keys(SYNC_DEFAULTS));
  const merged = { ...SYNC_DEFAULTS, ...stored };
  // Defensive: a malformed import or sync from a future-version client could
  // leave whitelist/greylist as the wrong shape. Coerce here so downstream
  // .includes / Object.keys never throw on bad data.
  if (!Array.isArray(merged.whitelist)) merged.whitelist = [];
  if (!Array.isArray(merged.whitelistExact)) merged.whitelistExact = [];
  if (!merged.greylist || typeof merged.greylist !== 'object' || Array.isArray(merged.greylist)) {
    merged.greylist = {};
  }
  if (!merged.cookieRules || typeof merged.cookieRules !== 'object' || Array.isArray(merged.cookieRules)) {
    merged.cookieRules = {};
  }
  return merged;
}

// Called once per cleanup (only when a storage toggle is enabled and there are
// origins to clear), so querying chrome.permissions.contains directly avoids
// any risk of a stale permission cache across Chromium forks.
async function hasBrowsingData() {
  try { return await chrome.permissions.contains({ permissions: ['browsingData'] }); }
  catch { return false; }
}

// === INSTALL / UPDATE ===

chrome.runtime.onInstalled.addListener(async (details) => {
  // Migration v1 — legacy keys
  const legacy = await chrome.storage.sync.get(['deletionLog', 'totalCleaned', 'installedAt', 'cookieAgeHours']);
  if (legacy.deletionLog || legacy.totalCleaned !== undefined) {
    await chrome.storage.local.set({
      deletionLog: Array.isArray(legacy.deletionLog) ? legacy.deletionLog : [],
      totalCleaned: typeof legacy.totalCleaned === 'number' ? legacy.totalCleaned : 0,
    });
  }
  await chrome.storage.sync.remove(['deletionLog', 'totalCleaned', 'installedAt', 'cookieAgeHours']);

  if (details.reason === 'install') {
    // Don't start deleting cookies before the user opts in — a fresh install
    // wiping a forgotten-whitelist site on first tab close reads as "the
    // extension broke my session". Welcome step 3 flips this to true.
    // Only set if absent: a developer reloading an unpacked extension also
    // fires reason='install', and we don't want to silently disable a setup
    // the user already turned on.
    const existing = await chrome.storage.sync.get('enabled');
    if (existing.enabled === undefined) {
      await chrome.storage.sync.set({ enabled: false });
    }
    chrome.tabs.create({ url: 'welcome.html' });
  }

  await ensureContextMenus();
  await rescheduleAlarm();
  // Clear any legacy midnight daily-reset alarm (the badge no longer shows a
  // daily counter; rolloverDayIfNeeded still runs inline inside logDeletion).
  await chrome.alarms.clear('daily-reset').catch(() => {});
  await updateBadge();
  await refreshVisibleActionIcons();
  await refreshWhitelistMenuForActiveTab();
});

// Idempotent — safe to call from onInstalled, onStartup, or after a profile
// reload. Chrome normally persists menus across restarts, but a corrupted
// profile or sync glitch can leave them missing; rebuilding on startup is
// cheap insurance.
// i18n lookup for context-menu titles with a hardcoded English fallback (and
// optional $1 substitutions). getMessage falls back to the default locale (en)
// for keys missing in the active locale, and returns '' for a wholly missing
// key — the `|| fallback` covers that.
function ctxMsg(key, subs, fallback) {
  try { return chrome.i18n.getMessage(key, subs || undefined) || fallback; }
  catch { return fallback; }
}

async function ensureContextMenus() {
  try { await chrome.contextMenus.removeAll(); } catch {}
  // Two items (whitelist + per-site clean) would otherwise auto-nest under
  // Chrome's long store name, so we group them under an explicit "CookieMaid"
  // parent. Per-site "Clean this site's cookies now" mirrors the popup button —
  // it clears only the current site and never touches other tabs' sessions.
  chrome.contextMenus.create({
    id: 'cookieflush-parent',
    title: 'CookieMaid',
    contexts: ['page', 'link'],
  });
  // Whitelist offers the same subdomain-vs-whole-domain split as the popup. Two
  // items whose titles are refreshed per active tab (see updateWhitelistMenu):
  // on a subdomain both show with the exact targets; otherwise only the first
  // shows as the generic "Whitelist this site". `whitelist-site` keeps the old
  // id so it still fires for the single-item case.
  // On a subdomain, "Whitelist all of <domain>" is shown first (the common
  // intent), then "Whitelist only <host>" — mirroring the popup's order. On an
  // apex/unresolved host, only `whitelist-site` shows as the generic entry.
  chrome.contextMenus.create({
    id: 'whitelist-domain',
    parentId: 'cookieflush-parent',
    title: 'Whitelist the whole domain',
    contexts: ['page', 'link'],
    visible: false,   // revealed only on a subdomain we can resolve
  });
  chrome.contextMenus.create({
    id: 'whitelist-site',
    parentId: 'cookieflush-parent',
    title: chrome.i18n.getMessage('ctxWhitelist') || 'Whitelist this site',
    contexts: ['page', 'link'],
  });
  chrome.contextMenus.create({
    id: 'unwhitelist-site',
    parentId: 'cookieflush-parent',
    title: ctxMsg('ctxUnwhitelist', null, 'Remove from whitelist'),
    contexts: ['page', 'link'],
    visible: false,   // shown instead of the add-items when already whitelisted
  });
  chrome.contextMenus.create({
    id: 'force-clean',
    parentId: 'cookieflush-parent',
    title: chrome.i18n.getMessage('ctxForceClean') || "Clean this site's cookies now",
    contexts: ['page'],
  });
}

// Refresh the whitelist context-menu titles for the given page URL. On a
// subdomain we can confidently resolve, both items show and name their exact
// target (this subdomain vs the registrable domain + all subdomains); otherwise
// we collapse to the single generic "Whitelist this site". Menus are global (not
// per-tab), so this reflects the last-focused tab — the click handler always
// re-derives the target from the actually-clicked tab, so a stale title can
// never whitelist the wrong host.
async function updateWhitelistMenu(url) {
  const host = stripWww(httpHostname(url || '') || '');
  const reg = host ? (registrableDomain(host) || host) : '';
  // Whitelist membership (wildcard OR exact) — NOT isWhitelisted, which also
  // counts greylist; "Remove from whitelist" must map to an actual entry.
  let onWhitelist = false;
  if (host) {
    try {
      const { whitelist = [], whitelistExact = [] } = await chrome.storage.sync.get(['whitelist', 'whitelistExact']);
      onWhitelist = (Array.isArray(whitelist) && whitelist.some(w => host === w || host.endsWith('.' + w))) ||
                    (Array.isArray(whitelistExact) && whitelistExact.includes(host));
    } catch {}
  }
  const set = (id, props) => chrome.contextMenus.update(id, props).catch(() => {});
  try {
    if (host && onWhitelist) {
      // Already protected → mirror the popup: offer removal, hide the add items.
      await set('unwhitelist-site', { visible: true });
      await set('whitelist-site', { visible: false });
      await set('whitelist-domain', { visible: false });
    } else if (host) {
      // Two scopes on every site: the whole domain (+ subdomains) vs only this
      // exact host. On an apex, reg === host, so the pair reads "all of cnn.com"
      // vs "only cnn.com".
      await set('unwhitelist-site', { visible: false });
      await set('whitelist-domain', { visible: true, title: ctxMsg('ctxWhitelistDomain', [reg], `Whitelist all of ${reg}`) });
      await set('whitelist-site', { visible: true, title: ctxMsg('ctxWhitelistExact', [host], `Whitelist only ${host}`) });
    } else {
      // Internal/unsupported page — show the generic (inert) entry only.
      await set('unwhitelist-site', { visible: false });
      await set('whitelist-domain', { visible: false });
      await set('whitelist-site', { visible: true, title: ctxMsg('ctxWhitelist', null, 'Whitelist this site') });
    }
  } catch {}
}

// Seed the whitelist menu titles for the current tab right after the menus are
// (re)built, so a fresh SW start shows the right split before any tab event.
async function refreshWhitelistMenuForActiveTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await updateWhitelistMenu(tab?.url);
  } catch {}
}

chrome.runtime.onStartup.addListener(async () => {
  await ensureContextMenus();
  await rescheduleAlarm();
  await chrome.alarms.clear('daily-reset').catch(() => {});
  await rolloverDayIfNeeded();
  await updateBadge();
  await refreshVisibleActionIcons();
  await refreshWhitelistMenuForActiveTab();
  // Prune on every startup so expired greylist entries don't accumulate
  // forever when the user has Scheduled sweep disabled.
  await pruneGreylist();
  const settings = await getSyncSettings();
  if (settings.enabled && settings.cleanOnStartup) {
    // Use the sweep (not cleanAllNonWhitelisted): on session restore Chrome
    // hands us the restored tabs with their URLs, and the sweep spares any
    // domain that still has an open tab. cleanAllNonWhitelisted ignores open
    // tabs entirely and would sign the user out of every non-whitelisted site
    // they just reopened.
    await sweepNonOpenCookies('startup-cleanup');
  }
});

// === TAB URL CACHE ===
//
// Survives SW sleep via chrome.storage.session (in-memory, cleared at browser
// restart — exactly the lifetime we want). The in-process Map is the hot
// path; the session-storage mirror is the rehydration source after the SW is
// terminated mid-session.
//
// Critical MV3 hydration discipline:
//   • Listeners that wake a suspended SW (onRemoved, onUpdated) can run BEFORE
//     chrome.storage.session.get resolves. They await `sessionTabCacheReady`
//     when needed and read from `sessionTabCacheSnapshot` so the first tab
//     close or navigation after SW sleep never silently misses its hostname.
//   • persistTabCache() never overwrites chrome.storage.session before
//     `sessionTabCacheLoaded` is true, preventing an unhydrated empty Map from
//     clobbering the persisted tab cache.

const tabUrlCache = new Map();       // tabId -> { host: string, incognito: boolean }
const SESSION_TAB_CACHE_KEY = 'tabUrlCache';
let sessionTabCacheLoaded = false;
let sessionTabCacheSnapshot = {};
let tabCacheDirty = false;
const liveTouchedTabIds = new Set();
const removedTabIds = new Set();

function normalizeTabEntry(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') return { host: entry, incognito: false };
  if (typeof entry === 'object' && typeof entry.host === 'string' && entry.host) {
    return { host: entry.host, incognito: !!entry.incognito };
  }
  return null;
}

// Real (subdomain-precise) hostnames of regular-profile tabs that closed or
// navigated away and are awaiting a debounced third-party sweep. Persisted and
// serialized via chrome.storage.session so a SW wake mid-grace-period never
// overwrites previously queued hosts with an empty in-memory Set.
const pendingStorageHosts = new Set();
const SESSION_PENDING_HOSTS_KEY = 'pendingStorageHosts';
let pendingHostsLoaded = false;
let pendingHostsQueue = Promise.resolve();

function serializePendingHosts(fn) {
  const next = pendingHostsQueue.then(fn, fn);
  pendingHostsQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function ensurePendingHostsLoaded() {
  if (pendingHostsLoaded) return;
  pendingHostsLoaded = true;
  if (!chrome.storage?.session) return;
  try {
    const stored = await chrome.storage.session.get(SESSION_PENDING_HOSTS_KEY);
    const arr = stored[SESSION_PENDING_HOSTS_KEY];
    if (Array.isArray(arr)) {
      for (const h of arr) if (typeof h === 'string' && h) pendingStorageHosts.add(h);
    }
  } catch {}
}

async function persistPendingHosts() {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({ [SESSION_PENDING_HOSTS_KEY]: [...pendingStorageHosts] });
  } catch {}
}

async function queueStorageHost(host) {
  if (!host) return;
  await serializePendingHosts(async () => {
    await ensurePendingHostsLoaded();
    pendingStorageHosts.add(host);
    await persistPendingHosts();
  });
}

// Returns and clears every queued hostname, hydrated safely across SW sleep.
async function drainPendingHosts() {
  return serializePendingHosts(async () => {
    await ensurePendingHostsLoaded();
    const out = [...pendingStorageHosts];
    pendingStorageHosts.clear();
    await persistPendingHosts();
    return out;
  });
}

function persistTabCache() {
  if (!chrome.storage?.session) return;
  if (!sessionTabCacheLoaded) { tabCacheDirty = true; return; }
  tabCacheDirty = false;
  const obj = {};
  for (const [id, entry] of tabUrlCache) obj[id] = entry;
  chrome.storage.session.set({ [SESSION_TAB_CACHE_KEY]: obj }).catch(() => {});
}

// Stage 1: hydrate from chrome.storage.session without pruning yet, so an
// onRemoved / onUpdated event that woke the SW can read the closed/previous
// tab's hostname reliably.
const sessionTabCacheReady = (async () => {
  try {
    if (chrome.storage?.session) {
      const stored = await chrome.storage.session.get(SESSION_TAB_CACHE_KEY);
      const cached = stored[SESSION_TAB_CACHE_KEY];
      if (cached && typeof cached === 'object') {
        for (const [id, rawEntry] of Object.entries(cached)) {
          const numId = Number(id);
          const entry = normalizeTabEntry(rawEntry);
          if (!Number.isInteger(numId) || !entry) continue;
          sessionTabCacheSnapshot[numId] = entry;
          if (!liveTouchedTabIds.has(numId) && !removedTabIds.has(numId)) {
            tabUrlCache.set(numId, entry);
          }
        }
      }
    }
  } catch {}
  sessionTabCacheLoaded = true;
  if (tabCacheDirty) persistTabCache();
})();

// Stage 2: reconcile with live tabs (fill missing tabs, drop tabs that closed
// in an earlier SW generation) once session hydration has completed.
(async function primeTabCache() {
  try {
    await sessionTabCacheReady;
    const tabs = await chrome.tabs.query({});
    const liveIds = new Set();
    for (const t of tabs) {
      liveIds.add(t.id);
      if (removedTabIds.has(t.id)) continue;
      const h = httpHostname(t.url || t.pendingUrl || '');
      if (h) tabUrlCache.set(t.id, { host: h, incognito: !!t.incognito });
    }
    for (const id of [...tabUrlCache.keys()]) {
      if (!liveIds.has(id)) tabUrlCache.delete(id);
    }
    persistTabCache();
  } catch {}
})();

// === TAB EVENTS ===

chrome.tabs.onRemoved.addListener(async (tabId) => {
  let entry = tabUrlCache.get(tabId);
  tabUrlCache.delete(tabId);
  removedTabIds.add(tabId);
  if (!entry && !sessionTabCacheLoaded) {
    await sessionTabCacheReady;
    entry = sessionTabCacheSnapshot[tabId];
  }
  persistTabCache();
  const hostname = entry?.host;
  const incognito = !!entry?.incognito;
  if (!hostname) return;

  const settings = await getSyncSettings();
  if (!settings.enabled || !settings.cleanOnTabClose) return;

  if (settings.cleanThirdParty) {
    // Opt-in sweep model (matches Cookie AutoDelete): closing a tab triggers a
    // store-wide sweep that removes every cookie whose domain has no open tab
    // and isn't whitelisted — catching the non-partitioned third-party cookies
    // the per-domain path can't reach. Debounced (see scheduleSweep).
    // Remember the EXACT origin so the sweep can clear its service worker /
    // Cache / FileSystem storage (regular profile only — browsingData does not
    // scope to Incognito origins).
    if (!incognito && anyStorageToggleOn(settings)) await queueStorageHost(hostname);
    await scheduleSweep('tab-close-sweep', { incognito });
    return;
  }

  // Surgical per-domain cleanup. Removes the closed site's own cookies plus
  // any partitioned (CHIPS) cookies scoped to it — honoring the same cleanup
  // grace period so an accidental tab close gives you time to reopen it.
  const target = stripWww(hostname);
  await scheduleDomainCleanup(target, hostname, tabId, incognito);
});

chrome.tabs.onCreated.addListener((tab) => {
  if (tab?.id == null) return;
  const h = httpHostname(tab.url || tab.pendingUrl || '');
  if (h) {
    liveTouchedTabIds.add(tab.id);
    removedTabIds.delete(tab.id);
    tabUrlCache.set(tab.id, { host: h, incognito: !!tab.incognito });
    persistTabCache();
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  // Update the cache ONLY from info.url (the authoritative URL-change signal),
  // never from tab.url: onUpdated also fires for status/title/favicon ticks on
  // which tab.url already reflects the NEW URL. Writing the cache from tab.url
  // on one of those ticks would overwrite prevHost before the real url tick
  // arrives, making prevTarget === newTarget below and silently skipping
  // cleanOnNavigation.
  if (!info.url) return;

  // Capture prevEntry and update tabUrlCache SYNCHRONOUSLY before any await:
  // otherwise a fast tab close (onRemoved) arriving while async work is in
  // flight would read an empty cache entry and silently skip cleanup.
  let prevEntry = tabUrlCache.get(tabId);
  const newHost = httpHostname(info.url);
  const incognito = !!tab?.incognito;
  if (newHost) {
    liveTouchedTabIds.add(tabId);
    removedTabIds.delete(tabId);
    tabUrlCache.set(tabId, { host: newHost, incognito });
    persistTabCache();
  }

  // Refresh the toolbar icon's protected-state indicator and context-menu
  // titles on navigation (independent of cleanOnNavigation). Run without
  // blocking the tab-state logic below so cosmetic UI updates never race a
  // fast tab close.
  updateActionIcon(tabId, info.url).catch(() => {});
  updateWhitelistMenu(info.url).catch(() => {});

  if (!newHost) return;

  // If the user reopened or navigated back to a site that's waiting in the
  // per-domain grace-period queue, cancel its pending cleanup — guarded by
  // checking that this tab hasn't already closed so an in-flight onUpdated
  // can never cancel a cleanup queued by a fast onRemoved of the same tab.
  const newTarget = stripWww(newHost);
  await cancelPendingDomainCleanup(newTarget, incognito, () => tabUrlCache.has(tabId));

  const settings = await getSyncSettings();
  if (!settings.enabled || !settings.cleanOnNavigation) return;

  if (!prevEntry && !sessionTabCacheLoaded) {
    await sessionTabCacheReady;
    prevEntry = sessionTabCacheSnapshot[tabId];
  }
  const prevHost = prevEntry?.host;
  if (!prevHost) return;
  const prevTarget = stripWww(prevHost);
  if (prevTarget === newTarget) return;

  if (settings.cleanThirdParty) {
    // Domain changed; sweep all non-open, non-whitelisted cookies. Remember the
    // exact origin we left so the sweep can clear its origin-keyed storage
    // (regular profile only).
    if (!incognito && anyStorageToggleOn(settings)) await queueStorageHost(prevHost);
    await scheduleSweep('tab-close-sweep', { incognito });
    return;
  }

  // Surgical per-domain cleanup for the domain we navigated away from,
  // honoring the cleanup grace period. Pass the real previous hostname so
  // origin-keyed storage (service workers, Cache, etc.) is cleared under the
  // exact origin, not the www-stripped registrable domain.
  await scheduleDomainCleanup(prevTarget, prevHost, tabId, incognito);
});

// === ALARMS ===

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === 'scheduled-cleanup') {
    await cleanScheduled();
    await pruneGreylist();
  } else if (alarm.name === 'pending-cleanup') {
    // Backstop for scheduleSweep's in-memory timer: if the service worker was
    // suspended before the timer fired, this alarm runs the sweep instead.
    if (pendingSweepTimers.regular) { clearTimeout(pendingSweepTimers.regular); pendingSweepTimers.regular = null; }
    await sweepNonOpenCookies('tab-close-sweep', { incognito: false });
  } else if (alarm.name === 'pending-cleanup-incognito') {
    if (pendingSweepTimers.incognito) { clearTimeout(pendingSweepTimers.incognito); pendingSweepTimers.incognito = null; }
    await sweepNonOpenCookies('tab-close-sweep', { incognito: true });
  } else if (alarm.name === PENDING_DOMAIN_ALARM) {
    // Backstop for scheduleDomainCleanup's in-memory timer after SW suspension.
    await flushDueDomainCleanups();
  } else if (alarm.name === 'daily-reset') {
    // Legacy alarm cleanup (no longer scheduled).
    await chrome.alarms.clear('daily-reset').catch(() => {});
  }
});

async function rescheduleAlarm() {
  await chrome.alarms.clear('scheduled-cleanup');
  const settings = await getSyncSettings();
  if (settings.scheduledCleanupMinutes > 0) {
    try {
      await chrome.alarms.create('scheduled-cleanup', {
        periodInMinutes: settings.scheduledCleanupMinutes,
      });
    } catch {}
  }
}

async function rolloverDayIfNeeded() {
  const today = todayKey();
  const { dayKey = '' } = await chrome.storage.local.get('dayKey');
  if (dayKey !== today) {
    await chrome.storage.local.set({ dayKey: today, cleanedToday: 0 });
  }
}

// === TAB & STORE QUERIES ===

// Resolve the cookie store matching a tab or incognito context. Returns null
// when targeting Incognito and no Incognito store is alive anymore (last
// Incognito window already closed and browser wiped it), so we never fall back
// to cleaning the regular profile's cookies by mistake.
async function resolveStoreId(tabId = null, incognito = false) {
  try {
    const stores = await chrome.cookies.getAllCookieStores();
    if (tabId != null) {
      const hit = stores.find(s => Array.isArray(s.tabIds) && s.tabIds.includes(tabId));
      if (hit) return hit.id;
    }
    if (incognito) {
      const inc = stores.find(s => s.id !== '0');
      return inc ? inc.id : null;
    }
    return stores.find(s => s.id === '0')?.id || '0';
  } catch {
    return incognito ? null : '0';
  }
}

// Extract normalized http(s) hostnames for both a tab's committed URL and its
// pendingUrl (e.g. a tab being reopened via Ctrl+Shift+T before the server
// responds) so a still-loading reopened tab is already treated as open.
function tabHosts(tab) {
  const out = [];
  const u = stripWww(httpHostname(tab.url || '') || '');
  if (u) out.push(u);
  const p = stripWww(httpHostname(tab.pendingUrl || '') || '');
  if (p && p !== u) out.push(p);
  return out;
}

async function isHostnameStillOpen(target, excludeTabId = null, incognito = false) {
  if (!target) return false;
  const inc = !!incognito;
  const tabs = await chrome.tabs.query({});
  return tabs.some(t => {
    if (!!t.incognito !== inc) return false;
    if (excludeTabId != null && t.id === excludeTabId) return false;
    return tabHosts(t).some(h => h === target || h.endsWith('.' + target));
  });
}

// === CORE CLEANUP ===

async function cleanCookiesForDomain(target, realHost = target, opts = {}) {
  if (!target) return 0;
  // includeParent — a manual "Clean now" cleans the WHOLE SITE: everything at
  // or under the registrable domain, not just the exact host. A page on
  // edition.cnn.com reads its login from `.cnn.com` (parent) cookies, and ad
  // stacks scatter cookies across sibling hosts (lightning.cnn.com,
  // www.cnn.com left behind by a redirect) — leaving any of those reads as
  // "it didn't clean". Browsers reject Set-Cookie on a public suffix, so every
  // cookie under the registrable domain is the site's own — no PSL needed to
  // know it's safe. Two spares keep it from breaking anything live: a host
  // that's whitelisted (or keep-ruled) is skipped, and so is a host with an
  // open tab OUTSIDE the site being cleaned (never yank a session out from
  // under another live tab). Automatic (tab-close/nav) callers keep the narrow
  // surgical scope; only the explicit user action broadens it.
  const includeParent = !!opts.includeParent;
  const settings = await getSyncSettings();
  const whitelisted = isWhitelisted(target, settings);
  const ruleList = rulesForHost(target, settings);
  // Fully protected and no per-cookie carve-outs → nothing to do. When the
  // domain has rules we fall through to apply any explicit delete-rules even on
  // a whitelisted site.
  if (whitelisted && !ruleList) return 0;

  const incognito = !!opts.incognito;
  const storeId = opts.storeId !== undefined
    ? opts.storeId
    : await resolveStoreId(opts.tabId ?? null, incognito);
  if (!storeId) return 0;

  // Two sources, scoped strictly to `storeId`:
  //
  // 1. unpart — unpartitioned cookies for queryDomain and its subdomains.
  //    includeParent widens queryDomain to the registrable domain so manual
  //    "Clean now" also reaches shared parent cookies and sibling hosts.
  // 2. allPartitioned — every cookie in this store with partitionKey:{}. We
  //    NEVER blindly enqueue cookies by domain across foreign partitions: a
  //    youtube.com cookie partitioned under whosampled.com belongs to
  //    whosampled.com, NOT youtube.com. Instead we keep ONLY partitioned
  //    cookies whose REAL partition site belongs to target's site.
  const queryDomain = includeParent ? (registrableDomain(target) || target) : target;
  const [unpart, allPartitioned] = await Promise.all([
    chrome.cookies.getAll({ domain: queryDomain, storeId }),
    chrome.cookies.getAll({ partitionKey: {}, storeId }).catch(() => []),
  ]);

  // "Open tab wins" guard scoped to the same incognito context:
  //   • hostOpenOutsideTarget(host) — open tab at/under `host` that is NOT on
  //     `target` (protects shared parent cookies, siblings, and shared parent
  //     CHIPS partitions when another tab on the site is still live).
  //   • hasOpenTabForSubdomain(sub) — open tab at/under strict subdomain `sub`
  //     (protects an open `mail.google.com` tab during manual clean of `google.com`).
  const openHosts = new Set();
  for (const t of await chrome.tabs.query({})) {
    if (!!t.incognito !== incognito) continue;
    for (const h of tabHosts(t)) openHosts.add(h);
  }
  const hostOpenOutsideTarget = (host) => [...openHosts].some(h =>
    (h === host || h.endsWith('.' + host)) &&
    h !== target && !h.endsWith('.' + target));
  const hasOpenTabForSubdomain = (sub) => [...openHosts].some(h =>
    h === sub || h.endsWith('.' + sub));

  const seen = new Set();
  const queue = [];   // { c, mode }
  // mode 'first-party' — unpartitioned cookies for the site AND first-party
  //                      partitioned cookies under this site's partition.
  // mode 'partition'   — cross-site (tracker/embed) cookies partitioned under
  //                      target's site.
  const enqueue = (c, mode) => {
    const bareDomain = c.domain.replace(/^\./, '');
    if (mode === 'first-party' && !includeParent) {
      // Automatic (tab-close/nav) callers keep the narrow surgical scope: the
      // target host and its subdomains only.
      if (bareDomain !== target && !bareDomain.endsWith('.' + target)) return;
    }
    const pk = c.partitionKey ? JSON.stringify(c.partitionKey) : '';
    const key = `${c.storeId}|${bareDomain}|${c.path}|${c.name}|${pk}`;
    if (seen.has(key)) return;
    seen.add(key);
    queue.push({ c, mode });
  };

  for (const c of unpart) {
    if (!c.partitionKey) enqueue(c, 'first-party');
  }

  for (const c of allPartitioned) {
    const p = cookiePartitionSite(c); // '' for unpartitioned → skipped
    if (!p) continue;
    const belongsToSite = p === target || target.endsWith('.' + p) || (includeParent && p === queryDomain);
    if (!belongsToSite) continue;
    // When cleaning a subdomain (`old.reddit.com`), the CHIPS partition is
    // shared at the parent site (`reddit.com`). Do NOT wipe that shared
    // partition if `reddit.com` is whitelisted or another tab (`www.reddit.com`)
    // is still open on it.
    if (p !== target && (isWhitelisted(p, settings) || hostOpenOutsideTarget(p))) continue;
    if (isFirstPartyPartitioned(c, p)) {
      enqueue(c, 'first-party');
    } else {
      enqueue(c, 'partition');
    }
  }

  let deletedCount = 0;
  // Hosts whose first-party cookies we actually deleted — their origin-keyed
  // storage is cleared below (regular profile only, never for whitelisted hosts).
  const touchedHosts = new Set([realHost, target]);
  for (const { c, mode } of queue) {
    const bareDomain = c.domain.replace(/^\./, '');
    const gov = stripWww(bareDomain);
    let clearHostStorage = false;
    if (mode === 'partition') {
      // A cross-site cookie partitioned under target — an embedded tracker — is
      // never spared by a name rule (a keep-rule must not shield a tracker):
      //   • whitelisted target  → kept
      //   • non-whitelisted     → deleted with the rest of the partition
      if (whitelisted) continue;
    } else {
      // First-party classification: exact self, strict subdomain, parent, or
      // sibling (manual whole-site clean only).
      const isSelf = gov === target;
      const isSub = !isSelf && gov.endsWith('.' + target);
      const isParent = !isSelf && !isSub && (target.endsWith('.' + bareDomain) || target.endsWith('.' + gov));
      if (isSelf) {
        const verdict = ruleVerdict(c.name, ruleList);
        if (whitelisted ? verdict !== 'delete' : verdict === 'keep') continue;
        clearHostStorage = !whitelisted;
      } else if (isSub) {
        // Strict subdomain of target (e.g. `mail.google.com` while cleaning
        // `google.com`): governed by its OWN whitelist, its OWN cookie rules,
        // and any open tab on it — never wipe whitelisted/open subdomains.
        if (whitelisted) continue;
        if (hasOpenTabForSubdomain(gov)) continue;
        if (!shouldDeleteFirstParty(c.name, gov, settings)) continue;
        clearHostStorage = !isWhitelisted(gov, settings);
      } else if (isParent) {
        // Shared parent cookie (`.cnn.com` while cleaning `edition.cnn.com`).
        // Spared if the parent itself is whitelisted (including EXACT entries)
        // or shared with another open sibling tab; otherwise target's rules apply.
        if (isWhitelisted(bareDomain, settings) || isWhitelisted(gov, settings)) continue;
        if (hostOpenOutsideTarget(gov)) continue;
        const verdict = ruleVerdict(c.name, ruleList);
        if (whitelisted ? verdict !== 'delete' : verdict === 'keep') continue;
        clearHostStorage = !whitelisted;
      } else {
        // Sibling host within the same site (manual whole-site clean only).
        if (whitelisted) continue;
        if (hostOpenOutsideTarget(gov)) continue;
        if (!shouldDeleteFirstParty(c.name, gov, settings)) continue;
        clearHostStorage = !isWhitelisted(gov, settings);
      }
    }
    const cookiePath = c.path && c.path.startsWith('/') ? c.path : `/${c.path || ''}`;
    const url = `${c.secure ? 'https' : 'http'}://${bareDomain}${cookiePath}`;
    try {
      const removeArgs = { url, name: c.name, storeId: c.storeId };
      if (c.partitionKey) removeArgs.partitionKey = c.partitionKey;
      const removed = await chrome.cookies.remove(removeArgs);
      if (removed) {
        deletedCount++;
        if (clearHostStorage) touchedHosts.add(bareDomain);
      }
    } catch {}
  }

  // browsingData cleanup (regular profile only — Chrome's browsingData API
  // does not scope to Incognito origins, so running it for an Incognito tab
  // would wipe the regular profile's storage!). Skipped when whitelisted.
  if (!incognito && !whitelisted && anyStorageToggleOn(settings)) {
    if (await hasBrowsingData()) {
      const origins = storageOrigins([...touchedHosts]);
      if (origins.length) {
        try {
          await chrome.browsingData.remove({ origins }, browsingDataTypes(settings));
        } catch {}
      }
    }
  }

  await logDeletion(target, deletedCount);
  return deletedCount;
}

// Manual per-site clean (popup "Clean now" + the context-menu item). Ad-heavy
// pages re-set cookies within moments of a clean — scripts keep running in the
// still-open tab (BBC's ecos.dt beacon cookie is back in under a second). One
// silent follow-up pass shortly after catches those immediate re-sets; a page
// that re-sets continuously can't be beaten while its tab stays open, so we
// deliberately don't loop beyond one retry. The returned count is the first
// pass's (what the popup shows); the retry logs its own deletions if any.
const MANUAL_CLEAN_SECOND_PASS_MS = 1500;
async function manualSiteClean(target, realHost, opts = {}) {
  const cleanOpts = { ...opts, includeParent: true };
  const count = await cleanCookiesForDomain(target, realHost, cleanOpts);
  setTimeout(() => {
    cleanCookiesForDomain(target, realHost, cleanOpts).catch(() => {});
  }, MANUAL_CLEAN_SECOND_PASS_MS);
  return count;
}

function resolveCleanupDelaySec(settings) {
  const raw = Number.isFinite(settings.cleanupDelaySeconds)
    ? settings.cleanupDelaySeconds
    : SYNC_DEFAULTS.cleanupDelaySeconds;
  return Math.max(0, Math.min(300, raw));
}

// === DELAYED PER-DOMAIN CLEANUP (GRACE PERIOD) ===
//
// Decoupled from cleanThirdParty: when third-party sweeping is off, closing a
// tab (or navigating away) still honors cleanupDelaySeconds so an accidental
// Ctrl+W doesn't wipe cookies before you can reopen the tab. Each pending
// domain tracks its own deadline (`dueAt`) and incognito context and is
// mirrored to chrome.storage.session with a backstop alarm so MV3 service-
// worker suspension never drops queued cleanups.
const SESSION_PENDING_DOMAINS_KEY = 'pendingDomainCleanups';
const PENDING_DOMAIN_ALARM = 'pending-domain-cleanup';
let pendingDomainCleanups = {};
let pendingDomainsLoaded = false;
let pendingDomainTimer = null;
let pendingDomainQueue = Promise.resolve();

function serializePendingDomains(fn) {
  const next = pendingDomainQueue.then(fn, fn);
  pendingDomainQueue = next.then(() => undefined, () => undefined);
  return next;
}

async function ensurePendingDomainsLoaded() {
  if (pendingDomainsLoaded) return;
  pendingDomainsLoaded = true;
  if (!chrome.storage?.session) return;
  try {
    const stored = await chrome.storage.session.get(SESSION_PENDING_DOMAINS_KEY);
    pendingDomainCleanups = sanitizePendingMap(stored[SESSION_PENDING_DOMAINS_KEY]);
  } catch {}
}

async function persistPendingDomains() {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({ [SESSION_PENDING_DOMAINS_KEY]: pendingDomainCleanups });
  } catch {}
}

function armPendingDomainTimers() {
  if (pendingDomainTimer) { clearTimeout(pendingDomainTimer); pendingDomainTimer = null; }
  const delayMs = nextDelayMs(pendingDomainCleanups, Date.now());
  if (delayMs === null) {
    chrome.alarms.clear(PENDING_DOMAIN_ALARM).catch(() => {});
    return;
  }
  pendingDomainTimer = setTimeout(() => {
    pendingDomainTimer = null;
    flushDueDomainCleanups().catch(() => {});
  }, delayMs);
  // Backstop fires only if the SW is suspended before the in-memory timer.
  // Set slightly past the timer (and never under the ~30s alarm floor) so the
  // timer wins whenever the SW stays alive.
  chrome.alarms.create(PENDING_DOMAIN_ALARM, {
    delayInMinutes: Math.max(0.5, delayMs / 60000 + 0.25),
  }).catch(() => {});
}

async function cancelPendingDomainCleanup(openHost, incognito = false, shouldCancel = null) {
  if (!openHost) return;
  if (pendingDomainsLoaded && Object.keys(pendingDomainCleanups).length === 0) return;
  await serializePendingDomains(async () => {
    if (shouldCancel && !shouldCancel()) return;
    await ensurePendingDomainsLoaded();
    const res = cancelMatchingPending(pendingDomainCleanups, openHost, incognito);
    if (!res.changed) return;
    pendingDomainCleanups = res.map;
    await persistPendingDomains();
    armPendingDomainTimers();
  });
}

async function scheduleDomainCleanup(target, realHost = target, excludeTabId = null, incognito = false) {
  if (!target) return;
  const settings = await getSyncSettings();
  if (!settings.enabled) return;
  if (await isHostnameStillOpen(target, excludeTabId, incognito)) return;

  const delaySec = resolveCleanupDelaySec(settings);
  if (delaySec === 0) {
    await serializePendingDomains(async () => {
      await ensurePendingDomainsLoaded();
      const res = removePending(pendingDomainCleanups, target, incognito);
      if (!res.changed) return;
      pendingDomainCleanups = res.map;
      await persistPendingDomains();
      armPendingDomainTimers();
    });
    await cleanCookiesForDomain(target, realHost, { incognito });
    return;
  }

  const dueAt = Date.now() + delaySec * 1000;
  await serializePendingDomains(async () => {
    await ensurePendingDomainsLoaded();
    pendingDomainCleanups = upsertPending(pendingDomainCleanups, target, realHost, dueAt, incognito);
    await persistPendingDomains();
    armPendingDomainTimers();
  });
}

async function flushDueDomainCleanups() {
  const due = await serializePendingDomains(async () => {
    await ensurePendingDomainsLoaded();
    const { due: ready, remaining } = partitionDue(pendingDomainCleanups, Date.now());
    pendingDomainCleanups = remaining;
    await persistPendingDomains();
    armPendingDomainTimers();
    return ready;
  });
  if (!due.length) return;

  const settings = await getSyncSettings();
  if (!settings.enabled) return;

  for (const { target, realHost, incognito } of due) {
    if (await isHostnameStillOpen(target, null, incognito)) continue;
    await cleanCookiesForDomain(target, realHost, { incognito });
  }
}

// Re-arm any per-domain grace-period cleanups persisted before SW suspension.
flushDueDomainCleanups().catch(() => {});

// Debounced trigger for the tab-close / navigation sweep, tracked per context
// (regular vs Incognito) so the two never clobber each other.
const pendingSweepTimers = { regular: null, incognito: null };
async function scheduleSweep(tag = 'tab-close-sweep', opts = {}) {
  const settings = await getSyncSettings();
  if (!settings.enabled) return;
  const incognito = !!opts.incognito;
  const bucket = incognito ? 'incognito' : 'regular';
  const alarmName = incognito ? 'pending-cleanup-incognito' : 'pending-cleanup';
  // Coalesce: a fresh trigger supersedes any pending one in the same context.
  if (pendingSweepTimers[bucket]) { clearTimeout(pendingSweepTimers[bucket]); pendingSweepTimers[bucket] = null; }
  const delaySec = resolveCleanupDelaySec(settings);
  if (delaySec === 0) {
    await chrome.alarms.clear(alarmName).catch(() => {});
    await sweepNonOpenCookies(tag, { incognito });
    return;
  }
  const delayMs = delaySec * 1000;
  pendingSweepTimers[bucket] = setTimeout(() => {
    pendingSweepTimers[bucket] = null;
    chrome.alarms.clear(alarmName).catch(() => {});
    sweepNonOpenCookies(tag, { incognito }).catch(() => {});
  }, delayMs);
  // Backstop fires only if the SW is suspended before the timer. Set it a hair
  // past the timer (and never under the ~30s alarm floor) so the timer wins
  // whenever the SW is still alive.
  try {
    await chrome.alarms.create(alarmName, { delayInMinutes: Math.max(0.5, delayMs / 60000 + 0.25) });
  } catch {}
}

async function cleanScheduled() {
  await sweepNonOpenCookies('scheduled-sweep', { incognito: false });
}

// Store-wide sweep: deletes every cookie in the target store whose domain has
// no open tab and isn't whitelisted. Shared by the scheduled alarm, the
// tab-close/navigation triggers, and startup.
async function sweepNonOpenCookies(tag = 'scheduled-sweep', opts = {}) {
  const settings = await getSyncSettings();
  if (!settings.enabled) return 0;

  const incognito = !!opts.incognito;
  const storeId = opts.storeId !== undefined
    ? opts.storeId
    : await resolveStoreId(opts.tabId ?? null, incognito);
  if (!storeId) return 0;

  const tabs = await chrome.tabs.query({});
  const openHosts = new Set();
  for (const t of tabs) {
    if (!!t.incognito !== incognito) continue;
    for (const h of tabHosts(t)) openHosts.add(h);
  }
  const hostHasOpenTab = (host) =>
    !!host && [...openHosts].some(h => h === host || h.endsWith('.' + host));

  // Two calls cover both unpartitioned and partitioned (CHIPS) cookies in this store.
  const [unpart, part] = await Promise.all([
    chrome.cookies.getAll({ storeId }),
    chrome.cookies.getAll({ partitionKey: {}, storeId }).catch(() => []),
  ]);
  const all = unpart.concat(part);
  const seen = new Set();

  const toDelete = [];
  for (const c of all) {
    const bare = c.domain.replace(/^\./, '');
    const pk = c.partitionKey ? JSON.stringify(c.partitionKey) : '';
    const key = `${c.storeId}|${bare}|${c.path}|${c.name}|${pk}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const site = cookiePartitionSite(c);   // '' when unpartitioned
    const isCrossSite = !!site && !isFirstPartyPartitioned(c, site);
    if (isCrossSite) {
      if (hostHasOpenTab(site)) continue;
      // With 3PC removal on, sweep cross-site partitioned trackers even on a
      // whitelisted top-level site; with 3PC removal off, respect the top-level
      // whitelist. Never clear the top-level site's storage for a tracker.
      if (!settings.cleanThirdParty && isWhitelisted(site, settings)) continue;
      toDelete.push({ c, governing: site, clearStorage: false });
      continue;
    }

    const gov = cookieGoverningHost(c);
    if (!gov) continue;
    // Open tab wins over everything (including a delete-rule): never pull a
    // cookie out from under a live session. Otherwise rules + whitelist decide.
    if (hostHasOpenTab(gov)) continue;
    if (!shouldDeleteFirstParty(c.name, gov, settings)) continue;
    // Never wipe origin storage (LocalStorage/IndexedDB/cache/SW) for a
    // whitelisted site where only a per-cookie delete rule (e.g. _ga) fired.
    toDelete.push({ c, governing: gov, clearStorage: !isWhitelisted(gov, settings) });
  }

  let totalDeleted = 0;
  const touchedHosts = new Set();
  for (const { c, governing, clearStorage } of toDelete) {
    const bare = c.domain.replace(/^\./, '');
    const cookiePath = c.path && c.path.startsWith('/') ? c.path : `/${c.path || ''}`;
    const url = `${c.secure ? 'https' : 'http'}://${bare}${cookiePath}`;
    try {
      const removeArgs = { url, name: c.name, storeId: c.storeId };
      if (c.partitionKey) removeArgs.partitionKey = c.partitionKey;
      const removed = await chrome.cookies.remove(removeArgs);
      if (removed) { totalDeleted++; if (clearStorage) touchedHosts.add(governing); }
    } catch {}
  }

  // browsingData cleanup (regular profile only).
  if (!incognito && anyStorageToggleOn(settings)) {
    const closedHosts = await drainPendingHosts();
    const hosts = new Set(touchedHosts);
    for (const h of closedHosts) {
      const bare = stripWww(h);
      if (isWhitelisted(bare, settings) || hostHasOpenTab(bare)) continue;
      hosts.add(h);
    }
    const origins = storageOrigins(hosts);
    if (origins.length && await hasBrowsingData()) {
      try {
        await chrome.browsingData.remove({ origins }, browsingDataTypes(settings));
      } catch {}
    }
  }

  await logDeletion(tag, totalDeleted);
  return totalDeleted;
}

async function cleanAllNonWhitelisted(tag = 'manual-clean-all', opts = {}) {
  const settings = await getSyncSettings();
  const incognito = !!opts.incognito;
  const storeId = opts.storeId !== undefined
    ? opts.storeId
    : await resolveStoreId(opts.tabId ?? null, incognito);
  if (!storeId) return 0;

  const [unpart, part] = await Promise.all([
    chrome.cookies.getAll({ storeId }),
    chrome.cookies.getAll({ partitionKey: {}, storeId }).catch(() => []),
  ]);
  const all = unpart.concat(part);
  let deletedCount = 0;
  const touchedHosts = new Set();
  const seen = new Set();
  for (const c of all) {
    const bareKey = c.domain.replace(/^\./, '');
    const pkKey = c.partitionKey ? JSON.stringify(c.partitionKey) : '';
    const dedupKey = `${c.storeId}|${bareKey}|${c.path}|${c.name}|${pkKey}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const host = cookieGoverningHost(c);
    const site = cookiePartitionSite(c);
    const isCrossSite = !!site && !isFirstPartyPartitioned(c, site);
    if (isCrossSite) {
      if (!settings.cleanThirdParty && isWhitelisted(host, settings)) continue;
    } else {
      if (!shouldDeleteFirstParty(c.name, host, settings)) continue;
    }
    const bare = c.domain.replace(/^\./, '');
    const cookiePath = c.path && c.path.startsWith('/') ? c.path : `/${c.path || ''}`;
    const url = `${c.secure ? 'https' : 'http'}://${bare}${cookiePath}`;
    try {
      const removeArgs = { url, name: c.name, storeId: c.storeId };
      if (c.partitionKey) removeArgs.partitionKey = c.partitionKey;
      const removed = await chrome.cookies.remove(removeArgs);
      // Clear origin storage only for sites being fully cleaned — not a
      // whitelisted host where a delete-rule removed a single cookie, nor a
      // cross-site tracker (its top-level site's storage stays intact).
      if (removed) {
        deletedCount++;
        if (!isCrossSite && !isWhitelisted(host, settings)) touchedHosts.add(host);
      }
    } catch {}
  }

  // browsingData cleanup (regular profile only).
  if (!incognito && anyStorageToggleOn(settings)) {
    const hosts = new Set(touchedHosts);
    const tabHostsList = [...tabUrlCache.values()]
      .filter(e => !e?.incognito && e?.host)
      .map(e => e.host);
    const realHosts = [...tabHostsList, ...(await drainPendingHosts())];
    for (const h of realHosts) {
      const bare = stripWww(h || '');
      if (!bare || !isValidDomain(bare)) continue;
      if (isWhitelisted(bare, settings)) continue;
      hosts.add(h);
    }
    const origins = storageOrigins(hosts);
    if (origins.length && await hasBrowsingData()) {
      try {
        await chrome.browsingData.remove({ origins }, browsingDataTypes(settings));
      } catch {}
    }
  }

  await logDeletion(tag, deletedCount);
  return deletedCount;
}

// === WHITELIST / GREYLIST CHECK ===

function isWhitelisted(hostname, settings) {
  // Pure matching (wildcard + exact + time-boxed greylist) lives in lib/whitelist
  // so it can be unit-tested; here we just strip www and stamp "now".
  return isHostWhitelisted(stripWww(hostname || ''), settings, Date.now());
}

async function pruneGreylist() {
  await serializeWrite(async () => {
    const { greylist = {} } = await chrome.storage.sync.get('greylist');
    const now = Date.now();
    let changed = false;
    for (const k of Object.keys(greylist)) {
      if (!(greylist[k] > now)) { delete greylist[k]; changed = true; }
    }
    if (changed) await chrome.storage.sync.set({ greylist });
  });
}

// === PER-COOKIE RULES (advanced, opt-in) ===
//
// When `enableCookieRules` is on, a domain can carry an ordered list of rules
// — { name: '<pattern>', keep: true|false } — that override the all-or-nothing
// whitelist decision for INDIVIDUAL cookies by name. A `keep` rule protects a
// cookie even on a non-whitelisted site; a `delete` rule wipes a cookie even on
// a whitelisted one. First-match-wins; an unmatched cookie falls back to the
// normal whitelist/open-tab behavior. Patterns support `*` wildcards.
//
// Rules apply only to first-party cookies (governed by their own host). They are
// deliberately NOT consulted for cross-site partitioned (tracker) cookies — those
// are governed by their partition site, where a name match would be a footgun.
//
// The reserved domain key '*' holds GLOBAL rules that apply to EVERY host —
// name-based rules only pay off for the handful of cookies whose names are stable
// across thousands of sites (cf_clearance, _ga, consent cookies), and those are
// exactly the ones you don't want to re-add per domain. Global rules are the
// lowest-precedence layer: a host-specific rule for the same cookie name still
// wins (see rulesForHost), so a per-site override beats the global default.

// GLOBAL_RULES_KEY + rule-matching helpers live in lib/cookie-rules.js;
// COOKIE_RULES_MAX_* caps live in lib/config-sanitize.js (imported above).
const RULE_NAME_MAX = 64;

function cookieRulesTooBig(obj) {
  return utf8JsonBytes(obj) > COOKIE_RULES_MAX_BYTES;
}

// Combined first-party decision: should this cookie be DELETED given rules +
// whitelist? Used by the store-wide sweep and the manual full-clean. The
// per-domain close path makes the same decision inline (it already knows the
// whitelist state of its single target).
function shouldDeleteFirstParty(cookieName, gov, settings) {
  const verdict = ruleVerdict(cookieName, rulesForHost(gov, settings));
  if (verdict === 'keep') return false;
  if (verdict === 'delete') return true;
  return !isWhitelisted(gov, settings);
}

// === COOKIE-RULE WRITERS ===
//
// Edited only from the options page, but funneled through serializeWrite (like
// the whitelist/greylist writers) so a concurrent synced-device write or a
// second open Settings tab can't clobber the rule set with a lost update.

function normalizeRuleName(name) {
  const n = String(name ?? '').trim();
  if (!n || n.length > RULE_NAME_MAX) return null;
  if (/[\s;=]/.test(n)) return null; // cookie names can't contain these; reject junk input
  return n;
}

async function addRuleDomain(domain) {
  if (!isValidDomain(domain)) return 'invalid';
  return serializeWrite(async () => {
    const { cookieRules = {} } = await chrome.storage.sync.get('cookieRules');
    if (cookieRules[domain]) return 'duplicate';
    const domainCount = Object.keys(cookieRules).filter(k => k !== GLOBAL_RULES_KEY).length;
    if (domainCount >= COOKIE_RULES_MAX_DOMAINS) return 'full';
    cookieRules[domain] = [];
    if (cookieRulesTooBig(cookieRules)) { delete cookieRules[domain]; return 'full'; }
    await chrome.storage.sync.set({ cookieRules });
    return 'added';
  });
}

async function removeRuleDomain(domain) {
  return serializeWrite(async () => {
    const { cookieRules = {} } = await chrome.storage.sync.get('cookieRules');
    if (!(domain in cookieRules)) return false;
    delete cookieRules[domain];
    await chrome.storage.sync.set({ cookieRules });
    return true;
  });
}

async function addRule(domain, name, keep) {
  const clean = normalizeRuleName(name);
  if (!clean) return 'invalid';
  return serializeWrite(async () => {
    const { cookieRules = {} } = await chrome.storage.sync.get('cookieRules');
    // The global ('*') bucket has no "Add domain" step, so create it on first use.
    if (domain === GLOBAL_RULES_KEY && !Array.isArray(cookieRules[domain])) {
      cookieRules[domain] = [];
    }
    const list = cookieRules[domain];
    if (!Array.isArray(list)) return 'no-domain';
    if (list.length >= COOKIE_RULES_MAX_PER_DOMAIN) return 'full';
    // Case-insensitive duplicate check: matchCookieName is case-insensitive, so
    // 'SessionID' and 'sessionid' would be redundant (the second never fires).
    const lc = clean.toLowerCase();
    if (list.some(r => r.name.toLowerCase() === lc)) return 'duplicate';
    list.push({ name: clean, keep: !!keep });
    if (cookieRulesTooBig(cookieRules)) { list.pop(); return 'full'; }
    await chrome.storage.sync.set({ cookieRules });
    return 'added';
  });
}

// Remove by name (not array index): the options UI captures a name at render
// time, and matching by name avoids a TOCTOU where a concurrent reorder/remove
// from another tab or synced device would make a stale index delete the wrong
// rule. Names are unique per domain (case-insensitive), so first match is exact.
async function removeRule(domain, name) {
  return serializeWrite(async () => {
    const { cookieRules = {} } = await chrome.storage.sync.get('cookieRules');
    const list = cookieRules[domain];
    if (!Array.isArray(list)) return false;
    const i = list.findIndex(r => r && r.name === name);
    if (i < 0) return false;
    list.splice(i, 1);
    await chrome.storage.sync.set({ cookieRules });
    return true;
  });
}

// === LOGGING + BADGE ===

async function logDeletion(domain, count) {
  if (count <= 0) return;
  await rolloverDayIfNeeded();
  await serializeWrite(async () => {
    const { deletionLog = [], totalCleaned = 0, cleanedToday = 0 } = await chrome.storage.local.get(
      ['deletionLog', 'totalCleaned', 'cleanedToday']
    );
    deletionLog.unshift({ timestamp: Date.now(), domain, count });
    while (deletionLog.length > LOG_MAX_ENTRIES) deletionLog.pop();
    await chrome.storage.local.set({
      deletionLog,
      totalCleaned: totalCleaned + count,
      cleanedToday: cleanedToday + count,
    });
  });
  // totalCleaned/cleanedToday are kept for the popup + options stats only; the
  // toolbar badge no longer reflects them (see updateBadge).
}

async function updateBadge() {
  // We deliberately do NOT show a running cookie/cleaned count — it races to
  // "999+" within a day and carries no actionable signal (per user feedback).
  // The only badge state kept is "OFF", which tells the user auto-cleanup is
  // paused; everything else stays clear, with whitelist status conveyed by the
  // toolbar icon instead (see updateActionIcon).
  const { enabled = true } = await chrome.storage.sync.get('enabled');
  if (!enabled) {
    try { await chrome.action.setBadgeText({ text: 'OFF' }); } catch {}
    try { await chrome.action.setBadgeBackgroundColor({ color: BADGE_DISABLED_COLOR }); } catch {}
    if (chrome.action.setBadgeTextColor) {
      try { await chrome.action.setBadgeTextColor({ color: '#ffffff' }); } catch {}
    }
    return;
  }
  try { await chrome.action.setBadgeText({ text: '' }); } catch {}
}

// === TOOLBAR ICON INDICATOR ===
//
// Like Cookie AutoDelete, the toolbar icon signals whether the active tab's
// site is protected (whitelisted or greylisted). We render a "protected"
// variant once — the base cookie icon with a small green check badge in the
// corner — and swap it in per-tab. The variant is built at runtime with
// OffscreenCanvas so we don't ship extra PNG assets that can drift from the
// base icon.

const ICON_SIZES = [16, 48];
let protectedIconCache = null;        // { 16: ImageData, 48: ImageData } once built
let protectedIconBuildPromise = null; // de-dupes concurrent builds

async function buildProtectedIcons() {
  if (protectedIconCache) return protectedIconCache;
  if (protectedIconBuildPromise) return protectedIconBuildPromise;
  protectedIconBuildPromise = (async () => {
    const out = {};
    for (const size of ICON_SIZES) {
      try {
        const resp = await fetch(chrome.runtime.getURL(`icons/${size}_${size}.png`));
        const bitmap = await createImageBitmap(await resp.blob());
        const canvas = new OffscreenCanvas(size, size);
        const ctx = canvas.getContext('2d');
        ctx.drawImage(bitmap, 0, 0, size, size);

        // Green check badge, bottom-right. White ring keeps it legible against
        // the cookie's tan/brown regardless of where it lands.
        const r = size * 0.36;
        const cx = size - r - size * 0.02;
        const cy = size - r - size * 0.02;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.beginPath();
        ctx.arc(cx, cy, r * 0.8, 0, 2 * Math.PI);
        ctx.fillStyle = '#16a34a';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = Math.max(1.2, size * 0.075);
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        ctx.moveTo(cx - r * 0.4, cy + r * 0.02);
        ctx.lineTo(cx - r * 0.08, cy + r * 0.36);
        ctx.lineTo(cx + r * 0.44, cy - r * 0.34);
        ctx.stroke();

        out[size] = ctx.getImageData(0, 0, size, size);
      } catch {}
    }
    // Only cache if we got at least one size; otherwise allow a later retry.
    if (Object.keys(out).length) protectedIconCache = out;
    protectedIconBuildPromise = null;
    return out;
  })();
  return protectedIconBuildPromise;
}

async function updateActionIcon(tabId, url) {
  if (!Number.isInteger(tabId)) return;
  const host = stripWww(httpHostname(url || '') || '');
  let protectedSite = false;
  if (host) {
    const settings = await getSyncSettings();
    // Only indicate "protected" while cleanup is enabled. When disabled, the
    // 'OFF' badge already occupies the icon (and nothing is being cleaned), so
    // overlaying the whitelist check would collide with it and mislead.
    protectedSite = settings.enabled !== false && isWhitelisted(host, settings);
  }
  try {
    if (protectedSite) {
      const icons = await buildProtectedIcons();
      const imageData = {};
      for (const size of ICON_SIZES) if (icons[size]) imageData[size] = icons[size];
      if (Object.keys(imageData).length) {
        await chrome.action.setIcon({ tabId, imageData });
        return;
      }
    }
    // Not protected (or variant unavailable) — restore the default icon. Passing
    // a path resets any previously-set per-tab imageData.
    await chrome.action.setIcon({
      tabId,
      path: { 16: 'icons/16_16.png', 48: 'icons/48_48.png' },
    });
  } catch {}
}

// Refresh the icon for every currently-visible (active) tab across all windows.
// Cheap — there's one active tab per window — and only triggered on list edits.
async function refreshVisibleActionIcons() {
  try {
    const tabs = await chrome.tabs.query({ active: true });
    for (const t of tabs) await updateActionIcon(t.id, t.url);
  } catch {}
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await updateActionIcon(tabId, tab.url);
    await updateWhitelistMenu(tab.url);
  } catch {}
});

// Switching focus between browser windows doesn't fire tabs.onActivated; keep
// the global context menu in sync with whichever window is focused.
if (chrome.windows?.onFocusChanged) {
  chrome.windows.onFocusChanged.addListener((windowId) => {
    if (windowId === chrome.windows.WINDOW_ID_NONE) return;
    refreshWhitelistMenuForActiveTab().catch(() => {});
  });
}

// === WHITELIST / GREYLIST WRITERS ===
// isValidDomain lives in lib/domains.js (imported above).

// Returns a status string ('added' | 'duplicate' | 'covered' | 'full' |
// 'public-suffix' | 'invalid') so the popup/options/welcome UIs can report
// outcomes accurately. All list mutations funnel through serializeWrite.
async function getWhitelistLists() {
  const { whitelist = [], whitelistExact = [] } = await chrome.storage.sync.get(['whitelist', 'whitelistExact']);
  return {
    whitelist: Array.isArray(whitelist) ? whitelist : [],
    whitelistExact: Array.isArray(whitelistExact) ? whitelistExact : [],
  };
}

// Add a WILDCARD entry (covers the host + all its subdomains). Coverage/pruning
// logic lives in lib/whitelist (planAddWildcard); here we enforce public-suffix
// safety + storage.sync's 8 KB/item byte budget.
async function addToWhitelist(domain) {
  if (!isValidDomain(domain)) return 'invalid';
  if (MULTI_SUFFIXES.has(domain)) return 'public-suffix';
  return serializeWrite(async () => {
    const p = planAddWildcard(await getWhitelistLists(), domain, WHITELIST_MAX_ENTRIES);
    if (p.result !== 'added') return p.result;
    if (utf8JsonBytes(p.whitelist) > SYNC_ITEM_MAX_BYTES) return 'full';
    await chrome.storage.sync.set({ whitelist: p.whitelist, whitelistExact: p.whitelistExact });
    return 'added';
  });
}

// Add an EXACT entry (covers ONLY that host, never its subdomains).
async function addToWhitelistExact(host) {
  if (!isValidDomain(host)) return 'invalid';
  return serializeWrite(async () => {
    const p = planAddExact(await getWhitelistLists(), host, WHITELIST_MAX_ENTRIES);
    if (p.result !== 'added') return p.result;
    if (utf8JsonBytes(p.whitelistExact) > SYNC_ITEM_MAX_BYTES) return 'full';
    await chrome.storage.sync.set({ whitelistExact: p.whitelistExact });
    return 'added';
  });
}

// Remove a whitelist entry. exact=true removes `domain` verbatim (the options
// list, where each row is a stored entry). exact=false (the popup's "Remove
// from whitelist") removes the entry that actually protects `domain`, which may
// be a PARENT domain — whitelisting google.com protects mail.google.com, so
// removing from mail.google.com must drop google.com. Returns the removed entry
// or null.
async function removeFromWhitelist(domain, exact = false) {
  const host = exact ? domain : stripWww(domain || '');
  if (!host) return null;
  return serializeWrite(async () => {
    const p = planRemove(await getWhitelistLists(), host, exact);
    if (!p.removed) return null;
    const patch = {};
    if (p.whitelist) patch.whitelist = p.whitelist;
    if (p.whitelistExact) patch.whitelistExact = p.whitelistExact;
    await chrome.storage.sync.set(patch);
    return p.removed;
  });
}

// Remove an EXACT-list entry verbatim (the options list's exact rows).
async function removeFromWhitelistExact(host) {
  if (!host) return null;
  return serializeWrite(async () => {
    const { whitelistExact = [] } = await chrome.storage.sync.get('whitelistExact');
    const ex = Array.isArray(whitelistExact) ? whitelistExact : [];
    if (!ex.includes(host)) return null;
    await chrome.storage.sync.set({ whitelistExact: ex.filter(d => d !== host) });
    return host;
  });
}

async function removeFromGreylist(domain) {
  if (!domain) return false;
  return serializeWrite(async () => {
    const { greylist = {} } = await chrome.storage.sync.get('greylist');
    if (!(domain in greylist)) return false;
    delete greylist[domain];
    await chrome.storage.sync.set({ greylist });
    return true;
  });
}

async function addToGreylist(domain) {
  if (!isValidDomain(domain)) return 'invalid';
  return serializeWrite(async () => {
    const { greylist = {}, greylistDurationDays = 7 } = await chrome.storage.sync.get(
      ['greylist', 'greylistDurationDays']
    );
    const next = { ...(greylist && typeof greylist === 'object' && !Array.isArray(greylist) ? greylist : {}) };
    next[domain] = Date.now() + greylistDurationDays * 86400 * 1000;
    // Evict oldest entries if over the entry cap OR chrome.storage.sync's byte budget.
    const evictOldest = () => {
      let oldestKey = null, oldestExp = Infinity;
      for (const k of Object.keys(next)) {
        if (k === domain) continue;
        if (next[k] < oldestExp) { oldestExp = next[k]; oldestKey = k; }
      }
      if (!oldestKey) return false;
      delete next[oldestKey];
      return true;
    };
    while (Object.keys(next).length > GREYLIST_MAX_ENTRIES) {
      if (!evictOldest()) break;
    }
    while (utf8JsonBytes(next) > SYNC_ITEM_MAX_BYTES) {
      if (!evictOldest()) return 'full';
    }
    await chrome.storage.sync.set({ greylist: next });
    return 'added';
  });
}

// === CONTEXT MENU ===

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!tab?.url) return;
  const realHost = httpHostname(tab.url) || '';
  const host = stripWww(realHost);
  if (!host) return;
  if (info.menuItemId === 'whitelist-site') {
    // "Only this host" → exact entry (does NOT cover subdomains).
    await addToWhitelistExact(host);
  } else if (info.menuItemId === 'whitelist-domain') {
    // "All of <domain>" → wildcard entry for the registrable domain (covers
    // subdomains). Re-derived from the clicked tab so a stale menu title can't
    // target the wrong host; falls back to the exact host if unresolved.
    await addToWhitelist(registrableDomain(host) || host);
  } else if (info.menuItemId === 'unwhitelist-site') {
    // Mirror the popup's "Remove from whitelist": exact=false drops the entry
    // that actually protects this host, which may be a parent domain.
    await removeFromWhitelist(host);
  } else if (info.menuItemId === 'force-clean') {
    // Per-site manual clean, scoped to the clicked tab's cookie store.
    const count = await manualSiteClean(host, realHost, { incognito: !!tab.incognito, tabId: tab.id });
    if (count > 0) maybeShowRating(tab.id);
  }
});

// === KEYBOARD COMMANDS ===

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-cleanup') {
    await serializeWrite(async () => {
      const { enabled = true } = await chrome.storage.sync.get('enabled');
      await chrome.storage.sync.set({ enabled: !enabled });
    });
  } else if (command === 'whitelist-current-site') {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.url) return;
    const host = stripWww(httpHostname(tab.url) || '');
    if (!host) return;
    await addToWhitelist(host);
  } else if (command === 'force-clean-now') {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const count = await cleanAllNonWhitelisted('manual-clean-all', { incognito: !!tab?.incognito, tabId: tab?.id ?? null });
    if (count > 0) maybeShowRating(tab?.id ?? null);
  }
});

// === MESSAGE LISTENER ===

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Rating widget events are synchronous fire-and-forget — handle inline
  // and signal "no async response" by returning false.
  if (msg?.type === 'rw:event') {
    if (globalThis.RatingWidget) globalThis.RatingWidget.bg.handleMessage(msg);
    return false;
  }
  (async () => {
    try {
      if (msg?.action === 'force-clean' && msg.hostname) {
        const cleanOpts = {
          incognito: !!msg.incognito,
          tabId: Number.isInteger(msg.tabId) ? msg.tabId : null,
        };
        if (typeof msg.storeId === 'string') cleanOpts.storeId = msg.storeId;
        const count = await manualSiteClean(stripWww(msg.hostname), msg.hostname, cleanOpts);
        sendResponse({ ok: true, count });
        if (count > 0) maybeShowRating(cleanOpts.tabId);
      } else if (msg?.action === 'force-clean-all') {
        const cleanOpts = {
          incognito: !!msg.incognito,
          tabId: Number.isInteger(msg.tabId) ? msg.tabId : null,
        };
        if (typeof msg.storeId === 'string') cleanOpts.storeId = msg.storeId;
        const count = await cleanAllNonWhitelisted('manual-clean-all', cleanOpts);
        sendResponse({ ok: true, count });
        if (count > 0) maybeShowRating(cleanOpts.tabId);
      } else if (msg?.action === 'add-greylist' && msg.hostname) {
        const result = await addToGreylist(normalizeDomainInput(msg.hostname));
        sendResponse({ ok: true, result });
      } else if (msg?.action === 'add-whitelist' && msg.hostname) {
        const result = await addToWhitelist(normalizeDomainInput(msg.hostname));
        sendResponse({ ok: true, result });
      } else if (msg?.action === 'add-whitelist-exact' && msg.hostname) {
        const result = await addToWhitelistExact(normalizeDomainInput(msg.hostname));
        sendResponse({ ok: true, result });
      } else if (msg?.action === 'remove-whitelist' && msg.hostname) {
        const removed = await removeFromWhitelist(msg.hostname, !!msg.exact);
        sendResponse({ ok: true, removed });
      } else if (msg?.action === 'remove-whitelist-exact' && msg.hostname) {
        const removed = await removeFromWhitelistExact(msg.hostname);
        sendResponse({ ok: true, removed });
      } else if (msg?.action === 'remove-greylist' && msg.hostname) {
        const removed = await removeFromGreylist(msg.hostname);
        sendResponse({ ok: true, removed });
      } else if (msg?.action === 'rule-add-domain' && msg.domain) {
        const result = await addRuleDomain(normalizeDomainInput(msg.domain));
        sendResponse({ ok: true, result });
      } else if (msg?.action === 'rule-remove-domain' && msg.domain) {
        const removed = await removeRuleDomain(msg.domain);
        sendResponse({ ok: true, removed });
      } else if (msg?.action === 'rule-add' && msg.domain) {
        const result = await addRule(msg.domain, msg.name, !!msg.keep);
        sendResponse({ ok: true, result });
      } else if (msg?.action === 'rule-remove' && msg.domain) {
        const removed = await removeRule(msg.domain, msg.name);
        sendResponse({ ok: true, removed });
      } else {
        sendResponse({ ok: false, error: 'unknown action' });
      }
    } catch (e) {
      sendResponse({ ok: false, error: String(e?.message || e) });
    }
  })();
  return true;
});

// === STORAGE LISTENER ===

chrome.storage.onChanged.addListener(async (changes, areaName) => {
  if (areaName === 'sync') {
    if (changes.scheduledCleanupMinutes) await rescheduleAlarm();
    // Toggling enabled swaps the 'OFF' badge AND the per-tab protected icon
    // (the check is suppressed while OFF), so refresh both together.
    if (changes.enabled) { await updateBadge(); await refreshVisibleActionIcons(); }
    // Whitelist/greylist membership drives the toolbar icon indicator. A change
    // here (popup, options import, context menu, keyboard shortcut) can flip the
    // active tab's protected state, so refresh the visible icons.
    if (changes.whitelist || changes.whitelistExact || changes.greylist) await refreshVisibleActionIcons();
    // A whitelist change also flips the active tab's context-menu between the
    // add-items and "Remove from whitelist", so keep the menu in sync too.
    if (changes.whitelist || changes.whitelistExact) await refreshWhitelistMenuForActiveTab();
  }
});

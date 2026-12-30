import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeSyncConfig,
  sanitizeLocalConfig,
  SYNC_ITEM_MAX_BYTES,
  COOKIE_RULES_MAX_BYTES,
  GREYLIST_MAX_ENTRIES,
  utf8JsonBytes,
} from '../lib/config-sanitize.js';

test('sanitizeSyncConfig: normalizes domains, drops public suffixes & invalid entries, dedupes', () => {
  const out = sanitizeSyncConfig({
    whitelist: [
      'Example.COM',
      'https://www.GitHub.com/foo',
      'example.com.',       // duplicate after normalization
      'co.uk',              // public suffix → dropped
      'co.uk.',             // trailing-dot public suffix → dropped
      'github.io',          // private hosting suffix → dropped
      'bad host.com',       // invalid → dropped
      'localhost',          // valid local dev host
    ],
    whitelistExact: [
      'MAIL.Example.COM',   // covered by imported wildcard example.com → dropped
      'www.ExactOnly.org.', // normalized to exactonly.org
      'exactonly.org',      // duplicate → dropped
    ],
  });

  assert.deepEqual(out.whitelist, ['example.com', 'github.com', 'localhost']);
  assert.deepEqual(out.whitelistExact, ['exactonly.org']);
});

test('sanitizeSyncConfig: clamps numeric settings to safe bounds', () => {
  const out = sanitizeSyncConfig({
    cleanupDelaySeconds: 99999,
    scheduledCleanupMinutes: -50,
    greylistDurationDays: 0,
  });
  assert.equal(out.cleanupDelaySeconds, 300);
  assert.equal(out.scheduledCleanupMinutes, 0);
  assert.equal(out.greylistDurationDays, 1);

  const out2 = sanitizeSyncConfig({
    cleanupDelaySeconds: -5,
    scheduledCleanupMinutes: 999999,
    greylistDurationDays: 9999,
  });
  assert.equal(out2.cleanupDelaySeconds, 0);
  assert.equal(out2.scheduledCleanupMinutes, 10080);
  assert.equal(out2.greylistDurationDays, 365);
});

test('sanitizeSyncConfig: enforces greylist entry cap, byte budget, expiry bounds, and normalization', () => {
  const now = 1_700_000_000_000;
  const rawGrey = {
    'WWW.Expired.com': now - 1000,                  // expired → dropped
    'too-far.com': now + 400 * 86400 * 1000,        // >1y → dropped
    'bad host.com': now + 10_000,                   // invalid → dropped
  };
  for (let i = 0; i < 250; i++) {
    rawGrey[`Site-${i}.example.com`] = now + (i + 1) * 60_000;
  }

  const out = sanitizeSyncConfig({ greylist: rawGrey }, now);
  const keys = Object.keys(out.greylist);
  assert.ok(keys.length <= GREYLIST_MAX_ENTRIES, `capped at ${GREYLIST_MAX_ENTRIES}`);
  assert.ok(utf8JsonBytes(out.greylist) <= SYNC_ITEM_MAX_BYTES, 'within byte budget');
  assert.ok(keys.includes('site-249.example.com'), 'freshest expiry kept');
  assert.ok(!keys.includes('site-0.example.com'), 'oldest evicted when over cap');
  assert.ok(!keys.includes('expired.com'));
  assert.ok(!keys.includes('too-far.com'));
});

test('sanitizeSyncConfig: enforces byte budget on long whitelist entries', () => {
  const huge = [];
  for (let i = 0; i < 500; i++) {
    huge.push(`very-long-subdomain-name-${String(i).padStart(4, '0')}.example-corporation-domain.com`);
  }
  const out = sanitizeSyncConfig({ whitelist: huge });
  assert.ok(out.whitelist.length > 0 && out.whitelist.length < 500);
  assert.ok(utf8JsonBytes(out.whitelist) <= SYNC_ITEM_MAX_BYTES);
});

test('sanitizeSyncConfig: preserves global "*" cookie rules even with 50 domains and enforces byte budget', () => {
  const cr = {};
  for (let i = 0; i < 55; i++) {
    cr[`Domain-${i}.com`] = [{ name: 'sid', keep: true }];
  }
  cr['*'] = [{ name: 'cf_clearance', keep: true }, { name: 'CF_CLEARANCE', keep: false }];

  const out = sanitizeSyncConfig({ cookieRules: cr });
  assert.deepEqual(out.cookieRules['*'], [{ name: 'cf_clearance', keep: true }]);
  const nonGlobal = Object.keys(out.cookieRules).filter(k => k !== '*');
  assert.equal(nonGlobal.length, 50);
  assert.ok(nonGlobal.every(d => d === d.toLowerCase()));
  assert.ok(utf8JsonBytes(out.cookieRules) <= COOKIE_RULES_MAX_BYTES);
});

test('sanitizeLocalConfig: validates fields and preserves optional dayKey', () => {
  const out = sanitizeLocalConfig({
    totalCleaned: 42.9,
    cleanedToday: -3,
    dayKey: '2026-12-30',
    deletionLog: [
      { timestamp: 100, domain: 'example.com', count: 2 },
      { timestamp: NaN, domain: 'bad.com', count: 1 },
    ],
  });
  assert.equal(out.totalCleaned, 42);
  assert.equal(out.cleanedToday, undefined);
  assert.equal(out.dayKey, '2026-12-30');
  assert.deepEqual(out.deletionLog, [{ timestamp: 100, domain: 'example.com', count: 2 }]);
  assert.equal(sanitizeLocalConfig({ dayKey: 'not-a-date' }).dayKey, undefined);
});

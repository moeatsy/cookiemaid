import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizePendingMap,
  upsertPending,
  removePending,
  cancelMatchingPending,
  partitionDue,
  nextDelayMs,
} from '../lib/pending-cleanups.js';

test('sanitizePendingMap: keeps valid entries and drops malformed ones', () => {
  assert.deepEqual(sanitizePendingMap(null), {});
  assert.deepEqual(sanitizePendingMap([]), {});
  assert.deepEqual(sanitizePendingMap('bad'), {});

  const cleaned = sanitizePendingMap({
    'example.com': { realHost: 'www.example.com', dueAt: 1000 },
    'fallback.org': { dueAt: 2000 }, // missing realHost falls back to target
    'bad-due.com': { realHost: 'bad-due.com', dueAt: NaN },
    'bad-entry.com': null,
    '': { realHost: 'x', dueAt: 3000 },
  });
  assert.deepEqual(cleaned, {
    'example.com': { realHost: 'www.example.com', dueAt: 1000 },
    'fallback.org': { realHost: 'fallback.org', dueAt: 2000 },
  });
});

test('upsertPending: adds distinct targets and refreshes deadline on re-close', () => {
  let map = {};
  map = upsertPending(map, 'a.com', 'www.a.com', 10_000);
  map = upsertPending(map, 'b.com', 'b.com', 12_000);
  assert.deepEqual(map, {
    'a.com': { realHost: 'www.a.com', dueAt: 10_000 },
    'b.com': { realHost: 'b.com', dueAt: 12_000 },
  });

  // Re-closing a.com refreshes its deadline without disturbing b.com.
  map = upsertPending(map, 'a.com', 'a.com', 20_000);
  assert.deepEqual(map, {
    'a.com': { realHost: 'a.com', dueAt: 20_000 },
    'b.com': { realHost: 'b.com', dueAt: 12_000 },
  });
});

test('removePending: removes exact target and reports whether anything changed', () => {
  const initial = { 'a.com': { realHost: 'a.com', dueAt: 100 } };
  const miss = removePending(initial, 'b.com');
  assert.equal(miss.changed, false);
  assert.deepEqual(miss.map, initial);

  const hit = removePending(initial, 'a.com');
  assert.equal(hit.changed, true);
  assert.deepEqual(hit.map, {});
});

test('cancelMatchingPending: cancels exact host or parent target on subdomain reopen', () => {
  const initial = {
    'example.com': { realHost: 'www.example.com', dueAt: 5000 },
    'forum.vivaldi.net': { realHost: 'forum.vivaldi.net', dueAt: 6000 },
    'notexample.com': { realHost: 'notexample.com', dueAt: 7000 },
  };

  // Reopening sub.example.com cancels example.com, NOT notexample.com or forum.vivaldi.net.
  const r1 = cancelMatchingPending(initial, 'sub.example.com');
  assert.equal(r1.changed, true);
  assert.deepEqual(Object.keys(r1.map).sort(), ['forum.vivaldi.net', 'notexample.com']);

  // Reopening an unrelated host changes nothing.
  const r2 = cancelMatchingPending(r1.map, 'unrelated.org');
  assert.equal(r2.changed, false);
  assert.equal(r2.map, r1.map);

  // Reopening exact host cancels it.
  const r3 = cancelMatchingPending(r1.map, 'forum.vivaldi.net');
  assert.equal(r3.changed, true);
  assert.deepEqual(Object.keys(r3.map), ['notexample.com']);
});

test('partitionDue: splits due vs future entries and sorts due earliest-first', () => {
  const map = {
    'later.com': { realHost: 'later.com', dueAt: 5000 },
    'second.com': { realHost: 'www.second.com', dueAt: 3000 },
    'first.com': { realHost: 'first.com', dueAt: 1000 },
  };
  const { due, remaining } = partitionDue(map, 3000);
  assert.deepEqual(due, [
    { target: 'first.com', realHost: 'first.com', dueAt: 1000 },
    { target: 'second.com', realHost: 'www.second.com', dueAt: 3000 },
  ]);
  assert.deepEqual(remaining, {
    'later.com': { realHost: 'later.com', dueAt: 5000 },
  });
});

test('nextDelayMs: returns earliest remaining delay, clamped at 0, or null when empty', () => {
  assert.equal(nextDelayMs({}, 1000), null);
  assert.equal(nextDelayMs({
    'b.com': { realHost: 'b.com', dueAt: 8000 },
    'a.com': { realHost: 'a.com', dueAt: 5000 },
  }, 3000), 2000);
  assert.equal(nextDelayMs({
    'overdue.com': { realHost: 'overdue.com', dueAt: 1000 },
  }, 3000), 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pendingKey,
  sanitizePendingMap,
  upsertPending,
  removePending,
  cancelMatchingPending,
  partitionDue,
  nextDelayMs,
} from '../lib/pending-cleanups.js';

test('sanitizePendingMap: keeps valid entries, migrates legacy shape, drops malformed', () => {
  assert.deepEqual(sanitizePendingMap(null), {});
  assert.deepEqual(sanitizePendingMap([]), {});
  assert.deepEqual(sanitizePendingMap('bad'), {});

  const cleaned = sanitizePendingMap({
    'example.com': { realHost: 'www.example.com', dueAt: 1000 },
    'inc:secret.com': { target: 'secret.com', realHost: 'secret.com', dueAt: 1500, incognito: true },
    'fallback.org': { dueAt: 2000 },
    'bad-due.com': { realHost: 'bad-due.com', dueAt: NaN },
    'bad-entry.com': null,
    '': { realHost: 'x', dueAt: 3000 },
  });
  assert.deepEqual(cleaned, {
    'example.com': { target: 'example.com', realHost: 'www.example.com', dueAt: 1000, incognito: false },
    'inc:secret.com': { target: 'secret.com', realHost: 'secret.com', dueAt: 1500, incognito: true },
    'fallback.org': { target: 'fallback.org', realHost: 'fallback.org', dueAt: 2000, incognito: false },
  });
});

test('upsertPending: adds distinct targets, isolates incognito, refreshes deadline on re-close', () => {
  let map = {};
  map = upsertPending(map, 'a.com', 'www.a.com', 10_000, false);
  map = upsertPending(map, 'a.com', 'a.com', 11_000, true);
  map = upsertPending(map, 'b.com', 'b.com', 12_000, false);
  assert.equal(Object.keys(map).length, 3);
  assert.equal(map[pendingKey('a.com', false)].dueAt, 10_000);
  assert.equal(map[pendingKey('a.com', true)].dueAt, 11_000);

  // Re-closing regular a.com refreshes regular only, leaving incognito a.com and b.com intact.
  map = upsertPending(map, 'a.com', 'a.com', 20_000, false);
  assert.equal(map[pendingKey('a.com', false)].dueAt, 20_000);
  assert.equal(map[pendingKey('a.com', true)].dueAt, 11_000);
  assert.equal(map[pendingKey('b.com', false)].dueAt, 12_000);
});

test('removePending: removes exact target in matching context only', () => {
  let initial = upsertPending({}, 'a.com', 'a.com', 100, false);
  initial = upsertPending(initial, 'a.com', 'a.com', 200, true);

  const miss = removePending(initial, 'b.com', false);
  assert.equal(miss.changed, false);

  const hit = removePending(initial, 'a.com', false);
  assert.equal(hit.changed, true);
  assert.deepEqual(Object.keys(hit.map), ['inc:a.com']);
});

test('cancelMatchingPending: cancels exact/parent target only in matching incognito context', () => {
  let initial = {};
  initial = upsertPending(initial, 'example.com', 'www.example.com', 5000, false);
  initial = upsertPending(initial, 'example.com', 'www.example.com', 5500, true);
  initial = upsertPending(initial, 'forum.vivaldi.net', 'forum.vivaldi.net', 6000, false);
  initial = upsertPending(initial, 'notexample.com', 'notexample.com', 7000, false);

  // Reopening sub.example.com in regular profile cancels regular example.com,
  // NOT incognito example.com, NOT notexample.com, NOT forum.vivaldi.net.
  const r1 = cancelMatchingPending(initial, 'sub.example.com', false);
  assert.equal(r1.changed, true);
  assert.deepEqual(Object.keys(r1.map).sort(), ['forum.vivaldi.net', 'inc:example.com', 'notexample.com']);

  // Reopening an unrelated host changes nothing.
  const r2 = cancelMatchingPending(r1.map, 'unrelated.org', false);
  assert.equal(r2.changed, false);
  assert.equal(r2.map, r1.map);

  // Reopening example.com in incognito cancels the incognito entry.
  const r3 = cancelMatchingPending(r1.map, 'example.com', true);
  assert.equal(r3.changed, true);
  assert.deepEqual(Object.keys(r3.map).sort(), ['forum.vivaldi.net', 'notexample.com']);
});

test('partitionDue: splits due vs future entries and sorts due earliest-first', () => {
  let map = {};
  map = upsertPending(map, 'later.com', 'later.com', 5000, false);
  map = upsertPending(map, 'second.com', 'www.second.com', 3000, true);
  map = upsertPending(map, 'first.com', 'first.com', 1000, false);
  const { due, remaining } = partitionDue(map, 3000);
  assert.deepEqual(due, [
    { target: 'first.com', realHost: 'first.com', dueAt: 1000, incognito: false },
    { target: 'second.com', realHost: 'www.second.com', dueAt: 3000, incognito: true },
  ]);
  assert.deepEqual(Object.keys(remaining), ['later.com']);
});

test('nextDelayMs: returns earliest remaining delay, clamped at 0, or null when empty', () => {
  assert.equal(nextDelayMs({}, 1000), null);
  let map = upsertPending({}, 'b.com', 'b.com', 8000);
  map = upsertPending(map, 'a.com', 'a.com', 5000);
  assert.equal(nextDelayMs(map, 3000), 2000);
  assert.equal(nextDelayMs(upsertPending({}, 'overdue.com', 'overdue.com', 1000), 3000), 0);
});

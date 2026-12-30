import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stripWww,
  safeHostname,
  httpHostname,
  isValidDomain,
  normalizeDomainInput,
  storageOrigins,
} from '../lib/domains.js';

test('stripWww: drops leading www. and a trailing FQDN dot', () => {
  assert.equal(stripWww('www.example.com'), 'example.com');
  assert.equal(stripWww('example.com.'), 'example.com');       // FQDN trailing dot
  assert.equal(stripWww('www.example.com.'), 'example.com');   // both
  assert.equal(stripWww('example.com'), 'example.com');        // unchanged
  assert.equal(stripWww('edition.cnn.com'), 'edition.cnn.com'); // non-www subdomain kept
  assert.equal(stripWww('www2.example.com'), 'www2.example.com'); // only exact "www." prefix
  assert.equal(stripWww(''), '');
  assert.equal(stripWww(null), '');
  assert.equal(stripWww(undefined), '');
});

test('safeHostname: extracts hostname, null on garbage', () => {
  assert.equal(safeHostname('https://www.example.com/path?q=1'), 'www.example.com');
  assert.equal(safeHostname('http://sub.example.co.uk'), 'sub.example.co.uk');
  assert.equal(safeHostname('https://example.com:8443/'), 'example.com'); // port stripped
  assert.equal(safeHostname('not a url'), null);
  assert.equal(safeHostname(''), null);
  assert.equal(safeHostname('chrome://extensions'), 'extensions');
});

test('httpHostname: accepts http(s) only, returns null on internal browser schemes', () => {
  assert.equal(httpHostname('https://www.example.com/path'), 'www.example.com');
  assert.equal(httpHostname('http://localhost:3000/app'), 'localhost');
  assert.equal(httpHostname('http://[::1]:8080/'), '[::1]');
  assert.equal(httpHostname('chrome://extensions'), null);
  assert.equal(httpHostname('vivaldi://settings'), null);
  assert.equal(httpHostname('brave://settings'), null);
  assert.equal(httpHostname('opera://settings'), null);
  assert.equal(httpHostname('edge://settings'), null);
  assert.equal(httpHostname('chrome-extension://abcdef/options.html'), null);
  assert.equal(httpHostname('file:///Users/test/index.html'), null);
  assert.equal(httpHostname('about:blank'), null);
  assert.equal(httpHostname('not a url'), null);
});

test('isValidDomain: accepts domains, localhost, IPv4, IPv6; rejects junk', () => {
  assert.equal(isValidDomain('example.com'), true);
  assert.equal(isValidDomain('sub.example.co.uk'), true);
  assert.equal(isValidDomain('localhost'), true);
  assert.equal(isValidDomain('127.0.0.1'), true);
  assert.equal(isValidDomain('[::1]'), true);

  assert.equal(isValidDomain('extensions'), false);
  assert.equal(isValidDomain('.example.com'), false);
  assert.equal(isValidDomain('example.com.'), false);
  assert.equal(isValidDomain('a..b.com'), false);
  assert.equal(isValidDomain('foo bar.com'), false);
  assert.equal(isValidDomain('example.com?a=1'), false);
  assert.equal(isValidDomain('example.com#frag'), false);
  assert.equal(isValidDomain('user@example.com'), false);
  assert.equal(isValidDomain(''), false);
  assert.equal(isValidDomain('a'.repeat(254) + '.com'), false);
});

test('normalizeDomainInput: lowercases, strips scheme/path/query/port/www/trailing dot', () => {
  assert.equal(normalizeDomainInput('  HTTPS://WWW.Example.COM/path?x=1#y  '), 'example.com');
  assert.equal(normalizeDomainInput('www.GitHub.com.'), 'github.com');
  assert.equal(normalizeDomainInput('co.uk.'), 'co.uk');
  assert.equal(normalizeDomainInput('example.com:8443/foo'), 'example.com');
  assert.equal(normalizeDomainInput('example.com?query=1'), 'example.com');
  assert.equal(normalizeDomainInput('example.com#hash'), 'example.com');
  assert.equal(normalizeDomainInput('http://localhost:3000/'), 'localhost');
  assert.equal(normalizeDomainInput('localhost:5173/app'), 'localhost');
  assert.equal(normalizeDomainInput('[::1]:3000/test'), '[::1]');
  assert.equal(normalizeDomainInput('   '), '');
});

test('storageOrigins: expands normal domains; never prepends www. to IP/localhost; skips invalid', () => {
  assert.deepEqual(storageOrigins(['www.google.com']).sort(), [
    'http://google.com', 'http://www.google.com',
    'https://google.com', 'https://www.google.com',
  ]);
  assert.deepEqual(storageOrigins(['forum.vivaldi.net']).sort(), [
    'http://forum.vivaldi.net', 'http://www.forum.vivaldi.net',
    'https://forum.vivaldi.net', 'https://www.forum.vivaldi.net',
  ]);
  // Special hosts must NOT get invalid www.[::1] / www.127.0.0.1 / www.localhost variants.
  assert.deepEqual(storageOrigins(['[::1]']).sort(), ['http://[::1]', 'https://[::1]']);
  assert.deepEqual(storageOrigins(['127.0.0.1']).sort(), ['http://127.0.0.1', 'https://127.0.0.1']);
  assert.deepEqual(storageOrigins(['localhost']).sort(), ['http://localhost', 'https://localhost']);
  // Pseudo-hosts / malformed strings are dropped rather than poisoning the batch.
  assert.deepEqual(storageOrigins(['extensions', 'bad host', '', 'example.com']).sort(), [
    'http://example.com', 'http://www.example.com',
    'https://example.com', 'https://www.example.com',
  ]);
});

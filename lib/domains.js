// Foundational host helpers — pure, no chrome.* — shared by the background,
// UI pages, and the cookie/whitelist/sanitizer modules so hostname
// normalization and validation are defined in one place.

export function stripWww(host) {
  // Also drop a trailing dot: a fully-qualified `example.com.` is the same host
  // as `example.com`, but left as-is it wouldn't match cookies/whitelist entries
  // and would fool the registrable-domain split into seeing a phantom subdomain.
  return (host || '').replace(/\.$/, '').replace(/^www\./, '');
}

export function safeHostname(url) {
  try { return new URL(url).hostname; } catch { return null; }
}

// Extract hostname ONLY for http(s) URLs. Returns null for internal browser
// schemes (chrome://, vivaldi://, brave://, opera://, edge://, about:, file:,
// chrome-extension:, …) so pseudo-hosts like "extensions" or "settings" never
// leak into tab caches, context menus, or storage-origin cleanup lists.
export function httpHostname(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.hostname || null;
  } catch {
    return null;
  }
}

export function isIpv4Host(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host || '');
}

export function isIpv6Host(host) {
  return /^\[[0-9a-f:]+\]$/i.test(host || '');
}

// Valid host for whitelist / greylist / cookie rules: standard dotted domain
// (no leading/trailing/empty labels, no URL delimiters), IPv4, bracketed IPv6,
// or 'localhost'.
export function isValidDomain(domain) {
  if (typeof domain !== 'string') return false;
  if (!domain || domain.length > 253) return false;
  if (domain === 'localhost') return true;
  if (isIpv6Host(domain)) return true;
  if (!/\./.test(domain)) return false;
  if (/^\.|\.$|\.\./.test(domain)) return false;
  if (/[\s/\\@:?#[\]]/.test(domain)) return false;
  return true;
}

// Normalize user-typed or imported domain / URL input into a canonical lowercase,
// www-stripped, trailing-dot-stripped hostname. Returns '' for blank input.
export function normalizeDomainInput(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  let domain = trimmed;
  if (/^https?:\/\//.test(trimmed)) {
    try { domain = new URL(trimmed).hostname; } catch {}
  } else {
    // Strip path/query/hash even when the user pasted without a scheme.
    domain = domain.replace(/[/?#].*$/, '');
    // Strip trailing :port (preserve bracketed IPv6 like [::1]:3000 → [::1]).
    if (domain.startsWith('[')) {
      domain = domain.replace(/\]:\d+$/, ']');
    } else {
      domain = domain.replace(/:\d+$/, '');
    }
  }
  return stripWww(domain);
}

// Expand normalized hostnames into valid http/https origins for
// chrome.browsingData.remove({ origins }). Never prepends "www." to IPv4,
// bracketed IPv6, or localhost, and skips invalid/pseudo hosts so one bad entry
// can never throw and abort clearing valid origins in the same batch.
export function storageOrigins(hosts) {
  const out = new Set();
  for (const raw of hosts) {
    const host = (raw || '').replace(/^\./, '').trim().toLowerCase();
    if (!host || !isValidDomain(host)) continue;
    const isSpecial = host === 'localhost' || isIpv4Host(host) || isIpv6Host(host);
    if (isSpecial) {
      out.add(`https://${host}`);
      out.add(`http://${host}`);
      continue;
    }
    const bare = stripWww(host);
    for (const h of new Set([host, bare, 'www.' + bare])) {
      out.add(`https://${h}`);
      out.add(`http://${h}`);
    }
  }
  return [...out];
}

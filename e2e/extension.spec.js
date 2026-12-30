import { test, expect } from './fixtures.js';

test('extension loads and registers a service worker', async ({ extensionId }) => {
  expect(extensionId).toMatch(/^[a-z]{32}$/);
});

test('popup page renders without script errors', async ({ context, extensionId }) => {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(page.locator('.brand-name')).toHaveText('CookieMaid');
  await expect(page.locator('#primary-action')).toBeAttached();
  expect(errors, errors.join('\n')).toEqual([]);
  await page.close();
});

test('whitelist messages: wildcard, exact, and coverage rules', async ({ driver }) => {
  await driver.setSync({ whitelist: [], whitelistExact: [] });

  expect((await driver.send({ action: 'add-whitelist', hostname: 'cnn.com' })).result).toBe('added');
  expect((await driver.send({ action: 'add-whitelist-exact', hostname: 'only.com' })).result).toBe('added');

  let sync = await driver.getSync(['whitelist', 'whitelistExact']);
  expect(sync.whitelist).toContain('cnn.com');
  expect(sync.whitelistExact).toContain('only.com');

  // Exact host already covered by a broader wildcard → not added.
  expect((await driver.send({ action: 'add-whitelist-exact', hostname: 'edition.cnn.com' })).result).toBe('covered');
  // Wildcard child of an existing wildcard → not added.
  expect((await driver.send({ action: 'add-whitelist', hostname: 'edition.cnn.com' })).result).toBe('covered');

  // Adding wildcard that covers an existing exact prunes the redundant exact.
  expect((await driver.send({ action: 'add-whitelist', hostname: 'only.com' })).result).toBe('added');
  sync = await driver.getSync(['whitelist', 'whitelistExact']);
  expect(sync.whitelist).toContain('only.com');
  expect(sync.whitelistExact).not.toContain('only.com');

  // Popup "Remove" (exact:false) drops the covering wildcard.
  expect((await driver.send({ action: 'remove-whitelist', hostname: 'edition.cnn.com' })).removed).toBe('cnn.com');
  sync = await driver.getSync(['whitelist']);
  expect(sync.whitelist).not.toContain('cnn.com');
});

test('cookie cleanup: wildcard keeps host + subdomains, non-whitelisted cleaned', async ({ driver }) => {
  await driver.setSync({ enabled: true, whitelist: [], whitelistExact: [], greylist: {} });

  // Seed cookies for three domains.
  expect(await driver.setCookie('https://cf-keep.com/', 'sid', '1')).toBeTruthy();
  expect(await driver.setCookie('https://sub.cf-keep.com/', 'sid', '1')).toBeTruthy();
  expect(await driver.setCookie('https://cf-clean.com/', 'sid', '1')).toBeTruthy();

  // Whitelist cf-keep.com as a wildcard (covers its subdomains).
  expect((await driver.send({ action: 'add-whitelist', hostname: 'cf-keep.com' })).result).toBe('added');

  // Global manual sweep.
  await driver.send({ action: 'force-clean-all' });

  expect(await driver.getCookie('https://cf-keep.com/', 'sid'), 'whitelisted host kept').toBeTruthy();
  expect(await driver.getCookie('https://sub.cf-keep.com/', 'sid'), 'subdomain of wildcard kept').toBeTruthy();
  expect(await driver.getCookie('https://cf-clean.com/', 'sid'), 'non-whitelisted cleaned').toBeNull();
});

test('cookie cleanup: EXACT entry keeps only the host, its subdomain is cleaned', async ({ driver }) => {
  await driver.setSync({ enabled: true, whitelist: [], whitelistExact: [], greylist: {} });

  expect(await driver.setCookie('https://cf-exact.com/', 'sid', '1')).toBeTruthy();
  expect(await driver.setCookie('https://sub.cf-exact.com/', 'sid', '1')).toBeTruthy();

  // Exact whitelist: cf-exact.com only, NOT its subdomains.
  expect((await driver.send({ action: 'add-whitelist-exact', hostname: 'cf-exact.com' })).result).toBe('added');

  await driver.send({ action: 'force-clean-all' });

  expect(await driver.getCookie('https://cf-exact.com/', 'sid'), 'exact host kept').toBeTruthy();
  expect(await driver.getCookie('https://sub.cf-exact.com/', 'sid'), 'subdomain NOT covered by exact → cleaned').toBeNull();
});

test('popup whitelist counter includes both wildcard and exact entries', async ({ driver, context, extensionId }) => {
  await driver.setSync({
    whitelist: ['wild.example.com'],
    whitelistExact: ['exact-one.example.com', 'exact-two.example.com'],
  });
  const popup = await context.newPage();
  const errors = [];
  popup.on('pageerror', e => errors.push(e.message));
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(popup.locator('#whitelist-count')).toHaveText('3');
  expect(errors, errors.join('\n')).toEqual([]);
  await popup.close();
});

test('popup "Clean now" on a greylisted site reports SKIPPED (GREYLISTED)', async ({ driver, context, extensionId }) => {
  await driver.setSync({ enabled: true, whitelist: [], whitelistExact: [], greylist: {} });
  await driver.send({ action: 'add-greylist', hostname: 'grey-popup.test' });
  await driver.setCookie('https://grey-popup.test/', 'sid', '1');

  const popup = await context.newPage();
  const errors = [];
  popup.on('pageerror', e => errors.push(e.message));
  // Mock active tab lookup inside popup so it inspects grey-popup.test directly.
  await popup.addInitScript(() => {
    const origQuery = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (q, cb) => {
      if (q && q.active && q.currentWindow) {
        const fake = [{ id: 99999, url: 'https://grey-popup.test/', incognito: false }];
        if (cb) { cb(fake); return; }
        return Promise.resolve(fake);
      }
      return origQuery(q, cb);
    };
    window.close = () => {};
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(popup.locator('#site-name')).toHaveText('grey-popup.test');
  await expect(popup.locator('#site-status')).toContainText('GREYLISTED');

  await popup.click('#clean-btn');
  await expect(popup.locator('#site-status')).toHaveText('SKIPPED (GREYLISTED)');
  expect(await driver.getCookie('https://grey-popup.test/', 'sid'), 'greylisted cookie preserved').toBeTruthy();
  expect(errors, errors.join('\n')).toEqual([]);
  await popup.close();
});

test('welcome page validates public suffixes and reflects actual removals & counts', async ({ driver, context, extensionId }) => {
  await driver.setSync({
    enabled: true,
    whitelist: ['keep-me.com', 'drop-me.com'],
    whitelistExact: ['exact-only.com'],
  });
  const welcome = await context.newPage();
  const errors = [];
  welcome.on('pageerror', e => errors.push(e.message));
  await welcome.goto(`chrome-extension://${extensionId}/welcome.html`);

  // Preloaded whitelist renders both items.
  await expect(welcome.locator('#domains li')).toHaveCount(2);

  // Public suffix with trailing dot must be rejected and NOT added.
  await welcome.fill('#domain-input', 'co.uk.');
  await welcome.click('#add-domain');
  await expect(welcome.locator('#domains li')).toHaveCount(2);

  // Remove a preloaded domain, add a new one, then continue to Step 2 → Step 3.
  await welcome.locator('#domains li', { hasText: 'drop-me.com' }).locator('.remove').click();
  await welcome.fill('#domain-input', 'https://www.Added-Site.org/');
  await welcome.click('#add-domain');
  await welcome.click('#skip-btn'); // "Continue with 2 sites" commits removals + additions
  await welcome.click('#skip-bd');  // Step 2 → Step 3

  // Step 3 shows combined wildcard + exact count (2 + 1 = 3) and real enabled state (ON).
  await expect(welcome.locator('#done-whitelist')).toHaveText('3');
  await expect(welcome.locator('#done-state')).toHaveText('ON');

  const sync = await driver.getSync(['whitelist', 'whitelistExact']);
  expect(sync.whitelist).toContain('keep-me.com');
  expect(sync.whitelist).toContain('added-site.org');
  expect(sync.whitelist).not.toContain('drop-me.com');
  expect(sync.whitelist).not.toContain('co.uk');
  expect(errors, errors.join('\n')).toEqual([]);
  await welcome.close();
});

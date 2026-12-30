import { test, expect } from './fixtures.js';

// The driver fixture parks its page ON options.html, so these tests drive the
// real settings UI (inputs, selects, buttons) and assert on the real storage
// the background writes.

test('options whitelist add: default scope adds a wildcard entry', async ({ driver }) => {
  await driver.setSync({ whitelist: [], whitelistExact: [] });
  await driver.page.fill('#new-whitelist', 'example.org');
  await driver.page.click('#add-whitelist');
  await expect.poll(async () => (await driver.getSync(['whitelist'])).whitelist).toContain('example.org');
  expect((await driver.getSync(['whitelistExact'])).whitelistExact || []).not.toContain('example.org');
});

test('options whitelist add: "This host only" adds an EXACT entry', async ({ driver }) => {
  await driver.setSync({ whitelist: [], whitelistExact: [] });
  await driver.page.fill('#new-whitelist', 'shop.example.org');
  await driver.page.selectOption('#new-whitelist-scope', 'exact');
  await driver.page.click('#add-whitelist');
  await expect.poll(async () => (await driver.getSync(['whitelistExact'])).whitelistExact).toContain('shop.example.org');
  expect((await driver.getSync(['whitelist'])).whitelist || []).not.toContain('shop.example.org');
});

test('JSON export omits the clean history (privacy) but keeps settings + counters', async ({ driver }) => {
  // Seed a log entry that must NOT appear in the export, plus a counter that must.
  await driver.page.evaluate(() => new Promise(r =>
    chrome.storage.local.set({
      deletionLog: [{ timestamp: 1700000000000, domain: 'secret-site.com', count: 3 }],
      totalCleaned: 42,
    }, () => r(true)),
  ));
  await driver.setSync({ whitelist: ['example.org'] });

  // Capture the exported blob instead of letting the browser download it.
  const exported = await driver.page.evaluate(() => new Promise((resolve) => {
    URL.createObjectURL = (blob) => { window.__blob = blob; return 'blob:noop'; };
    URL.revokeObjectURL = () => {};
    HTMLAnchorElement.prototype.click = function () {};
    document.getElementById('export-config').click();
    const t = setInterval(() => {
      if (window.__blob) { clearInterval(t); window.__blob.text().then(resolve); }
    }, 50);
  }));

  expect(exported).not.toContain('secret-site.com');
  const parsed = JSON.parse(exported);
  expect(parsed.local.deletionLog, 'no clean history in the file').toBeUndefined();
  expect(parsed.local.totalCleaned, 'aggregate counter kept').toBe(42);
  expect(parsed.sync.whitelist, 'whitelist kept').toContain('example.org');
});

test('options UI copy is browser-neutral and documents decoupled grace period', async ({ driver }) => {
  await expect(driver.page.locator('#sync-status')).toContainText('Synced via your browser account');
  await expect(driver.page.locator('#kbd-link')).toHaveText('Configure →');

  const bodyText = await driver.page.locator('main.page-content').innerText();
  expect(bodyText).toContain('When the browser starts');
  expect(bodyText).toContain('Requires an extra browser permission');
  expect(bodyText).toContain("across your devices via the browser's own storage.sync");
  expect(bodyText).toContain('Applies regardless of the third-party cookie setting');
  expect(bodyText).not.toMatch(/\bChrome\b/);
});

test('options whitelist rejects trailing-dot public suffixes and invalid input without false success', async ({ driver }) => {
  await driver.setSync({ whitelist: [], whitelistExact: [] });

  await driver.page.fill('#new-whitelist', 'co.uk.');
  await driver.page.click('#add-whitelist');
  expect((await driver.getSync(['whitelist'])).whitelist || []).toEqual([]);
  await expect(driver.page.locator('#new-whitelist')).toHaveValue('co.uk.');

  await driver.page.fill('#new-whitelist', 'bad host.com');
  await driver.page.click('#add-whitelist');
  expect((await driver.getSync(['whitelist'])).whitelist || []).toEqual([]);
  await expect(driver.page.locator('#save-indicator')).not.toHaveClass(/show/);
});

test('JSON import normalizes domains, drops public suffixes, clamps numbers, and preserves local state', async ({ driver }) => {
  await driver.setLocal({
    rwDone: true,
    deletionLog: [{ timestamp: 1700000000000, domain: 'keep-log.test', count: 5 }],
  });
  await driver.setSync({ whitelist: ['old-site.com'], cleanupDelaySeconds: 10 });

  const importPayload = JSON.stringify({
    _format: 'cookieflush-config-v1',
    sync: {
      whitelist: ['Example.COM', 'https://www.Sub.Org/', 'co.uk.'],
      whitelistExact: ['mail.example.com', 'Exact.Net.'],
      cleanupDelaySeconds: 9999,
    },
    local: {
      totalCleaned: 123,
    },
  });

  // Trigger real importConfig() flow with a synthetic File & auto-confirm.
  const navPromise = driver.page.waitForNavigation();
  await driver.page.evaluate((jsonText) => {
    window.confirm = () => true;
    const origClick = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      if (this.type === 'file') {
        const dt = new DataTransfer();
        dt.items.add(new File([jsonText], 'config.json', { type: 'application/json' }));
        this.files = dt.files;
        this.onchange();
        HTMLInputElement.prototype.click = origClick;
        return;
      }
      return origClick.call(this);
    };
    document.getElementById('import-config').click();
  }, importPayload);
  await navPromise;

  const sync = await driver.getSync(['whitelist', 'whitelistExact', 'cleanupDelaySeconds']);
  expect(sync.whitelist).toEqual(['example.com', 'sub.org']);
  expect(sync.whitelistExact).toEqual(['exact.net']);
  expect(sync.cleanupDelaySeconds).toBe(300);

  const local = await driver.getLocal(['rwDone', 'deletionLog', 'totalCleaned']);
  expect(local.rwDone, 'rating-widget done flag preserved across import').toBe(true);
  expect(local.deletionLog, 'local deletion log preserved when export omitted it').toEqual([
    { timestamp: 1700000000000, domain: 'keep-log.test', count: 5 },
  ]);
  expect(local.totalCleaned).toBe(123);
});

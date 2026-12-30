import { test, expect } from './fixtures.js';

const reset = (d, extra = {}) => d.setSync({
  enabled: true, whitelist: [], whitelistExact: [], greylist: {},
  enableCookieRules: false, cookieRules: {},
  cleanOnTabClose: true, cleanOnNavigation: false, cleanThirdParty: true, cleanupDelaySeconds: 10,
  ...extra,
});

test('ccTLD (.co.uk): wildlist covers host + subdomain, sibling registrable cleaned', async ({ driver }) => {
  await reset(driver);
  await driver.setCookie('https://example.co.uk/', 'sid', '1');
  await driver.setCookie('https://shop.example.co.uk/', 'sid', '1');
  await driver.setCookie('https://other.co.uk/', 'sid', '1');

  expect((await driver.send({ action: 'add-whitelist', hostname: 'example.co.uk' })).result).toBe('added');
  await driver.send({ action: 'force-clean-all' });

  expect(await driver.getCookie('https://example.co.uk/', 'sid'), 'apex kept').toBeTruthy();
  expect(await driver.getCookie('https://shop.example.co.uk/', 'sid'), 'subdomain kept').toBeTruthy();
  expect(await driver.getCookie('https://other.co.uk/', 'sid'), 'different registrable cleaned').toBeNull();
});

test('greylist keeps a host temporarily', async ({ driver }) => {
  await reset(driver);
  await driver.setCookie('https://grey.com/', 'sid', '1');
  await driver.setCookie('https://plain.com/', 'sid', '1');

  await driver.send({ action: 'add-greylist', hostname: 'grey.com' });
  await driver.send({ action: 'force-clean-all' });

  expect(await driver.getCookie('https://grey.com/', 'sid'), 'greylisted host kept').toBeTruthy();
  expect(await driver.getCookie('https://plain.com/', 'sid'), 'non-listed cleaned').toBeNull();
});

test('cookie rules: keep-rule shields a cookie on a non-whitelisted site; delete-rule wipes one on a whitelisted site', async ({ driver }) => {
  await reset(driver, {
    enableCookieRules: true,
    cookieRules: { '*': [{ name: 'keep_me', keep: true }, { name: 'zap', keep: false }] },
  });
  // whitelisted site
  await driver.send({ action: 'add-whitelist', hostname: 'ruled.com' });
  await driver.setCookie('https://ruled.com/', 'session', '1'); // no rule → kept (whitelisted)
  await driver.setCookie('https://ruled.com/', 'zap', '1');     // delete-rule → wiped even here
  // non-whitelisted site
  await driver.setCookie('https://open.com/', 'keep_me', '1');  // keep-rule → shielded
  await driver.setCookie('https://open.com/', 'trackme', '1');  // no rule → cleaned

  await driver.send({ action: 'force-clean-all' });

  expect(await driver.getCookie('https://ruled.com/', 'session'), 'whitelisted keeps unruled cookie').toBeTruthy();
  expect(await driver.getCookie('https://ruled.com/', 'zap'), 'delete-rule overrides whitelist').toBeNull();
  expect(await driver.getCookie('https://open.com/', 'keep_me'), 'keep-rule shields on non-whitelisted').toBeTruthy();
  expect(await driver.getCookie('https://open.com/', 'trackme'), 'unruled cookie on non-whitelisted cleaned').toBeNull();
});

test('per-site "Clean now" also removes shared parent-domain cookies (includeParent)', async ({ driver }) => {
  await reset(driver);
  // A page on the redirect target plus a domain-wide cookie the site shares.
  await driver.setCookie('https://edition.cnn.com/', 'local', '1');
  await driver.setCookieRaw({ url: 'https://edition.cnn.com/', domain: '.cnn.com', name: 'shared', value: '1' });

  const resp = await driver.send({ action: 'force-clean', hostname: 'edition.cnn.com' });
  expect(resp.ok).toBe(true);

  expect(await driver.getCookie('https://edition.cnn.com/', 'local'), 'own cookie cleaned').toBeNull();
  expect(await driver.getCookie('https://cnn.com/', 'shared'), 'shared parent cookie cleaned').toBeNull();
});

test('per-site "Clean now" cleans the WHOLE site: sibling + deep-subdomain cookies', async ({ driver }) => {
  await reset(driver);
  await driver.setCookie('https://portal.bigsite.com/', 'own', '1');
  // A sibling host several layers deep (the CNN report) and a `.www.` cookie
  // left behind by a redirect — both siblings of the host being cleaned.
  await driver.setCookieRaw({ url: 'https://ads.tracker.bigsite.com/', domain: '.ads.tracker.bigsite.com', name: 'deep', value: '1' });
  await driver.setCookieRaw({ url: 'https://www.bigsite.com/', domain: '.www.bigsite.com', name: 'leftover', value: '1' });
  await driver.setCookie('https://othersite.com/', 'sid', '1');

  const resp = await driver.send({ action: 'force-clean', hostname: 'portal.bigsite.com' });
  expect(resp.ok).toBe(true);

  expect(await driver.getCookie('https://portal.bigsite.com/', 'own'), 'own cookie cleaned').toBeNull();
  expect(await driver.getCookie('https://ads.tracker.bigsite.com/', 'deep'), 'deep sibling cookie cleaned').toBeNull();
  expect(await driver.getCookie('https://www.bigsite.com/', 'leftover'), 'www leftover cleaned').toBeNull();
  expect(await driver.getCookie('https://othersite.com/', 'sid'), 'unrelated site untouched').toBeTruthy();
});

test('whole-site clean spares a whitelisted sibling host', async ({ driver }) => {
  await reset(driver);
  expect((await driver.send({ action: 'add-whitelist-exact', hostname: 'keep.bigsite2.com' })).result).toBe('added');
  await driver.setCookie('https://portal.bigsite2.com/', 'own', '1');
  await driver.setCookieRaw({ url: 'https://keep.bigsite2.com/', domain: '.keep.bigsite2.com', name: 'sib', value: '1' });

  await driver.send({ action: 'force-clean', hostname: 'portal.bigsite2.com' });

  expect(await driver.getCookie('https://portal.bigsite2.com/', 'own'), 'own cookie cleaned').toBeNull();
  expect(await driver.getCookie('https://keep.bigsite2.com/', 'sib'), 'whitelisted sibling kept').toBeTruthy();
});

test('whole-site clean spares a sibling with an OPEN TAB (and the parent cookies it shares)', async ({ driver, context }) => {
  await reset(driver);
  // A live tab on a sibling host — served from a mocked route so the test
  // never touches the network. "Open tab wins": cleaning portal.* must not
  // yank live.*'s own cookies, nor the shared parent cookies it may be using.
  await context.route('https://live.bigsite3.com/**', route =>
    route.fulfill({ body: '<html>live</html>', contentType: 'text/html' }));
  const liveTab = await context.newPage();
  await liveTab.goto('https://live.bigsite3.com/');

  await driver.setCookie('https://portal.bigsite3.com/', 'own', '1');
  await driver.setCookieRaw({ url: 'https://live.bigsite3.com/', domain: '.live.bigsite3.com', name: 'sib', value: '1' });
  await driver.setCookieRaw({ url: 'https://portal.bigsite3.com/', domain: '.bigsite3.com', name: 'shared', value: '1' });

  await driver.send({ action: 'force-clean', hostname: 'portal.bigsite3.com' });

  expect(await driver.getCookie('https://portal.bigsite3.com/', 'own'), 'own cookie cleaned').toBeNull();
  expect(await driver.getCookie('https://live.bigsite3.com/', 'sib'), 'open-tab sibling kept').toBeTruthy();
  expect(await driver.getCookie('https://bigsite3.com/', 'shared'), 'parent cookie shared with the open sibling kept').toBeTruthy();
  await liveTab.close();
});

test('manual clean second pass catches a cookie the page re-sets right after (BBC ecos.dt)', async ({ driver }) => {
  await reset(driver);
  await driver.setCookie('https://beacon-site.com/', 'ecos.dt', 'old');

  await driver.send({ action: 'force-clean', hostname: 'beacon-site.com' });
  expect(await driver.getCookie('https://beacon-site.com/', 'ecos.dt'), 'first pass removed it').toBeNull();

  // Simulate the page's beacon script re-setting the cookie moments later.
  await driver.setCookie('https://beacon-site.com/', 'ecos.dt', 'reset');
  expect(await driver.getCookie('https://beacon-site.com/', 'ecos.dt'), 're-set landed').toBeTruthy();

  // The silent follow-up pass fires 1.5s after the first clean.
  await driver.page.waitForTimeout(2600);
  expect(await driver.getCookie('https://beacon-site.com/', 'ecos.dt'), 'second pass removed the re-set cookie').toBeNull();
});

test('manual clean of a WHITELISTED site stays rules-only and never widens to siblings', async ({ driver }) => {
  await reset(driver, {
    whitelistExact: ['portal.bigsite4.com'],
    enableCookieRules: true,
    cookieRules: { 'portal.bigsite4.com': [{ name: 'zap', keep: false }] },
  });
  await driver.setCookie('https://portal.bigsite4.com/', 'zap', '1');      // delete-rule → wiped
  await driver.setCookie('https://portal.bigsite4.com/', 'session', '1');  // no rule → kept (whitelisted)
  await driver.setCookieRaw({ url: 'https://shop.bigsite4.com/', domain: '.shop.bigsite4.com', name: 'sib', value: '1' });

  await driver.send({ action: 'force-clean', hostname: 'portal.bigsite4.com' });

  expect(await driver.getCookie('https://portal.bigsite4.com/', 'zap'), 'delete-rule still applies').toBeNull();
  expect(await driver.getCookie('https://portal.bigsite4.com/', 'session'), 'whitelisted cookie kept').toBeTruthy();
  expect(await driver.getCookie('https://shop.bigsite4.com/', 'sib'), 'sibling untouched on a whitelisted site').toBeTruthy();
});

test('global keep-rule shields a sibling cookie during a whole-site clean', async ({ driver }) => {
  await reset(driver, {
    enableCookieRules: true,
    cookieRules: { '*': [{ name: 'keep_me', keep: true }] },
  });
  await driver.setCookie('https://portal.bigsite5.com/', 'own', '1');
  await driver.setCookieRaw({ url: 'https://ads.bigsite5.com/', domain: '.ads.bigsite5.com', name: 'keep_me', value: '1' });
  await driver.setCookieRaw({ url: 'https://ads.bigsite5.com/', domain: '.ads.bigsite5.com', name: 'junk', value: '1' });

  await driver.send({ action: 'force-clean', hostname: 'portal.bigsite5.com' });

  expect(await driver.getCookie('https://portal.bigsite5.com/', 'own'), 'own cookie cleaned').toBeNull();
  expect(await driver.getCookie('https://ads.bigsite5.com/', 'keep_me'), 'keep-rule shields the sibling cookie').toBeTruthy();
  expect(await driver.getCookie('https://ads.bigsite5.com/', 'junk'), 'unruled sibling cookie cleaned').toBeNull();
});

test('EXACT whitelist of a parent protects its cookies when cleaning a subdomain', async ({ driver }) => {
  await reset(driver);
  await driver.setCookieRaw({ url: 'https://edition.cnn.com/', domain: '.cnn.com', name: 'shared', value: '1' });
  await driver.setCookie('https://edition.cnn.com/', 'local', '1');

  // cnn.com is whitelisted EXACT (only cnn.com, not its subdomains).
  expect((await driver.send({ action: 'add-whitelist-exact', hostname: 'cnn.com' })).result).toBe('added');

  // Clean the (non-whitelisted) subdomain.
  await driver.send({ action: 'force-clean', hostname: 'edition.cnn.com' });

  expect(await driver.getCookie('https://edition.cnn.com/', 'local'), 'subdomain cookie cleaned').toBeNull();
  expect(await driver.getCookie('https://cnn.com/', 'shared'), 'exact-whitelisted parent cookie kept').toBeTruthy();
});

test('grace period applies with cleanThirdParty=false: waits on tab close, keeps unrelated sites', async ({ driver, context }) => {
  await reset(driver, { cleanOnTabClose: true, cleanThirdParty: false, cleanupDelaySeconds: 2 });
  await context.route('https://grace-close.test/**', route =>
    route.fulfill({ body: '<html>grace</html>', contentType: 'text/html' }));

  const tab = await context.newPage();
  await tab.goto('https://grace-close.test/');
  await driver.setCookie('https://grace-close.test/', 'sid', '1');
  await driver.setCookie('https://unrelated-grace.test/', 'sid', '1');

  await tab.close();

  // Still inside the 2s grace period — cookie must NOT be nuked immediately.
  await driver.page.waitForTimeout(600);
  expect(await driver.getCookie('https://grace-close.test/', 'sid'), 'kept during grace period').toBeTruthy();

  // Once the grace period elapses, the closed site's cookie is removed.
  await expect.poll(
    () => driver.getCookie('https://grace-close.test/', 'sid'),
    { timeout: 5000 },
  ).toBeNull();

  // Surgical mode (cleanThirdParty=false) must still spare unrelated sites.
  expect(await driver.getCookie('https://unrelated-grace.test/', 'sid'), 'unrelated site untouched').toBeTruthy();
});

test('grace period with cleanThirdParty=false: reopening the closed tab within the window keeps cookies', async ({ driver, context }) => {
  await reset(driver, { cleanOnTabClose: true, cleanOnNavigation: false, cleanThirdParty: false, cleanupDelaySeconds: 2 });
  await context.route('https://grace-reopen.test/**', route =>
    route.fulfill({ body: '<html>reopen</html>', contentType: 'text/html' }));
  await context.route('https://grace-after-reopen.test/**', route =>
    route.fulfill({ body: '<html>elsewhere</html>', contentType: 'text/html' }));

  const tab = await context.newPage();
  await tab.goto('https://grace-reopen.test/');
  await driver.setCookie('https://grace-reopen.test/', 'sid', '1');

  // Accidental close, then reopen within the 2s window.
  await tab.close();
  await driver.page.waitForTimeout(400);
  const reopened = await context.newPage();
  await reopened.goto('https://grace-reopen.test/');

  // Navigating away after reopen (with cleanOnNavigation=false) must not let the
  // stale tab-close timer wipe the site either.
  await reopened.goto('https://grace-after-reopen.test/');
  await driver.page.waitForTimeout(2200);
  expect(await driver.getCookie('https://grace-reopen.test/', 'sid'), 'reopening canceled the pending cleanup').toBeTruthy();

  await reset(driver, { cleanOnTabClose: false });
  await reopened.close();
});

test('grace period with cleanThirdParty=false: closing multiple sites cleans all of them', async ({ driver, context }) => {
  await reset(driver, { cleanOnTabClose: true, cleanThirdParty: false, cleanupDelaySeconds: 2 });
  await context.route('https://grace-multi-a.test/**', route =>
    route.fulfill({ body: '<html>a</html>', contentType: 'text/html' }));
  await context.route('https://grace-multi-b.test/**', route =>
    route.fulfill({ body: '<html>b</html>', contentType: 'text/html' }));

  const tabA = await context.newPage();
  await tabA.goto('https://grace-multi-a.test/');
  const tabB = await context.newPage();
  await tabB.goto('https://grace-multi-b.test/');
  await driver.setCookie('https://grace-multi-a.test/', 'sid', '1');
  await driver.setCookie('https://grace-multi-b.test/', 'sid', '1');
  await driver.setCookie('https://grace-multi-other.test/', 'sid', '1');

  await tabA.close();
  await driver.page.waitForTimeout(300);
  await tabB.close();

  await driver.page.waitForTimeout(400);
  expect(await driver.getCookie('https://grace-multi-a.test/', 'sid'), 'site A kept during grace period').toBeTruthy();
  expect(await driver.getCookie('https://grace-multi-b.test/', 'sid'), 'site B kept during grace period').toBeTruthy();

  await expect.poll(
    () => driver.getCookie('https://grace-multi-a.test/', 'sid'),
    { timeout: 5000 },
  ).toBeNull();
  await expect.poll(
    () => driver.getCookie('https://grace-multi-b.test/', 'sid'),
    { timeout: 5000 },
  ).toBeNull();
  expect(await driver.getCookie('https://grace-multi-other.test/', 'sid'), 'unrelated site untouched').toBeTruthy();
});

test('grace period = 0 with cleanThirdParty=false cleans immediately on tab close', async ({ driver, context }) => {
  await reset(driver, { cleanOnTabClose: true, cleanThirdParty: false, cleanupDelaySeconds: 0 });
  await context.route('https://grace-zero.test/**', route =>
    route.fulfill({ body: '<html>zero</html>', contentType: 'text/html' }));

  const tab = await context.newPage();
  await tab.goto('https://grace-zero.test/');
  await driver.setCookie('https://grace-zero.test/', 'sid', '1');

  await tab.close();

  await expect.poll(
    () => driver.getCookie('https://grace-zero.test/', 'sid'),
    { timeout: 1500 },
  ).toBeNull();
});

test('grace period applies to cleanOnNavigation with cleanThirdParty=false', async ({ driver, context }) => {
  await reset(driver, { cleanOnTabClose: false, cleanOnNavigation: true, cleanThirdParty: false, cleanupDelaySeconds: 2 });
  await context.route('https://grace-nav-a.test/**', route =>
    route.fulfill({ body: '<html>a</html>', contentType: 'text/html' }));
  await context.route('https://grace-nav-b.test/**', route =>
    route.fulfill({ body: '<html>b</html>', contentType: 'text/html' }));

  const tab = await context.newPage();
  await tab.goto('https://grace-nav-a.test/');
  await driver.setCookie('https://grace-nav-a.test/', 'sid', '1');

  await tab.goto('https://grace-nav-b.test/');

  await driver.page.waitForTimeout(600);
  expect(await driver.getCookie('https://grace-nav-a.test/', 'sid'), 'kept during navigation grace period').toBeTruthy();

  await expect.poll(
    () => driver.getCookie('https://grace-nav-a.test/', 'sid'),
    { timeout: 5000 },
  ).toBeNull();

  await tab.close();
});

test('cleaning parent domain spares WHITELISTED subdomain and subdomain keep-rules (surgical + manual)', async ({ driver, context }) => {
  await reset(driver, {
    cleanOnTabClose: true,
    cleanThirdParty: false,
    cleanupDelaySeconds: 0,
    enableCookieRules: true,
    cookieRules: { 'ruled.parent-bug.com': [{ name: 'keep_sub', keep: true }] },
  });
  expect((await driver.send({ action: 'add-whitelist', hostname: 'mail.parent-bug.com' })).result).toBe('added');
  expect((await driver.send({ action: 'add-whitelist-exact', hostname: 'exact.parent-bug.com' })).result).toBe('added');

  await context.route('https://www.parent-bug.com/**', route =>
    route.fulfill({ body: '<html>root</html>', contentType: 'text/html' }));

  // 1) Automatic surgical tab close on www.parent-bug.com (target = parent-bug.com).
  const tab = await context.newPage();
  await tab.goto('https://www.parent-bug.com/');
  await driver.setCookie('https://parent-bug.com/', 'root_sid', '1');
  await driver.setCookie('https://mail.parent-bug.com/', 'mail_sid', '1');
  await driver.setCookie('https://exact.parent-bug.com/', 'exact_sid', '1');
  await driver.setCookie('https://ruled.parent-bug.com/', 'keep_sub', '1');
  await driver.setCookie('https://ruled.parent-bug.com/', 'drop_sub', '1');

  await tab.close();

  await expect.poll(() => driver.getCookie('https://parent-bug.com/', 'root_sid'), { timeout: 3000 }).toBeNull();
  expect(await driver.getCookie('https://mail.parent-bug.com/', 'mail_sid'), 'wildcard-whitelisted subdomain kept on close').toBeTruthy();
  expect(await driver.getCookie('https://exact.parent-bug.com/', 'exact_sid'), 'exact-whitelisted subdomain kept on close').toBeTruthy();
  expect(await driver.getCookie('https://ruled.parent-bug.com/', 'keep_sub'), 'subdomain keep-rule kept on close').toBeTruthy();
  expect(await driver.getCookie('https://ruled.parent-bug.com/', 'drop_sub'), 'unruled subdomain cookie cleaned on close').toBeNull();

  // 2) Manual "Clean now" (includeParent=true) on parent-bug.com also spares
  // whitelisted subdomains AND an open subdomain tab.
  await context.route('https://open.parent-bug.com/**', route =>
    route.fulfill({ body: '<html>open sub</html>', contentType: 'text/html' }));
  const openSubTab = await context.newPage();
  await openSubTab.goto('https://open.parent-bug.com/');
  await driver.setCookie('https://parent-bug.com/', 'root_sid2', '1');
  await driver.setCookie('https://open.parent-bug.com/', 'open_sid', '1');

  await driver.send({ action: 'force-clean', hostname: 'parent-bug.com' });

  expect(await driver.getCookie('https://parent-bug.com/', 'root_sid2'), 'root cleaned').toBeNull();
  expect(await driver.getCookie('https://mail.parent-bug.com/', 'mail_sid'), 'whitelisted subdomain kept on manual clean').toBeTruthy();
  expect(await driver.getCookie('https://exact.parent-bug.com/', 'exact_sid'), 'exact subdomain kept on manual clean').toBeTruthy();
  expect(await driver.getCookie('https://open.parent-bug.com/', 'open_sid'), 'open subdomain tab kept on manual clean').toBeTruthy();

  await reset(driver, { cleanOnTabClose: false });
  await openSubTab.close();
});

test('CHIPS isolation: cleaning embed domain does NOT delete its cookie partitioned under another site', async ({ driver }) => {
  await reset(driver);
  expect((await driver.send({ action: 'add-whitelist', hostname: 'host-site.test' })).result).toBe('added');

  // Unpartitioned cookie on embed-provider.test + CHIPS cookie on
  // embed-provider.test partitioned under whitelisted host-site.test.
  await driver.setCookie('https://embed-provider.test/', 'own', '1');
  await driver.setCookieRaw({
    url: 'https://embed-provider.test/',
    name: 'chips_embed',
    value: '1',
    secure: true,
    sameSite: 'no_restriction',
    partitionKey: { topLevelSite: 'https://host-site.test' },
  });

  await driver.send({ action: 'force-clean', hostname: 'embed-provider.test' });

  expect(await driver.getCookie('https://embed-provider.test/', 'own'), 'own cookie cleaned').toBeNull();
  expect(
    await driver.getCookieRaw({
      url: 'https://embed-provider.test/',
      name: 'chips_embed',
      partitionKey: { topLevelSite: 'https://host-site.test' },
    }),
    'cookie partitioned under foreign host-site.test must stay intact',
  ).toBeTruthy();
});

test('CHIPS isolation: cleaning subdomain spares parent partition when root tab is open or exact-whitelisted', async ({ driver, context }) => {
  await reset(driver, { cleanOnTabClose: true, cleanThirdParty: false, cleanupDelaySeconds: 0 });
  await context.route('https://www.shared-part.test/**', route =>
    route.fulfill({ body: '<html>root</html>', contentType: 'text/html' }));
  await context.route('https://sub.shared-part.test/**', route =>
    route.fulfill({ body: '<html>sub</html>', contentType: 'text/html' }));

  const rootTab = await context.newPage();
  await rootTab.goto('https://www.shared-part.test/');
  const subTab = await context.newPage();
  await subTab.goto('https://sub.shared-part.test/');

  await driver.setCookie('https://sub.shared-part.test/', 'sub_sid', '1');
  await driver.setCookieRaw({
    url: 'https://tracker-embed.test/',
    name: 'chips_shared',
    value: '1',
    secure: true,
    sameSite: 'no_restriction',
    partitionKey: { topLevelSite: 'https://shared-part.test' },
  });

  // Closing sub.shared-part.test while www.shared-part.test is STILL OPEN must
  // clean sub.shared-part.test's own cookie without wiping shared-part.test's partition.
  await subTab.close();
  await expect.poll(() => driver.getCookie('https://sub.shared-part.test/', 'sub_sid'), { timeout: 3000 }).toBeNull();
  expect(
    await driver.getCookieRaw({
      url: 'https://tracker-embed.test/',
      name: 'chips_shared',
      partitionKey: { topLevelSite: 'https://shared-part.test' },
    }),
    'partition shared with open www.shared-part.test tab kept',
  ).toBeTruthy();

  await reset(driver, { cleanOnTabClose: false });
  await rootTab.close();
});

test('MV3 service worker cold wake: tab close after SW termination still cleans cookies via session cache', async ({ driver, context }) => {
  await reset(driver, { cleanOnTabClose: true, cleanThirdParty: false, cleanupDelaySeconds: 0 });
  await context.route('https://sw-sleep-test.test/**', route =>
    route.fulfill({ body: '<html>sleep</html>', contentType: 'text/html' }));

  const tab = await context.newPage();
  await tab.goto('https://sw-sleep-test.test/');
  await driver.setCookie('https://sw-sleep-test.test/', 'sid', '1');

  // Confirm the tab hostname made it into chrome.storage.session before stopping SW.
  await expect.poll(async () => {
    const s = await driver.getSession(['tabUrlCache']);
    return Object.values(s.tabUrlCache || {}).some(e => (typeof e === 'string' ? e : e?.host) === 'sw-sleep-test.test');
  }, { timeout: 3000 }).toBe(true);

  // Stamp a marker on the current SW global so we PROVE it actually terminated
  // and restarted from a cold start (empty in-memory tabUrlCache).
  const [swBefore] = context.serviceWorkers();
  await swBefore.evaluate(() => { globalThis.__swAliveMarker = true; });

  // Stop the extension's MV3 service worker via chrome://serviceworker-internals/
  // to simulate a genuine 30s idle termination while preserving chrome.storage.session.
  const swPage = await context.newPage();
  await swPage.goto('chrome://serviceworker-internals/');
  const stopBtn = swPage.getByRole('button', { name: 'Stop', exact: true }).first();
  await expect(stopBtn).toBeVisible();
  await stopBtn.click({ noWaitAfter: true });
  await expect.poll(
    () => swPage.evaluate(() => document.body.innerText.match(/Running Status:\s*\w+/)?.[0]),
    { timeout: 5000 },
  ).toBe('Running Status: STOPPED');

  // Closing the tab wakes a brand-new SW generation from cold start; it must
  // hydrate tabUrlCache from chrome.storage.session before deciding to skip.
  await tab.close();

  await expect.poll(
    () => swPage.evaluate(() => document.body.innerText.match(/Running Status:\s*\w+/)?.[0]),
    { timeout: 5000 },
  ).toBe('Running Status: RUNNING');

  await expect.poll(
    () => driver.getCookie('https://sw-sleep-test.test/', 'sid'),
    { timeout: 5000 },
  ).toBeNull();

  // Verify the worker really restarted with a clean globalThis (not the old instance).
  const swAfter = context.serviceWorkers()[context.serviceWorkers().length - 1];
  expect(await swAfter.evaluate(() => globalThis.__swAliveMarker), 'brand-new cold SW instance').toBeUndefined();
  await swPage.close();
});

test('sweepNonOpenCookies delete-rule on whitelisted site removes cookie WITHOUT wiping origin storage', async ({ driver, context }) => {
  await reset(driver, {
    cleanOnTabClose: true,
    cleanThirdParty: true,
    cleanupDelaySeconds: 0,
    cleanLocalStorage: true,
    enableCookieRules: true,
    cookieRules: { '*': [{ name: '_ga', keep: false }] },
  });
  expect((await driver.send({ action: 'add-whitelist', hostname: 'wl-bank.test' })).result).toBe('added');

  await driver.setCookie('https://wl-bank.test/', 'session', 'keep');
  await driver.setCookie('https://wl-bank.test/', '_ga', 'delete-me');
  await driver.setCookie('https://unlisted-tracker.test/', 'sid', 'delete-me');

  // Spy on chrome.browsingData.remove and stub permission=true inside the live SW
  // so we verify the exact origins passed to browsingData.remove during a real sweep.
  const [sw] = context.serviceWorkers();
  await sw.evaluate(() => {
    globalThis.__bdCalls = [];
    chrome.permissions.contains = async () => true;
    chrome.browsingData = {
      remove: async (opts, types) => { globalThis.__bdCalls.push({ opts, types }); },
    };
  });

  // Trigger a real tab-close sweep via closing an unrelated tab.
  await context.route('https://trigger-sweep.test/**', route =>
    route.fulfill({ body: '<html>trigger</html>', contentType: 'text/html' }));
  const tab = await context.newPage();
  await tab.goto('https://trigger-sweep.test/');
  await tab.close();

  await expect.poll(() => driver.getCookie('https://wl-bank.test/', '_ga'), { timeout: 3000 }).toBeNull();
  expect(await driver.getCookie('https://wl-bank.test/', 'session'), 'whitelisted session cookie kept').toBeTruthy();
  expect(await driver.getCookie('https://unlisted-tracker.test/', 'sid'), 'non-whitelisted cookie swept').toBeNull();

  // Wait briefly for browsingData.remove to settle, then inspect origins.
  await expect.poll(async () => (await sw.evaluate(() => globalThis.__bdCalls.length)), { timeout: 3000 }).toBeGreaterThan(0);
  const removedOrigins = await sw.evaluate(() =>
    globalThis.__bdCalls.flatMap(c => c.opts?.origins || []),
  );
  expect(removedOrigins).toContain('https://unlisted-tracker.test');
  expect(removedOrigins).not.toContain('https://wl-bank.test');
  expect(removedOrigins).not.toContain('https://www.wl-bank.test');
});

test('incognito force-clean with no live Incognito store never touches regular profile cookies', async ({ driver }) => {
  await reset(driver);
  await driver.setCookie('https://regular-profile.test/', 'sid', 'keep');

  const resp = await driver.send({ action: 'force-clean', hostname: 'regular-profile.test', incognito: true });
  expect(resp.ok).toBe(true);
  expect(resp.count).toBe(0);
  expect(await driver.getCookie('https://regular-profile.test/', 'sid'), 'regular store untouched').toBeTruthy();

  const respAll = await driver.send({ action: 'force-clean-all', incognito: true });
  expect(respAll.ok).toBe(true);
  expect(respAll.count).toBe(0);
  expect(await driver.getCookie('https://regular-profile.test/', 'sid'), 'regular store untouched by incognito clean-all').toBeTruthy();
});

test('localhost can be whitelisted and protected; public suffixes and invalid domains rejected', async ({ driver }) => {
  await reset(driver);
  expect((await driver.send({ action: 'add-whitelist', hostname: 'localhost' })).result).toBe('added');
  expect((await driver.send({ action: 'add-whitelist', hostname: 'co.uk' })).result).toBe('public-suffix');
  expect((await driver.send({ action: 'add-whitelist', hostname: 'co.uk.' })).result).toBe('public-suffix');
  expect((await driver.send({ action: 'add-whitelist', hostname: 'github.io' })).result).toBe('public-suffix');
  expect((await driver.send({ action: 'add-whitelist', hostname: 'bad host.com' })).result).toBe('invalid');

  await driver.setCookie('http://localhost/', 'dev_sid', '1');
  await driver.setCookie('https://cleanme.test/', 'sid', '1');
  await driver.send({ action: 'force-clean-all' });

  expect(await driver.getCookie('http://localhost/', 'dev_sid'), 'whitelisted localhost kept').toBeTruthy();
  expect(await driver.getCookie('https://cleanme.test/', 'sid'), 'non-whitelisted cleaned').toBeNull();
});

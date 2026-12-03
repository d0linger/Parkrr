const { test, expect } = require('@playwright/test');

// Against the real server: its index.html and its rewritten modules. The mocked
// fixture (helpers/ui-fixture.js) serves the raw files from disk and cannot see this.
const LIVE_READY = process.env.PARKRR_E2E_ISOLATED === '1' &&
  ['http://localhost:18099', 'http://localhost:18101'].includes(process.env.PARKRR_BASE_URL);
const USER = process.env.PARKRR_E2E_USER || 'admin';
const PASS = process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password';
if (!LIVE_READY && process.env.PARKRR_E2E_REQUIRE_LIVE === '1') {
  throw new Error('PARKRR_E2E_REQUIRE_LIVE=1, but the live scenario needs PARKRR_E2E_ISOLATED=1 and PARKRR_BASE_URL localhost:18099 or :18101');
}
test.skip(!LIVE_READY, 'Requires an explicitly disposable app on localhost:18099 or localhost:18101');
// The service worker would fetch the bare URLs for its offline shell; this test is
// about what the page itself loads.
test.use({ serviceWorkers: 'block' });

// app.js used to import its modules by bare URL. A cache (the browser's, a reverse
// proxy's) that kept the old revenue-chart.js across a deploy handed the new app.js
// the old line chart, drawn black with the new stylesheet. Every module the page
// loads now carries ?v=<hash>; a bare request here stands for that stale cache.
test('the page loads every module by its fingerprint, so a stale bare revenue-chart.js never reaches it', async ({ page, context }) => {
  const bare = [], errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(url => url.pathname.startsWith('/js/') && url.pathname.endsWith('.js') && !url.search, route => {
    bare.push(new URL(route.request().url()).pathname);
    if (new URL(route.request().url()).pathname !== '/js/revenue-chart.js') return route.continue();
    return route.fulfill({ contentType: 'text/javascript', body: "export function createRevenueChart() { const s = document.createElement('section'); " +
      "s.className = 'stale-chart'; s.textContent = 'Prognose anzeigen'; return s; }" });
  });
  await page.goto('/');
  await page.locator('#login-username').fill(USER);
  await page.locator('#login-password').fill(PASS);
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page.locator('#app-view')).toBeVisible();
  const csrf = (await context.cookies()).find(cookie => cookie.name === 'parkrr_csrf');
  expect(csrf, 'Expected CSRF cookie after login').toBeDefined();
  const headers = { 'X-CSRF-Token': csrf.value };
  let personId, chargeId;
  try {
    // An empty database shows the first-run hint instead of the dashboard cards.
    const person = await page.request.post('/api/persons', { headers, data: { first_name: 'Module', last_name: 'Live-' + Date.now() } });
    expect(person.status()).toBe(201);
    personId = (await person.json()).id;
    const charge = await page.request.post('/api/charges', { headers, data: { person_id: personId, description: 'Module fingerprint fixture', amount: 42, quantity: 1 } });
    expect(charge.status()).toBe(201);
    chargeId = (await charge.json()).id;
    await page.reload();
    const chart = page.locator('.revenue-chart');
    await expect(chart).toBeVisible();
    await chart.getByLabel('Prognose', { exact: true }).check();
    await expect(chart.getByLabel('Planungsjahr')).toBeVisible();
    await expect(page.locator('.stale-chart')).toHaveCount(0);
    expect(bare).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    if (chargeId) await page.request.delete('/api/charges/' + chargeId, { headers }).catch(() => {});
    if (personId) await page.request.delete('/api/persons/' + personId, { headers }).catch(() => {});
  }
});

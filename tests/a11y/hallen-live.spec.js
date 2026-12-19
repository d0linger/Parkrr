// @ts-check
// Grundriss-Editor gegen den echten Server: Entwurf speichern, neu laden, weiter
// speichern, übernehmen. Die gemockten Tests (hallen-editor.spec.js) prüfen das
// Verhalten des Editors; dieser hier prüft, dass Editor und Server dieselbe Sprache
// sprechen (Entwurfsstand "at"/"seen_at", Revision, Abstand).
const { test, expect } = require('@playwright/test');

const USER = process.env.PARKRR_E2E_USER || 'admin';
const PASS = process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password';

async function login(page) {
  await page.goto('/');
  await page.waitForSelector('#login-view:not([hidden])', { timeout: 15000 });
  await page.fill('#login-username', USER);
  await page.fill('#login-password', PASS);
  await page.click('#login-form button[type="submit"]');
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
}

// Wie in planner.spec.js: was der Test anlegt, räumt er wieder weg, ohne darauf zu bestehen.
const trash = [];
test.afterEach(async () => {
  for (const t of trash.reverse()) {
    try { await t.page.request.delete(t.url, { headers: { 'X-CSRF-Token': t.csrf } }); } catch { /* best effort */ }
  }
  trash.length = 0;
});

const loaded = (page) => expect(page.locator('.he')).toHaveAttribute('aria-busy', 'false', { timeout: 15000 });
const saved = (page) => expect(page.locator('.he-status')).toHaveText(/Entwurf gespeichert/, { timeout: 15000 });

test('layout editor against the real server: draft, reload, further save, apply, spacing', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  const cookies = await page.context().cookies();
  const csrf = (cookies.find((c) => c.name === 'parkrr_csrf') || {}).value;
  expect(csrf, 'CSRF cookie present after login').toBeTruthy();
  const headers = { 'X-CSRF-Token': csrf, 'Content-Type': 'application/json' };
  const gRes = await page.request.post('/api/garages', { headers, data: { name: 'E2E Editor ' + Date.now() } });
  expect(gRes.ok(), 'create garage: ' + gRes.status()).toBeTruthy();
  const garage = await gRes.json();
  trash.push({ page, csrf, url: '/api/garages/' + garage.id });
  const hRes = await page.request.post(`/api/garages/${garage.id}/halls`, { headers, data: { name: 'E2E Halle' } });
  expect(hRes.ok(), 'create hall: ' + hRes.status()).toBeTruthy();
  const hall = await hRes.json();
  trash.push({ page, csrf, url: '/api/halls/' + hall.id });
  const plan = async () => (await (await page.request.get(`/api/halls/${hall.id}/plan`)).json()).hall;
  const rev0 = (await plan()).rev;

  // 1. Erste Änderung: eine rechteckige Halle. Sie geht in den Entwurf, nicht in den Plan.
  await page.goto(`/#/hall/${hall.id}?grundriss=1`);
  await loaded(page);
  await page.keyboard.press('b');
  await page.locator('.he-rect').click();
  await page.fill('#f_w', '24');
  await page.fill('#f_h', '14');
  await page.locator('#modal-submit').click();
  await expect(page.locator('.pl-wall')).not.toHaveCount(0);
  await saved(page);
  const d1 = await (await page.request.get(`/api/halls/${hall.id}/draft`)).json();
  expect(d1.geometry, 'the draft is stored').toBeTruthy();
  expect((await plan()).rev, 'the live layout is untouched').toBe(rev0);

  // 2. Neu laden: der Editor nimmt den gespeicherten Entwurf wieder auf.
  await page.reload();
  await loaded(page);
  await expect(page.locator('.pl-wall')).not.toHaveCount(0);

  // 3. Weitere Änderung: der Server nimmt sie nur an, wenn der Editor den Stand nennt,
  //    den er geladen hat.
  await page.keyboard.press('z');
  await page.locator('.he-opts .hv-seg-btn', { hasText: 'Fahrstraße' }).click();
  const box = await page.locator('.he .pl-svg').boundingBox();
  const p = [box.x + box.width * 0.42, box.y + box.height * 0.45], q = [box.x + box.width * 0.58, box.y + box.height * 0.55];
  await page.mouse.move(p[0], p[1]); await page.mouse.down();
  await page.mouse.move((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, { steps: 4 }); await page.mouse.move(q[0], q[1], { steps: 4 });
  await page.mouse.up();
  await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Fahrstraße');
  await saved(page);
  const d2 = await (await page.request.get(`/api/halls/${hall.id}/draft`)).json();
  expect(d2.geometry.excl.map((e) => e.kind)).toContain('lane');
  expect(d2.draft.at, 'the second save replaced the first').not.toBe(d1.draft.at);

  // 4. Übernehmen: der Plan bekommt den Entwurf, der Entwurf ist weg, die Hallenansicht geht auf.
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect(page.locator('.hv')).toBeVisible({ timeout: 15000 });
  const live = await plan();
  expect(live.rev).toBeGreaterThan(rev0);
  expect(live.geometry.excl.map((e) => e.kind)).toContain('lane');
  const d3 = await (await page.request.get(`/api/halls/${hall.id}/draft`)).json();
  expect(d3.geometry).toBeNull();

  // 5. Abstand: nur die Einstellung ändert sich, der Grundriss bleibt.
  const sRes = await page.request.put(`/api/halls/${hall.id}/settings`, { headers, data: { settings: { buffer: true, bufferM: 0.5 }, rev: live.rev } });
  expect(sRes.ok(), 'save spacing: ' + sRes.status()).toBeTruthy();
  const after = await plan();
  expect(after.geometry.settings).toMatchObject({ buffer: true, bufferM: 0.5 });
  expect(after.geometry.excl).toEqual(live.geometry.excl);
  expect(after.rev).toBeGreaterThan(live.rev);
});

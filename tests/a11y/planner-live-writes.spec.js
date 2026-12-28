// Schreibzugriffe der Hallenansicht gegen einen echten Server: Einstellen, der bisherige
// Platz, „ohne Abstand“ und der Status. Keiner darf am eigenen Stand scheitern, und nach
// dem Neuladen steht da, was gespeichert wurde.
// Nur mit PARKRR_BASE_URL (ein Wegwerf-Server, nie der Standard :8080).
const { test, expect } = require('@playwright/test');

const BASE = process.env.PARKRR_BASE_URL || '';
test.skip(!BASE || /:8080(\/|$)/.test(BASE), 'Requires PARKRR_BASE_URL pointing at a disposable Parkrr server.');

const REFUSED = /angehalten|inzwischen|Konflikt|fehlgeschlagen|Erst speichern/;

test('the hall view writes on the stand they show, and a reload shows it', async ({ page, context }) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1600, height: 1000 });
  // Jede Meldung, auch eine, die nur kurz steht.
  await page.addInitScript(() => {
    window.__toasts = [];
    document.addEventListener('DOMContentLoaded', () => {
      const box = document.getElementById('toast');
      if (!box) return;
      new MutationObserver(() => { const t = box.textContent.trim(); if (t && window.__toasts[window.__toasts.length - 1] !== t) window.__toasts.push(t); })
        .observe(box, { childList: true, subtree: true, characterData: true });
    });
  });
  const toasts = () => page.evaluate(() => window.__toasts || []);
  const noRefusal = async (step) => { const all = await toasts(); expect(all.filter(t => REFUSED.test(t)), step + ': ' + all.join(' | ')).toEqual([]); };

  await page.goto('/');
  await page.locator('#login-username').fill(process.env.PARKRR_E2E_USER || 'admin');
  await page.locator('#login-password').fill(process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password');
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page.locator('#app-view')).toBeVisible();
  const csrf = (await context.cookies()).find(cookie => cookie.name === 'parkrr_csrf');
  expect(csrf).toBeDefined();
  const headers = { 'X-CSRF-Token': csrf.value };
  const call = async (method, path, data, ok = [200, 201]) => {
    const response = await page.request.fetch('/api' + path, { method, headers, data });
    expect(ok, method + ' ' + path + ': ' + response.status() + ' ' + await response.text()).toContain(response.status());
    const text = await response.text();
    return text ? JSON.parse(text) : null;
  };
  const planOf = (hallId) => call('GET', '/halls/' + hallId + '/plan');

  const tag = Date.now();
  let person, category, garage;
  try {
    person = await call('POST', '/persons', { first_name: 'Planer', last_name: 'Live-' + tag });
    category = await call('POST', '/categories', { name: 'Planer-' + tag, default_monthly_cost: 20, default_yearly_cost: 200 });
    garage = await call('POST', '/garages', { name: 'Planer-' + tag });
    const hall = await call('POST', '/garages/' + garage.id + '/halls', { name: 'Live', geometry: { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4, load: 10, settings: { buffer: true, bufferM: 0.3 } } });
    const vehicle = async (label) => {
      const v = await call('POST', '/vehicles', { person_id: person.id, category_id: category.id, label, start_date: '2026-01-01', billing_period: 'monthly', status: 'stored' });
      await call('PUT', '/vehicles/' + v.id + '/dimensions', { length_m: 5, width_m: 2, height_m: 2.5, weight_t: 2 });
      return v;
    };
    const dropped = await vehicle('Live Ablage ' + tag), back = await vehicle('Live Zurück ' + tag);
    // Der bisherige Platz: das Gefährt stand schon einmal hier, der Platz ist jetzt leer.
    const old = await call('POST', '/halls/' + hall.id + '/spots', { label: 'Alt-' + tag, geometry: { x: 13, y: 8, w: 5, h: 2, rot: 0 } });
    await call('PUT', '/spots/' + old.id + '/vehicle', { vehicle_id: back.id });
    for (const status of ['collected', 'stored']) await call('POST', '/vehicles/' + back.id + '/status', { status });

    const openHall = async () => { await page.goto('/#/hall/' + hall.id); await expect(page.locator('.hv')).toBeVisible(); await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false'); };
    const arm = async (v) => {
      await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
      await page.locator('.hv-row', { hasText: v.label }).click();
      await expect(page.locator('.hv-detail h3')).toHaveText(v.label + ' einstellen');
    };
    await openHall();

    // 1. Aus „Nicht platziert“ auf den ersten Vorschlag.
    await arm(dropped);
    await page.locator('.hv-mode-ok').click();
    await expect(page.locator('.hv-detail h3')).toHaveText(dropped.label);
    await noRefusal('Einstellen');

    // 2. Der bisherige Platz, als erster Vorschlag.
    await arm(back);
    await expect(page.locator('.hv-sugg-btn').first()).toContainText('Bisheriger Platz');
    await page.locator('.hv-mode-ok').click();
    await expect(page.locator('#toast')).toContainText('steht wieder auf dem bisherigen Platz');
    await expect(page.locator('.hv-detail h3')).toHaveText(back.label);
    await noRefusal('bisheriger Platz');

    // 3. Status und „ohne Abstand“ gleich danach, auf dem Stand der Antwort.
    await page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' }).click();
    await expect(page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('checkbox', { name: 'ohne Abstand' }).click();
    await expect.poll(async () => (await planOf(hall.id)).spots.find(s => s.id === old.id).geometry.noBuf).toBe(true);
    await noRefusal('Status und Abstand');

    // Neu laden: der gespeicherte Stand, und nichts schreibt mehr.
    const before = await planOf(hall.id);
    await page.reload();
    await expect(page.locator('.pl-veh')).toHaveCount(2);
    await page.locator('.hv-row', { hasText: back.label }).click();
    await expect(page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByRole('checkbox', { name: 'ohne Abstand' })).toBeChecked();
    const plan = await planOf(hall.id), byVeh = (id) => plan.spots.find(s => s.vehicle_id === id);
    expect(byVeh(back.id).id, 'das zurückgekehrte Gefährt steht auf seinem alten Platz').toBe(old.id);
    expect(byVeh(back.id).geometry).toMatchObject({ x: 13, y: 8, w: 5, h: 2, status: 'resv' });
    expect(byVeh(dropped.id)).toBeDefined();
    for (const s of plan.spots) expect(before.spots.find(b => b.id === s.id).updated_at).toBe(s.updated_at);
    await noRefusal('nach dem Neuladen');
  } finally {
    for (const [path, record] of [['/persons/', person], ['/garages/', garage], ['/categories/', category]]) {
      if (!record) continue;
      const response = await page.request.delete('/api' + path + record.id, { headers: { 'X-CSRF-Token': ((await context.cookies()).find(c => c.name === 'parkrr_csrf') || {}).value } });
      expect(response.ok(), path + ': ' + await response.text()).toBe(true);
    }
  }
});

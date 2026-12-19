// Schreibzugriffe beider Hallenansichten gegen einen echten Server: Platzieren aus
// „Nicht platziert“, der bisherige Platz, Auto-Anordnen und „Pufferzone“ in der bisherigen
// Ansicht, der Status in der neuen. Keiner darf am eigenen Stand scheitern (kein Anhalten,
// kein Konflikt), und nach dem Neuladen steht da, was gespeichert wurde.
// Nur mit PARKRR_BASE_URL (ein Wegwerf-Server, nie der Standard :8080).
const { test, expect } = require('@playwright/test');

const BASE = process.env.PARKRR_BASE_URL || '';
test.skip(!BASE || /:8080(\/|$)/.test(BASE), 'Requires PARKRR_BASE_URL pointing at a disposable Parkrr server.');

const REFUSED = /angehalten|inzwischen|Konflikt|fehlgeschlagen|Erst speichern/;

test('both hall views write on the stand they show, and a reload shows it', async ({ page, context }) => {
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
    const hall = await call('POST', '/garages/' + garage.id + '/halls', { name: 'Live', geometry: { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4, load: 10 } });
    const vehicle = async (label) => {
      const v = await call('POST', '/vehicles', { person_id: person.id, category_id: category.id, label, start_date: '2026-01-01', billing_period: 'monthly', status: 'stored' });
      await call('PUT', '/vehicles/' + v.id + '/dimensions', { length_m: 5, width_m: 2, height_m: 2.5, weight_t: 2 });
      return v;
    };
    const dropped = await vehicle('Live Ablage ' + tag), back = await vehicle('Live Zurück ' + tag);
    // Der bisherige Platz: das Gefährt stand schon einmal hier, der Platz ist jetzt leer.
    const old = await call('POST', '/halls/' + hall.id + '/spots', { label: 'Alt-' + tag, geometry: { x: 13, y: 8, w: 5, h: 2, rot: 0 } });
    await call('PUT', '/spots/' + old.id + '/vehicle', { vehicle_id: back.id });
    await call('DELETE', '/spots/' + old.id + '/vehicle');

    // ---- bisherige Ansicht ----
    await page.evaluate(() => localStorage.setItem('parkrr-hall-ui', 'alt'));
    await page.goto('/#/hall/' + hall.id);
    await expect(page.locator('.gp')).toBeVisible();
    await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
    const saved = page.locator('.gp button', { hasText: '✓ Gespeichert' });

    // 1. Aus „Nicht platziert“ auf die Fläche ziehen.
    const card = page.locator('.gp-vehc', { hasText: dropped.label });
    // Der Planer baut Rail und Plan nach dem Öffnen verzögert neu auf (Einpassen).
    await expect(card).toBeVisible();
    await page.waitForTimeout(1000);
    await card.evaluate(n => n.scrollIntoView({ block: 'center' }));
    const from = await card.boundingBox(), area = await page.locator('.gp-planwrap').boundingBox();
    await page.mouse.move(from.x + 20, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + 60, from.y + from.height / 2, { steps: 4 });
    await page.mouse.move(area.x + area.width * 0.3, area.y + area.height * 0.35, { steps: 8 });
    await page.mouse.up();
    await expect(page.locator('#toast')).toContainText(dropped.label + ' platziert');
    await expect(card).toHaveCount(0);
    await noRefusal('Ablage');

    // 2. Der bisherige Platz, aus den Vorschlägen.
    const backCard = page.locator('.gp-vehc', { hasText: back.label });
    await backCard.scrollIntoViewIfNeeded();
    await backCard.click();
    await page.getByRole('button', { name: /^Vorschlag 1 übernehmen: bisheriger Platz/ }).click();
    await expect(page.locator('#toast')).toContainText('steht wieder auf seinem bisherigen Platz');
    await noRefusal('bisheriger Platz');

    // 3. Auto-Anordnen (nur die platzierten: „Nicht platziert“ ist hier serverweit).
    await page.locator('button', { hasText: 'Platzierte anordnen' }).click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#toast')).toContainText('angeordnet');
    await noRefusal('Anordnen');

    // 4. „Pufferzone“ am abgelegten Gefährt.
    let plan = await planOf(hall.id);
    const droppedSpot = plan.spots.find(s => s.vehicle_id === dropped.id);
    expect(droppedSpot, 'das abgelegte Gefährt steht im Plan').toBeDefined();
    const block = page.locator('.gp-block.veh[data-id="' + droppedSpot.id + '"]');
    await block.evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
    await block.click();
    await page.locator('.gp button', { hasText: 'Pufferzone:' }).click();
    await expect(saved).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(1500); // länger als die Entprellung: nichts wartet mehr
    await expect(saved).toBeVisible();
    await noRefusal('Pufferzone');

    // Neu laden: der gespeicherte Stand.
    const before = await planOf(hall.id);
    await page.reload();
    await expect(page.locator('.gp')).toBeVisible();
    await expect(page.locator('.gp-block.veh')).toHaveCount(before.spots.filter(s => s.vehicle_id).length);
    plan = await planOf(hall.id);
    const byVeh = (id) => plan.spots.find(s => s.vehicle_id === id);
    expect(byVeh(back.id) && byVeh(back.id).id, 'das zurückgekehrte Gefährt steht auf seinem alten Platz').toBe(old.id);
    expect(byVeh(dropped.id).geometry.noBuf, 'Pufferzone aus ist gespeichert').toBe(true);
    for (const s of plan.spots) expect(before.spots.find(b => b.id === s.id).updated_at, 'nach dem Laden schreibt nichts mehr').toBe(s.updated_at);

    // ---- neue Ansicht: Status ----
    await page.goto('/#/hall/' + hall.id + '?ansicht=neu');
    await expect(page.locator('.hv')).toBeVisible();
    await page.locator('.hv-row', { hasText: back.label }).click();
    await page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' }).click();
    await expect(page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' })).toHaveAttribute('aria-pressed', 'true');
    await noRefusal('Status');
    await page.reload();
    await expect(page.locator('.hv')).toBeVisible();
    await page.locator('.hv-row', { hasText: back.label }).click();
    await expect(page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' })).toHaveAttribute('aria-pressed', 'true');
    plan = await planOf(hall.id);
    expect(byVeh(back.id).geometry.status).toBe('resv');
    await noRefusal('nach dem Neuladen');
  } finally {
    for (const [path, record] of [['/persons/', person], ['/garages/', garage], ['/categories/', category]]) {
      if (!record) continue;
      const response = await page.request.delete('/api' + path + record.id, { headers: { 'X-CSRF-Token': ((await context.cookies()).find(c => c.name === 'parkrr_csrf') || {}).value } });
      expect(response.ok(), path + ': ' + await response.text()).toBe(true);
    }
  }
});

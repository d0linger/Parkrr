// Hallenansicht (Dezember 2026): die neue Ansicht einer Halle. Synthetische Antworten,
// kein Backend. Geprüft wird, was der Benutzer sieht und was an den Server geht.
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { mockUI, origin } = require('./helpers/ui-fixture');

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-10T12:00:00Z'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

// 20 × 12 m, oben links ein Strombereich, in der Mitte eine Fahrstraße, zwei Plätze A1/A2.
const geometry = () => ({
  Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 3, load: 5,
  excl: [
    { kind: 'power', x: 0, y: 0, w: 8, h: 4, rot: 0, label: 'Strom' },
    { kind: 'lane', x: 0, y: 5, w: 20, h: 2, rot: 0, label: 'Fahrstraße' },
    { kind: 'stell', x: 1, y: 8, w: 7, h: 3, rot: 0, label: 'Stellplatz', zid: 'za1', name: 'A1' },
    { kind: 'stell', x: 9, y: 8, w: 7, h: 3, rot: 0, label: 'Stellplatz', zid: 'za2', name: 'A2' },
  ],
});
const spot = (id, vid, label, x, y, extra = {}) => ({ id, hall_id: 1, label: label + ' #' + vid, geometry: { x, y, w: 6, h: 2.2, rot: 0, status: 'busy' },
  vehicle_id: vid, vehicle_label: label, vehicle_type: 'Wohnwagen', person_id: vid, person_name: 'Demo Person ' + vid, length_m: 6, width_m: 2.2, height_m: 2.6,
  needs_power: false, vehicle_status: 'stored', start_date: '2026-10-01', ...extra });
function world() {
  const w = {
    hall: { id: 1, garage_id: 1, name: 'Halle Nord', geometry: geometry(), sort_order: 0, rev: 3 },
    spots: [spot(11, 1, 'Demo Hobby', 1, 1), spot(12, 2, 'Demo Knaus', 1.5, 8.4, { needs_power: true, end_date: '2026-12-15', license_plate: 'L-DEMO 2' })],
    unplaced: [{ id: 3, label: 'Demo Käfer', type: 'PKW', person_id: 3, person_name: 'Demo Person 3', length_m: 4.2, width_m: 1.7, needs_power: false, end_date: null }],
    writes: [], nextSpot: 20, failPlan: false,
  };
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  w.overrides = {
    '/garages/1/halls': [{ id: 1, garage_id: 1, name: 'Halle Nord', sort_order: 0, rev: 3 }, { id: 2, garage_id: 1, name: 'Halle Süd', sort_order: 1, rev: 0 }],
    '/halls/1/plan': (route) => (w.failPlan ? route.abort() : json(route, 200, { hall: w.hall, garage_name: 'Demo-Garage', spots: w.spots })),
    '/vehicles/unassigned': (route) => json(route, 200, w.unplaced),
    '/planner-icons': [],
    '/spots/11/move': (route) => { const b = route.request().postDataJSON(); w.writes.push(['move', 11, b]); w.spots[0].geometry = b.geometry; return json(route, 200, { id: 11, hall_id: 1 }); },
    '/halls/1/placements': (route) => {
      const b = route.request().postDataJSON(); w.writes.push(['place', b]);
      const v = w.unplaced.find((x) => x.id === b.vehicle_id); w.unplaced = w.unplaced.filter((x) => x !== v);
      const id = w.nextSpot++; w.spots.push(spot(id, v.id, v.label, 0, 0, { geometry: b.geometry, vehicle_type: v.type, length_m: v.length_m, width_m: v.width_m }));
      return json(route, 201, { id, label: v.label + ' #' + v.id, hall_id: 1 });
    },
    '/spots/11': (route) => { w.writes.push([route.request().method(), 11]); if (route.request().method() === 'DELETE') { const s = w.spots.find((x) => x.id === 11); w.spots = w.spots.filter((x) => x !== s); w.unplaced.push({ id: 1, label: 'Demo Hobby', type: 'Wohnwagen', person_name: 'Demo Person 1', length_m: 6, width_m: 2.2 }); } return json(route, 200, { status: 'ok' }); },
  };
  return w;
}
async function open(page, w, { role = 'admin', width = 1440, height = 900, route = 'hall/1?ansicht=neu' } = {}) {
  await page.setViewportSize({ width, height });
  const requests = await mockUI(page, { role, overrides: w.overrides });
  await page.goto(origin + '/#/' + route);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  return requests;
}
const writesOf = (requests) => requests.filter((r) => r.method !== 'GET').map((r) => r.method + ' ' + r.path);

test('the new hall view is the default; the previous planner is one press away and remembered per browser', async ({ page }) => {
  const w = world();
  await open(page, w, { route: 'hall/1' });
  await expect(page.locator('.hv')).toBeVisible();
  await expect(page.locator('.gp')).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem('parkrr-hall-ui'))).toBe(null);
  await page.locator('.hv-classic').click();
  await expect(page.locator('.gp')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('parkrr-hall-ui'))).toBe('alt');
  // Die Wahl hält über ein Neuladen.
  await page.reload();
  await expect(page.locator('.gp')).toBeVisible();
  await page.locator('.gp-newview').click();
  await expect(page.locator('.hv')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('parkrr-hall-ui'))).toBe('neu');
});

test('view: counts, list, search highlight, place numbers and detail without any write', async ({ page }) => {
  const w = world();
  const requests = await open(page, w);
  await expect(page.locator('.hv-name')).toHaveText('Halle Nord');
  await expect(page.locator('.hv-counts')).toHaveText('2 Gefährte · 1 von 2 Plätzen frei');
  await expect(page.locator('.hv-list .hv-row')).toHaveCount(2);
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  await expect(page.locator('.pl-lab-place')).toHaveText(['A1', 'A2']);
  await page.locator('.hv-search').fill('l-demo');
  await expect(page.locator('.hv-list .hv-row')).toHaveCount(1);
  await expect(page.locator('.pl-veh.is-hit')).toHaveCount(1);
  await expect(page.locator('.pl-veh.is-dim')).toHaveCount(1);
  await page.locator('.hv-search').press('Enter');
  const detail = page.locator('.hv-detail');
  await expect(detail.locator('h3')).toHaveText('Demo Knaus');
  await expect(detail).toContainText('A1');
  await expect(detail).toContainText('Braucht Strom, steht aber außerhalb des Strombereichs.');
  await expect(detail.locator('.hv-fact.is-due dd')).toHaveText('1.10.2026 bis 15.12.2026');
  // Einfärbungen: Strom zeigt den Fehlstand, Abholung das nahe Mietende.
  await page.locator('.hv-search').fill('');
  await page.locator('.hv-overlay .hv-seg-btn', { hasText: 'Strom' }).click();
  await expect(page.locator('.pl-veh.ov-miss')).toHaveCount(1);
  await page.locator('.hv-overlay .hv-seg-btn', { hasText: 'Abholung' }).click();
  await expect(page.locator('.pl-veh.ov-due')).toHaveCount(1);
  // Reiter Plätze
  await page.locator('.hv-tab', { hasText: 'Plätze' }).click();
  await expect(page.locator('.hv-row-place')).toHaveCount(2);
  await expect(page.locator('.hv-row-place').nth(1)).toContainText('frei');
  expect(writesOf(requests)).toEqual([]);
  const axe = (await new AxeBuilder({ page }).include('.hv').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => v.id);
  expect(axe).toEqual([]);
});

test('move: a suggestion is one tap, an invalid position cannot be confirmed, undo restores', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-move').click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby umsetzen');
  // Der erste Vorschlag ist der freie Platz A2.
  await expect(page.locator('.hv-sugg-btn').first()).toContainText('Platz A2');
  // Gedreht steht es in der Fahrstraße: nicht bestätigbar, der Grund steht da.
  await page.locator('.hv-sugg-btn').first().click();
  await page.locator('.hv-mode-rot').click();
  await expect(page.locator('.hv-mode-ok')).toBeDisabled();
  await expect(page.locator('.hv-mode-why')).toContainText('Nicht möglich');
  await page.locator('.hv-mode-rot').click();
  await page.locator('.hv-mode-rot').click();
  await page.locator('.hv-mode-rot').click();
  await page.locator('.hv-sugg-btn').first().click();
  await expect(page.locator('.hv-mode-why')).toHaveText('Platz A2');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0]).toEqual(['move', 11, { geometry: { x: 9.5, y: 8.4, w: 6, h: 2.2, rot: 0, status: 'busy' } }]);
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect.poll(() => w.writes.length).toBe(2);
  expect(w.writes[1][2].geometry).toMatchObject({ x: 1, y: 1 });
});

test('place: an unplaced vehicle goes onto the plan with one request', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Käfer einstellen');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0][0]).toBe('place');
  expect(w.writes[0][1]).toMatchObject({ vehicle_id: 3, geometry: { w: 4.2, h: 1.7, status: 'busy' } });
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Käfer');
});

test('remove: one tap with undo, which places the vehicle where it stood', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect.poll(() => w.writes.some((x) => x[0] === 'place')).toBe(true);
  expect(w.writes.find((x) => x[0] === 'place')[1]).toMatchObject({ vehicle_id: 1, geometry: { x: 1, y: 1, w: 6, h: 2.2 } });
});

test('a reader sees the plan but no action that writes', async ({ page }) => {
  const w = world();
  await open(page, w, { role: 'viewer' });
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby');
  await expect(page.locator('.hv-act-move, .hv-act-remove, .hv-edit, .hv-statseg')).toHaveCount(0);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await expect(page.locator('.hv-row-go')).toHaveCount(0);
});

test('phone: list first, a tap opens the plan with the sheet; the plan request failing keeps the last state', async ({ page }) => {
  const w = world();
  await open(page, w, { width: 390, height: 844 });
  await expect(page.locator('.hv-side')).toBeVisible();
  await expect(page.locator('.hv-stage')).toBeHidden();
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click();
  await expect(page.locator('.hv-stage')).toBeVisible();
  const sheet = await page.locator('.hv-detail').boundingBox();
  expect(sheet.y + sheet.height).toBeLessThanOrEqual(844);
  expect(sheet.height).toBeLessThanOrEqual(844 * 0.5);
  // Das gewählte Gefährt liegt über dem Blatt, nicht darunter.
  const veh = await page.locator('.pl-veh.is-sel').boundingBox();
  expect(veh.y + veh.height).toBeLessThanOrEqual(sheet.y);
  for (const b of await page.locator('.hv-detail .btn').all()) expect((await b.boundingBox()).height).toBeGreaterThanOrEqual(44);
  w.failPlan = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.hv-offline')).toContainText('Keine Verbindung');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  w.failPlan = false;
  await page.locator('.hv-offline button').click();
  await expect(page.locator('.hv-offline')).toBeHidden();
});

// Der Scanner folgt nur Wegen dieses Programms. Die Kamera und der Detektor des Browsers
// sind hier ersetzt: geprüft wird, was mit dem gelesenen Text geschieht.
async function fakeCamera(page, values) {
  await page.addInitScript((values) => {
    const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 48; canvas.getContext('2d').fillRect(0, 0, 64, 48);
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => canvas.captureStream(5) } });
    let i = 0;
    window.BarcodeDetector = class { async detect() { const v = values[Math.min(i++, values.length - 1)]; return v ? [{ rawValue: v }] : []; } };
  }, values);
}
test('scanner: a foreign code is refused, a vehicle label selects the vehicle, a place sign shows the place', async ({ page }) => {
  const w = world();
  await fakeCamera(page, ['https://example.org/#/users', 'https://parkrr.example/#/vehicles/2']);
  await open(page, w);
  await page.locator('.hv-scan-btn').click();
  await expect(page.locator('.hv-scan')).toContainText('Dieser Code gehört nicht zu Parkrr.');
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Knaus');
  await expect(page.locator('.hv-scan')).toHaveCount(0);
  expect(page.url()).toContain('#/hall/1');
});
test('scanner: a place sign of this hall shows the place', async ({ page }) => {
  const w = world();
  await fakeCamera(page, ['http://other-host/#/hall/1?ansicht=neu&platz=A2']);
  await open(page, w);
  await page.locator('.hv-scan-btn').click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Platz A2');
  await expect(page.locator('.pl-zone.is-hit')).toHaveCount(1);
});
test('scanner: without a detector the view says so and points to the camera app', async ({ page }) => {
  const w = world();
  await page.addInitScript(() => { delete window.BarcodeDetector; });
  await open(page, w);
  await page.locator('.hv-scan-btn').click();
  await expect(page.locator('.toast')).toContainText('Kamera-App des Telefons');
});

// Bildschirmpunkt eines Planpunkts in Metern.
const at = (page, x, y) => page.evaluate(([x, y]) => {
  const g = document.querySelector('.hv-svg .pl-world').getAttribute('transform').match(/matrix\(([^)]+)\)/)[1].split(' ').map(Number);
  const r = document.querySelector('.hv-svg').getBoundingClientRect();
  return [r.left + x * g[0] + g[4], r.top + y * g[3] + g[5]];
}, [x, y]);
async function dragPx(page, p, q) {
  await page.mouse.move(p[0], p[1]); await page.mouse.down();
  await page.mouse.move((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, { steps: 4 }); await page.mouse.move(q[0], q[1], { steps: 4 });
  await page.mouse.up();
}

test('rotation handle: dragging it turns the vehicle in 15° steps and the angle is saved', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await expect(page.locator('.pl-rot-dot')).toHaveCount(1);
  const dot = await page.locator('.pl-rot-dot').boundingBox();
  const c = await at(page, 4, 2.1);
  // Der Griff steht über der Mitte; 15° nach rechts ist die Richtung (sin 15°, −cos 15°).
  await dragPx(page, [dot.x + dot.width / 2, dot.y + dot.height / 2], [c[0] + 120 * 0.2588, c[1] - 120 * 0.9659]);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby umsetzen');
  await expect(page.locator('.hv-mode-why')).toHaveText('Freie Fläche · 15°');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0]).toEqual(['move', 11, { geometry: { x: 1, y: 1, w: 6, h: 2.2, rot: 15, status: 'busy' } }]);
});

test('snap: dropped near a corner the vehicle lands flush on both edges', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  // Losgelassen 30 cm vor der rechten und 20 cm vor der oberen Kante.
  await dragPx(page, await at(page, 4, 2.1), await at(page, 16.7, 1.3));
  await expect(page.locator('.pl-ghost')).toHaveAttribute('transform', 'translate(17 1.1) rotate(0)');
  await expect(page.locator('.hv-banner')).toHaveText('Hier ist frei.');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0][2].geometry).toMatchObject({ x: 14, y: 0, rot: 0 });
});

test('place all: free numbered places first, the rest packed, nothing lands in the lane', async ({ page }) => {
  const w = world();
  w.unplaced.push({ id: 4, label: 'Demo MG', type: 'PKW', person_id: 4, person_name: 'Demo Person 4', length_m: 4, width_m: 1.6, needs_power: false, end_date: null });
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg).toContainText('Alle 2 Gefährte passen in die Halle. Jedes behält einen Weg zur Fahrstraße.');
  await dlg.getByRole('button', { name: 'Einstellen' }).click();
  await expect.poll(() => w.writes.length).toBe(2);
  expect(w.writes.map((x) => x[0])).toEqual(['place', 'place']);
  // Der freie Platz A2 (9–16 × 8–11) nimmt das erste Gefährt mittig auf.
  expect(w.writes[0][1]).toMatchObject({ vehicle_id: 3, geometry: { x: 10.4, y: 8.65, w: 4.2, h: 1.7, rot: 0 } });
  const g = w.writes[1][1].geometry, hy = g.rot % 180 ? g.w / 2 : g.h / 2, cy = g.y + g.h / 2;
  expect(cy + hy <= 5.001 || cy - hy >= 6.999).toBe(true);
  await expect(page.locator('.pl-veh')).toHaveCount(4);
  await expect(page.locator('.toast')).toContainText('2 Gefährte eingestellt');
});

test('phone: the rotation handle of the vehicle being moved is never under the status banner', async ({ page }) => {
  const w = world();
  await open(page, w, { width: 390, height: 844 });
  // Demo Hobby steht an der oberen Hallenkante: sein Griff läge ohne Nachrücken unter dem Hinweis.
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-move').click();
  await expect(page.locator('.hv-banner')).toBeVisible();
  await expect.poll(async () => {
    const k = await page.locator('.pl-rot-dot').boundingBox(), b = await page.locator('.hv-banner').boundingBox();
    return !!k && !!b && k.y >= b.y + b.height;
  }).toBe(true);
});

const { test: base, expect } = require('@playwright/test');
const { mockUI, origin } = require('./helpers/ui-fixture');
const { overrides, hall } = require('./helpers/overhaul-fixture');

// Ausbauplan, offene Punkte (Entscheidungen vom 22.10.2026): O1 Flächenauslastung auf
// der Startseite und im Planer, O3 Vorjahresplatz als erster Platzvorschlag, O6 „Ist
// zurück“ durch den Hallendienst — und das Speichern des Hallendiensts im Planer.
const test = base.extend({
  browserErrors: [async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error' && !/403/.test(message.text())) errors.push(message.text()); });
    await use(errors);
    expect(errors, 'uncaught browser and console errors').toEqual([]);
  }, { auto: true }],
});
test.use({ serviceWorkers: 'block', locale: 'de-DE', timezoneId: 'Europe/Vienna', reducedMotion: 'reduce' });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-22T10:00:00Z'));
});
const json = (body, status = 200) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const bodyOf = route => JSON.parse(route.request().postData() || '{}');
async function open(page, route) {
  await page.goto(origin + '/#/' + route);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
}

test('Startseite: Belegung je Halle als Flächenauslastung wie in der Hallenansicht', async ({ page }) => {
  await mockUI(page, { role: 'admin', overrides: { ...overrides,
    '/occupancy': { active: 5, placed: 3, trend: [], halls: [
      { hall_id: 1, name: 'Halle Nord', garage_name: 'Standort Nord', placed: 2, geometry: { Wm: 10, Hm: 8 }, excl: [], spots: [{ vehicle_id: 1, geometry: { x: 1, y: 1, w: 7, h: 4.8 } }] },
      { hall_id: 2, name: 'Halle Süd', garage_name: 'Standort Nord', placed: 1, geometry: {}, excl: [], spots: [{ vehicle_id: 2, geometry: { x: 1, y: 1, w: 4, h: 2 } }] }] } } });
  await open(page, 'dashboard');
  const nord = page.getByRole('button', { name: /^Halle Nord \(Standort Nord\) im Planer öffnen/ });
  await expect(nord).toHaveAccessibleName('Halle Nord (Standort Nord) im Planer öffnen, 42 % belegt, 34 m² von 80 m², 2 Gefährte');
  await expect(nord.locator('.bar-val')).toHaveText('42 %');
  await expect(nord.locator('.dash-bar-fill')).toHaveAttribute('style', /width: ?42%/);
  const sued = page.getByRole('button', { name: /^Halle Süd/ });
  await expect(sued).toHaveAccessibleName(/1 Gefährt, Grundriss noch nicht gezeichnet$/);
  await expect(sued.locator('.dash-bar-fill')).toHaveCount(0);
});

test('Hallenansicht: Auslastung im Kopf ohne gespeicherte Fläche, nichts wird geschrieben', async ({ page }) => {
  const { park, ...legacy } = hall.geometry;
  const requests = await mockUI(page, { role: 'admin', overrides: { ...overrides,
    '/halls/1/plan': { ...overrides['/halls/1/plan'], hall: { ...hall, geometry: legacy } } } });
  await open(page, 'hall/1');
  // Halle 14 × 9 m ohne Wände: nutzbar 126 m², belegt 6 × 2,4 = 14,4 m² → 11 %.
  await expect(page.locator('.hv-counts')).toHaveText('1 Gefährt · 11 % der Fläche belegt');
  await page.waitForTimeout(600);
  expect(requests.filter(r => r.method !== 'GET').map(r => r.method + ' ' + r.path)).toEqual([]);
});

test('Hallendienst verschiebt ein Gefährt: der Platz wird gespeichert, der Grundriss nicht angefasst', async ({ page }) => {
  let moved = null;
  const requests = await mockUI(page, { role: 'hallendienst', overrides: { ...overrides,
    '/spots/1/move': route => { moved = bodyOf(route); return json({ id: 1, hall_id: 1 })(route); } } });
  await open(page, 'hall/1');
  await page.locator('.hv-list .hv-row').first().click();
  await page.getByRole('button', { name: 'Umsetzen', exact: true }).click();
  await page.locator('.hv-sugg-btn').first().click();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => moved).not.toBeNull();
  expect(requests.filter(r => r.method === 'PUT' && r.path.startsWith('/halls/'))).toEqual([]);
});

test('Hallendienst: „Ist zurück“ am Gefährt, verlängern und abholen bleiben im Büro', async ({ page }) => {
  let returned = null;
  const pause = { id: 5, from: '2026-10-01T00:00:00Z', until: '9999-12-31T00:00:00Z', planned: '2026-10-14T00:00:00Z', hold_spot: true };
  const fleet = overrides['/vehicles'].map((v, i) => i === 0 ? { ...v, status: 'stored', pauses: [pause] } : v);
  await mockUI(page, { role: 'hallendienst', overrides: { ...overrides, '/vehicles': fleet,
    '/vehicle-pauses/5/return': route => { returned = bodyOf(route); return json({ removed: false, relinked: false, paid_through: null, prev_spot_id: null, vehicle_id: 1 })(route); } } });
  await open(page, 'vehicle/1');
  await expect(page.locator('.badge-away').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /eine Woche später/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /doch abgeholt/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Demo Wohnmobil 1 ist zurück' }).first().click();
  await expect.poll(() => returned).toEqual({});
});

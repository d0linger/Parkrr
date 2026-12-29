// Hallenansicht (Dezember 2026): die neue Ansicht einer Halle. Synthetische Antworten,
// kein Backend. Geprüft wird, was der Benutzer sieht und was an den Server geht.
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { mockUI, origin, listen } = require('./helpers/ui-fixture');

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
// Der Stand eines Platzes, wie der Server ihn nennt: mit Mikrosekunden, die ein Date verlöre.
const V0 = '2026-12-01T08:00:00.123456Z';
const spot = (id, vid, label, x, y, extra = {}) => ({ id, hall_id: 1, label: label + ' #' + vid, geometry: { x, y, w: 6, h: 2.2, rot: 0, status: 'busy' }, updated_at: V0,
  vehicle_id: vid, vehicle_label: label, vehicle_type: 'Wohnwagen', person_id: vid, person_name: 'Demo Person ' + vid, length_m: 6, width_m: 2.2, height_m: 2.6,
  needs_power: false, vehicle_status: 'stored', start_date: '2026-10-01', ...extra });
function world() {
  const w = {
    hall: { id: 1, garage_id: 1, name: 'Halle Nord', geometry: geometry(), sort_order: 0, rev: 3 },
    spots: [spot(11, 1, 'Demo Hobby', 1, 1), spot(12, 2, 'Demo Knaus', 1.5, 8.4, { needs_power: true, end_date: '2026-12-15', license_plate: 'L-DEMO 2' })],
    unplaced: [{ id: 3, label: 'Demo Käfer', type: 'PKW', person_id: 3, person_name: 'Demo Person 3', length_m: 4.2, width_m: 1.7, needs_power: false, end_date: null }],
    writes: [], nextSpot: 20, epoch: 1, failPlan: false, hold: null, held: 0, heldDone: 0, undoChanged: false,
  };
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  w.json = json;
  w.overrides = {
    '/garages/1/halls': [{ id: 1, garage_id: 1, name: 'Halle Nord', sort_order: 0, rev: 3 }, { id: 2, garage_id: 1, name: 'Halle Süd', sort_order: 1, rev: 0 }],
    // w.older: eine ältere Version nennt keine batch_epoch.
    // w.hold: die Antwort trägt den Stand von jetzt, kommt aber erst an, wenn das Versprechen eingelöst ist.
    '/halls/1/plan': async (route) => {
      if (w.failPlan) return route.abort();
      const body = JSON.stringify({ hall: w.hall, garage_name: 'Demo-Garage', spots: w.spots.filter((s) => !s || s.hall_id === 1), ...(w.older ? {} : { batch_epoch: w.epoch }) });
      if (w.hold) { w.held++; await w.hold; await route.fulfill({ status: 200, contentType: 'application/json', body }); w.heldDone++; return; }
      return route.fulfill({ status: 200, contentType: 'application/json', body });
    },
    '/vehicles/unassigned': (route) => json(route, 200, w.unplaced),
    '/planner-icons': [],
    '/spots/11/move': (route) => {
      const b = route.request().postDataJSON(); w.writes.push(['move', 11, b]);
      if (b.expect && w.undoChanged) return json(route, 409, { error: 'spot was moved again', code: 'changed' });
      w.spots[0].geometry = b.geometry; return json(route, 200, { id: 11, hall_id: 1 });
    },
    '/halls/1/placements': (route) => {
      const b = route.request().postDataJSON(); w.writes.push(['place', b]);
      const v = w.unplaced.find((x) => x.id === b.vehicle_id); w.unplaced = w.unplaced.filter((x) => x !== v);
      const id = w.nextSpot++; w.spots.push(spot(id, v.id, v.label, 0, 0, { geometry: b.geometry, vehicle_type: v.type, length_m: v.length_m, width_m: v.width_m }));
      return json(route, 201, { id, label: v.label + ' #' + v.id, hall_id: 1, version: V0 });
    },
    '/spots/11': (route) => { w.writes.push([route.request().method(), 11]); return json(route, 200, { status: 'ok' }); },
    // Entfernen, wie der Server es prüft: Stand und Gefährt müssen die genannten sein.
    '/halls/1/spots/geometry': (route) => {
      const [{ id, ...said }] = route.request().postDataJSON().remove, s = w.spots.find((x) => x.id === id);
      w.writes.push(['remove', id, said]);
      if (!s || (said.expect_version && said.expect_version !== s.updated_at) || (said.vehicle_id && said.vehicle_id !== s.vehicle_id))
        return json(route, 409, { error: 'the spot was changed in the meantime', code: 'changed', id });
      w.spots = w.spots.filter((x) => x !== s);
      if (s.vehicle_id) w.unplaced.push({ id: s.vehicle_id, label: s.vehicle_label, type: s.vehicle_type, person_name: s.person_name, length_m: s.length_m, width_m: s.width_m });
      return json(route, 200, { updated: 0, removed: 1, placed: [], versions: {} });
    },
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

test('the hall view opens for every hall link, also one that names the previous planner', async ({ page }) => {
  const w = world();
  await page.addInitScript(() => { localStorage.setItem('parkrr-hall-ui', 'alt'); });
  for (const route of ['hall/1', 'hall/1?ansicht=alt', 'hall/1?ansicht=neu']) {
    await open(page, w, { route });
    await expect(page.locator('.hv')).toBeVisible();
    await expect(page.locator('#page-title')).toHaveText('Halle Nord');
  }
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
  // Der Zug nennt den Stand des Platzes, das Gefährt darauf und den Grundriss, für den er gilt.
  expect(w.writes[0]).toEqual(['move', 11, { geometry: { x: 9.5, y: 8.4, w: 6, h: 2.2, rot: 0, status: 'busy' }, expect_version: V0, vehicle_id: 1, expect_away: false, hall_rev: 3 }]);
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect.poll(() => w.writes.length).toBe(2);
  // Rückgängig nennt die Stelle, an die der Zug das Gefährt gebracht hat.
  expect(w.writes[1][2]).toEqual({ geometry: { x: 1, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' }, expect: { x: 9.5, y: 8.4, w: 6, h: 2.2, rot: 0 }, vehicle_id: 1, expect_away: false, hall_rev: 3 });
});

test('move: undo names the version the move answered with, when the server sends one', async ({ page }) => {
  const w = world();
  const move = w.overrides['/spots/11/move'];
  w.overrides['/spots/11/move'] = (route) => {
    const b = route.request().postDataJSON(); w.writes.push(['move', 11, b]);
    w.spots[0].geometry = b.geometry; return w.json(route, 200, { id: 11, hall_id: 1, version: '2026-12-10T12:00:00.123456Z' });
  };
  expect(typeof move).toBe('function');
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-move').click();
  await page.locator('.hv-sugg-btn').first().click();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect.poll(() => w.writes.length).toBe(2);
  // Die Version ersetzt die Stelle: `expect` geht dann nicht mit. Es ist die des eigenen Zugs,
  // nicht mehr die aus dem Plan.
  expect(w.writes[0][2].expect_version).toBe(V0);
  expect(w.writes[1][2]).toEqual({ geometry: { x: 1, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' }, expect_version: '2026-12-10T12:00:00.123456Z', vehicle_id: 1, expect_away: false, hall_rev: 3 });
});

test('move: undo is refused when the vehicle was moved again, and the plan is reloaded', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-move').click();
  await page.locator('.hv-sugg-btn').first().click();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  // Jemand anderes setzt das Gefährt inzwischen weiter.
  w.undoChanged = true;
  w.spots[0].geometry = { x: 12, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' };
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect(page.locator('.toast')).toContainText('Der Stellplatz wurde inzwischen geändert – Plan neu geladen');
  await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveAttribute('transform', 'translate(15 2.1) rotate(0)');
});

test('move: a spot changed since the move began is refused, and the plan is reloaded', async ({ page }) => {
  const w = world();
  // Der Server nimmt den Zug nur an, wenn Stand und Gefährt noch die genannten sind.
  w.overrides['/spots/11/move'] = (route) => {
    const b = route.request().postDataJSON(); w.writes.push(['move', 11, b]);
    if (b.expect_version !== w.spots[0].updated_at || b.vehicle_id !== w.spots[0].vehicle_id) return w.json(route, 409, { error: 'the spot was changed in the meantime', code: 'changed' });
    w.spots[0].geometry = b.geometry; return w.json(route, 200, { id: 11, hall_id: 1, version: '2026-12-10T12:00:00.5Z' });
  };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-move').click();
  await page.locator('.hv-sugg-btn').first().click();
  await expect(page.locator('.hv-mode-why')).toHaveText('Platz A2');
  // Jemand anderes setzt das Gefährt um, während hier noch gewählt wird.
  w.spots[0].geometry = { x: 12, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' };
  w.spots[0].updated_at = '2026-12-10T11:59:00.654321Z';
  await page.locator('.hv-mode-ok').click();
  await expect(page.locator('.toast')).toContainText('Der Stellplatz wurde inzwischen geändert – Plan neu geladen');
  expect(w.writes).toEqual([['move', 11, { geometry: { x: 9.5, y: 8.4, w: 6, h: 2.2, rot: 0, status: 'busy' }, expect_version: V0, vehicle_id: 1, expect_away: false, hall_rev: 3 }]]);
  // Der Plan zeigt, wohin der andere es gestellt hat; zurückzunehmen gibt es nichts.
  await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveAttribute('transform', 'translate(15 2.1) rotate(0)');
  await expect(page.locator('.toast button', { hasText: 'Rückgängig' })).toHaveCount(0);
});

test('move: a reload during the move does not replace the stand the move began with', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-move').click();
  await page.locator('.hv-sugg-btn').first().click();
  await expect(page.locator('.hv-mode-why')).toHaveText('Platz A2');
  // Der Platz wurde inzwischen geändert, und der Plan lädt neu, solange die Wahl offen ist.
  w.spots[0].updated_at = '2026-12-10T11:59:00.654321Z';
  w.spots[1].geometry = { ...w.spots[1].geometry, y: 8.6 };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.pl-veh[data-spot="12"]')).toHaveAttribute('transform', 'translate(4.5 9.7) rotate(0)');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0][2].expect_version).toBe(V0);
});

test('move into another hall: names the stand of the spot it leaves and the layout of the hall it enters', async ({ page }) => {
  const w = world();
  w.overrides['/halls/2/plan'] = (route) => w.json(route, 200, { hall: { id: 2, garage_id: 1, name: 'Halle Süd', geometry: geometry(), sort_order: 1, rev: 7 }, garage_name: 'Demo-Garage', spots: w.south || [] });
  w.overrides['/spots/11/move'] = (route) => {
    const b = route.request().postDataJSON(); w.writes.push(['move', 11, b]);
    w.spots = w.spots.filter((s) => s.id !== 11);
    w.south = [{ ...spot(40, 1, 'Demo Hobby', 0, 0), hall_id: 2, geometry: b.geometry }];
    return w.json(route, 200, { id: 40, hall_id: 2, version: '2026-12-10T12:00:00.5Z' });
  };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-detail button', { hasText: 'In andere Halle' }).click();
  await page.locator('dialog[open]').first().getByRole('button', { name: 'Halle öffnen' }).click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby hierher umsetzen');
  await page.locator('.hv-sugg-btn').first().click();
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0][2]).toMatchObject({ hall_id: 2, expect_version: V0, vehicle_id: 1, hall_rev: 7 });
  await expect(page.locator('.pl-veh[data-spot="40"]')).toHaveCount(1);
});

test('reload: an older answer that arrives late does not replace the newer plan', async ({ page }) => {
  const w = world();
  await open(page, w);
  let release;
  w.hold = new Promise((r) => { release = r; });
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => w.held).toBe(1);
  w.hold = null;
  w.spots[0].vehicle_label = 'Demo Hobby neu';
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.hv-row', { hasText: 'Demo Hobby neu' })).toHaveCount(1);
  // Jetzt erst trifft die ältere Antwort mit dem alten Stand ein.
  release();
  await expect.poll(() => w.heldDone).toBe(1);
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => setTimeout(r, 100))));
  await expect(page.locator('.hv-row', { hasText: 'Demo Hobby neu' })).toHaveCount(1);
  await expect(page.locator('.hv-offline')).toBeHidden();
});

test('place: a spot taken in the meantime is refused in German and the plan is reloaded', async ({ page }) => {
  const w = world();
  w.overrides['/halls/1/placements'] = (route) => {
    w.writes.push(['place', route.request().postDataJSON()]);
    // Ein anderer Benutzer war schneller.
    w.spots.push(spot(30, 9, 'Demo Fremd', 12, 1));
    return w.json(route, 409, { error: 'the space is occupied', code: 'occupied' });
  };
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-ok').click();
  await expect(page.locator('.toast')).toContainText('Dort steht inzwischen ein anderes Gefährt – Plan neu geladen');
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  await expect(page.locator('.hv-tab', { hasText: 'Nicht platziert' })).toContainText('1');
});

test('place: a layout changed in the meantime is refused in German and the plan is reloaded', async ({ page }) => {
  const w = world();
  w.overrides['/halls/1/placements'] = (route) => {
    const b = route.request().postDataJSON(); w.writes.push(['place', b]);
    if (b.hall_rev !== w.hall.rev) return w.json(route, 409, { error: 'the hall layout was changed in the meantime', code: 'layout_changed' });
    return w.json(route, 500, { error: 'unexpected' });
  };
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
  // Ein anderer veröffentlicht inzwischen einen neuen Grundriss mit einem Platz mehr.
  w.hall.rev = 4;
  w.hall.geometry.excl.push({ kind: 'stell', x: 12, y: 1, w: 7, h: 3, rot: 0, label: 'Stellplatz', zid: 'zb1', name: 'B1' });
  await page.locator('.hv-mode-ok').click();
  await expect(page.locator('.toast')).toContainText('Der Grundriss wurde inzwischen geändert – Plan neu geladen');
  expect(w.writes.length).toBe(1);
  expect(w.writes[0][1].hall_rev).toBe(3);
  await expect(page.locator('.hv-tab', { hasText: 'Nicht platziert' })).toContainText('1');
});

test('a refused write says so when the reload fails too, and offers to load again', async ({ page }) => {
  const w = world();
  w.overrides['/halls/1/placements'] = (route) => { w.failPlan = true; return w.json(route, 409, { error: 'vehicle is not eligible', code: 'not_eligible' }); };
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-ok').click();
  await expect(page.locator('.toast')).toContainText('Dieses Gefährt kann nicht mehr eingestellt werden – der Plan konnte nicht neu geladen werden');
  await expect(page.locator('.hv-offline')).toContainText('Keine Verbindung');
});

test('place: Enter on "Abbrechen" cancels and writes nothing; Enter on the plan confirms', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
  await page.locator('.hv-mode-cancel').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.hv-banner')).toBeHidden();
  await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));
  expect(w.writes).toEqual([]);
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  // Ohne Fokus auf einem Bedienelement bleibt Enter die Abkürzung für „Hier einstellen“.
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.press('Enter');
  await expect.poll(() => w.writes.length).toBe(1);
});

test('search finds an unplaced vehicle by its licence plate', async ({ page }) => {
  const w = world();
  w.unplaced[0].plate = 'W-KAEFER 7';
  w.unplaced.push({ id: 4, label: 'Demo MG', type: 'PKW', person_id: 4, person_name: 'Demo Person 4', length_m: 4, width_m: 1.6, needs_power: false, end_date: null, plate: 'G-MG 4' });
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await expect(page.locator('.hv-list .hv-row')).toHaveCount(2);
  await page.locator('.hv-search').fill('w-kaefer');
  await expect(page.locator('.hv-list .hv-row')).toHaveCount(1);
  await expect(page.locator('.hv-list .hv-row')).toContainText('Demo Käfer');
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
  expect(w.writes[0][1]).toMatchObject({ vehicle_id: 3, geometry: { w: 4.2, h: 1.7, status: 'busy' }, hall_rev: 3 });
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Käfer');
});

// Der Platz vom letzten Mal steht leer noch im Plan. Er kommt als erster Vorschlag und wird
// mit einem Request wieder verknüpft; daneben gilt ein gewöhnliches Einstellen.
function worldWithOldSpot(extra = {}) {
  const w = world();
  w.spots.push({ id: 15, hall_id: 1, label: 'Alt #3', geometry: { x: 12, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' }, updated_at: V0, vehicle_id: null, vehicle_label: '', vehicle_type: '' });
  Object.assign(w.unplaced[0], { prev_spot_id: 15, prev_hall_id: 1, prev_spot_label: 'Alt #3', ...extra });
  w.overrides['/spots/15/vehicle'] = (route) => {
    const b = route.request().postDataJSON(); w.writes.push(['link', b]);
    if (w.refuse) return w.json(route, 409, { error: 'the spot was changed in the meantime', code: 'changed' });
    const s = w.spots.find((x) => x.id === 15), v = w.unplaced.shift();
    Object.assign(s, { geometry: b.geometry, vehicle_id: v.id, vehicle_label: v.label, vehicle_type: v.type });
    return w.json(route, 200, { status: 'ok', version: V0 });
  };
  return w;
}
async function armKaefer(page) {
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Käfer einstellen');
}
for (const [fromCopy, label] of [[false, 'Bisheriger Platz'], [true, 'Vorjahresplatz']]) {
  test('previous place: "' + label + '" is the first suggestion and links the old spot in one request', async ({ page }) => {
    const w = worldWithOldSpot({ prev_from_copy: fromCopy });
    await open(page, w);
    await armKaefer(page);
    await expect(page.locator('.hv-sugg-btn').first()).toHaveAccessibleName('Vorschlag 1, ' + label);
    await expect(page.locator('.hv-banner')).toContainText('Hier ist frei');
    await page.locator('.hv-mode-ok').click();
    await expect.poll(() => w.writes).toEqual([['link', { vehicle_id: 3, geometry: { x: 12.9, y: 1.25, w: 4.2, h: 1.7, rot: 0, status: 'busy' }, hall_rev: 3, expect_version: V0, expect_empty: true, expect_unplaced: true, expect_size: { length_m: 4.2, width_m: 1.7 } }]]);
    await expect(page.locator('.hv-detail h3')).toHaveText('Demo Käfer');
  });
}
test('previous place: another suggestion is an ordinary placement; the old spot stays', async ({ page }) => {
  const w = worldWithOldSpot();
  await open(page, w);
  await armKaefer(page);
  await page.locator('.hv-sugg-btn').nth(1).click();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.map((x) => x[0])).toEqual(['place']);
  expect(w.spots.find((s) => s.id === 15).vehicle_id).toBe(null);
});
test('previous place: nudged on the old spot it still takes it over', async ({ page }) => {
  const w = worldWithOldSpot();
  await open(page, w);
  await armKaefer(page);
  await page.locator('.hv-sugg-btn').first().click();
  await page.locator('.hv-detail h3').click();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.map((x) => [x[0], x[1].geometry.x])).toEqual([['link', 13]]);
});
test('previous place: occupied by now, it is not offered', async ({ page }) => {
  const taken = worldWithOldSpot();
  Object.assign(taken.spots.find((s) => s.id === 15), { vehicle_id: 9, vehicle_label: 'Demo Neuer' });
  await open(page, taken);
  await armKaefer(page);
  await expect(page.locator('.hv-sugg-btn').first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Bisheriger Platz/ })).toHaveCount(0);
});
test('previous place: changed in the meantime it is refused and the plan is reloaded', async ({ page }) => {
  const w = worldWithOldSpot(); w.refuse = true;
  await open(page, w);
  await armKaefer(page);
  await page.locator('.hv-mode-ok').click();
  await expect(page.locator('#toast')).toContainText('Plan neu geladen');
  await expect(page.locator('.pl-veh')).toHaveCount(3);
});

test('remove: one tap with undo, which places the vehicle where it stood', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect.poll(() => w.writes.some((x) => x[0] === 'place')).toBe(true);
  expect(w.writes.find((x) => x[0] === 'place')[1]).toMatchObject({ vehicle_id: 1, geometry: { x: 1, y: 1, w: 6, h: 2.2 }, hall_rev: 3, undo_of_spot: 11, expect_size: { length_m: 6, width_m: 2.2 } });
});

// Vom Platz genommen und noch „kurz weg“ wieder darauf gestellt: der Server gibt ihn nicht her.
test('a spot the return needs is not offered up: taking it off says why and asks nothing', async ({ page }) => {
  const w = world();
  Object.assign(w.spots[0], { away: true, held: true, pause_id: 7 });
  const requests = await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('#toast')).toContainText('Dieser Platz ist für ein Gefährt gehalten, das nur kurz weg ist.');
  await expect(page.locator('#confirm')).toBeHidden();
  expect(writesOf(requests)).toEqual([]);
});

// Ein Fehler des Servers kann nach dem Speichern kommen: danach gilt, was der Plan zeigt.
test('an error of the server after a single write: the plan is loaded again', async ({ page }) => {
  const w = world();
  w.overrides['/halls/1/placements'] = (route) => { w.spots.push(spot(30, 3, 'Demo Käfer', 12, 1)); w.unplaced = []; return w.json(route, 500, { error: 'could not place vehicle' }); };
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-ok').click();
  await expect(page.locator('.pl-veh')).toHaveCount(3);
});

test('a vehicle that is away for a while: a group leaves its spot alone, taking off that one asks', async ({ page }) => {
  const w = world(), sent = [];
  Object.assign(w.spots[0], { away: true, pause_id: 7 });
  w.overrides['/halls/1/spots/geometry'] = (route) => { const b = route.request().postDataJSON(); sent.push(b); w.spots = w.spots.filter((s) => !b.remove.some((x) => x.id === s.id)); return w.json(route, 200, { updated: 0, removed: b.remove.length, placed: [], versions: {} }); };
  const requests = await open(page, w), dialog = page.locator('#confirm');
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await page.locator('.hv-group-remove').click();
  await expect(dialog).toContainText('1 Gefährt aus dem Plan nehmen');
  await expect(dialog).toContainText('Demo Hobby bleibt stehen: der Platz ist gehalten.');
  await page.locator('#confirm-ok').click();
  await expect.poll(() => sent.map((b) => b.remove.map((x) => x.id))).toEqual([[12]]);
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  requests.length = 0;
  await page.keyboard.press('Escape');
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(dialog).toContainText('Demo Hobby ist nur kurz weg, der Platz ist dafür gehalten.');
  await page.keyboard.press('Escape');
  expect(writesOf(requests)).toEqual([]);
  await page.locator('.hv-act-remove').click();
  await page.locator('#confirm-ok').click();
  await expect.poll(() => writesOf(requests).length).toBe(1);
});

// Status and "ohne Abstand" write the whole spot, its position included: only on the stand the
// panel shows (version, layout revision, the vehicle on it). The server refuses anything else.
function spotWrites(w) {
  w.puts = [];
  w.overrides['/spots/11'] = (route) => {
    const b = route.request().postDataJSON(); w.puts.push(b);
    const s = w.spots.find((x) => x.id === 11);
    if (b.expect_version !== s.updated_at || b.vehicle_id !== s.vehicle_id || b.hall_rev !== w.hall.rev) return w.json(route, 409, { error: 'the spot was changed in the meantime', code: 'changed' });
    s.geometry = b.geometry; s.updated_at = '2026-12-10T12:00:01.5Z';
    return w.json(route, 200, { id: 11, version: s.updated_at, hall_rev: w.hall.rev });
  };
}
test('status: the toggle names the version, the layout and the vehicle it was shown', async ({ page }) => {
  const w = world();
  w.hall.geometry.settings = { buffer: true, bufferM: 0.5 };
  spotWrites(w);
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' }).click();
  await expect.poll(() => w.puts.length).toBe(1);
  expect(w.puts[0]).toEqual({ label: 'Demo Hobby #1', geometry: { x: 1, y: 1, w: 6, h: 2.2, rot: 0, status: 'resv' }, expect_version: V0, hall_rev: 3, vehicle_id: 1 });
  await expect(page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' })).toHaveAttribute('aria-pressed', 'true');
  // The next write names the version the reloaded plan gives.
  await page.getByRole('checkbox', { name: 'ohne Abstand' }).check();
  await expect.poll(() => w.puts.length).toBe(2);
  expect(w.puts[1]).toMatchObject({ geometry: { status: 'resv', noBuf: true }, expect_version: '2026-12-10T12:00:01.5Z', hall_rev: 3, vehicle_id: 1 });
  await expect(page.locator('.toast')).not.toContainText('inzwischen');
});
test('status: a spot moved by someone else since is refused, and the plan is reloaded', async ({ page }) => {
  const w = world();
  spotWrites(w);
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  // Someone else moves the vehicle while the panel is open.
  w.spots[0].geometry = { x: 12, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' };
  w.spots[0].updated_at = '2026-12-10T11:59:00.654321Z';
  await page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' }).click();
  await expect(page.locator('.toast')).toContainText('Der Stellplatz wurde inzwischen geändert – Plan neu geladen');
  expect(w.puts.length).toBe(1);
  // The other operator's move stands; the panel shows the reloaded spot, not reserved.
  await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveAttribute('transform', 'translate(15 2.1) rotate(0)');
  await expect(page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Belegt' })).toHaveAttribute('aria-pressed', 'true');
});
test('status: when the reload after a save fails, the next write sends the saved status with the new version', async ({ page }) => {
  const w = world();
  w.hall.geometry.settings = { buffer: true, bufferM: 0.5 };
  spotWrites(w);
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  w.failPlan = true;
  await page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' }).click();
  await expect.poll(() => w.puts.length).toBe(1);
  await expect(page.locator('.hv-offline')).toBeVisible();
  await page.getByRole('checkbox', { name: 'ohne Abstand' }).check();
  await expect.poll(() => w.puts.length).toBe(2);
  // Not the old status under the new version: that would take the saved change back.
  expect(w.puts[1]).toMatchObject({ geometry: { status: 'resv', noBuf: true }, expect_version: '2026-12-10T12:00:01.5Z' });
});

// Maße: a failure reaches the form, which stays open with the values entered. The dimensions
// and a new footprint go in one request that names the spot's version and the layout revision.
async function openDims(page, w, { dims, spotPut }) {
  w.dims = []; w.puts = [];
  w.overrides['/vehicles/1/dimensions'] = (route) => { const b = route.request().postDataJSON(); w.dims.push(b); return dims(route, b); };
  w.overrides['/spots/11'] = (route) => { const b = route.request().postDataJSON(); w.puts.push(b); return spotPut(route, b); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-detail button', { hasText: /^Maße$/ }).click();
  return page.locator('dialog[open]');
}
const V1 = '2026-12-10T12:00:02.25Z';
test('power: the saved need stays when the reload after it fails, and can be changed again', async ({ page }) => {
  const w = world(), sent = [];
  w.overrides['/vehicles/1/planner'] = (route) => { const b = route.request().postDataJSON(); expect(Object.keys(b), 'nur was geändert wird, nicht das Symbol von früher').toEqual(['needs_power', 'partial']); sent.push(b.needs_power); w.failPlan = true; return w.json(route, 200, {}); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  const box = page.locator('.hv-power input');
  await box.click();
  await expect(page.locator('.hv-offline')).toBeVisible();
  await expect(box).toBeChecked(); await expect(box).toBeEnabled();
  // Neu geöffnet steht dort, was gespeichert ist.
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await expect(box).toBeChecked();
  await box.click();
  await expect.poll(() => sent).toEqual([true, false]);
  await expect(box).not.toBeChecked();
});

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
test('photos on the plan: shown on request, kept per browser, loaded once; without one the symbol', async ({ page }) => {
  const w = world(), loads = [];
  w.spots[0].photo_id = 71;
  await open(page, w);
  await page.route('**/api/photos/*', (route) => { loads.push(route.request().url()); return route.fulfill({ status: 200, contentType: 'image/png', headers: { 'Cache-Control': 'private, no-store' }, body: PNG }); });
  await expect(page.locator('.pl-veh-photo')).toHaveCount(0);
  await page.getByLabel('Darstellung der Gefährte').selectOption('foto');
  await expect(page.locator('[data-spot="11"] .pl-veh-photo')).toHaveCount(1);
  await expect(page.locator('[data-spot="12"] .pl-veh-icon')).toHaveCount(1);
  // Auswählen zeichnet die Gefährte neu, lädt aber kein Foto noch einmal.
  await page.locator('.hv-list .hv-row').first().click(); await page.locator('.hv-list .hv-row').nth(1).click();
  await expect(page.locator('[data-spot="11"] .pl-veh-photo')).toHaveCount(1);
  expect(loads).toHaveLength(1);
  await page.reload();
  await expect(page.locator('[data-spot="11"] .pl-veh-photo')).toHaveCount(1);
  await page.getByLabel('Darstellung der Gefährte').selectOption('rect');
  await expect(page.locator('.pl-veh-photo, .pl-veh-icon')).toHaveCount(0);
});

test('photos on the plan: one that cannot be loaded gives way to the symbol', async ({ page }) => {
  const w = world(); w.spots[0].photo_id = 72;
  await open(page, w);
  await page.route('**/api/photos/*', (route) => route.fulfill({ status: 404, body: '' }));
  await page.getByLabel('Darstellung der Gefährte').selectOption('foto');
  await expect(page.locator('[data-spot="11"] .pl-veh-icon')).toHaveCount(1);
  await expect(page.locator('.pl-veh-photo')).toHaveCount(0);
});

// Where a vehicle is on screen, read when the plan stands still: what opens or closes beside the
// plan changes its scale a frame later, and a press on the place from before would miss.
const middle = async (page, id) => {
  const b = await page.locator('[data-spot="' + id + '"] .pl-veh-body').evaluate((node) => new Promise((done) => {
    let last = '', same = 0;
    const look = () => {
      const { x, y, width, height } = node.getBoundingClientRect(), now = [x, y, width, height].join();
      same = now === last ? same + 1 : 0; last = now;
      if (same < 3) requestAnimationFrame(look); else done({ x, y, width, height });
    };
    look();
  }));
  return { x: b.x + b.width / 2, y: b.y + b.height / 2, b };
};
test('several at once: Shift adds, a frame selects, Esc lets go; a group that does not fit cannot be saved', async ({ page }) => {
  const w = world(), requests = await open(page, w);
  const one = await middle(page, 11);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
  await expect(page.locator('.pl-veh.is-sel')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(page.locator('.pl-veh.is-sel')).toHaveCount(0);
  const two = await middle(page, 12);
  await page.keyboard.down('Shift');
  await page.mouse.move(one.b.x - 8, one.b.y - 8); await page.mouse.down(); await page.mouse.move(two.b.x + two.b.width + 6, two.b.y + two.b.height + 6, { steps: 5 });
  await expect(page.locator('.pl-frame')).toHaveCount(1);
  await page.mouse.up(); await page.keyboard.up('Shift');
  await expect(page.locator('.pl-frame')).toHaveCount(0);
  await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
  await page.locator('.hv-group-move').click();
  await expect(page.locator('.pl-ghost')).toHaveCount(2);
  await page.keyboard.press('Escape');
  // Ein gewähltes Gefährt ziehen nimmt die Gruppe mit.
  const at = await middle(page, 11);
  await page.mouse.move(at.x, at.y); await page.mouse.down(); await page.mouse.move(at.x + 40, at.y, { steps: 5 }); await page.mouse.up();
  await expect(page.locator('.pl-ghost')).toHaveCount(2);
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
  for (let i = 0; i < 6; i++) await page.keyboard.press('Shift+ArrowUp');
  await expect(page.locator('.hv-mode-ok')).toBeDisabled();
  await expect(page.locator('.hv-banner')).toContainText('außerhalb der Hallenfläche');
  await page.keyboard.press('Escape');
  await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
  expect(writesOf(requests)).toEqual([]);
});

test('several at once on the plan itself: Shift + click and "Mehrere wählen" add by a press on a vehicle', async ({ page }) => {
  await open(page, world());
  const press = async (id, modifiers) => { const p = await middle(page, id); if (modifiers) await page.keyboard.down('Shift'); await page.mouse.click(p.x, p.y); if (modifiers) await page.keyboard.up('Shift'); };
  await press(11); await press(12, true);
  await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
  await press(11, true);
  await expect(page.locator('.pl-veh.is-sel')).toHaveCount(1);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Knaus');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Mehrere wählen' }).click();
  await press(11); await press(12);
  await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
  await press(12);
  await expect(page.locator('.hv-detail h3')).toHaveText('1 Gefährt ausgewählt');
});

for (const gone of [false, true]) test('several at once: the plan is loaded again during the move' + (gone ? ', one vehicle is gone' : ''), async ({ page }) => {
  const w = world(), sent = [];
  w.overrides['/halls/1/spots/geometry'] = (route) => {
    const b = route.request().postDataJSON(); sent.push(b);
    if (gone) return w.json(route, 409, { error: 'spot was changed', code: 'changed' });
    b.spots.forEach((x) => { Object.assign(w.spots.find((s) => s.id === x.id), { geometry: x.geometry, updated_at: V1 }); });
    return w.json(route, 200, { versions: Object.fromEntries(b.spots.map((x) => [x.id, V1])) });
  };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await page.locator('.hv-group-move').click();
  if (gone) w.spots = w.spots.filter((s) => s.id !== 12);
  const again = page.waitForResponse((r) => r.url().endsWith('/halls/1/plan'));
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await again;
  await expect(page.locator('.pl-veh')).toHaveCount(gone ? 1 : 2);
  await page.keyboard.press('ArrowRight');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].spots.map((s) => s.id)).toEqual([11, 12]);
  if (gone) { await expect(page.locator('#toast')).toContainText('Es wurde nichts geändert'); await expect(page.locator('.hv-unarrange')).toHaveCount(0); }
  else await expect(page.locator('.hv-unarrange')).toHaveText('Verschieben rückgängig');
});

for (const wall of [false, true]) test('several at once: a layout published during the move ' + (wall ? 'with a wall where they stood offers no undo' : 'that leaves their places free keeps undo'), async ({ page }) => {
  const w = world();
  w.overrides['/halls/1/spots/geometry'] = (route) => { const b = route.request().postDataJSON(); b.spots.forEach((x) => { Object.assign(w.spots.find((s) => s.id === x.id), { geometry: x.geometry, updated_at: V1 }); }); return w.json(route, 200, { versions: Object.fromEntries(b.spots.map((x) => [x.id, V1])) }); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await page.locator('.hv-group-move').click();
  for (let i = 0; i < 4; i++) await page.keyboard.press('Shift+ArrowRight');
  w.hall.rev = 4;
  w.hall.geometry.excl.push({ kind: 'maint', x: wall ? 1 : 18, y: wall ? 1.2 : 10.5, w: 0.5, h: 0.5, zid: 'neu' });
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await expect(page.locator('[data-zone="neu"]').first()).toBeAttached();
  await page.locator('.hv-mode-ok').click();
  await expect(page.locator('#toast')).toContainText('2 Gefährte verschoben');
  await expect(page.locator('.hv-unarrange')).toHaveCount(wall ? 0 : 1);
});

// In einem anderen Tab hat sich ein anderes Konto angemeldet: eine neue Sitzung, und der Server nennt
// es. Diese Seite schickt dann nichts mehr und sagt, wer angemeldet ist; der Plan bleibt stehen.
const TAKEN = 'In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „Demo“, bitte die Seite neu laden';
const CHANGED = 'Die Anmeldung in diesem Browser hat sich gerade geändert, bitte erneut versuchen';
function accounts(page, w) {
  let me = { id: 1, username: 'Demo', role: 'admin', is_admin: true }, n = 0;
  w.asked = 0;
  w.check = null; // was statt des Servers antwortet, wenn die Seite fragt, wer angemeldet ist
  w.overrides['/auth/me'] = (route) => { w.asked++; return w.check ? w.check(route) : w.json(route, 200, me); };
  return async (id, username) => { me = { ...me, id, username }; await page.context().addCookies([{ name: 'parkrr_csrf', value: username + '-' + ++n, url: origin }]); };
}

test('another account signed in meanwhile: the plan stays as it is, and no outage is claimed', async ({ page }) => {
  const w = world(), signIn = accounts(page, w), toast = page.locator('#toast'), banner = page.locator('.offline-banner');
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await signIn(2, 'berta');
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await expect(banner).toHaveText('In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „Demo“. Neu laden');
  await expect(page.locator('.hv-offline')).toBeHidden();
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  await page.locator('.hv-act-remove').click();
  await expect(toast).toHaveText(TAKEN);
  await expect(page.locator('.hv-offline')).toBeHidden();
  expect(w.writes).toEqual([]);
  // Das eigene Konto ist wieder da: Es geht auf derselben Seite weiter.
  await signIn(1, 'Demo');
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  expect(w.writes.map((x) => x.slice(0, 2))).toEqual([['remove', 11]]);
  await expect(banner).toBeHidden();
});

test('another account signed in meanwhile: placing all stops there and says how far it came', async ({ page }) => {
  const w = world(), signIn = accounts(page, w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'), extra(5, 'Demo Mini'));
  const place = w.overrides['/halls/1/placements'];
  w.overrides['/halls/1/placements'] = async (route) => { await signIn(2, 'berta'); return place(route); };
  await open(page, w);
  const asked = w.asked;
  await runAll(page, 3);
  await expect(toast).toHaveText(TAKEN + '. 1 von 3 Gefährten eingestellt – der Plan konnte nicht neu geladen werden');
  expect(w.writes.filter((x) => x[0] === 'place').map((x) => x[1].vehicle_id)).toHaveLength(1);
  // Gefragt wird für den zweiten und für den Plan danach, nicht für jedes weitere Gefährt.
  expect(w.asked - asked).toBeLessThanOrEqual(2);
});

test('another account signed in meanwhile: taking all of them back stops at once and says how many stay', async ({ page }) => {
  const w = world(), signIn = accounts(page, w);
  w.unplaced.push(extra(4, 'Demo MG'), extra(5, 'Demo Mini'));
  await open(page, w);
  await runAll(page, 3);
  await expect(page.locator('#toast')).toContainText('3 Gefährte eingestellt');
  await signIn(2, 'berta');
  const asked = w.asked;
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect(page.locator('#toast')).toHaveText('In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „Demo“, bitte die Seite neu laden. 3 Gefährte konnten nicht zurückgenommen werden');
  expect(w.writes.filter((x) => x[0] === 'remove')).toEqual([]);
  expect(w.asked - asked, 'nicht für jedes weitere Gefährt').toBeLessThanOrEqual(2);
});

// Wer angemeldet ist, sagt der Server gerade nicht: Dann ist nichts gesendet, und das steht fest.
const UNSURE = 'Nicht ausgeführt: Der Server hat die Anmeldung gerade nicht bestätigt, bitte erneut versuchen';
for (const [who, body, strip] of [
  ['the server itself', { error: 'Die Datenbank antwortet gerade nicht, bitte gleich erneut versuchen' }, 'Der Server meldet einen Fehler.'],
  ['a gateway', null, 'Keine Verbindung.'],
]) test('a sign-in that cannot be confirmed (503 of ' + who + '): nothing is sent or loaded until it is', async ({ page }) => {
  const w = world(), signIn = accounts(page, w), stale = page.locator('.hv-offline');
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await signIn(1, 'Demo');
  w.check = (route) => (body ? w.json(route, 503, body) : route.fulfill({ status: 503, contentType: 'text/html', body: '<h1>Service Unavailable</h1>' }));
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('#toast')).toHaveText(UNSURE);
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await expect(stale).toContainText(strip + ' Der Plan zeigt den Stand von ');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  expect(w.writes).toEqual([]);
  w.check = null;
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  await expect(stale).toBeHidden();
  expect(w.writes.map((x) => x[0])).toEqual(['remove']);
});

test('a sign-in that cannot be confirmed: placing all stops there and does not call it perhaps stored', async ({ page }) => {
  const w = world(), signIn = accounts(page, w);
  w.unplaced.push(extra(4, 'Demo MG'), extra(5, 'Demo Mini'));
  const place = w.overrides['/halls/1/placements'];
  w.overrides['/halls/1/placements'] = async (route) => { await signIn(1, 'Demo'); w.check = (r) => w.json(r, 503, { error: 'nicht erreichbar' }); return place(route); };
  await open(page, w);
  const asked = w.asked;
  await runAll(page, 3);
  await expect(page.locator('#toast')).toHaveText(UNSURE + '. 1 von 3 Gefährten eingestellt – der Plan konnte nicht neu geladen werden');
  expect(w.writes.map((x) => x[0])).toEqual(['place']);
  expect(w.asked - asked, 'nicht für jedes weitere Gefährt').toBeLessThanOrEqual(2);
});

test('another account signed in meanwhile: an open question about the last change waits for the own one', async ({ page }) => {
  const w = world(), signIn = accounts(page, w), toast = page.locator('#toast');
  let settled = 0, lose = false;
  w.overrides['/halls/1/spots/geometry'] = (route) => {
    if (lose) return route.abort();
    const b = route.request().postDataJSON();
    b.spots.forEach((x) => { Object.assign(w.spots.find((s) => s.id === x.id), { geometry: x.geometry, updated_at: V1 }); });
    return w.json(route, 200, { versions: Object.fromEntries(b.spots.map((x) => [x.id, V1])) });
  };
  await open(page, w);
  await page.route('**/spots/batches/**', (route) => { settled++; return route.abort(); });
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await page.locator('.hv-group-move').click();
  await page.keyboard.press('ArrowRight');
  await page.locator('.hv-mode-ok').click();
  const back = page.locator('.hv-unarrange');
  await expect(back).toBeEnabled();
  // Das Zurücknehmen bleibt ohne Antwort. Ob es ausgeführt ist, weiß nur der Server.
  lose = true;
  await toast.getByRole('button', { name: 'Rückgängig' }).click();
  await expect(toast).toContainText('Keine Antwort vom Server. Ob die Änderung gespeichert ist, zeigt der Plan');
  await expect(back).toBeEnabled();
  const before = settled;
  await signIn(2, 'berta');
  await back.click();
  await expect(toast).toHaveText(TAKEN + STILL_OPEN);
  expect(settled, 'nicht unter dem anderen Konto gefragt').toBe(before);
  await expect(back).toBeEnabled();
  await signIn(1, 'Demo');
  await back.click();
  await expect(toast).toHaveText('Verschieben zurücknehmen: Keine Antwort vom Server' + STILL_OPEN);
  expect(settled).toBeGreaterThan(before);
  // Meldet sich das eigene Konto währenddessen neu an, lehnt der Server ab. Geantwortet hat er.
  await page.route('**/spots/batches/**', async (route) => { await signIn(1, 'Demo'); return w.json(route, 403, { error: 'invalid CSRF token' }); });
  await back.click();
  await expect(toast).toHaveText('Verschieben zurücknehmen: Nicht ausgeführt: ' + CHANGED + STILL_OPEN);
});

test('the own account signed in anew while the plan is loaded again: that is what the plan says, not that the server is away', async ({ page }) => {
  const w = world(), signIn = accounts(page, w), note = page.locator('.hv-offline'), plan = w.overrides['/halls/1/plan'];
  let anew = false;
  // Abgelehnt ist es noch für die vorige Sitzung. Bis die Antwort da ist, hat der Browser die nächste.
  w.overrides['/halls/1/plan'] = async (route) => {
    if (!anew) return plan(route);
    anew = false;
    await signIn(1, 'Demo');
    return w.json(route, 401, { error: 'not authenticated', code: 'no_session' });
  };
  await open(page, w);
  anew = true;
  await reloaded(page);
  await expect(note).toContainText(CHANGED + '. Der Plan zeigt den Stand von ');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  await note.getByRole('button', { name: 'Erneut laden' }).click();
  await expect(note).toBeHidden();
});

test('several at once on a phone: "Mehrere wählen" makes a tap add', async ({ page }) => {
  await open(page, world(), { width: 390, height: 800 });
  await page.getByRole('button', { name: 'Mehrere wählen' }).click();
  await page.locator('.hv-list .hv-row').nth(0).click(); await page.locator('.hv-list .hv-row').nth(1).click();
  await expect(page.locator('.hv-list .hv-row[aria-pressed="true"]')).toHaveCount(2);
  await expect(page.locator('.hv-group-move')).toBeVisible();
  const result = await new AxeBuilder({ page }).include('.hv').withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(result.violations.filter((v) => ['serious', 'critical'].includes(v.impact)).map((v) => v.id)).toEqual([]);
  await page.getByRole('button', { name: 'Auswahl beenden' }).click();
  await expect(page.locator('.hv-list .hv-row.on')).toHaveCount(0);
});

test('numbers: a layout no usable area can be given for shows none, neither free nor excluded', async ({ page }) => {
  const w = world();
  w.hall.geometry.excl = Array.from({ length: 201 }, (_, i) => ({ kind: 'maint', x: 12 + (i % 10) * 0.5, y: 1, w: 0.4, h: 0.4, zid: 'z' + i }));
  await open(page, w);
  await expect(page.locator('.hv-stat', { hasText: 'frei' })).toHaveText('– frei');
  await expect(page.locator('.hv-stat', { hasText: 'ausgenommen' })).toHaveText('– ausgenommen');
});

test('several at once by keyboard: the focus stays on the row, and in the panel on the next one', async ({ page }) => {
  await open(page, world());
  await page.locator('.hv-many').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.hv-many')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.hv-many')).toBeFocused();
  const row = (label) => page.locator('.hv-row', { hasText: label });
  await row('Demo Hobby').focus();
  await page.keyboard.press('Enter');
  await expect(row('Demo Hobby')).toHaveAttribute('aria-pressed', 'true');
  await expect(row('Demo Hobby')).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Space');
  await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
  await expect(row('Demo Knaus')).toBeFocused();
  await page.getByRole('button', { name: 'Demo Hobby aus der Auswahl nehmen' }).focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.hv-detail h3')).toHaveText('1 Gefährt ausgewählt');
  await expect(page.getByRole('button', { name: 'Demo Knaus aus der Auswahl nehmen' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', { name: 'Auswahl aufheben' })).toBeFocused();
});

test('several at once: a spot nobody stands on is no vehicle and does not join', async ({ page }) => {
  const w = world();
  w.spots.push({ id: 13, hall_id: 1, label: 'Reserveplatz', geometry: { x: 10, y: 1, w: 4, h: 2, rot: 0, status: 'busy' }, updated_at: V0 });
  await open(page, w);
  const one = await middle(page, 11), empty = await middle(page, 13);
  await page.keyboard.down('Shift');
  await page.mouse.move(one.b.x - 8, one.b.y - 8); await page.mouse.down(); await page.mouse.move(empty.b.x + empty.b.width + 6, empty.b.y + empty.b.height + 6, { steps: 5 }); await page.mouse.up();
  await page.keyboard.up('Shift');
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby');
  await page.locator('.hv-row', { hasText: 'Reserveplatz' }).click({ modifiers: ['Shift'] });
  await expect(page.locator('#toast')).toContainText('steht kein Gefährt');
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
  // Auch nicht als das zuvor einzeln gewählte.
  await page.keyboard.press('Escape');
  await page.locator('.hv-row', { hasText: 'Reserveplatz' }).click();
  await page.locator('.hv-many').click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Mehrere auswählen');
  await expect(page.locator('.hv-counts')).toContainText('2 Gefährte');
});

test('move by keyboard: "Drehen" keeps the focus, so a second Enter turns again and stores nothing', async ({ page }) => {
  const requests = await open(page, world());
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).focus();
  await page.keyboard.press('Enter');
  await page.locator('.hv-act-move').focus();
  await page.keyboard.press('Enter');
  await page.locator('.hv-mode-rot').focus();
  await page.keyboard.press('Enter'); await page.keyboard.press('Enter');
  await expect(page.locator('.hv-mode-rot')).toBeFocused();
  await expect(page.locator('.hv-banner')).toBeVisible();
  // Mit der Maus gedreht gilt Enter wieder dem Plan.
  await page.locator('.hv-mode-rot').click();
  await expect(page.locator('.hv-mode-rot')).not.toBeFocused();
  await page.locator('.hv-mode-rot').click();
  expect(writesOf(requests)).toEqual([]);
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  await expect.poll(() => writesOf(requests)).toEqual(['POST /spots/11/move']);
});

test('by keyboard: a button that is busy meanwhile gets the focus back, a tab keeps it', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/1/planner'] = (route) => { w.spots[0].needs_power = route.request().postDataJSON().needs_power; return route.fulfill({ status: 204 }); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).focus();
  await page.keyboard.press('Enter');
  await page.locator('.hv-arrange').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#confirm')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.hv-arrange')).toBeFocused();
  const power = page.locator('.hv-power input');
  await power.focus();
  await page.keyboard.press('Space');
  await expect(power).toBeChecked();
  await expect(power).toBeFocused();
  await page.getByRole('tab', { name: /^Nicht platziert/ }).focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('tab', { name: /^Nicht platziert/ })).toBeFocused();
});

test('an archived vehicle still on the plan: taking it off promises no way back', async ({ page }) => {
  const w = world(), sent = [];
  w.spots[0].vehicle_closed = true;
  w.overrides['/halls/1/spots/geometry'] = (route) => { const b = route.request().postDataJSON(); sent.push(b); w.spots = []; return w.json(route, 200, { updated: 0, removed: b.remove.length, placed: [], versions: {} }); };
  const requests = await open(page, w), dialog = page.locator('#confirm');
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(dialog).toContainText('Demo Hobby ist archiviert und kann danach nicht wieder eingestellt werden.');
  await page.keyboard.press('Escape');
  expect(writesOf(requests)).toEqual([]);
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await page.locator('.hv-group-remove').click();
  await expect(dialog).toContainText('Demo Knaus kommt unter „Nicht platziert“. Demo Hobby ist archiviert und kann danach nicht wieder eingestellt werden. Achtung: Das lässt sich nicht zurücknehmen.');
  await page.locator('#confirm-ok').click();
  await expect.poll(() => sent.length).toBe(1);
  await expect(page.locator('#toast')).toContainText('2 Gefährte aus dem Plan genommen');
  await expect(page.locator('#toast').getByRole('button', { name: 'Rückgängig' })).toHaveCount(0);
  await expect(page.locator('.hv-unarrange')).toHaveCount(0);
});

test('several at once: a reader selects one, never a group', async ({ page }) => {
  await open(page, world(), { role: 'reader' });
  await page.locator('.hv-list .hv-row').nth(0).click(); await page.locator('.hv-list .hv-row').nth(1).click({ modifiers: ['Shift'] });
  await expect(page.locator('.pl-veh.is-sel')).toHaveCount(1);
  await expect(page.locator('.hv-many')).toHaveCount(0);
});

for (const role of ['admin', 'hallendienst']) {
  test('Maße before placing, as ' + role + ': the suggestions use the size just entered', async ({ page }) => {
    const w = world(), sent = [];
    Object.assign(w.unplaced[0], { length_m: null, width_m: null });
    w.overrides['/vehicles/3/dimensions'] = (route) => {
      const b = route.request().postDataJSON(); sent.push(b);
      Object.assign(w.unplaced[0], { length_m: b.length_m, width_m: b.width_m, height_m: b.height_m });
      return w.json(route, 200, { status: 'ok' });
    };
    await open(page, w, { role });
    await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
    await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
    const size = page.locator('.hv-d-title p');
    await expect(size).toContainText('Maße offen');
    // Geschlossen ohne Speichern bleibt alles, wie es war.
    await page.locator('.hv-mode-size').click();
    await page.keyboard.press('Escape');
    await expect(size).toContainText('Maße offen');
    expect(sent).toEqual([]);
    await page.locator('.hv-mode-size').click();
    await page.fill('#f_length_m', '7.5'); await page.fill('#f_width_m', '2.4');
    await page.locator('#modal-submit').click();
    await expect(size).toHaveText('7,5 × 2,4 m');
    expect(sent).toEqual([{ length_m: 7.5, width_m: 2.4, height_m: null, weight_t: null, expect_unplaced: true, expect_dims: { length_m: null, width_m: null } }]);
    await page.locator('.hv-mode-ok').click();
    await expect.poll(() => w.writes.map((x) => [x[0], x[1].vehicle_id, x[1].geometry.w, x[1].geometry.h])).toEqual([['place', 3, 7.5, 2.4]]);
  });
}

test('Maße before placing: the spot already chosen keeps its centre, a failed reload the new size', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/3/dimensions'] = (route) => { w.failPlan = true; return w.json(route, 200, { status: 'ok' }); };
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-rot').click();
  await page.keyboard.press('Shift+ArrowRight');
  const ghost = () => page.locator('.pl-ghost').getAttribute('transform');
  const at = await ghost();
  await page.locator('.hv-mode-size').click();
  await page.fill('#f_length_m', '5');
  await page.locator('#modal-submit').click();
  await expect(page.locator('.hv-offline')).toBeVisible();
  await page.evaluate(() => new Promise((r) => setTimeout(r)));
  await expect(page.locator('.hv-d-title p')).toHaveText('5,0 × 1,7 m');
  expect(await ghost()).toBe(at);
});

test('Maße before placing: a size stored without an answer counts once the form is closed', async ({ page }) => {
  const w = world(); let asked = 0;
  // Der Server speichert, die Antwort geht verloren; der zweite Versuch nennt noch die alten Maße.
  w.overrides['/vehicles/3/dimensions'] = (route) => {
    if (asked++) return w.json(route, 409, { error: 'the vehicle has another size by now', code: 'resized' });
    const b = route.request().postDataJSON(); Object.assign(w.unplaced[0], { length_m: b.length_m, width_m: b.width_m });
    return route.abort();
  };
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-size').click();
  await page.fill('#f_length_m', '7.5'); await page.fill('#f_width_m', '2.4');
  await page.locator('#modal-submit').click();
  await expect(page.locator('#modal-form-error')).toBeVisible();
  await page.locator('#modal-submit').click();
  await expect(page.locator('#modal-form-error')).toContainText('neu vermessen');
  await page.keyboard.press('Escape');
  await page.locator('#confirm-ok').click();
  await expect(page.locator('.hv-d-title p')).toHaveText('7,5 × 2,4 m');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.map((x) => [x[0], x[1].vehicle_id, x[1].geometry.w, x[1].geometry.h])).toEqual([['place', 3, 7.5, 2.4]]);
});

// Ein Kundenwunsch, auf der Übersicht abgelehnt, dessen Antwort erst kommt, wenn man schon weiter
// ist (release). Mit dem letzten Wunsch zeigt die App den Stand der offenen Seite neu.
async function lateSave(page, w, to) {
  let release;
  const held = new Promise((r) => { release = r; });
  w.overrides['/portal-requests'] = [{ id: 9, person_id: 1, person_name: 'Demo Person 1', kind: 'pickup', status: 'offen', created_at: '2026-12-01T08:00:00Z', payload: { date: '2026-12-20' } }];
  w.overrides['/portal-requests/9/resolve'] = async (route) => { await held; return route.fulfill({ status: 200, contentType: 'application/json', body: '{"ok":true}' }); };
  const requests = await mockUI(page, { role: 'admin', overrides: w.overrides });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(origin + '/#/dashboard');
  await page.locator('.pr-row').getByRole('button', { name: 'Ablehnen' }).click();
  await page.evaluate((h) => { location.hash = h; }, to);
  const asked = (path) => requests.filter((r) => r.method === 'GET' && r.path === path).length;
  return { asked, release: async () => {
    const answered = page.waitForResponse((r) => /\/portal-requests\/9\/resolve$/.test(new URL(r.url()).pathname));
    release(); await (await answered).finished();
    await expect(page.locator('#toast')).toContainText('Abgelehnt');
  } };
}

test('something saved on the page before keeps an open question of the hall view, and its answer counts', async ({ page }) => {
  const w = world(), sent = [], title = page.locator('#confirm-title');
  w.overrides['/halls/1/spots/geometry'] = (route) => { sent.push(route.request().postDataJSON()); return w.json(route, 200, { updated: 0, removed: 0, placed: [], versions: {} }); };
  const before = await lateSave(page, w, '#/hall/1');
  await page.locator('.hv-arrange').click();
  await expect(title).toHaveText('Gefährte neu anordnen');
  const plans = before.asked('/halls/1/plan');
  w.spots[0].vehicle_label = 'Demo Hobby neu';
  await before.release();
  // Der Plan dahinter zeigt den neuen Stand, die Frage steht noch.
  await expect.poll(() => before.asked('/halls/1/plan')).toBe(plans + 1);
  await expect(page.locator('.hv-row', { hasText: 'Demo Hobby neu' })).toHaveCount(1);
  await expect(page.locator('#confirm')).toBeVisible();
  await expect(title).toHaveText('Gefährte neu anordnen');
  await page.locator('#confirm-ok').click();
  await expect.poll(() => sent.length).toBe(1);
});

test('something saved on the page before keeps a vehicle being placed', async ({ page }) => {
  const w = world(), before = await lateSave(page, w, '#/hall/1');
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-acts button', { hasText: 'Umsetzen' }).click();
  await expect(page.locator('.hv-mode-ok')).toBeVisible();
  const plans = before.asked('/halls/1/plan');
  await before.release();
  await expect.poll(() => before.asked('/halls/1/plan')).toBe(plans + 1);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  await expect(page.locator('.hv-mode-ok')).toBeVisible();
});

test('„Kurz weg“ from the hall view shows in the plan at once, with the vehicle still selected', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/1/pause'] = (route) => { Object.assign(w.spots[0], { pause_id: 5, pause_from: '2026-12-10' }); return w.json(route, 201, { id: 5 }); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-detail').getByRole('button', { name: 'Kurz weg', exact: true }).click();
  await page.locator('#modal').getByRole('button', { name: 'Eintragen' }).click();
  await expect(page.locator('.hv-detail').getByRole('button', { name: 'Wieder da', exact: true })).toBeVisible();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby');
});

// Who may enter it and for which vehicle: what the server accepts, as on the vehicle's own card.
// „Wieder da“ is for everybody who works in the hall.
for (const [role, vehicle, offered] of [
  ['admin', {}, ['Kurz weg']], ['editor', {}, ['Kurz weg']], ['hallendienst', {}, []],
  ['admin', { vehicle_status: 'reserved' }, []], ['admin', { vehicle_closed: true }, []], ['admin', { vehicle_status: 'collected', vehicle_closed: true }, []],
  ['hallendienst', { pause_id: 5, away: true }, ['Wieder da']], ['editor', { pause_id: 5, away: true }, ['Wieder da']],
]) {
  test('the plan offers „Kurz weg“ only where the server takes it: ' + role + ' ' + JSON.stringify(vehicle), async ({ page }) => {
    const w = world();
    Object.assign(w.spots[0], vehicle);
    await open(page, w, { role });
    await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
    const acts = page.locator('.hv-detail .hv-acts').first();
    await expect(acts.getByRole('button', { name: 'Maße', exact: true })).toBeVisible();
    expect((await acts.getByRole('button').allTextContents()).filter((t) => /^(Kurz weg|Wieder da)$/.test(t))).toEqual(offered);
  });
}

test('a hall view that failed while opening is built again by „Erneut versuchen“', async ({ page }) => {
  const w = world(), spots = w.spots;
  w.spots = [null]; // damit scheitert die Ansicht erst beim Zeichnen, nicht schon beim Laden
  await open(page, w);
  await expect(page.locator('.route-error')).toBeVisible();
  w.spots = spots;
  await page.getByRole('button', { name: 'Erneut versuchen' }).click();
  await expect(page.locator('.hv-row', { hasText: 'Demo Hobby' })).toBeVisible();
  await expect(page.locator('.route-error')).toHaveCount(0);
});

test('signed out while the plan is still loading: no hall view is built behind the sign-in page', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.evaluate(() => { location.hash = '#/garages'; });
  await expect(page.locator('.hv')).toHaveCount(0);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  w.hold = new Promise((r) => { w.release = r; }); w.held = 0; w.heldDone = 0;
  await page.evaluate(() => { location.hash = '#/hall/1'; });
  await expect.poll(() => w.held).toBe(1);
  await page.locator('#menu-btn').click();
  await page.locator('.menu-item', { hasText: 'Abmelden' }).click();
  await expect(page.locator('#login-view')).toBeVisible();
  const title = await page.title();
  w.release();
  await expect.poll(() => w.heldDone).toBe(1);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));
  await expect(page.locator('.hv')).toHaveCount(0);
  expect(await page.title()).toBe(title);
});

test('while the search is open its keys do not reach the plan behind it', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby');
  await page.keyboard.press('Control+k');
  await expect(page.locator('#cmdk')).toBeVisible();
  await page.keyboard.type('Demo');
  await expect(page.locator('.cmdk-input')).toHaveValue('Demo'); // getippt wird weiterhin
  await page.keyboard.press('Escape');
  await expect(page.locator('#cmdk')).toHaveCount(0);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby');
  // Ohne die Suche gehört Esc wieder dem Plan.
  await page.keyboard.press('Escape');
  await expect(page.locator('.hv-detail h3')).toHaveCount(0);
});

test('Strg+Z takes the last step back while its notice offers it', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.toast')).toContainText('aus dem Plan genommen');
  w.writes.length = 0;
  // Hinter einem offenen Dialog nicht: dort ist auch der Knopf im Hinweis nicht erreichbar.
  await page.keyboard.press('?');
  await expect(page.locator('#modal')).toBeVisible();
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Escape');
  await expect(page.locator('#modal')).toBeHidden();
  await expect(page.locator('.toast')).toContainText('aus dem Plan genommen');
  expect(w.writes).toEqual([]);
  await page.keyboard.press('Control+z');
  await expect.poll(() => w.writes.map((x) => [x[0], x[1].vehicle_id])).toEqual([['place', 1]]);
});

// Beide der Reihe nach aus dem Plan genommen; jedes Mal steht der Hinweis dazu gleich da.
async function takeBothOff(page, between = async () => {}) {
  for (const name of ['Demo Hobby', 'Demo Knaus']) {
    await page.locator('.hv-row', { hasText: name }).click();
    await page.locator('.hv-act-remove').click();
    await expect(page.locator('#toast')).toContainText(name + ' aus dem Plan genommen');
    await between();
  }
}
const placedAgain = (w) => w.writes.filter((x) => x[0] === 'place').map((x) => x[1].vehicle_id);
test('two steps in a row: Strg+Z takes back the newest first, then the one before it', async ({ page }) => {
  const w = world();
  await open(page, w);
  await takeBothOff(page);
  await page.keyboard.press('Control+z');
  await expect.poll(() => placedAgain(w)).toEqual([2]);
  await expect(page.locator('#toast')).toContainText('Demo Hobby aus dem Plan genommen');
  await page.keyboard.press('Control+z');
  await expect.poll(() => placedAgain(w)).toEqual([2, 1]);
});

test('two steps in a row: once the newest notice has run out, an older one that has too does not come back', async ({ page }) => {
  const w = world();
  await page.clock.install();
  await open(page, w);
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  await takeBothOff(page, () => page.clock.runFor(1000));
  await page.clock.runFor(6500); // der zweite steht 7 s, danach käme gleich der nächste
  await expect(page.locator('#toast')).toBeHidden();
  await page.keyboard.press('Control+z');
  await page.evaluate(() => fetch('/api/halls/1/plan').then((r) => r.text())); // ist die da, wäre es das Einstellen auch
  expect(placedAgain(w)).toEqual([]);
});

test('two steps in a row: that the newest cannot be taken back shows at once, then the older notice again', async ({ page }) => {
  const w = world(), toast = page.locator('#toast');
  let answer;
  const held = new Promise((r) => { answer = r; });
  w.overrides['/halls/1/placements'] = async (route) => { await held; return w.json(route, 409, { error: 'overlaps', code: 'occupied' }); };
  await page.clock.install();
  await open(page, w);
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  await takeBothOff(page);
  await page.keyboard.press('Control+z');
  await page.clock.runFor(200);
  await expect(toast).toContainText('Demo Hobby aus dem Plan genommen');
  answer();
  await expect(toast).toHaveText('Dort steht inzwischen ein anderes Gefährt – Plan neu geladen');
  await page.clock.runFor(5000);
  await expect(toast).toContainText('Demo Hobby aus dem Plan genommen');
});

test('a notice someone is touching stays, and the newer one takes its place once they let go', async ({ page }) => {
  const w = world(), toast = page.locator('#toast');
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(toast).toContainText('Demo Hobby aus dem Plan genommen');
  await toast.hover();
  // Das zweite mit der Tastatur, der Zeiger bleibt auf dem Hinweis.
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).focus();
  await page.keyboard.press('Enter');
  await page.locator('.hv-act-remove').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.hv-counts')).toContainText('0 Gefährte');
  await page.evaluate(() => new Promise((r) => { setTimeout(r, 200); }));
  await expect(toast).toContainText('Demo Hobby aus dem Plan genommen');
  await page.mouse.move(5, 5);
  await expect(toast).toContainText('Demo Knaus aus dem Plan genommen');
  await toast.getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => placedAgain(w)).toEqual([2]);
});

test('a tap on a notice takes back what it says, also when a newer one came while the finger was down', async ({ page }) => {
  const w = world(), toast = page.locator('#toast');
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(toast).toContainText('Demo Hobby aus dem Plan genommen');
  await toast.dispatchEvent('pointerenter');
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.hv-counts')).toContainText('0 Gefährte');
  // Beim Loslassen verlässt der Finger den Hinweis, erst danach kommt der Klick.
  await toast.evaluate((box) => new Promise((r) => {
    box.dispatchEvent(new PointerEvent('pointerleave'));
    setTimeout(() => { box.querySelector('button').click(); r(); }, 50);
  }));
  await expect.poll(() => placedAgain(w)).toEqual([1]);
});

// ---- Mehrere Schritte zurück, auch von einer anderen Seite aus ----
// Ein Server, der Stände führt: Jede Änderung gibt dem Platz einen neuen, und wer einen anderen nennt,
// wird abgelehnt, ebenso, wer ein Entfernen zurücknimmt, das nicht das letzte dieses Gefährts war, und
// ein Name aus der Zeit vor der letzten Nachfrage (w.epoch).
// Zurück kommt, was bei ihm ankam. w.gate(n, route, body): die n-te Anfrage wartet darauf oder wird
// davon beantwortet (true). w.late(n): ausgeführt ist sie, nur ihre Antwort wartet darauf.
// w.other: was jemand anderes tut; free: Das Gefährt gibt seinen Platz frei, und der bleibt („kurz weg“),
// back: Es steht wieder darauf.
function versioned(w) {
  const sent = [], left = new Map(), place = (v, geometry, hall_id = 1) => {
    w.unplaced = w.unplaced.filter((x) => x.id !== v.id);
    const s = spot(w.nextSpot++, v.id, v.label, 0, 0, { hall_id, geometry, vehicle_type: v.type, length_m: v.length_m, width_m: v.width_m, updated_at: stamp() });
    w.spots.push(s); return s;
  };
  let stamps = 0;
  const stamp = () => '2026-12-10T12:00:00.' + String(++stamps).padStart(6, '0') + 'Z';
  const at = (x) => w.spots.find((s) => s.id === x.id && s.updated_at === x.expect_version && s.vehicle_id === x.vehicle_id);
  const unplace = (s) => { left.set(s.vehicle_id, s.id); w.unplaced.push({ id: s.vehicle_id, label: s.vehicle_label, type: s.vehicle_type, person_name: s.person_name, length_m: s.length_m, width_m: s.width_m }); };
  const off = (s) => { unplace(s); w.spots = w.spots.filter((x) => x !== s); };
  const free = (x) => w.unplaced.some((v) => v.id === x.vehicle_id) && (!x.undo_of_spot || x.undo_of_spot === left.get(x.vehicle_id));
  const put = (s, geometry) => Object.assign(s, { geometry, updated_at: stamp() });
  const on = (path, fn) => { w.overrides[path] = async (route) => {
    const body = route.request().postDataJSON(), n = sent.push({ path, ...body });
    if (w.gate && await w.gate(n, route, body)) return undefined;
    if (body.op && Number(body.op.split('-')[0]) < w.epoch) { await CANCELLED(w, route); return undefined; }
    const res = fn(body); // null: der Stand ist ein anderer
    if (w.late && await w.late(n, route)) return undefined;
    return w.json(route, res ? 200 : 409, res || { error: 'the spot was changed in the meantime', code: 'changed' });
  }; };
  w.overrides['/halls/2/plan'] = (route) => w.json(route, 200, { hall: { ...w.hall, id: 2, name: 'Halle Süd' }, garage_name: 'Demo-Garage', spots: w.spots.filter((s) => s.hall_id === 2), batch_epoch: w.epoch });
  for (const hall of [1, 2]) on('/halls/' + hall + '/spots/geometry', ({ spots = [], remove = [], place: back = [] }) => {
    if (![...spots, ...remove].every(at) || !back.every(free)) return null;
    remove.forEach((x) => off(at(x)));
    const versions = Object.fromEntries(spots.map((x) => [x.id, put(at(x), x.geometry).updated_at]));
    return { versions, placed: back.map((x) => { const s = place(w.unplaced.find((v) => v.id === x.vehicle_id), x.geometry, hall); return { id: s.id, vehicle_id: x.vehicle_id, version: s.updated_at }; }) };
  });
  for (const hall of [1, 2]) on('/halls/' + hall + '/placements', (b) => {
    if (!free(b)) return null;
    const s = place(w.unplaced.find((x) => x.id === b.vehicle_id), b.geometry, hall);
    return { id: s.id, hall_id: hall, version: s.updated_at, left_spot: left.get(b.vehicle_id) ?? null };
  });
  for (let id = 11; id < 40; id++) on('/spots/' + id + '/move', (b) => { const s = at({ ...b, id }); return s ? { id, hall_id: s.hall_id = b.hall_id || s.hall_id, version: put(s, b.geometry).updated_at } : null; });
  const of = (vid) => w.spots.find((s) => s.vehicle_id === vid);
  w.other = {
    off: (vid) => off(of(vid)), place: (vid, geometry) => place(w.unplaced.find((v) => v.id === vid), geometry), move: (vid, to) => put(of(vid), { ...of(vid).geometry, ...to }),
    free: (vid) => { const s = of(vid); unplace(s); Object.assign(s, { vehicle_id: null, vehicle_label: '', label: 'Platz ' + s.id, updated_at: stamp() }); },
    back: (vid, id) => { const v = w.unplaced.find((x) => x.id === vid); w.unplaced = w.unplaced.filter((x) => x !== v); Object.assign(w.spots.find((s) => s.id === id), { vehicle_id: vid, vehicle_label: v.label, updated_at: stamp() }); },
  };
  return sent;
}
const standing = (w) => Object.fromEntries(w.spots.filter((s) => s.vehicle_id).map((s) => [s.vehicle_label, [s.geometry.x, s.geometry.y]]));
// So endet ein Hinweis, der den Schritt anbietet, auch einer mit dem Grund, warum es diesmal zu nichts kam.
const AGAIN = '  Rückgängig';
const LOST = 'Keine Verbindung zum Server – bitte erneut versuchen.', UNCHANGED = '. Es wurde nichts geändert.', UNASKED = 'Keine Antwort vom Server' + UNCHANGED;
const NOT_DONE = 'Nicht ausgeführt, weil die Sitzung vorher endete';
// So heißt es stattdessen, wenn es ein früherer Druck getan haben kann.
const STILL_OPEN = '. Es ist weiter offen, ob die Änderung schon zurückgenommen wurde.';
// Was danach gedrückt war, wird dann nicht gesendet: So geht es der Reihe nach zurück.
const BEHIND = (name, then = UNCHANGED) => '„' + name + '“ ließ sich davor nicht zurücknehmen' + then + AGAIN;
// Ein Schritt ist fertig, wenn sein Hinweis mit „Rückgängig“ dasteht; der davor ist gemerkt.
async function step(page, fn) {
  await page.evaluate(() => document.querySelectorAll('#toast .toast-undo').forEach((b) => b.setAttribute('data-before', '')));
  await fn();
  await expect(page.locator('#toast .toast-undo:not([data-before])')).toBeVisible();
}
const DO = {
  move: async (page) => {
    if (!await page.locator('.hv-act-move').isVisible()) await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
    await page.locator('.hv-act-move').click(); await page.keyboard.press('ArrowRight'); await page.locator('.hv-mode-ok').click();
  },
  off: async (page) => {
    if (!await page.locator('.hv-act-remove').isVisible()) await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
    await page.locator('.hv-act-remove').click();
  },
  group: async (page) => {
    if (!await page.locator('.hv-group-move').isVisible()) {
      await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
      await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
    }
    await page.locator('.hv-group-move').click(); await page.keyboard.press('ArrowDown'); await page.locator('.hv-mode-ok').click();
  },
  groupOff: async (page) => {
    await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
    await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
    await page.locator('.hv-group-remove').click(); await page.locator('#confirm-ok').click();
  },
  all: async (page) => {
    await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
    await page.locator('.hv-all').click();
    await page.locator('dialog[open]').first().getByRole('button', { name: 'Einstellen' }).click();
  },
};
const STEPS = Object.fromEntries(Object.entries(DO).map(([name, fn]) => [name, (page) => step(page, () => fn(page))]));
const leaveTo = async (page, hash) => { await page.evaluate((h) => { location.hash = h; }, hash); await expect(page.locator('.hv')).toHaveCount(/hall/.test(hash) ? 1 : 0); await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false'); };

for (const [what, steps] of [
  ['two together, twice', ['group', 'group']],
  ['a vehicle moved twice', ['move', 'move']],
  ['a vehicle moved, then taken off the plan', ['move', 'off']],
  ['a vehicle moved, then with another one', ['move', 'group']],
  ['a vehicle moved, then taken off with another one', ['move', 'groupOff']],
  ['two together, then one of them', ['group', 'move']],
  ['two together, then one of them taken off the plan', ['group', 'off']],
  ['two together, then one of them, then that one taken off the plan', ['group', 'move', 'off']],
  ['a vehicle moved, then with another one, then taken off the plan', ['move', 'group', 'off']],
  ['two together, taken off together, both times with a vehicle moved before', ['group', 'move', 'groupOff']],
  ['a vehicle taken off, then all placed', ['off', 'all']],
  ['two together taken off, then all placed', ['groupOff', 'all']],
  ['a vehicle moved, taken off, all placed, then with another one taken off and placed again', ['move', 'off', 'all', 'groupOff', 'all']],
  ['two together, taken off, all placed, then one of them taken off', ['group', 'groupOff', 'all', 'off']],
]) test('taking back step by step: ' + what, async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await open(page, w);
  for (const s of steps) await STEPS[s](page);
  const n = sent.length;
  expect(standing(w)).not.toEqual(start);
  const said = await listen(page);
  // Gleich hintereinander: Der zweite Druck wartet, was aus dem ersten wird.
  for (let i = 0; i < steps.length; i++) await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(2 * n);
  await expect.poll(() => standing(w)).toEqual(start);
  await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  expect((await said()).join()).not.toMatch(/geändert|konnte/);
});

const pause = (page, ms = 200) => page.evaluate((t) => new Promise((r) => setTimeout(r, t)), ms);
test('taking back step by step: the second press waits for the answer to the first, a held key counts once', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await open(page, w);
  await STEPS.group(page); await STEPS.group(page);
  let go; const held = new Promise((r) => { go = r; });
  w.gate = (n) => (n === 3 ? held : null);
  await page.keyboard.down('Control');
  for (let i = 0; i < 3; i++) await page.keyboard.down('z');
  await page.keyboard.up('z'); await page.keyboard.up('Control');
  await expect.poll(() => sent.length).toBe(3);
  await expect(page.locator('#toast').getByRole('button', { name: 'Rückgängig' })).toBeVisible(); // der Schritt davor steht noch da
  await page.keyboard.press('Control+z');
  await pause(page);
  expect(sent.length).toBe(3);
  go();
  await expect.poll(() => sent.length).toBe(4);
  expect(sent.slice(2).map((b) => b.undo_of)).toEqual([sent[1].op, sent[0].op]);
  await expect.poll(() => standing(w)).toEqual(start);
});

test('taking back step by step: the step before is offered at once, ahead of a plain message', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await open(page, w);
  await STEPS.move(page); await STEPS.group(page);
  w.failPlan = true;
  await reloaded(page);
  await page.getByRole('button', { name: 'Erneut laden' }).click();
  await expect.poll(() => page.locator('.hv-offline').isVisible()).toBe(true);
  await pause(page);
  w.failPlan = false;
  const said = await listen(page);
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(3);
  await expect(page.locator('.hv-unarrange')).toHaveCount(0); // samt der Meldung, dass es geklappt hat
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(4);
  await expect.poll(() => standing(w)).toEqual(start);
  await expect.poll(async () => (await said()).at(-1), { timeout: 10000 }).toBe('Verschieben zurückgenommen');
  expect(await said()).toEqual(['2 Gefährte verschoben  Rückgängig', 'Demo Hobby umgesetzt  Rückgängig', 'Der Plan konnte nicht neu geladen werden', 'Verschieben zurückgenommen']);
});

test('a step pressed while several are being moved waits until that is saved', async ({ page }) => {
  const w = world();
  w.spots.push(spot(13, 5, 'Demo MG', 10, 1));
  const sent = versioned(w);
  await open(page, w);
  await step(page, async () => { await page.locator('.hv-row', { hasText: 'Demo MG' }).click(); await page.locator('.hv-act-remove').click(); });
  let go; const held = new Promise((r) => { go = r; });
  w.gate = (n) => (n === 2 ? held : null);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click({ modifiers: ['Shift'] });
  await page.locator('.hv-group-move').click(); await page.keyboard.press('ArrowDown'); await page.locator('.hv-mode-ok').click();
  await expect.poll(() => sent.length).toBe(2);
  await page.keyboard.press('Control+z');
  await pause(page);
  expect(sent.length).toBe(2);
  go();
  await expect.poll(() => sent.map((b) => b.path)).toEqual(['/halls/1/spots/geometry', '/halls/1/spots/geometry', '/halls/1/placements']);
  await expect(page.locator('.pl-veh')).toHaveCount(3);
});

const CHANGED_SINCE = 'Der Stellplatz wurde inzwischen geändert';
// Die dritte (nte) Anfrage geht nicht durch, sobald das Ergebnis gerufen wird: Bis dahin ist beides gedrückt.
// Danach stünde der Grund da, und ein zweites Strg+Z fände keinen Hinweis mit „Rückgängig“.
const OCCUPIED = (w, route) => w.json(route, 409, { error: 'overlaps', code: 'occupied' });
function refuseThird(w, answer = OCCUPIED, nte = 3) {
  let go; const held = new Promise((r) => { go = r; });
  w.gate = async (n, route) => { if (n !== nte) return null; await held; await answer(w, route); return true; };
  return go;
}
const OUTDATED = (w, route) => w.json(route, 409, { error: 'the spot was changed in the meantime', code: 'changed' });
test('two together, twice: when the newer change cannot be taken back, the older one says that it comes first', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), back = page.locator('.hv-unarrange');
  await open(page, w);
  await STEPS.group(page); await STEPS.group(page);
  const said = await listen(page), go = refuseThird(w);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  go();
  await expect.poll(async () => (await said()).slice(-2)).toEqual(['Dort steht inzwischen ein anderes Gefährt. Es wurde nichts geändert – Plan neu geladen',
    'Zuerst die spätere Änderung zurücknehmen („Verschieben rückgängig“ in der Hallenansicht)']);
  expect(sent.length).toBe(3);
  // Beide gehen noch zurück, der Reihe nach.
  await back.click();
  await expect.poll(() => sent.length).toBe(4);
  await expect(back).toBeEnabled();
  await back.click();
  await expect(back).toHaveCount(0);
  expect(standing(w)).toEqual(start);
});

const NOT_BACK = 'Das geht nicht, solange ', STANDS = (name) => NOT_BACK + 'eine spätere Änderung noch steht („' + name + '“)';
const OPEN_LATER = 'bei einer späteren Änderung offen ist, ob sie zurückgenommen wurde';
for (const [how, answer, says] of [
  ['is refused', OCCUPIED, STANDS('Umsetzen von Demo Hobby')],
  ['stays without an answer', (w, route) => route.abort(), 'Umsetzen von Demo Hobby zurücknehmen: ' + BEHIND('Umsetzen von Demo Hobby')],
]) test('a vehicle moved twice: when taking back the newer move ' + how + ', the older one says that, and nothing is sent for it', async ({ page }) => {
  const w = world(), sent = versioned(w);
  await open(page, w);
  await STEPS.move(page); await STEPS.move(page);
  const said = await listen(page), go = refuseThird(w, answer), stood = standing(w);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  go();
  await expect.poll(async () => (await said()).at(-1), { timeout: 15000 }).toBe(says);
  expect(sent.length).toBe(3);
  expect(standing(w)).toEqual(stood);
});

// Kam es zu nichts, weil der Server nicht zu erreichen war, steht der Schritt mit dem Grund wieder da.
test('a vehicle moved twice, both taken back at once without an answer: both are offered again, the later one first, and go back', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  await open(page, w);
  await STEPS.move(page); await STEPS.move(page);
  const go = refuseThird(w, (_, route) => route.abort());
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  go();
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + LOST + AGAIN);
  await pause(page);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + BEHIND('Umsetzen von Demo Hobby'));
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(5);
});
// Der Platz des einen kann der sein, auf dem das andere noch steht.
test('two vehicles moved one after the other, both taken back at once: the later one stays without an answer, so nothing is sent for the other', async ({ page }) => {
  const w = world(), start = (MORE(w), standing(w)), sent = versioned(w), toast = page.locator('#toast');
  await open(page, w);
  await STEPS.move(page);
  await pickTwo(page, 'Demo MG');
  await STEPS.move(page);
  const go = refuseThird(w, (_, route) => route.abort());
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  go();
  await expect(toast).toHaveText('Umsetzen von Demo MG zurücknehmen: ' + LOST + AGAIN);
  await pause(page);
  expect(sent.length).toBe(3);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + BEHIND('Umsetzen von Demo MG'));
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.map((b) => b.path)).toEqual([11, 13, 13, 13, 11].map((id) => '/spots/' + id + '/move'));
});
// Antwort und Plan können beide auf sich warten lassen. Was zuletzt geändert wurde, geht trotzdem zuerst zurück.
for (const [what, act, says] of [['a vehicle moved', DO.move, 'Demo Hobby umgesetzt'], ['two moved together', DO.group, '2 Gefährte verschoben'], ['all placed', DO.all, '2 Gefährte eingestellt']])
  for (const slow of ['the answer', 'the plan']) test(what + ', then quickly another one moved, while ' + slow + ' takes its time: the later step is offered first, and then the other', async ({ page }) => {
    const w = world(), toast = page.locator('#toast'), late = latePlan(w), [held, go] = hold();
    MORE(w); w.unplaced.push(extra(4, 'Demo Golf'));
    const sent = versioned(w), start = standing(w);
    await page.clock.setFixedTime(Date.now()); // die Angebote laufen auf einem langsamen Rechner nicht vorher ab
    await open(page, w);
    const asked = late.asked;
    if (slow === 'the plan') late.next = () => held; else w.gate = (n) => (n === 1 ? held : null);
    await act(page);
    await expect.poll(() => (slow === 'the plan' ? late.asked - asked : sent.length)).toBe(1);
    await page.getByRole('tab', { name: /^Im Plan/ }).click();
    await pickTwo(page, 'Demo MG');
    await DO.move(page);
    await expect(toast).toHaveText('Demo MG umgesetzt' + AGAIN);
    const plans = late.asked;
    go();
    if (slow === 'the answer') await expect.poll(() => late.asked).toBe(plans + 1);
    await pause(page, 400);
    await expect(toast).toHaveText('Demo MG umgesetzt' + AGAIN);
    await page.keyboard.press('Control+z');
    await expect(toast).toHaveText(says + AGAIN);
    expect(sent.at(-1).path).toBe('/spots/13/move');
    await page.keyboard.press('Control+z');
    await expect.poll(() => standing(w)).toEqual(start);
  });
// Von den Hinweisen, die noch warten, kommt immer der neueste zuerst, auch wenn ihn ein neuer Schritt abgelöst hat.
test('two vehicles moved one after the other, taking them back comes to nothing, then a third is moved: pressed three times, the later one always goes first', async ({ page }) => {
  const w = world(), start = (MORE(w), standing(w)), sent = versioned(w), toast = page.locator('#toast');
  await page.clock.setFixedTime(Date.now()); // die Angebote laufen auf einem langsamen Rechner nicht vorher ab
  await open(page, w);
  await STEPS.move(page);
  await pickTwo(page, 'Demo MG');
  await STEPS.move(page);
  const go = refuseThird(w, (_, route) => route.abort());
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  go();
  await expect(toast).toHaveText('Umsetzen von Demo MG zurücknehmen: ' + LOST + AGAIN);
  await pickTwo(page, 'Demo Mini');
  await STEPS.move(page);
  for (let i = 5; i <= 7; i++) { await page.keyboard.press('Control+z'); await expect.poll(() => sent.length).toBe(i); }
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.map((b) => b.path)).toEqual([11, 13, 13, 14, 14, 13, 11].map((id) => '/spots/' + id + '/move'));
});
// Nach dem Klick steht gleich der Hinweis des Schritts davor unter dem Zeiger, und unter dem wechselt keiner.
for (const key of [false, true]) test('a vehicle moved twice, taken back with the mouse: the later step comes to nothing, and it still goes first when the notice of the earlier one is pressed' + (key ? ' with Strg+Z' : ''), async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), undo = toast.getByRole('button', { name: 'Rückgängig' }), [held, go] = hold();
  const press = () => (key ? page.keyboard.press('Control+z') : undo.click());
  const stays = async (text) => { await expect(toast).toHaveText(text + AGAIN); await page.clock.runFor(20000); await expect(toast).toHaveText(text + AGAIN); }; // solange die Maus darauf ruht
  await page.clock.install();
  await open(page, w);
  await STEPS.move(page); await STEPS.move(page);
  w.gate = (n, route) => (n === 3 ? held.then(() => route.abort()).then(() => true) : null);
  await undo.click();
  await expect.poll(() => sent.length).toBe(3);
  await expect(toast).toHaveText('Demo Hobby umgesetzt' + AGAIN);
  await pause(page, 500);
  go();
  await pause(page, 1000);
  await expect(toast).toHaveText('Demo Hobby umgesetzt' + AGAIN); // noch immer der, auf dem der Zeiger steht
  await press();
  await stays('Umsetzen von Demo Hobby zurücknehmen: ' + LOST);
  expect(sent.length).toBe(3);
  await press();
  await expect.poll(() => sent.length).toBe(4);
  await stays('Demo Hobby umgesetzt');
  await press();
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(5);
});
test('taking a step back comes to nothing while the notice of a deletion is shown: calling that off still works at once', async ({ page }) => {
  const w = world(), sent = versioned(w), deleted = [], toast = page.locator('#toast'), undo = toast.getByRole('button', { name: 'Rückgängig' }), [held, go] = hold();
  w.overrides['/planner-icons'] = [{ id: 7, name: 'Alt' }, { id: 8, name: 'Neu' }];
  for (const id of [7, 8]) w.overrides['/planner-icons/' + id] = (route) => { if (route.request().method() === 'DELETE') deleted.push(id); return w.json(route, 200, { status: 'deleted' }); };
  await page.clock.install();
  await open(page, w);
  const drawn = page.locator('.pl-veh[data-spot="11"]'), was = await drawn.getAttribute('transform');
  await page.locator('.hv-icons').click();
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  for (const name of ['Alt', 'Neu']) {
    await page.locator('.iconcell', { hasText: name }).locator('.icondel').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#confirm')).toBeHidden();
  }
  await page.getByRole('button', { name: 'Schließen', exact: true }).click();
  await DO.move(page); // sein Hinweis kommt vor dem der zweiten Löschung
  await expect(drawn).not.toHaveAttribute('transform', was);
  await page.clock.runFor(5000);
  await expect(toast).toHaveText('Demo Hobby umgesetzt' + AGAIN);
  await expect.poll(() => deleted).toEqual([7]);
  w.gate = (n, route) => (n === 2 ? held.then(() => route.abort()).then(() => true) : null);
  await undo.click();
  await page.clock.runFor(200);
  await expect(toast).toContainText('Icon wird gelöscht');
  const failed = page.waitForEvent('requestfailed');
  go(); await failed;
  await expect.poll(() => sent.length).toBe(2);
  await page.clock.runFor(200);
  await expect(toast).toContainText('Icon wird gelöscht');
  const said = await listen(page);
  await undo.click();
  await page.clock.runFor(200);
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + LOST + AGAIN);
  await page.mouse.move(0, 0);
  await page.clock.runFor(30000);
  expect(await said()).toContain('Abgebrochen');
  expect(deleted).toEqual([7]);
});
for (const then of ['', ' and then comes to nothing', ' and then goes through']) test('two vehicles moved one after the other: taking the later one back hangs' + then + ', and the other is refused meanwhile: it is offered again', async ({ page }) => {
  const lost = then.includes('nothing'), through = then.includes('through');
  const w = world(), start = (MORE(w), standing(w)), sent = versioned(w), toast = page.locator('#toast'), [held, go] = hold(), [other, answer] = hold();
  await page.clock.install();
  await open(page, w);
  await STEPS.move(page);
  await pickTwo(page, 'Demo MG');
  await STEPS.move(page);
  w.gate = async (n, route) => {
    if (n === 3) { await held; if (lost) { await route.abort(); return true; } }
    if (n === 4) { await other; await OCCUPIED(w, route); return true; }
    return false;
  };
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(3);
  await page.clock.runFor(10000);
  await expect.poll(() => sent.length).toBe(4);
  if (lost) {
    go();
    await expect(toast).toHaveText('Umsetzen von Demo MG zurücknehmen: ' + LOST + AGAIN);
    const answered = page.waitForResponse((r) => r.status() === 409);
    answer(); await answered; await pause(page);
    await page.keyboard.press('Control+z');
  } else if (through) { // auch mit dem Plan danach, erst dann kommt die Ablehnung an
    const back = page.locator('.pl-veh[data-spot="13"]'), was = await back.getAttribute('transform');
    go();
    await expect(back).not.toHaveAttribute('transform', was);
    await pause(page);
    answer();
  } else answer();
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: Dort steht inzwischen ein anderes Gefährt – Plan neu geladen' + AGAIN);
  go();
  await expect.poll(() => standing(w)).toEqual({ ...start, 'Demo Hobby': standing(w)['Demo Hobby'] });
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(lost ? 6 : 5);
});
test('a vehicle moved, then with another one: taking the newer change back hangs, and the notice that offers the older one again names that', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), [held, go] = hold();
  await page.clock.install();
  await open(page, w);
  await questions(page, w);
  await STEPS.move(page); await STEPS.group(page);
  w.gate = (n, route) => (n === 3 ? held.then(() => route.abort()).then(() => true) : null);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(3);
  await page.clock.runFor(10000);
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: Zuerst die spätere Änderung zurücknehmen („Verschieben rückgängig“ in der Hallenansicht)' + AGAIN);
  // Kommt es damit zu nichts, steht die spätere gleich wieder da, und beide gehen der Reihe nach zurück.
  go();
  await expect(toast).toHaveText('Verschieben zurücknehmen: Keine Antwort vom Server. Es wurde nichts geändert – Plan neu geladen' + AGAIN);
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(4);
  await expect(toast).toHaveText(/^Umsetzen von Demo Hobby zurücknehmen/);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(5);
});
// Was der Server selbst sagt, ist Englisch, und ein Proxy an seiner Stelle sagt nichts.
for (const [who, answer, says] of [['a gateway answers', (w, route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad Gateway</h1>' }), 'Keine Antwort vom Server'],
  ['the sign-in page of a Wi-Fi answers', (w, route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Willkommen</h1>' }), LOST],
  ['the server has a failure of its own', (w, route) => w.json(route, 500, { error: 'could not move spot' }), 'Der Server meldet einen Fehler']])
  test('a vehicle moved, and moved back: when ' + who + ', the notice says so in German', async ({ page }) => {
    const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
    w.gate = (n, route) => ([1, 3].includes(n) ? answer(w, route).then(() => true) : null);
    await open(page, w);
    await DO.move(page);
    await expect(toast).toHaveText(says);
    await STEPS.move(page);
    await page.keyboard.press('Control+z');
    await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + says + AGAIN);
    await page.keyboard.press('Control+z');
    await expect.poll(() => standing(w)).toEqual(start);
    expect(sent.length).toBe(4);
  });
// Dieselbe Änderung, vom Knopf und vom Hinweis: Der zweite Druck versucht es noch einmal.
test('two together: taken back by the button and by the notice, the first stays without an answer: the second goes through', async ({ page }) => {
  const w = world(), start = standing(w), sent = versioned(w), [held, go] = hold();
  await open(page, w);
  await STEPS.group(page);
  w.gate = (n, route) => (n === 2 ? held.then(() => route.abort()).then(() => true) : null);
  await page.locator('.hv-unarrange').click();
  await expect.poll(() => sent.length).toBe(2);
  await page.keyboard.press('Control+z');
  go();
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(3);
});
// Ausgeführt ist es, nur kam die Antwort nicht an: Beim nächsten Mal lehnt der Server ab, und mehr sagt er nicht.
test('a vehicle moved twice: taking the newer move back was carried out without an answer, then nothing more can be taken back, and nothing is offered again', async ({ page }) => {
  const w = world(), sent = versioned(w), toast = page.locator('#toast');
  await page.clock.install();
  await open(page, w);
  await STEPS.move(page);
  const between = standing(w);
  await STEPS.move(page);
  w.late = (n, route) => (n === 3 ? route.abort().then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + LOST + AGAIN);
  const said = await listen(page), refuse = refuseThird(w, OUTDATED, 4);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  refuse();
  await expect(toast).toHaveText(CHANGED_SINCE + ' – Plan neu geladen');
  await page.clock.runFor(30000);
  expect((await said()).slice(1).filter((x) => !x.startsWith('Demo Hobby umgesetzt'))).toEqual([CHANGED_SINCE + ' – Plan neu geladen', NOT_BACK + OPEN_LATER + ' („Umsetzen von Demo Hobby“)']);
  expect(standing(w)).toEqual(between);
  expect(sent.length).toBe(4);
});

test('a vehicle moved, then with another one: when nobody can say what became of taking the newer change back, the older one says that', async ({ page }) => {
  const w = world(), sent = versioned(w);
  await open(page, w);
  await page.route('**/spots/batches/**', (route) => w.json(route, 200, { done: false, unknown: true, batch_epoch: 1 }));
  await STEPS.move(page); await STEPS.group(page);
  const said = await listen(page), go = refuseThird(w, (_, route) => route.abort());
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  go();
  await expect.poll(async () => (await said()).at(-1), { timeout: 20000 }).toBe(NOT_BACK + OPEN_LATER + ' („Verschieben“)');
  const about = (await said()).filter((x) => x.includes('Keine Antwort vom Server'));
  expect(about).toEqual(['Keine Antwort vom Server. Ob die Änderung gespeichert ist, zeigt der Plan – Plan neu geladen']); // nicht noch einmal angeboten
  expect(sent.length).toBe(3);
});

for (const [how, begin, verb] of [
  ['placed', async (page) => { await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click(); await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click(); }, 'Einstellen'],
  ['moved with another one', (page) => page.locator('.hv-group-move').click(), 'Verschieben'],
]) test('two together: pressed while a vehicle is being ' + how + ', the notice says what has to be finished first', async ({ page }) => {
  const w = world(), sent = versioned(w);
  await open(page, w);
  await STEPS.group(page);
  await begin(page);
  await expect(page.locator('.hv-mode-cancel')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect(page.locator('#toast')).toHaveText('Verschieben zurücknehmen: Erst das ' + verb + ' abschließen oder abbrechen.' + AGAIN);
  expect(sent.length).toBe(1);
});
for (const waited of [false, true]) test('two together: ' + (waited ? 'when its turn comes' : 'pressed') + ' while a vehicle is being moved, the reason is said at once, also with an older offer waiting, and it can be taken back afterwards', async ({ page }) => {
  const w = world(), [held, go] = hold();
  MORE(w); const sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  await page.clock.setFixedTime(Date.now()); // das ältere Angebot läuft auf einem langsamen Rechner nicht vorher ab
  await open(page, w);
  await STEPS.move(page); await STEPS.group(page);
  if (waited) {
    await STEPS.group(page);
    w.gate = (n) => (n === 4 ? held : null);
    await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
    await expect.poll(() => sent.length).toBe(4);
  }
  const n = sent.length;
  await page.locator('.hv-row', { hasText: 'Demo MG' }).click();
  await page.locator('.hv-act-move').click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo MG umsetzen');
  if (waited) go(); else await page.keyboard.press('Control+z');
  for (let i = 0; i < 2; i++) { // auch beim zweiten Mal
    await expect(toast).toHaveText('Verschieben zurücknehmen: Erst das Umsetzen abschließen oder abbrechen.' + AGAIN, { timeout: 2500 });
    if (!i) { await page.keyboard.press('Control+z'); await pause(page); }
  }
  expect(sent.length).toBe(n);
  await page.keyboard.press('Escape');
  await expect(page.locator('.hv-act-move')).toBeVisible();
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(n + 1);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
});

test('two together: the button is not there while a later step stands, offers an older change of others meanwhile, and comes back', async ({ page }) => {
  const w = world(), button = page.locator('.hv-unarrange');
  w.spots.push(spot(13, 5, 'Demo MG', 10, 1), spot(14, 6, 'Demo Mini', 9.5, 8.4));
  const sent = versioned(w), start = standing(w);
  const pick = async (...names) => { await page.keyboard.press('Escape'); for (const [i, n] of names.entries()) await page.locator('.hv-row', { hasText: n }).click(i ? { modifiers: ['Shift'] } : {}); };
  await open(page, w);
  await STEPS.group(page);
  await expect(button).toHaveText('Verschieben rückgängig');
  for (let i = 0; i < 2; i++) {
    await STEPS.move(page);
    await expect(button).toHaveCount(0);
    await page.keyboard.press('Control+z');
    await expect(button).toBeEnabled();
  }
  await pick('Demo MG', 'Demo Mini');
  await STEPS.group(page);
  await pick('Demo MG');
  await STEPS.move(page);
  // Das mit Demo Mini muss warten, das davor geht zurück.
  const now = standing(w);
  await expect(button).toBeEnabled();
  await expect(button).toHaveText('Frühere Änderung rückgängig');
  await expect(button).toHaveAttribute('title', 'Zurück an den vorigen Platz: Demo Hobby, Demo Knaus');
  await button.click();
  await expect(button).toHaveCount(0);
  expect(standing(w)).toEqual({ ...now, 'Demo Hobby': start['Demo Hobby'], 'Demo Knaus': start['Demo Knaus'] });
  await page.keyboard.press('Control+z');
  await expect(button).toBeEnabled();
  await expect(button).toHaveText('Verschieben rückgängig');
  await expect(button).toHaveAttribute('title', 'Zurück an den vorigen Platz: Demo MG, Demo Mini');
  await button.click();
  await expect(button).toHaveCount(0);
  expect(standing(w)).toEqual(start);
  expect(sent.length).toBe(10);
});

// Dazwischen hat jemand anderes das Gefährt eingestellt und wieder entfernt oder ein eingestelltes
// entfernt: Das bleibt so, und das eigene Entfernen davor geht nicht zurück.
for (const [what, other] of [
  ['somebody else had it on the plan and took it off in between', { before: (w) => { w.other.place(1, { x: 10, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' }); w.other.off(1); } }],
  ['somebody else took it off again afterwards', { after: (w) => w.other.off(1) }],
]) test('taken off, then all placed: ' + what + ', so it stays off the plan', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await open(page, w);
  await STEPS.off(page);
  if (other.before) other.before(w);
  await STEPS.all(page);
  if (other.after) other.after(w);
  const said = await listen(page);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(async () => (await said()).at(-1)).toBe(CHANGED_SINCE + ' – Plan neu geladen');
  expect((await said()).join()).not.toContain('konnte');
  expect(standing(w)).toEqual({ 'Demo Knaus': start['Demo Knaus'] });
  expect(sent.at(-1)).toMatchObject({ path: '/halls/1/placements', vehicle_id: 1, undo_of_spot: 11 });
});

// Der Knopf bietet nur an, was nach dem Plan noch geht, auch wenn die neuere Änderung warten muss.
const MORE = (w) => w.spots.push(spot(13, 5, 'Demo MG', 10, 1), spot(14, 6, 'Demo Mini', 9.5, 8.4));
const pickTwo = async (page, one, other) => { await page.keyboard.press('Escape'); await page.locator('.hv-row', { hasText: one }).click(); if (other) await page.locator('.hv-row', { hasText: other }).click({ modifiers: ['Shift'] }); };
test('two together: an older change is not on offer once somebody changed one of its vehicles', async ({ page }) => {
  const w = world(), button = page.locator('.hv-unarrange');
  MORE(w); versioned(w);
  await open(page, w);
  await STEPS.group(page);
  await expect(button).toHaveText('Verschieben rückgängig');
  w.other.move(1, { x: 3 });
  await reloaded(page);
  await expect(button).toHaveCount(0);
  await pickTwo(page, 'Demo Hobby', 'Demo MG');
  await STEPS.group(page);
  await expect(button).toHaveText('Verschieben rückgängig');
  await pickTwo(page, 'Demo MG');
  await STEPS.move(page);
  await expect(button).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(button).toHaveText('Verschieben rückgängig');
});

// Beide stehen wieder nicht im Plan, aber von einem späteren Schritt.
test('two taken off together: not on offer again while a later step on them stands', async ({ page }) => {
  const w = world(), button = page.locator('.hv-unarrange'), start = (versioned(w), standing(w));
  await open(page, w);
  await STEPS.groupOff(page); await STEPS.all(page); await STEPS.off(page);
  await step(page, async () => { await page.locator('.hv-row', { hasText: 'Demo Knaus' }).click(); await page.locator('.hv-act-remove').click(); });
  await expect(page.locator('.pl-veh')).toHaveCount(1); // das dritte, das nicht im Plan stand
  await expect(button).toHaveCount(0);
  for (let i = 0; i < 3; i++) await page.keyboard.press('Control+z');
  await expect(button).toHaveText('Entfernen rückgängig');
  await button.click();
  await expect.poll(() => standing(w)).toEqual(start);
});

// Wer abgeholt ist, lässt seinen Platz stehen, und der behält seinen Stand.
test('two together: the change is not on offer once one of its vehicles was collected', async ({ page }) => {
  const w = world(), button = page.locator('.hv-unarrange');
  versioned(w);
  await open(page, w);
  await STEPS.group(page);
  await expect(button).toHaveText('Verschieben rückgängig');
  Object.assign(w.spots.find((s) => s.id === 11), { vehicle_id: null, vehicle_label: '', label: 'Platz 11' });
  await reloaded(page);
  await expect(button).toHaveCount(0);
});

// Eingestellt und wieder entfernt: Das sieht der Plan nicht, erst der Server. Dann ist es mit dem Knopf vorbei,
// obwohl eine neuere Änderung dasselbe Gefährt betrifft.
test('two taken off together: refused for good, the older change is not on offer again', async ({ page }) => {
  const w = world(), button = page.locator('.hv-unarrange'), at = (x) => ({ x, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' });
  MORE(w); const sent = versioned(w);
  const back = async (vid, x) => { w.other.place(vid, at(x)); await reloaded(page); await expect(page.locator('.pl-veh[data-spot="' + (w.nextSpot - 1) + '"]')).toBeVisible(); };
  await open(page, w);
  await STEPS.groupOff(page);
  await back(1, 1);
  await expect(button).toHaveCount(0);
  await pickTwo(page, 'Demo Hobby', 'Demo MG');
  await step(page, async () => { await page.locator('.hv-group-remove').click(); await page.locator('#confirm-ok').click(); });
  await expect(button).toHaveText('Entfernen rückgängig');
  await back(5, 10);
  const now = standing(w);
  await expect(button).toHaveText('Frühere Änderung rückgängig');
  const said = await listen(page);
  await button.click();
  await expect(button).toHaveCount(0);
  await expect.poll(said, { timeout: 15000 }).toContain(CHANGED_SINCE + '. Es wurde nichts geändert – Plan neu geladen'); // nach dem Hinweis auf das Entfernen
  expect(standing(w)).toEqual(now);
  expect(sent.length).toBe(3);
});

test('two together: somebody else moved one of them in between, so only the change after that goes back', async ({ page }) => {
  const w = world(), sent = versioned(w), button = page.locator('.hv-unarrange'), at = page.locator('.pl-veh[data-spot="11"]');
  await open(page, w);
  await STEPS.group(page);
  const before = await at.getAttribute('transform');
  w.other.move(1, { x: 3 });
  await reloaded(page);
  await expect(at).not.toHaveAttribute('transform', before);
  const between = standing(w);
  await STEPS.group(page);
  await button.click();
  await expect(button).toHaveCount(0);
  expect(standing(w)).toEqual(between);
  expect(sent.length).toBe(3);
});

// Ein Schritt, dessen Hinweis abgelaufen ist, hält die davor nicht auf, wenn einer davon ihn mit zurücknimmt.
test('two together taken off, all placed, then one of them taken off for good: the steps before go back all the same', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), button = page.locator('.hv-unarrange');
  await page.clock.install();
  await open(page, w);
  await STEPS.groupOff(page); await STEPS.all(page); await STEPS.off(page);
  await page.clock.runFor(5000); // das letzte Entfernen ist nicht mehr zurückzunehmen, das Einstellen schon
  await expect(toast).toContainText('3 Gefährte eingestellt');
  const said = await listen(page), n = sent.length;
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual({});
  expect(sent.length).toBe(n + 2); // das dritte steht schon nicht mehr
  await expect(button).toHaveText('Entfernen rückgängig');
  await expect(button).toBeEnabled();
  await button.click();
  await expect(button).toHaveCount(0);
  await expect(page.locator('.hv-arrange')).toBeEnabled(); // fertig, der Hinweis ist gestellt
  expect(standing(w)).toEqual(start);
  await page.clock.runFor(20000);
  expect((await said()).filter((x) => !/Rückgängig$/.test(x))).toEqual(['Entfernen zurückgenommen']);
});

test('two together: the notice of a change already taken back, or that somebody overwrote, says so and sends nothing', async ({ page }) => {
  const w = world(), sent = versioned(w), toast = page.locator('#toast'), back = page.locator('.hv-unarrange');
  await open(page, w);
  await STEPS.group(page);
  await back.click();
  await expect(back).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Verschieben ist schon zurückgenommen');
  expect(sent.length).toBe(2);
  await STEPS.group(page);
  w.spots[0].updated_at = '2026-12-10T12:00:09.5Z';
  await back.click();
  await expect(back).toHaveCount(0);
  const said = await listen(page);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Verschieben lässt sich nicht mehr zurücknehmen, der Plan wurde inzwischen geändert', { timeout: 15000 }); // die Meldung davor steht ihre Lesezeit
  expect(await said()).toContain(CHANGED_SINCE + '. Es wurde nichts geändert – Plan neu geladen');
  expect(sent.length).toBe(4);
});

test('two together: when nobody can say what became of taking it back, that is said once', async ({ page }) => {
  const w = world(), sent = versioned(w), back = page.locator('.hv-unarrange');
  let unknown = false;
  await page.clock.install();
  await open(page, w);
  await page.route('**/spots/batches/**', (route) => (unknown ? w.json(route, 200, { done: false, unknown: true, batch_epoch: 1 }) : route.abort()));
  await STEPS.group(page);
  w.gate = (n, route) => (n === 2 ? route.abort().then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(page.locator('#toast')).toHaveText('Verschieben zurücknehmen: Keine Antwort vom Server. Ob die Änderung gespeichert ist, zeigt der Plan – Plan neu geladen' + AGAIN);
  await expect(back).toBeEnabled();
  const said = await listen(page);
  unknown = true;
  await back.click();
  await expect(back).toHaveCount(0);
  await expect.poll(async () => (await said()).at(-1)).toContain('Ob das Zurücknehmen gespeichert ist, lässt sich nicht mehr feststellen');
  await page.clock.runFor(20000); // eine weitere käme erst, wenn die davor gelesen ist
  expect((await said()).join()).not.toContain('nicht mehr zurücknehmen');
  expect(sent.length).toBe(2);
});

// Der Hinweis gehört der App und steht auf der nächsten Seite noch da.
test('two together: taken back from another page, which is shown anew, and the hall shows it afterwards', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  const requests = await open(page, w), lists = () => requests.filter((r) => r.method === 'GET' && r.path === '/persons').length;
  await STEPS.group(page);
  await leaveTo(page, '#/persons');
  w.epoch = 4; // inzwischen wurde in einem anderen Fenster etwas abgebrochen: ein Name von davor gilt nicht mehr
  const before = lists();
  await toast.getByRole('button', { name: 'Rückgängig' }).click();
  await expect(toast).toHaveText('Verschieben zurückgenommen');
  expect(sent[1].undo_of).toBe(sent[0].op);
  expect(sent[1].op).toMatch(/^4-/);
  expect(standing(w)).toEqual(start);
  await expect.poll(lists).toBe(before + 1);
  await leaveTo(page, '#/hall/1');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  await expect(page.locator('.hv-unarrange')).toHaveCount(0);
});

for (const [why, says, sends, set] of [
  ['changed by somebody else since', CHANGED_SINCE + '. Es wurde nichts geändert', 1, (w) => { w.spots[0].updated_at = '2026-12-10T12:00:09.5Z'; }],
  ['the hall is gone', 'Diese Halle gibt es nicht mehr. Es wurde nichts geändert.', 0, (w, { gone }) => gone()],
  ['no connection', UNASKED + AGAIN, 0, (w) => { w.failPlan = true; }],
  ['another account signed in', TAKEN + '. Es wurde nichts geändert.', 0, (w, { signIn }) => signIn(2, 'berta')],
]) test('two together: from another page it cannot be taken back, ' + why, async ({ page }) => {
  const w = world(), sent = versioned(w), signIn = accounts(page, w), gone = deletable(w), toast = page.locator('#toast');
  await open(page, w);
  await STEPS.group(page);
  await leaveTo(page, '#/persons');
  await set(w, { gone, signIn });
  await toast.getByRole('button', { name: 'Rückgängig' }).click();
  await expect(toast).toHaveText('Verschieben zurücknehmen: ' + says);
  expect(sent.length).toBe(1 + sends);
  await expect(page.locator('.route-error')).toHaveCount(0);
});

for (const [what, name] of [['move', 'Umsetzen von Demo Hobby'], ['group', 'Verschieben'], ['all', 'Einstellen von 2 Gefährten']])
  test('taking back from another page without a connection: offered again with the reason, it goes back once there is one: ' + name, async ({ page }) => {
    const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
    w.unplaced.push(extra(4, 'Demo MG'));
    await open(page, w);
    await STEPS[what](page);
    const n = sent.length;
    await leaveTo(page, '#/persons');
    w.failPlan = true;
    for (let i = 0; i < 2; i++) {
      await page.keyboard.press('Control+z');
      await expect(toast).toBeVisible(); // er ist weg, bis feststeht, was daraus wurde
      await expect(toast).toHaveText(name + ' zurücknehmen: ' + UNASKED + AGAIN);
    }
    expect(sent.length).toBe(n);
    w.failPlan = false;
    await toast.getByRole('button', { name: 'Rückgängig' }).click();
    await expect(toast).toHaveText(name + ' zurückgenommen');
    expect(standing(w)).toEqual(start);
    expect(sent.length).toBe(2 * n);
  });
test('three steps taken back at once from another page without a connection: all are offered again, the latest first', async ({ page }) => {
  const w = world(), late = latePlan(w), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), [held, go] = hold();
  await open(page, w);
  await STEPS.move(page); await STEPS.off(page); await STEPS.all(page);
  await leaveTo(page, '#/persons');
  w.failPlan = true;
  late.next = () => held; // bis alle drei gedrückt sind
  const said = await listen(page), back = ['Einstellen von 2 Gefährten', 'Entfernen von Demo Hobby', 'Umsetzen von Demo Hobby'];
  for (let i = 0; i < 3; i++) await page.keyboard.press('Control+z');
  go();
  await expect(toast).toHaveText(back[0] + ' zurücknehmen: ' + UNASKED + AGAIN);
  await pause(page);
  w.failPlan = false;
  for (const [i, name] of back.entries()) {
    await expect(toast).toHaveText(name + ' zurücknehmen: ' + (i ? BEHIND(back[0]) : UNASKED + AGAIN));
    await page.keyboard.press('Control+z');
  }
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(4 + 4);
  expect((await said()).filter((text) => text.includes(' zurücknehmen: '))).toEqual(back.map((name, i) => name + ' zurücknehmen: ' + (i ? BEHIND(back[0]) : UNASKED + AGAIN)));
  expect((await said()).join()).not.toContain('lässt sich nicht');
});
// Der erste Druck kann es getan haben, auch wenn keine Antwort kam.
for (const [what, name] of [['move', 'Umsetzen von Demo Hobby'], ['group', 'Verschieben'], ['all', 'Einstellen von 2 Gefährten']])
  test('taking back stays without an answer, and pressed again on another page there is no connection: the notice says that it is open: ' + name, async ({ page }) => {
    const w = world(), sent = versioned(w), toast = page.locator('#toast');
    w.unplaced.push(extra(4, 'Demo MG'));
    await open(page, w);
    await STEPS[what](page);
    const n = sent.length;
    w.gate = (k, route) => (k > n ? route.abort().then(() => true) : null); // ob der Server es bekam, weiß hier niemand
    await page.route('**/spots/batches/**', (route) => route.abort());
    await page.keyboard.press('Control+z');
    await expect(toast).toContainText(name + ' zurücknehmen: Ke'); // „Keine Antwort“ oder „Keine Verbindung“
    await expect(toast).toContainText(AGAIN);
    const now = sent.length;
    await leaveTo(page, '#/persons');
    w.failPlan = true;
    for (let i = 0; i < 2; i++) {
      await page.keyboard.press('Control+z');
      await expect(toast).toHaveText(name + ' zurücknehmen: Keine Antwort vom Server' + STILL_OPEN + AGAIN);
    }
    expect(sent.length).toBe(now);
  });
// Nachgefragt hat die Ansicht, die verlassen war, und damit gilt ein Name von davor nicht mehr. Den Plan der offenen
// hat der Server vorher gelesen, an kommt er danach: Auch sie muss es wissen.
test('two together: taking back stays without an answer, the hall is left and opened again, and that is asked about: pressed again, it goes back', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), [held, go] = hold(), [read, show] = hold(), [told, tell] = hold();
  let asked = 0;
  await open(page, w);
  await page.route('**/spots/batches/**', async (route) => {
    if (++asked === 1) return route.abort();
    w.hold = read;
    await told;
    return w.json(route, 200, { done: false, batch_epoch: ++w.epoch, batch_seq: 0 });
  });
  await STEPS.group(page);
  w.gate = (n, route) => (n === 2 ? held.then(() => route.abort()).then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons'); await leaveTo(page, '#/hall/1');
  go();
  await expect.poll(() => w.held).toBe(1);
  const answered = page.waitForResponse((r) => /\/settle$/.test(r.url()) && r.ok());
  tell(); await answered; await pause(page);
  show(); await expect.poll(() => w.heldDone).toBe(1); await pause(page);
  await expect(toast).toHaveText('Verschieben zurücknehmen: Keine Antwort vom Server. Ob die Änderung gespeichert ist, zeigt der Plan' + AGAIN);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.map((x) => x.op.split('-')[0])).toEqual(['1', '1', '2']);
});
test('two together: taken back without an answer, which the page hears of later: pressed again on another page without a connection, it says so', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  let asked = 0;
  await open(page, w);
  await page.route('**/spots/batches/**', (route) => (++asked === 1 ? route.abort() : w.json(route, 200, { done: true, versions: Object.fromEntries(w.spots.map((s) => [s.id, s.updated_at])), placed: [], batch_epoch: w.epoch, batch_seq: 1 })));
  await STEPS.group(page);
  w.late = (n, route) => (n === 2 ? route.abort().then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Verschieben zurücknehmen: Keine Antwort vom Server. Ob die Änderung gespeichert ist, zeigt der Plan – Plan neu geladen' + AGAIN);
  await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  await leaveTo(page, '#/persons');
  w.failPlan = true;
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Verschieben ist schon zurückgenommen');
  expect(standing(w)).toEqual(start);
  expect(sent.length).toBe(2);
});
test('a vehicle moved, then with another one, answered only after the hall was left, opened again and that taken back: it is not offered any more', async ({ page }) => {
  const w = world(), sent = versioned(w), toast = page.locator('#toast'), back = page.locator('.hv-unarrange'), [held, go] = hold();
  await page.clock.install();
  await open(page, w);
  await questions(page, w, () => ({ done: true, versions: Object.fromEntries(w.spots.map((s) => [s.id, s.updated_at])) }));
  await STEPS.move(page);
  const between = standing(w);
  w.late = (n) => (n === 2 ? held : null);
  await DO.group(page);
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons'); await leaveTo(page, '#/hall/1');
  await page.keyboard.press('Control+z');
  await page.clock.runFor(10000);
  await expect(toast).toHaveText('Zuerst die spätere Änderung zurücknehmen („Verschieben rückgängig“ in der Hallenansicht)');
  await back.click();
  await expect.poll(() => standing(w)).toEqual(between);
  await expect(back).toHaveCount(0);
  const said = await listen(page), answered = page.waitForResponse((r) => /spots\/geometry$/.test(r.url()));
  go();
  await answered;
  await page.clock.runFor(30000);
  await pause(page, 300);
  expect((await said()).filter((x) => x.includes('verschoben'))).toEqual([]);
});
test('place all: one of two is taken back, for the other one nobody can say who is signed in, and then there is no connection: nothing was changed by that', async ({ page }) => {
  const w = world(), sent = versioned(w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await STEPS.all(page);
  w.gate = (n, route) => (n === 4 ? w.json(route, 412, { error: 'not confirmed' }).then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText(/^Einstellen von 2 Gefährten zurücknehmen: .*1 Gefährt konnte nicht zurückgenommen werden/);
  await leaveTo(page, '#/persons');
  w.failPlan = true;
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Einstellen von 2 Gefährten zurücknehmen: ' + UNASKED + AGAIN);
  expect(sent.length).toBe(4);
});
test('taking a step back stays without an answer, and so does that of the next vehicle: the notice of the first one says that it is still open', async ({ page }) => {
  const w = world(), toast = page.locator('#toast'), [held, go] = hold();
  MORE(w); const sent = versioned(w);
  await page.clock.setFixedTime(Date.now());
  await open(page, w);
  await STEPS.move(page);
  w.gate = (n, route) => (n === 2 ? route.abort().then(() => true) : n === 4 ? held.then(() => route.abort()).then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + LOST + AGAIN);
  await pickTwo(page, 'Demo MG');
  await STEPS.move(page);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(4);
  go();
  await expect(toast).toHaveText('Umsetzen von Demo MG zurücknehmen: ' + LOST + AGAIN);
  await pause(page);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + BEHIND('Umsetzen von Demo MG', STILL_OPEN));
});
// Hier ist dann niemand, der es noch einmal versuchen könnte, und auch einer neuen Anmeldung gehört der Hinweis nicht.
// (Ein anderes Konto beginnt ohnehin mit einer frischen Seite, siehe page-account.spec.js.)
for (const back of [false, true]) test('signed out ' + (back ? 'and in again ' : '') + 'while taking back hangs, and it stays without an answer: that is said, without a way to try again', async ({ page }) => {
  const w = world(), sent = versioned(w), [held, go] = hold();
  Object.assign(w.overrides, { '/auth/logout': { status: 'ok', ended: true }, '/auth/login': { id: 1, username: 'Demo', role: 'admin', is_admin: true } });
  await open(page, w);
  await STEPS.move(page);
  w.gate = (n, route) => (n === 2 ? held.then(() => route.abort()).then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(2);
  await signOut(page);
  if (back) {
    await page.locator('#login-username').fill('Demo');
    await page.locator('#login-password').fill('x');
    await page.locator('#login-form button[type="submit"]').click();
    await expect(page.locator('#app-view')).toBeVisible();
    await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  }
  const said = await listen(page);
  go();
  await expect.poll(said).toContain('Umsetzen von Demo Hobby zurücknehmen: ' + LOST);
  expect((await said()).join()).not.toContain('Rückgängig');
});

test('two together: the hall is gone by the time it is taken back there, and the page says so', async ({ page }) => {
  const w = world(); versioned(w);
  const gone = deletable(w);
  await open(page, w);
  await STEPS.group(page);
  const said = await listen(page), before = (await said()).length;
  gone();
  await page.keyboard.press('Control+z');
  await saysGone(page);
  await pause(page, 400);
  expect((await said()).length).toBe(before);
});

test('two together: the hall left and opened again while it is being taken back shows what came of it', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await open(page, w);
  await STEPS.group(page);
  let go; const held = new Promise((r) => { go = r; });
  w.gate = (n) => (n === 2 ? held : null);
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons');
  await leaveTo(page, '#/hall/1');
  const at = page.locator('.pl-veh[data-spot="11"]'), moved = await at.getAttribute('transform');
  go();
  await expect(page.locator('#toast')).toHaveText('Verschieben zurückgenommen');
  await expect(at).not.toHaveAttribute('transform', moved);
  await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  expect(standing(w)).toEqual(start);
});

// Die Reihe ist eine für alle Ansichten dieser Halle, auch für eine verlassene.
test('taking back step by step: pressed on another page and in the hall opened again, the second waits for the first', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), at = page.locator('.pl-veh[data-spot="11"]');
  await open(page, w);
  const before = await at.getAttribute('transform');
  await STEPS.move(page); await STEPS.move(page);
  let go; const held = new Promise((r) => { go = r; });
  w.gate = (n) => (n === 3 ? held : null);
  await leaveTo(page, '#/persons');
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(3);
  await leaveTo(page, '#/hall/1');
  await page.keyboard.press('Control+z');
  await pause(page);
  expect(sent.length).toBe(3);
  go();
  await expect.poll(() => sent.length).toBe(4);
  await expect.poll(() => standing(w)).toEqual(start);
  await expect(at).toHaveAttribute('transform', before);
});

for (const [when, between] of [
  ['both on another page', async (page) => { await STEPS.move(page); await leaveTo(page, '#/persons'); }],
  ['one step from before the hall was left, one from after', async (page) => { await leaveTo(page, '#/persons'); await leaveTo(page, '#/hall/1'); await STEPS.move(page); }],
]) test('taking back step by step: two quick presses, ' + when, async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await open(page, w);
  await STEPS.move(page);
  await between(page);
  const said = await listen(page);
  // Weder der Plan, den eine verlassene Ansicht zuerst liest, noch die erste Antwort ist beim zweiten Druck schon da.
  let go; w.hold = new Promise((r) => { go = r; });
  w.gate = (n) => (n === 3 ? w.hold : null);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await pause(page);
  expect(sent.length).toBeLessThan(4);
  go();
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(4);
  expect((await said()).join()).not.toContain('lässt sich nicht');
});

// Ein Gefährt gehört keiner Halle: In der einen aus dem Plan genommen, wird es in der anderen eingestellt.
test('taking back step by step: two together taken off in one hall, all placed in another', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), button = page.locator('.hv-unarrange');
  const hall = async (id, name) => { await leaveTo(page, '#/hall/' + id); await expect(page.locator('.hv-name')).toHaveText(name); };
  await open(page, w);
  await STEPS.groupOff(page);
  await hall(2, 'Halle Süd');
  await STEPS.all(page);
  // Zuerst geht das Einstellen dort zurück, so lange wartet das Entfernen hier.
  await hall(1, 'Halle Nord');
  await expect(page.locator('.hv-empty')).toHaveText('In dieser Halle steht noch kein Gefährt.');
  await expect(button).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual({});
  await expect(button).toBeEnabled();
  await button.click();
  await expect(button).toHaveCount(0);
  expect(standing(w)).toEqual(start);
  expect(sent.at(-1).place.map((x) => x.undo_of_spot)).not.toContain(11);
});

// Wer „kurz weg“ ist und den Platz freigibt, kommt darauf zurück und verlässt ihn dann zum zweiten Mal. Was
// nach dem ersten Mal kam („Alle automatisch einstellen“), gehört nicht dazu.
for (const [how, between] of [['taken back', (page) => page.keyboard.press('Control+z')], ['the vehicle taken off by hand', STEPS.off]])
  for (const [what, step] of [['alone', STEPS.off], ['with another one', STEPS.groupOff]]) test('taken off a spot it had left before, ' + what + ': back it goes, all placed in between and ' + how, async ({ page }) => {
    const w = world(); versioned(w);
    const start = standing(w);
    w.other.free(1);
    await open(page, w);
    await STEPS.all(page);
    await between(page);
    await expect.poll(() => Object.keys(standing(w))).not.toContain('Demo Hobby');
    w.other.back(1, 11);
    await reloaded(page);
    await expect(page.locator('.pl-veh[data-spot="11"]')).toBeVisible();
    await expect(page.locator('.hv-row[data-spot="11"]')).toContainText('Demo Hobby');
    await step(page);
    expect(Object.keys(standing(w))).not.toContain('Demo Hobby');
    const said = await listen(page);
    await page.keyboard.press('Control+z');
    await expect.poll(() => standing(w)).toMatchObject(start);
    expect((await said()).join()).not.toMatch(/geändert|lässt sich/);
  });

// Auch dann nicht, wenn das Einstellen erst danach zurückgenommen wird. Der Fokus auf seinem Hinweis hält ihn da.
test('taken off a spot it had left before: back it goes, also when all placed in between is taken back first', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), undo = page.locator('#toast .toast-undo');
  const press = (sel, text = '') => page.locator(sel, { hasText: text }).first().evaluate((b) => b.click()); // ohne den Fokus mitzunehmen
  w.other.free(1);
  await open(page, w);
  await STEPS.all(page);
  await undo.focus();
  await press('.hv-row', 'Demo Hobby'); await press('.hv-act-remove');
  await expect.poll(() => Object.keys(standing(w))).not.toContain('Demo Hobby');
  w.other.back(1, 11);
  await reloaded(page);
  await expect(page.locator('.pl-veh[data-spot="11"]')).toBeVisible();
  await expect(page.locator('.hv-row[data-spot="11"]')).toContainText('Demo Hobby');
  await press('.hv-row[data-spot="11"]'); await press('.hv-act-remove');
  await expect.poll(() => Object.keys(standing(w))).not.toContain('Demo Hobby');
  await expect(page.locator('#toast')).toContainText('2 Gefährte eingestellt');
  const n = sent.length;
  await undo.press('Enter');
  await expect.poll(() => standing(w)).toEqual({ 'Demo Knaus': start['Demo Knaus'] });
  await expect(page.locator('#toast')).toContainText('Demo Hobby aus dem Plan genommen');
  await undo.click();
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.slice(n).map((x) => [x.path, x.undo_of_spot])).toEqual([['/halls/1/spots/geometry', undefined], ['/halls/1/placements', 11]]);
});

// Das Zurücknehmen ist ausgeführt, seine Antwort noch unterwegs, und in der neu geöffneten Halle geht es weiter.
test('two together, twice: the answer to taking the second back comes late, and the first still goes back', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), button = page.locator('.hv-unarrange');
  await open(page, w);
  await STEPS.group(page); await STEPS.group(page);
  let go; const held = new Promise((r) => { go = r; });
  w.late = (n) => (n === 3 ? held : null);
  await button.click();
  await expect.poll(() => sent.length).toBe(3);
  await leaveTo(page, '#/persons'); await leaveTo(page, '#/hall/1');
  await STEPS.move(page);
  go();
  await page.keyboard.press('Control+z'); // das Umsetzen
  await expect.poll(() => sent.length).toBe(5);
  await expect(button).toHaveText('Verschieben rückgängig');
  await button.click();
  await expect(button).toHaveCount(0);
  expect(standing(w)).toEqual(start);
});

test('taking back waits for a change still being saved, also when the hall was left meanwhile', async ({ page }) => {
  const w = world(), sent = versioned(w);
  await open(page, w);
  await STEPS.move(page);
  let go; const held = new Promise((r) => { go = r; });
  w.gate = (n) => (n === 2 ? held : null);
  await DO.move(page);
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons');
  const said = await listen(page);
  await page.keyboard.press('Control+z'); // das Umsetzen davor
  await pause(page);
  expect(sent.length).toBe(2);
  go();
  await expect.poll(said, { timeout: 15000 }).toContain('Umsetzen von Demo Hobby zurücknehmen: ' + STANDS('Umsetzen von Demo Hobby')); // nach dem Hinweis auf dieses Umsetzen
  expect(sent.length).toBe(2);
});

// Was beim Verlassen noch unterwegs war, zeigt danach auch der Plan, der inzwischen wieder offen ist.
const UNDERWAY = [
  ['one vehicle moved', DO.move, async (page) => { await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveAttribute('transform', 'translate(4.1 2.1) rotate(0)'); }],
  ['one vehicle taken off', DO.off, async (page) => { await expect(page.locator('.pl-veh')).toHaveCount(1); }],
  ['two moved together', DO.group, async (page) => { await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveAttribute('transform', 'translate(4 2.2) rotate(0)'); }],
  ['all placed', DO.all, async (page) => { await expect(page.locator('.pl-veh')).toHaveCount(3); }],
];
for (const [what, act, left] of UNDERWAY) test(what + ', the hall left and opened again before that is carried out: the plan there shows it', async ({ page }) => {
  const w = world(), [held, go] = hold(), sent = versioned(w);
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  w.gate = (n) => (n === 1 ? held : null);
  await act(page);
  await expect.poll(() => sent.length).toBe(1);
  await leaveTo(page, '#/persons'); await leaveTo(page, '#/hall/1');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveAttribute('transform', 'translate(4 2.1) rotate(0)');
  go();
  await left(page);
});
// Auch einer, der gerade erst öffnet: Gelesen ist er dann schon, nur steht er noch nicht da.
for (const [what, act, left] of UNDERWAY) test(what + ', the hall left, and that is carried out while it is opening again: the plan there shows it', async ({ page }) => {
  const w = world(), [held, go] = hold(), [lists, show] = hold(), halls = w.overrides['/garages/1/halls'], sent = versioned(w);
  let opening = 0;
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  w.gate = (n) => (n === 1 ? held : null);
  await act(page);
  await expect.poll(() => sent.length).toBe(1);
  await leaveTo(page, '#/persons');
  await page.route('**/api/garages/1/halls', async (route) => { opening++; await lists; return w.json(route, 200, halls); });
  await page.evaluate(() => { location.hash = '#/hall/1'; });
  await expect.poll(() => opening).toBe(1); // danach wird gefragt, wenn der Plan da ist
  const answered = page.waitForResponse((r) => r.request().method() !== 'GET');
  go(); await answered; await pause(page);
  await expect(page.locator('.hv')).toHaveCount(0);
  show();
  await left(page);
});
// Und der einer anderen Halle, wenn das Gefährt von dort kommt.
test('moved into another hall, which is left for the one it came from before that is carried out: the plan there shows it', async ({ page }) => {
  const w = world(), [held, go] = hold(), sent = versioned(w);
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-detail button', { hasText: 'In andere Halle' }).click();
  await page.locator('dialog[open]').first().getByRole('button', { name: 'Halle öffnen' }).click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby hierher umsetzen');
  w.gate = (n) => (n === 1 ? held : null);
  await page.locator('.hv-sugg-btn').first().click();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => sent.length).toBe(1);
  await leaveTo(page, '#/hall/1');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  go();
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveCount(0);
});

// Eine Anfrage, die hängen bleibt, hält zehn Sekunden auf. Danach geht es ohne ihre Antwort weiter.
const HANGS = new Promise(() => {});
test('taking back waits ten seconds for a change that hangs, then it goes on', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await page.clock.install();
  await open(page, w);
  await STEPS.group(page);
  w.gate = (n) => (n === 2 ? HANGS : null);
  await DO.move(page);
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons');
  await page.keyboard.press('Control+z');
  await pause(page);
  expect(sent.length).toBe(2);
  await page.clock.runFor(10000);
  await expect(page.locator('#toast')).toHaveText('Verschieben zurückgenommen');
  expect(standing(w)).toEqual(start);
  await leaveTo(page, '#/hall/1');
  await STEPS.group(page);
  await page.keyboard.press('Control+z'); // Was schon so lange hängt, hält nicht mehr auf.
  await expect.poll(() => sent.length).toBe(5);
});
for (const [what, older, newer, says] of [
  ['a vehicle moved twice', STEPS.move, STEPS.move, ['Umsetzen von Demo Hobby', 'Umsetzen von Demo Hobby']],
  ['two taken off together, then all placed', STEPS.groupOff, STEPS.all, ['Entfernen', 'Einstellen von Demo Hobby']],
]) test(what + ': taking the newer change back hangs, and ten seconds later the older one says that this is open', async ({ page }) => {
  const w = world(), sent = versioned(w);
  await page.clock.install();
  await open(page, w);
  await older(page); await newer(page);
  const said = await listen(page), hobby = (b) => (b.remove ? b.remove[0] : b).vehicle_id === 1;
  w.gate = (n, route, b) => (hobby(b) ? HANGS : null);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => hobby(sent.at(-1))).toBe(true);
  const n = sent.length;
  await page.clock.runFor(10000);
  await expect.poll(said).toContain(says[0] + ' zurücknehmen: ' + NOT_BACK + OPEN_LATER + ' („' + says[1] + '“)' + AGAIN);
  expect(sent.length).toBe(n);
});
test('placing all takes longer than ten seconds: a step pressed meanwhile waits for all of them', async ({ page }) => {
  const w = world(), sent = versioned(w), why = STANDS('Einstellen von Demo Hobby');
  await page.clock.install();
  await open(page, w);
  await STEPS.off(page);
  const said = await listen(page), goes = [];
  w.gate = () => new Promise((r) => { goes.push(r); });
  await DO.all(page);
  await expect.poll(() => sent.length).toBe(2);
  await page.keyboard.press('Control+z'); // das Entfernen davor
  for (const n of [2, 3]) {
    await expect.poll(() => sent.length).toBe(n);
    await page.clock.runFor(7000);
    expect(await said()).not.toContain(why);
    goes.shift()();
  }
  await expect.poll(said, { timeout: 15000 }).toContain(why);
  expect(sent.length).toBe(3);
});
test('taking all placed back one by one takes longer than ten seconds: the next step waits for all of them', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w);
  await page.clock.install();
  await open(page, w);
  await STEPS.groupOff(page); await STEPS.all(page);
  const goes = [], n = sent.length;
  w.gate = (k) => (k > n && k <= n + 3 ? new Promise((r) => { goes.push(r); }) : null); // drei eingestellt
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  for (let i = 1; i <= 3; i++) {
    await expect.poll(() => sent.length).toBe(n + i);
    await page.clock.runFor(7000);
    goes[i - 1]();
  }
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(n + 4);
});

// Nachgefragt wird nur nach Änderungen an denselben Gefährten: Die Frage sagt ab, was noch nicht angekommen ist.
// Nach dem Öffnen: Was open() für alle Anfragen einrichtet, käme sonst davor.
async function questions(page, w, answer = () => ({ done: false })) {
  const asked = [];
  await page.route('**/spots/batches/**', (route) => { asked.push(route.request().url()); return w.json(route, 200, { batch_epoch: ++w.epoch, batch_seq: 0, ...answer() }); });
  return asked;
}
// Auch auf den Plan danach wird nicht länger gewartet: Der Hinweis mit „Rückgängig“ kommt sonst nie.
const latePlan = (w) => {
  const plan = w.overrides['/halls/1/plan'], late = { asked: 0, next: null }; // next: was die nächste Frage nach dem Plan aufhält
  w.overrides['/halls/1/plan'] = async (route) => { late.asked++; const held = late.next; late.next = null; if (held && await held(route)) return undefined; return plan(route); };
  return late;
};
test('the plan hangs after a vehicle was moved: ten seconds later the way back is offered, the strip says so, and a late plan is shown', async ({ page }) => {
  const w = world(), late = latePlan(w), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), note = page.locator('.hv-offline'), at = page.locator('.pl-veh[data-spot="11"]'), [held, go] = hold();
  await page.clock.install();
  await open(page, w);
  const before = await at.getAttribute('transform'), asked = late.asked;
  late.next = () => held;
  await DO.move(page);
  await expect.poll(() => late.asked).toBe(asked + 1);
  await page.clock.runFor(9000);
  await expect(toast).toBeHidden(); await expect(note).toBeHidden();
  await page.clock.runFor(1000);
  await expect(toast).toHaveText('Demo Hobby umgesetzt' + AGAIN);
  await expect(note).toContainText('Noch keine Antwort vom Server. Der Plan zeigt den Stand von ');
  await expect(at).toHaveAttribute('transform', before);
  go();
  await expect(note).toBeHidden();
  await expect(at).not.toHaveAttribute('transform', before);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(2);
});
test('two vehicles moved, five seconds apart, and both plans hang: each way back is offered ten seconds after its own change', async ({ page }) => {
  const w = world(), late = (MORE(w), latePlan(w)), toast = page.locator('#toast');
  versioned(w);
  await page.clock.install();
  await open(page, w);
  const asked = late.asked;
  late.next = () => HANGS;
  await DO.move(page);
  await expect.poll(() => late.asked).toBe(asked + 1);
  await page.clock.runFor(5000);
  await pickTwo(page, 'Demo MG');
  late.next = () => HANGS;
  await DO.move(page);
  await expect.poll(() => late.asked).toBe(asked + 2);
  await expect(toast).toBeHidden();
  await page.clock.runFor(5000);
  await expect(toast).toHaveText('Demo Hobby umgesetzt' + AGAIN);
  await page.clock.runFor(5000);
  await expect(toast).toHaveText('Demo MG umgesetzt' + AGAIN);
});
for (const left of [false, true]) test('all are placed, and the second request hangs' + (left ? ', and the hall is left' : '') + ': after a while the run ends, and what was placed can be taken back', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'));
  await shortLimit(page);
  await open(page, w);
  w.gate = (n) => (n === 2 ? HANGS : null);
  await runAll(page, 2);
  await expect.poll(() => sent.length).toBe(2);
  if (left) await leaveTo(page, '#/persons');
  await expect(toast).toHaveText((left ? 'Alle einstellen: ' : '') + 'Keine Verbindung zum Server. Demo MG ist vielleicht trotzdem gespeichert, bitte im Plan prüfen. 1 von 2 Gefährten eingestellt' + (left ? '' : ' – Plan neu geladen'));
  await expect(toast).toHaveText('1 Gefährt eingestellt' + AGAIN, { timeout: 15000 });
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(3);
});
test('the plan hangs after all were placed, and the hall is left: ten seconds later the way back is offered', async ({ page }) => {
  const w = world(), late = latePlan(w), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'));
  await page.clock.install();
  await open(page, w);
  const asked = late.asked;
  late.next = () => HANGS;
  await runAll(page, 2);
  await expect.poll(() => late.asked).toBe(asked + 1);
  await leaveTo(page, '#/persons');
  await page.clock.runFor(9000);
  await expect(toast).toBeHidden();
  await page.clock.runFor(1000);
  await expect(toast).toHaveText('2 Gefährte eingestellt' + AGAIN);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(4);
});
test('"Erneut laden" without an answer for ten seconds: that is said once, and the strip says what comes of it later', async ({ page }) => {
  const w = world(), late = latePlan(w), note = page.locator('.hv-offline'), toast = page.locator('#toast'), [held, go] = hold(), FAILED = 'Der Plan konnte nicht neu geladen werden';
  await page.clock.install();
  await open(page, w);
  w.failPlan = true;
  await reloaded(page);
  await expect(note).toContainText('Keine Verbindung.');
  late.next = (route) => held.then(() => w.json(route, 500, { error: 'query failed' })).then(() => true);
  await note.getByRole('button', { name: 'Erneut laden' }).click();
  await pause(page);
  await page.clock.runFor(10000);
  await expect(note).toContainText('Noch keine Antwort vom Server.');
  await expect(toast).toHaveText(FAILED);
  await page.clock.runFor(20000);
  await expect(toast).toBeHidden();
  go();
  await expect(note).toContainText('Der Server meldet einen Fehler.');
  await pause(page, 400);
  expect(await toast.isVisible()).toBe(false); // toBeHidden() wartete, bis er wieder weg ist
});
for (const [what, act, says] of [['a vehicle moved', DO.move, 'Demo Hobby umgesetzt'], ['two moved together', DO.group, '2 Gefährte verschoben'], ['two taken off together', DO.groupOff, '2 Gefährte aus dem Plan genommen']])
  test(what + ', and the hall left before the answer: the way back is offered at once, no plan is read for that', async ({ page }) => {
    const w = world(), late = latePlan(w), sent = versioned(w), start = standing(w), [held, go] = hold();
    await open(page, w);
    w.gate = (n) => (n === 1 ? held : null);
    await act(page);
    await expect.poll(() => sent.length).toBe(1);
    await leaveTo(page, '#/persons');
    const asked = late.asked;
    go();
    await expect(page.locator('#toast')).toHaveText(says + AGAIN);
    expect(late.asked).toBe(asked);
    await page.keyboard.press('Control+z');
    await expect(page.locator('#toast')).toContainText(' zurückgenommen');
    expect(standing(w)).toEqual(start);
  });
test('the strip above the plan names the time at which it was read last, not the one at which that failed', async ({ page }) => {
  const w = world(), note = page.locator('.hv-offline'), at = (t) => page.clock.setFixedTime(new Date('2026-12-10T' + t + ':00Z'));
  const says = async (t) => 'Der Plan zeigt den Stand von ' + await page.evaluate((iso) => new Date(iso).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }), '2026-12-10T' + t + ':00Z') + ' Uhr.';
  await open(page, w); // um 12:00
  w.failPlan = true; await at('12:07');
  await reloaded(page);
  await expect(note).toContainText(await says('12:00'));
  w.failPlan = false; await at('12:11');
  await reloaded(page);
  await expect(note).toBeHidden();
  w.failPlan = true; await at('12:15');
  await reloaded(page);
  await expect(note).toContainText(await says('12:11'));
});

// Auch auf das, was vor dem Zurücknehmen zu fragen ist, wird nicht ewig gewartet. Hier statt zehn Sekunden eine halbe.
const shortLimit = (page) => page.addInitScript(() => { const limit = AbortSignal.timeout.bind(AbortSignal); AbortSignal.timeout = (ms) => limit(ms / 20); });
for (const [what, fallback] of [['the question what became of it hangs', false], ['the plan, which tells an older version from a proxy, hangs', true], ['the sign-in page of a Wi-Fi answers the question what became of it', 'page'], ['the question what became of it gets an empty answer', 'empty']])
  test('two moved together without an answer, and ' + what + ': a step before says that nothing was changed, and the change is not forgotten', async ({ page }) => {
    const w = world(), sent = versioned(w), start = standing(w), plan = w.overrides['/halls/1/plan'], button = page.locator('.hv-unarrange');
    let hangs = true, asked = 0, next = false;
    w.overrides['/halls/1/plan'] = (route) => { if (!next) return plan(route); next = false; return HANGS; };
    await shortLimit(page);
    await open(page, w);
    await page.route('**/spots/batches/**', (route) => {
      asked++;
      if (!hangs) return w.json(route, 200, { done: true, versions: Object.fromEntries(w.spots.map((s) => [s.id, s.updated_at])), batch_epoch: ++w.epoch, batch_seq: 0 });
      if (fallback === 'page') return route.fulfill({ status: 200, contentType: 'text/html', body: '<h1>Willkommen</h1>' });
      if (fallback === 'empty') return route.fulfill({ status: 204 });
      next = fallback;
      return fallback ? route.fulfill({ status: 404, contentType: 'text/html', body: '<h1>Not Found</h1>' }) : HANGS;
    });
    await STEPS.move(page);
    w.late = (n, route) => (n === 2 ? route.abort().then(() => true) : null); // ausgeführt, nur weiß es hier niemand
    await DO.group(page);
    await expect.poll(() => asked).toBeGreaterThan(0);
    await pause(page);
    const said = await listen(page), before = asked;
    await page.keyboard.press('Control+z'); // das Umsetzen davor
    for (const text of ['Umsetzen von Demo Hobby zurücknehmen: ' + UNASKED + AGAIN, 'Keine Antwort vom Server. Ob die Änderung gespeichert ist, zeigt der Plan – Plan neu geladen'])
      await expect.poll(said, { timeout: 15000 }).toContain(text);
    expect(asked).toBeGreaterThan(before);
    expect(sent.length).toBe(2);
    hangs = false;
    await reloaded(page);
    await button.click();
    await expect.poll(() => standing(w)).toEqual({ ...start, 'Demo Hobby': [1.1, 1] });
  });
// Gedrückt wurde in einer Sitzung, die es nicht mehr gibt, auch wenn es wieder dasselbe Konto ist.
for (const [what, says] of [['move', 'Umsetzen von Demo Hobby zurücknehmen: ' + NOT_DONE], ['off', 'Entfernen von Demo Hobby zurücknehmen: ' + NOT_DONE],
  ['group', 'Verschieben zurücknehmen: ' + NOT_DONE + '. Es wurde nichts geändert'], ['all', 'Einstellen von 2 Gefährten zurücknehmen: ' + NOT_DONE + '. 2 Gefährte konnten nicht zurückgenommen werden']])
  test('taking back waits for the plan while the same account signs in anew in another tab (' + what + '): it is not sent, but offered again, and then it goes back', async ({ page }) => {
    const w = world(), late = latePlan(w), sent = versioned(w), start = standing(w), signIn = accounts(page, w), toast = page.locator('#toast'), [held, go] = hold();
    w.unplaced.push(extra(4, 'Demo MG'));
    await open(page, w);
    await STEPS[what](page);
    await leaveTo(page, '#/persons');
    const asked = late.asked, n = sent.length;
    late.next = () => held;
    await page.keyboard.press('Control+z');
    await expect.poll(() => late.asked).toBe(asked + 1);
    await signIn(1, 'Demo');
    go();
    await expect(toast).toHaveText(says + AGAIN);
    expect(sent.length).toBe(n);
    await page.keyboard.press('Control+z');
    await expect.poll(() => standing(w)).toEqual(start);
    expect(sent.length).toBe(2 * n);
  });
// Auch die Frage davor gehört dazu: Sie sagt beim Server ab, was in der neuen Sitzung gerade unterwegs ist.
test('taking back waits for the plan while the same account signs in anew in another tab, and a change of several is open: the server is asked about that only by the next press', async ({ page }) => {
  const w = world(), late = latePlan(w), sent = versioned(w), start = standing(w), signIn = accounts(page, w), toast = page.locator('#toast'), [held, go] = hold();
  let asked = 0, away = true;
  await open(page, w);
  await page.route('**/spots/batches/**', (route) => { asked++; return away ? route.abort() : w.json(route, 200, { done: false, batch_epoch: ++w.epoch, batch_seq: 0 }); });
  await STEPS.move(page);
  w.gate = (n, route) => (n === 2 ? route.abort().then(() => true) : null);
  await DO.group(page);
  await expect.poll(() => asked).toBeGreaterThan(0);
  await leaveTo(page, '#/persons');
  await pause(page);
  const reads = late.asked, before = asked;
  await expect(toast).toHaveText('Demo Hobby umgesetzt' + AGAIN);
  late.next = () => held; away = false;
  await page.keyboard.press('Control+z');
  await expect.poll(() => late.asked).toBe(reads + 1);
  await signIn(1, 'Demo');
  go();
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + NOT_DONE + UNCHANGED + AGAIN);
  expect([asked, sent.length]).toEqual([before, 2]);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect([asked, sent.length]).toEqual([before + 1, 3]);
});
test('taking back waits for the plan while somebody signs out and in again here, the same account: it is not sent, and only that is said', async ({ page }) => {
  const w = world(), late = latePlan(w), sent = versioned(w), signIn = accounts(page, w), [held, go] = hold();
  w.overrides['/auth/logout'] = { status: 'ok', ended: true };
  w.overrides['/auth/login'] = async (route) => { await signIn(1, 'Demo'); return w.json(route, 200, { id: 1, username: 'Demo', role: 'admin', is_admin: true }); };
  await open(page, w);
  await STEPS.move(page);
  const moved = standing(w);
  await leaveTo(page, '#/persons');
  const asked = late.asked;
  late.next = () => held;
  await page.keyboard.press('Control+z');
  await expect.poll(() => late.asked).toBe(asked + 1);
  await signOut(page);
  await page.locator('#login-username').fill('Demo'); await page.locator('#login-password').fill('synthetic');
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page.locator('#login-view')).toBeHidden();
  const said = await listen(page);
  go();
  await expect.poll(said).toContain('Umsetzen von Demo Hobby zurücknehmen: ' + NOT_DONE); // ohne „Rückgängig“: Die Hinweise gingen mit der Sitzung
  await pause(page);
  expect(standing(w)).toEqual(moved);
  expect(sent.length).toBe(1);
});
test('taking back from another page while the plan hangs: that nothing was changed is said there', async ({ page }) => {
  const w = world(), late = latePlan(w), sent = versioned(w), toast = page.locator('#toast');
  await page.clock.install();
  await open(page, w);
  await STEPS.move(page);
  await leaveTo(page, '#/persons');
  const asked = late.asked;
  late.next = () => HANGS;
  await page.keyboard.press('Control+z');
  await expect.poll(() => late.asked).toBe(asked + 1);
  await page.clock.runFor(9000);
  await expect(toast).toBeHidden();
  await page.clock.runFor(1000);
  await expect(toast).toHaveText('Umsetzen von Demo Hobby zurücknehmen: ' + UNASKED + AGAIN);
  expect(sent.length).toBe(1);
});
const hold = () => { let go; const held = new Promise((r) => { go = r; }); return [held, go]; };
const CANCELLED = (w, route) => w.json(route, 409, { error: 'the plan is no longer current, load it again', code: 'cancelled' }).then(() => true);
for (const [what, older] of [['a step on another vehicle', 'move'], ['all placed before', 'all']]) test('two moved together, which hangs: ' + what + ' is taken back without calling that off', async ({ page }) => {
  const w = world(), [held, go] = hold(), arrange = page.locator('.hv-arrange');
  MORE(w); w.unplaced.push(extra(4, 'Demo Golf')); const sent = versioned(w), start = standing(w);
  await page.clock.install();
  await open(page, w);
  const asked = await questions(page, w);
  await STEPS[older](page);
  const n = sent.length + 1;
  w.gate = (k) => (k === n ? held : null);
  await page.getByRole('tab', { name: /^Im Plan/ }).click();
  await pickTwo(page, 'Demo MG', 'Demo Mini');
  await DO.group(page);
  await expect.poll(() => sent.length).toBe(n);
  await page.keyboard.press('Control+z');
  await pause(page);
  expect(sent.length).toBe(n);
  await page.clock.runFor(10000);
  await expect.poll(() => standing(w)).toEqual(start);
  await pause(page);
  await expect(arrange).toBeDisabled(); // die beiden sind noch unterwegs
  go();
  await expect(page.locator('#toast')).toContainText('2 Gefährte verschoben', { timeout: 15000 });
  await expect(arrange).toBeEnabled();
  expect(standing(w)).toEqual({ ...start, 'Demo MG': [10, 1.1], 'Demo Mini': [9.5, 8.5] });
  expect(asked).toEqual([]);
});
test('two moved together, which hangs: an older step on one of them calls that off after ten seconds, and it says so', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), [held, go] = hold();
  await page.clock.install();
  await open(page, w);
  const asked = await questions(page, w);
  await STEPS.move(page);
  w.gate = (n, route) => (n === 2 ? held.then(() => CANCELLED(w, route)) : null);
  await DO.group(page);
  await expect.poll(() => sent.length).toBe(2);
  await page.keyboard.press('Control+z');
  await page.clock.runFor(10000);
  await expect.poll(() => standing(w)).toEqual(start);
  expect(asked.length).toBe(1);
  const said = await listen(page);
  go();
  await expect.poll(said).toContain('Der Server hat die Änderung nicht mehr angenommen. Es wurde nichts geändert – Plan neu geladen');
  expect(standing(w)).toEqual(start);
});

// Kommt ein Schritt der Seite selbst dem Zurücknehmen zuvor, geht es danach noch: Der spätere muss nur zuerst zurück.
for (const [what, further] of [['by the two together', 'group'], ['by one of them alone', 'move']])
  for (const late of [false, true]) test('two together, twice: taking the second back is overtaken ' + what + (late ? ', whose answer is late' : '') + ', and all of it still goes back', async ({ page }) => {
    const w = world(), sent = versioned(w), start = standing(w), button = page.locator('.hv-unarrange'), [held, go] = hold(), [answer, tell] = hold();
    await open(page, w);
    await STEPS.group(page); await STEPS.group(page);
    w.gate = (n) => (n === 3 ? held : null);
    w.late = (n) => (n === 4 && late ? answer : null);
    await button.click();
    await expect.poll(() => sent.length).toBe(3);
    await leaveTo(page, '#/persons'); await leaveTo(page, '#/hall/1');
    const refused = async () => { const answered = page.waitForResponse((r) => r.status() === 409); go(); await answered; await pause(page); };
    if (late) { await DO[further](page); await expect.poll(() => sent.length).toBe(4); await refused(); await step(page, async () => tell()); }
    else { await STEPS[further](page); await refused(); }
    if (further === 'move') await page.keyboard.press('Control+z'); else { await expect(button).toBeEnabled(); await button.click(); }
    for (const n of [5, 6]) { await expect.poll(() => sent.length).toBe(n); await expect(button).toBeEnabled(); await button.click(); }
    await expect.poll(() => standing(w)).toEqual(start);
    await expect(button).toHaveCount(0);
  });

test('two together, twice: taking the second back is overtaken by a change whose answer is lost, and once that is known all of it goes back', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), button = page.locator('.hv-unarrange'), [held, go] = hold();
  let versions, reachable = false;
  await open(page, w);
  await page.route('**/spots/batches/**', (route) => (reachable ? w.json(route, 200, { done: true, versions, placed: [], batch_epoch: 1, batch_seq: 0 }) : route.abort()));
  await STEPS.group(page); await STEPS.group(page);
  w.gate = (n) => (n === 3 ? held : null);
  w.late = (n, route) => { if (n !== 4) return null; versions = Object.fromEntries(w.spots.map((s) => [s.id, s.updated_at])); return route.abort().then(() => true); };
  await button.click();
  await expect.poll(() => sent.length).toBe(3);
  await leaveTo(page, '#/persons'); await leaveTo(page, '#/hall/1');
  await DO.group(page);
  await expect(page.locator('.hv-arrange')).toBeEnabled();
  expect(sent.length).toBe(4);
  const answered = page.waitForResponse((r) => r.status() === 409);
  go(); await answered; await pause(page);
  await expect(button).toHaveCount(0);
  reachable = true;
  await reloaded(page);
  for (const n of [5, 6, 7]) { await expect(button).toBeEnabled(); await button.click(); await expect.poll(() => sent.length).toBe(n); }
  await expect.poll(() => standing(w)).toEqual(start);
  await expect(button).toHaveCount(0);
});

// Was der Proxy an Stelle des Servers sagt, ist keine Antwort. Auch das sagt jeder Druck auf den Knopf.
test('two together: while only a gateway answers, every press says that it is open whether the first one took them back', async ({ page }) => {
  const w = world(), button = page.locator('.hv-unarrange'), toast = page.locator('#toast'); versioned(w);
  await page.clock.install();
  await open(page, w);
  await STEPS.group(page);
  await page.route(/\/api\//, (route) => route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: '404 page not found' }));
  for (const says of ['. Ob die Änderung gespeichert ist, zeigt der Plan', STILL_OPEN, STILL_OPEN]) {
    await page.clock.runFor(20000);
    await expect(toast).toBeHidden();
    await button.click();
    await expect(toast).toContainText('Keine Antwort vom Server' + says);
    await expect(button).toBeEnabled();
  }
});

// Was in einer anderen Halle noch unterwegs ist, hält hier nichts auf, auch kein Zurücknehmen dort, das wartet.
for (const [what, waits] of [['a change', false], ['a change, and a step that waits for it to be taken back,', true]]) test('two halls: ' + what + ' under way in the other one holds nothing up', async ({ page }) => {
  const w = world(), row = page.locator('.hv-row', { hasText: 'Demo Süd' });
  w.spots.push(spot(15, 7, 'Demo Süd', 1, 1, { hall_id: 2 }));
  const sent = versioned(w), start = standing(w);
  await open(page, w);
  if (waits) await STEPS.move(page);
  const n = sent.length + 1;
  w.gate = (k) => (k === n ? HANGS : null);
  await DO.group(page);
  await expect.poll(() => sent.length).toBe(n);
  if (waits) { await page.keyboard.press('Control+z'); await pause(page); expect(sent.length).toBe(n); }
  await leaveTo(page, '#/hall/2');
  await row.click();
  await step(page, () => page.locator('.hv-act-remove').click());
  expect(standing(w)['Demo Süd']).toBe(undefined);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)['Demo Süd']).toEqual(start['Demo Süd']);
});
// Nur wenn es um dasselbe Gefährt geht. Käme es hierher zurück, bräche dort das Einstellen aller übrigen ab.
test('two halls: taken off in one while all are being placed in the other, taking it back waits for that and names the later step', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), [held, go] = hold();
  await open(page, w);
  await STEPS.off(page);
  await leaveTo(page, '#/hall/2');
  w.gate = (n) => (n === 2 ? held : null);
  await DO.all(page);
  await expect.poll(() => sent.length).toBe(2);
  const said = await listen(page);
  await page.keyboard.press('Control+z'); // das Entfernen in der ersten
  await pause(page);
  expect(sent.length).toBe(2);
  go();
  await expect(toast).toHaveText('2 Gefährte eingestellt' + AGAIN);
  await pause(page);
  expect(sent.length).toBe(3);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual({ 'Demo Knaus': start['Demo Knaus'] });
  await expect.poll(said, { timeout: 15000 }).toContain('Entfernen von Demo Hobby zurücknehmen: ' + STANDS('Einstellen von Demo Hobby'));
  expect(sent.length).toBe(5);
});
test('two halls: taken off together in one, and taking that back is overtaken by placing them in the other, whose answer is late: all of it still goes back', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), [held, go] = hold(), [answer, tell] = hold();
  w.unplaced = [];
  await open(page, w);
  await STEPS.groupOff(page);
  w.gate = (n) => (n === 2 ? held : null);
  w.late = (n) => (n === 3 ? answer : null);
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/hall/2');
  await DO.all(page);
  await expect.poll(() => sent.length).toBe(3); // eines der beiden steht dort
  const refused = page.waitForResponse((r) => r.status() === 409);
  go(); await refused; await pause(page);
  tell();
  await expect(toast).toHaveText('2 Gefährte eingestellt' + AGAIN);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual({});
  await leaveTo(page, '#/hall/1');
  await page.locator('.hv-unarrange').click();
  await expect.poll(() => standing(w)).toEqual(start);
});
// Es muss dort auch weg sein, bevor es hierher zurückkann.
test('two halls: taken off in one and placed in the other, both taken back at once', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), [held, go] = hold();
  await open(page, w);
  await STEPS.off(page);
  await leaveTo(page, '#/hall/2');
  await STEPS.all(page);
  expect(w.spots.find((s) => s.vehicle_id === 1).hall_id).toBe(2);
  const n = sent.length + 1;
  w.gate = (k) => (k === n ? held : null);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(n);
  await pause(page);
  expect(sent.length).toBe(n);
  go();
  await expect.poll(() => standing(w)).toEqual(start);
  expect(w.spots.find((s) => s.vehicle_id === 1).hall_id).toBe(1);
});

// Zweimal gedrückt, weil die erste Anfrage hängt: Was daraus wurde, sagt nur der zweite Druck.
for (const carried of [false, true]) test('two together: taking back hangs' + (carried ? ', though it was carried out' : '') + ', pressed again after the hall was left: it is said once', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), [held, go] = hold();
  const versions = () => Object.fromEntries(w.spots.map((s) => [s.id, s.updated_at]));
  await page.clock.install();
  await open(page, w);
  const asked = await questions(page, w, () => (carried ? { done: true, versions: versions(), placed: [] } : { done: false }));
  await STEPS.group(page);
  if (carried) w.late = (n) => (n === 2 ? held : null); else w.gate = (n, route) => (n === 2 ? held.then(() => CANCELLED(w, route)) : null);
  await page.locator('.hv-unarrange').click();
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons');
  await page.keyboard.press('Control+z'); // der Hinweis steht noch da
  await page.clock.runFor(10000);
  await expect(toast).toHaveText('Verschieben zurückgenommen');
  expect(asked.length).toBe(1);
  expect(sent.length).toBe(carried ? 2 : 3);
  expect(standing(w)).toEqual(start);
  await page.clock.runFor(20000);
  await expect(toast).toBeHidden();
  const said = await listen(page);
  go();
  await pause(page, 400);
  expect(await said()).toEqual([]);
});

test('taking back step by step: signed out while the second waits, it is not sent, and that is said', async ({ page }) => {
  const w = world(), sent = versioned(w);
  w.overrides['/auth/logout'] = { status: 'ok', ended: true };
  await open(page, w);
  await STEPS.move(page); await STEPS.move(page);
  let go; const held = new Promise((r) => { go = r; });
  w.gate = (n) => (n === 3 ? held : null);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(3);
  await signOut(page);
  const said = await listen(page);
  go();
  await expect.poll(said).toContain('Umsetzen von Demo Hobby zurücknehmen: Hier ist niemand mehr angemeldet. Es wurde nichts geändert.');
  expect(sent.length).toBe(3);
  await expect(page.locator('#login-view')).toBeVisible();
});

for (const [what, name] of [['move', 'Umsetzen von Demo Hobby'], ['off', 'Entfernen von Demo Hobby']]) test('one vehicle: from another page the notice says what came of taking it back: ' + name, async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  await open(page, w);
  await STEPS[what](page);
  await leaveTo(page, '#/persons');
  await toast.getByRole('button', { name: 'Rückgängig' }).click();
  await expect(toast).toHaveText(name + ' zurückgenommen');
  expect(standing(w)).toEqual(start);
  await leaveTo(page, '#/hall/1');
  await STEPS[what](page);
  await leaveTo(page, '#/persons');
  w.gate = (n, route) => (n === 4 ? w.json(route, 409, { error: 'overlaps', code: 'occupied' }).then(() => true) : null);
  await toast.getByRole('button', { name: 'Rückgängig' }).click();
  await expect(toast).toHaveText(name + ' zurücknehmen: Dort steht inzwischen ein anderes Gefährt');
  expect(sent.length).toBe(4);
});

test('one vehicle: with the hall opened again, its plan shows that the step was taken back', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), at = page.locator('.pl-veh[data-spot="11"]');
  await open(page, w);
  const before = await at.getAttribute('transform');
  await STEPS.move(page);
  await leaveTo(page, '#/persons');
  await leaveTo(page, '#/hall/1');
  await expect(at).not.toHaveAttribute('transform', before);
  const said = await listen(page);
  await page.keyboard.press('Control+z');
  await expect(at).toHaveAttribute('transform', before);
  expect(standing(w)).toEqual(start);
  expect(sent.length).toBe(2);
  await pause(page, 400);
  expect((await said()).length, 'der Plan zeigt es, eine Meldung braucht es nicht').toBe(1);
});

test('place all, then one of them moved: both are taken back step by step', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  const sent = versioned(w), start = standing(w);
  await open(page, w);
  await step(page, () => runAll(page, 2));
  await page.locator('.hv-row', { hasText: 'Demo MG' }).click();
  await step(page, async () => { await page.locator('.hv-act-move').click(); await page.locator('.hv-sugg-btn').first().click(); await page.locator('.hv-mode-ok').click(); });
  expect(sent.length).toBe(3);
  const said = await listen(page);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(6);
  await expect.poll(() => standing(w)).toEqual(start);
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  expect((await said()).join()).not.toContain('konnte');
});

// Im Plan ist dann nichts zu sehen, also sagt es ein Hinweis, und nur der.
for (const [what, gone, away, says] of [
  ['both of them', [3, 4], false, ['Die Gefährte stehen schon nicht mehr im Plan']],
  ['the only one, pressed on another page', [3], true, ['Einstellen von 1 Gefährt zurücknehmen: Das Gefährt steht schon nicht mehr im Plan']],
  ['one of two', [3], false, []],
]) test('place all, taken off by somebody else since, ' + what + ': taking it back ' + (says.length ? 'says that nothing was left to do' : 'takes the other one off, without a word'), async ({ page }) => {
  const w = world(), only = away; // das andere passt dann in keine Halle
  w.unplaced.push({ ...extra(4, 'Demo MG'), ...(only ? { length_m: 90 } : {}) });
  const sent = versioned(w), start = standing(w);
  await page.clock.install();
  await open(page, w);
  await STEPS.all(page);
  gone.forEach(w.other.off);
  if (away) await leaveTo(page, '#/persons');
  const said = await listen(page), before = (await said()).length, n = sent.length;
  await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(n + (only ? 1 : 2));
  await expect.poll(async () => (await said()).slice(before)).toEqual(says);
  await pause(page);
  await page.clock.runFor(20000); // ein zweiter Hinweis käme erst nach dem ersten
  expect((await said()).slice(before)).toEqual(says);
  expect(standing(w)).toEqual(start);
  if (away) await leaveTo(page, '#/hall/1');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
});

test('Maße before placing: what is confirmed while the plan still reloads has the new size', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/3/dimensions'] = (route) => { w.hold = new Promise((r) => { w.release = r; }); Object.assign(w.unplaced[0], { length_m: 7.5 }); return w.json(route, 200, { status: 'ok' }); };
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-size').click();
  await page.fill('#f_length_m', '7.5');
  await page.locator('#modal-submit').click();
  await expect.poll(() => w.held).toBe(1);
  await expect(page.locator('.hv-d-title p')).toHaveText('7,5 × 1,7 m');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.map((x) => [x[0], x[1].geometry.w, x[1].geometry.h])).toEqual([['place', 7.5, 1.7]]);
  w.release(); w.hold = null;
});

test('Maße before placing: a size left empty gives the default of the category', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/3/dimensions'] = (route) => { Object.assign(w.unplaced[0], { length_m: 5.5, width_m: 2 }); return w.json(route, 200, { status: 'ok' }); };
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-size').click();
  await page.fill('#f_length_m', ''); await page.fill('#f_width_m', '');
  await page.locator('#modal-submit').click();
  await expect(page.locator('.hv-d-title p')).toHaveText('5,5 × 2,0 m');
});

test('Maße before placing: placed by somebody else meanwhile, nothing is saved and its spot is shown', async ({ page }) => {
  const w = world(), sent = [];
  w.overrides['/vehicles/3/dimensions'] = (route) => {
    const b = route.request().postDataJSON(); sent.push(b);
    if (sent.length > 1) return w.json(route, 200, { status: 'ok' });
    w.unplaced = []; w.spots.push(spot(13, 3, 'Demo Käfer', 9.5, 8.4, { length_m: 4.2, width_m: 1.7, geometry: { x: 9.5, y: 8.4, w: 4.2, h: 1.7, rot: 0, status: 'busy' } }));
    return w.json(route, 409, { error: 'this vehicle already stands on a spot', code: 'already_placed' });
  };
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-size').click();
  await page.fill('#f_height_m', '1.6');
  await page.locator('#modal-submit').click();
  await expect(page.locator('#modal-form-error')).toHaveText('Dieses Gefährt steht inzwischen schon im Plan – Plan neu geladen. Bitte schließen und die Maße an seinem Platz ändern.');
  await page.keyboard.press('Escape');
  await page.locator('#confirm-ok').click();
  // Nichts mehr zum Einstellen: gewählt ist es dort, wo es steht, und dort geht es weiter.
  await expect(page.locator('.hv-mode-ok')).toHaveCount(0);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Käfer');
  await page.locator('.hv-acts button', { hasText: 'Maße' }).click();
  await page.fill('#f_height_m', '1.6');
  await page.locator('#modal-submit').click();
  await expect(page.locator('#modal')).toBeHidden();
  expect(sent.map((b) => [b.expect_unplaced, b.expect_spot_version, b.height_m])).toEqual([[true, undefined, 1.6], [undefined, V0, 1.6]]);
});

// Der Plan wird im Hintergrund neu geladen, während ein Gefährt eingestellt wird.
const reloaded = (page) => page.evaluate(() => { window.dispatchEvent(new Event('online')); });
test('placing: the suggestions follow the plan loaded again, the position chosen stays', async ({ page }) => {
  const w = world(), a2 = page.locator('.hv-sugg-btn', { hasText: 'Platz A2' });
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await expect(a2).toHaveCount(1);
  const ghost = () => page.locator('.pl-ghost').getAttribute('transform'), at = await ghost();
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
  w.spots.push(spot(13, 9, 'Demo Neu', 9.5, 8.4));
  await reloaded(page);
  await expect(a2).toHaveCount(0);
  await expect(page.locator('.pl-sugg')).toHaveCount(await page.locator('.hv-sugg-btn').count());
  expect(await ghost()).toBe(at);
  await expect(page.locator('.hv-mode-ok')).toBeDisabled(); // dort steht jetzt das andere
  await page.locator('.hv-sugg-btn').first().click();
  await expect(page.locator('.hv-mode-ok')).toBeEnabled();
});

// Zwischen Drücken und Loslassen kommt der Plan neu, und mit ihm die Liste der Vorschläge.
// „Platz … belegen“: Was sich ändert, während das Formular offen ist, zählt beim „Weiter“.
async function fillA2(page, w) {
  w.unplaced.push(extra(4, 'Demo MG'));
  const requests = await open(page, w), form = page.locator('dialog[open]');
  await page.locator('.hv-tab', { hasText: 'Plätze' }).click();
  await page.locator('.hv-row-place', { hasText: 'A2' }).click();
  await page.getByRole('button', { name: 'Gefährt hier einstellen' }).click();
  await expect(form).toContainText('Platz A2 belegen');
  await form.getByLabel(/^Gefährt/).selectOption({ label: 'Demo Käfer · Demo Person 3' });
  return { requests, form, next: () => form.getByRole('button', { name: 'Weiter' }).click(),
    again: async () => { const plan = page.waitForResponse((r) => r.url().endsWith('/halls/1/plan')); await reloaded(page); await (await plan).finished(); } };
}
for (const here of [true, false]) test('filling a place: the vehicle ' + (here ? 'was placed' : 'was collected') + ' meanwhile, the form says so and takes another one', async ({ page }) => {
  const w = world(), { requests, form, next, again } = await fillA2(page, w);
  w.unplaced = w.unplaced.filter((v) => v.id !== 3);
  if (here) w.spots.push(spot(30, 3, 'Demo Käfer', 13, 1, { length_m: 4.2, width_m: 1.7 }));
  await again();
  await expect(page.locator('.pl-veh')).toHaveCount(here ? 3 : 2);
  await next();
  await expect(form).toContainText('Demo Käfer ' + (here ? 'steht inzwischen schon im Plan' : 'kann nicht mehr eingestellt werden'));
  await form.getByLabel(/^Gefährt/).selectOption({ label: 'Demo MG · Demo Person 4' });
  await next();
  await expect(form).toHaveCount(0);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo MG einstellen');
  await expect(page.locator('.hv-mode-why')).toHaveText('Platz A2');
  expect(writesOf(requests)).toEqual([]);
});
for (const [what, change, says] of [
  ['was filled', (w) => { w.spots.push(spot(30, 9, 'Demo Fremd', 9.5, 8.4)); }, 'Platz A2 ist inzwischen belegt'],
  ['is gone', (w) => { w.hall.geometry.excl.pop(); w.hall.rev = 4; }, 'Platz A2 gibt es nicht mehr'],
  ['was moved', (w) => { w.hall.geometry.excl[3].x = 12.5; w.hall.rev = 4; }, null],
]) test('filling a place: the place ' + what + ' meanwhile, ' + (says ? 'and the form says so' : 'and the vehicle goes to where it is now'), async ({ page }) => {
  const w = world(), { requests, form, next, again } = await fillA2(page, w);
  change(w);
  await again();
  await page.evaluate(() => new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); }));
  await next();
  if (says) { await expect(form).toContainText(says); await expect(page.locator('.pl-ghost')).toHaveCount(0); }
  else {
    await expect(page.locator('.hv-mode-why')).toHaveText('Platz A2');
    await expect(page.locator('.pl-ghost')).toHaveAttribute('transform', 'translate(16 9.5) rotate(0)');
  }
  expect(writesOf(requests)).toEqual([]);
});

for (const [i, stays] of [[1, true], [0, false]]) {
  test('placing: pressed while the plan is loaded again, ' + (stays ? 'the suggestion under the finger is taken' : 'a suggestion taken by then does not pass the press on to another'), async ({ page }) => {
    const w = world();
    await open(page, w);
    await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
    await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
    // Weg vom ersten Vorschlag: dort läge sonst das Gefährt selbst unter dem Finger.
    await page.locator('.hv-sugg-btn').nth(2).click();
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const pressed = page.locator('.pl-sugg').nth(i), want = await pressed.getAttribute('transform'), box = await pressed.locator('rect').boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    w.spots.push(spot(13, 9, 'Demo Neu', 9.5, 8.4)); // auf Platz A2, dem ersten Vorschlag
    await reloaded(page);
    await expect(page.locator('.hv-sugg-btn', { hasText: 'Platz A2' })).toHaveCount(0);
    await page.mouse.up();
    if (stays) await expect(page.locator('.pl-ghost')).toHaveAttribute('transform', want);
    else {
      const at = await page.locator('.pl-ghost').first().boundingBox();
      expect(Math.hypot(at.x + at.width / 2 - box.x - box.width / 2, at.y + at.height / 2 - box.y - box.height / 2)).toBeLessThan(box.height);
      await expect(page.locator('.hv-mode-ok')).toBeDisabled();
    }
  });
}

// Ab gone() gibt es die Halle nicht mehr: So antwortet der Server auf den Plan und auf jedes Schreiben.
function deletable(w) {
  let gone = false;
  for (const path of ['/halls/1/plan', '/halls/1/spots/geometry', '/halls/1/placements']) {
    const before = w.overrides[path];
    w.overrides[path] = (route) => (gone ? w.json(route, 404, { error: 'hall not found' }) : before(route));
  }
  return () => { gone = true; };
}
async function saysGone(page) {
  await expect(page.locator('.route-error')).toContainText('Diesen Eintrag gibt es nicht mehr');
  await expect(page.locator('.hv')).toHaveCount(0);
}
test('the hall was deleted meanwhile: the page says so, and an open question goes with the view', async ({ page }) => {
  const w = world(), gone = deletable(w);
  await open(page, w);
  await page.locator('.hv-arrange').click();
  await expect(page.locator('#confirm')).toBeVisible();
  gone();
  await reloaded(page);
  await saysGone(page);
  await expect(page.locator('#confirm')).toBeHidden();
});

test('the hall was deleted meanwhile: the page says so as well when a change is refused for it', async ({ page }) => {
  const w = world(), gone = deletable(w);
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  gone();
  await page.locator('.hv-act-remove').click();
  await saysGone(page);
});

// Die Formulare der Halle rechnen mit ihrem Plan. Sie gehören zu dieser Ansicht und gehen mit ihr, wie eine Rückfrage.
const FORMS = {
  'Maße · Demo Hobby': async (page) => { await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click(); await page.locator('.hv-detail button', { hasText: /^Maße$/ }).click(); },
  'Demo Hobby in eine andere Halle': async (page) => { await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click(); await page.locator('.hv-detail button', { hasText: 'In andere Halle' }).click(); },
  'Platz A2 belegen': async (page) => { await page.locator('.hv-tab', { hasText: 'Plätze' }).click(); await page.locator('.hv-row-place', { hasText: 'A2' }).click(); await page.getByRole('button', { name: 'Gefährt hier einstellen' }).click(); },
  'Abstand zwischen Gefährten': async (page) => { await page.locator('.hv-buffer').click(); },
};
// Von einer anderen Seite in die Halle, damit „Zurück“ dorthin führt.
async function hallFrom(page, w, route = 'vehicles') {
  const requests = await open(page, w, { route });
  await leaveTo(page, '#/hall/1');
  return requests;
}
async function back(page) {
  await page.goBack();
  await expect(page.locator('.hv')).toHaveCount(0);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
}
test('leaving the hall closes its forms, also one with something typed and the question about it', async ({ page }) => {
  const w = world(), form = page.locator('#modal');
  w.overrides['/garages/1/halls'] = [{ id: 1, garage_id: 1, name: 'Halle Nord', sort_order: 0, rev: 3 }, { id: 2, garage_id: 1, name: 'Halle Süd', sort_order: 1, rev: 1 }];
  const requests = await hallFrom(page, w);
  for (const [title, opens] of Object.entries(FORMS)) {
    await opens(page);
    await expect(page.locator('#modal-title')).toHaveText(title);
    if (/^Maße/.test(title)) {
      await form.getByLabel('Länge (m)').fill('7');
      await page.keyboard.press('Escape');
      await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
    }
    await back(page);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await page.goForward();
    await expect(page.locator('.hv')).toBeVisible();
    await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
  }
  expect(writesOf(requests)).toEqual([]);
});

test('the hall was deleted meanwhile: an open form goes with the view', async ({ page }) => {
  const w = world(), gone = deletable(w);
  await open(page, w);
  await FORMS['Maße · Demo Hobby'](page);
  await page.locator('#modal').getByLabel('Länge (m)').fill('7');
  gone();
  await reloaded(page);
  await saysGone(page);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('#toast')).toBeHidden();
});

for (const [title, path, answer] of [
  ['Maße · Demo Hobby', '/vehicles/1/dimensions', [409, { error: 'the vehicle no longer stands on a spot', code: 'changed' }]],
  ['Abstand zwischen Gefährten', '/halls/1/settings', [404, { error: 'hall not found' }]],
]) test('the hall was deleted meanwhile: a form being saved goes with the view, a notice names it: ' + title, async ({ page }) => {
  const w = world(), gone = deletable(w);
  w.overrides[path] = (route) => w.json(route, ...answer);
  await open(page, w);
  await FORMS[title](page);
  if (/^Maße/.test(title)) await page.locator('#modal').getByLabel('Länge (m)').fill('5');
  gone();
  await page.locator('#modal-submit').click();
  await saysGone(page);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  await expect(page.locator('#toast')).toHaveText(title + ': Diese Halle gibt es nicht mehr');
});

// Gespeichert wird zu Ende. Was dann dasteht, ist ein anderes Formular: Es bleibt, wie es ist, auch wenn die nächste
// Seite verlassen wird, denn es steht für sich.
for (const [title, path, what, answer, says] of [
  ['Maße · Demo Hobby', '/vehicles/1/dimensions', 'refused, a notice names it', [409, { error: 'refused', code: 'changed' }], ['Maße · Demo Hobby: Der Stellplatz wurde inzwischen geändert']],
  ['Maße · Demo Hobby', '/vehicles/1/dimensions', 'stored, there is nothing to say', [200, { status: 'ok', spot_version: V1 }], []],
  ['Abstand zwischen Gefährten', '/halls/1/settings', 'refused, a notice names it', [409, { error: 'refused', code: 'layout_changed' }], ['Abstand zwischen Gefährten: Der Grundriss wurde inzwischen geändert']],
]) test('the hall is left while a form is being saved: ' + title + ', ' + what, async ({ page }) => {
  const w = world(), form = page.locator('#modal');
  let release;
  const held = new Promise((r) => { release = r; });
  w.overrides[path] = async (route) => { await held; return w.json(route, ...answer); };
  await hallFrom(page, w, 'garages');
  await FORMS[title](page);
  if (/^Maße/.test(title)) await form.getByLabel('Länge (m)').fill('5');
  await page.locator('#modal-submit').click();
  await expect(page.locator('#modal-submit')).toHaveAttribute('aria-busy', 'true');
  await back(page);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  const said = await listen(page);
  await page.getByRole('button', { name: '+ Garage' }).click();
  await expect(page.locator('#modal-title')).toHaveText('Neue Garage');
  const answered = page.waitForResponse((r) => r.url().endsWith(path));
  release(); await (await answered).finished();
  await expect.poll(said).toEqual(says);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  expect(await said()).toEqual(says);
  await expect(form).toBeVisible();
  await expect(page.locator('#modal-title')).toHaveText('Neue Garage');
  await expect(page.locator('#modal-form-error')).toBeHidden();
  await expect(page.locator('#modal-submit')).toBeEnabled();
  await leaveTo(page, '#/vehicles');
  await expect(page.locator('#modal-title')).toHaveText('Neue Garage');
  await expect(form).toBeVisible();
});

test('Maße: the session ends while they are saved: the sign-in page says so, and nothing else does', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/1/dimensions'] = (route) => w.json(route, 401, { error: 'authentication required', code: 'no_session' });
  await page.clock.install();
  await open(page, w);
  await FORMS['Maße · Demo Hobby'](page);
  await page.locator('#modal').getByLabel('Länge (m)').fill('5');
  const said = await listen(page);
  await page.locator('#modal-submit').click();
  await expect(page.locator('#login-view')).toBeVisible();
  await expect.poll(said).toEqual(['Sitzung abgelaufen – bitte erneut anmelden.']);
  await page.clock.runFor(20000); // ein zweiter Hinweis käme erst nach dem ersten
  await expect(page.locator('#toast')).toBeHidden();
  expect(await said()).toHaveLength(1);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

for (const what of ['move', 'group']) for (const [why, answer, says] of [
  ['the session has ended', [401, { error: 'authentication required', code: 'no_session' }], 'Sitzung abgelaufen – bitte erneut anmelden.'],
  ['the second factor is due again', [403, { error: '2fa_authentication_required' }], 'Bitte erneut mit Passkey oder Zwei-Faktor-Code anmelden.'],
]) test((what === 'move' ? 'one vehicle' : 'two together') + ' moved when ' + why + ': the sign-in page says so, and nothing else does', async ({ page }) => {
  const w = world(); versioned(w);
  w.gate = (n, route) => w.json(route, ...answer).then(() => true);
  await page.clock.install();
  await open(page, w);
  const said = await listen(page);
  await DO[what](page);
  await expect(page.locator('#login-view')).toBeVisible();
  await expect.poll(said).toEqual([says]);
  await page.clock.runFor(20000); // ein zweiter Hinweis käme erst nach dem ersten
  expect(await said()).toEqual([says]);
});

// Beim Zurücknehmen ebenso, von welcher Seite aus auch immer. Nur wie viele von allen eingestellten stehen
// bleiben, sagt die Anmeldeseite nicht.
const OVER = [401, { error: 'not authenticated', code: 'no_session' }], EXPIRED = 'Sitzung abgelaufen – bitte erneut anmelden.';
const elsewhere = async (page, w) => { await leaveTo(page, '#/persons'); await page.route(/\/api\/(halls\/1\/plan|vehicles\/unassigned)$/, (route) => w.json(route, ...OVER)); };
for (const [what, prepare, also = []] of [
  ['one vehicle, from another page', async (page, w) => { await STEPS.move(page); await elsewhere(page, w); }],
  ['two together, from another page', async (page, w) => { await STEPS.group(page); await elsewhere(page, w); }],
  ['two together, while it is open whether that went through before', async (page, w) => {
    await STEPS.group(page);
    let lost = true;
    await page.route('**/spots/batches/**', (route) => (lost ? route.abort() : w.json(route, ...OVER)));
    w.gate = (n, route) => route.abort().then(() => true);
    await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
    await expect(page.locator('#toast')).toContainText('Keine Antwort vom Server');
    lost = false;
    return () => page.locator('.hv-unarrange').click();
  }],
  ['one vehicle twice, both pressed before the first answer', async (page, w) => {
    await STEPS.move(page); await STEPS.move(page);
    const [held, go] = hold();
    w.gate = (n, route) => held.then(() => w.json(route, ...OVER)).then(() => true);
    return async () => { await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z'); go(); };
  }],
  ['all placed', async (page, w) => { await STEPS.off(page); await STEPS.all(page); w.gate = (n, route) => w.json(route, ...OVER).then(() => true); }, ['Einstellen von 2 Gefährten zurücknehmen: Nicht ausgeführt, weil die Sitzung vorher endete. 2 Gefährte konnten nicht zurückgenommen werden']],
]) test('taking back when the session has ended: ' + what, async ({ page }) => {
  const w = world(); versioned(w);
  await page.clock.install();
  await open(page, w);
  const press = await prepare(page, w), heard = await listen(page), before = (await heard()).length;
  const said = async () => (await heard()).slice(before).filter((t) => !t.endsWith('Rückgängig')); // ohne den Schritt davor
  await (press || (() => page.keyboard.press('Control+z')))();
  await expect(page.locator('#login-view')).toBeVisible();
  await expect.poll(said).toEqual([EXPIRED]);
  await pause(page); // bis alles beantwortet ist
  await page.clock.runFor(20000);
  await expect.poll(said).toEqual([EXPIRED, ...also]);
});

// Selbst abgemeldet, während noch gespeichert wird: Lehnt der Server das ab, hat es noch niemand gesagt.
async function signOut(page) {
  await page.locator('#menu-btn').click();
  await page.locator('.menu-item', { hasText: 'Abmelden' }).click();
  await expect(page.locator('#login-view')).toBeVisible();
}
for (const [what, path, act, says] of [
  ['one vehicle moved', '/spots/11/move', DO.move, 'Demo Hobby: ' + NOT_DONE],
  ['two moved together', '/halls/1/spots/geometry', DO.group, 'Verschieben: ' + NOT_DONE + '. Es wurde nichts geändert'],
  ['Maße', '/vehicles/1/dimensions', async (page) => { await FORMS['Maße · Demo Hobby'](page); await page.locator('#modal').getByLabel('Länge (m)').fill('5'); await page.locator('#modal-submit').click(); }, 'Maße · Demo Hobby: ' + NOT_DONE],
]) test(what + ', then signed out before the server refuses it: that is said', async ({ page }) => {
  const w = world();
  w.overrides['/auth/logout'] = { status: 'ok', ended: true };
  let go; const held = new Promise((r) => { go = r; });
  w.overrides[path] = async (route) => { await held; return w.json(route, ...OVER); };
  await open(page, w);
  const sent = page.waitForRequest((r) => r.method() !== 'GET' && r.url().endsWith('/api' + path));
  await act(page); await sent;
  await leaveTo(page, '#/persons');
  await signOut(page);
  const said = await listen(page);
  go();
  await expect.poll(said).toContain(says);
});

test('one vehicle moved while the app asks who is signed in: signed out before the answer, it is not sent, and that is said', async ({ page }) => {
  const w = world(), sent = versioned(w), signIn = accounts(page, w);
  w.overrides['/auth/logout'] = { status: 'ok', ended: true };
  await open(page, w);
  await signIn(1, 'Demo'); // in einem anderen Tab neu angemeldet, dasselbe Konto
  let go; const held = new Promise((r) => { go = r; });
  w.check = async (route) => { await held; return w.json(route, 200, { id: 1, username: 'Demo', role: 'admin', is_admin: true }); };
  const asked = w.asked;
  await DO.move(page);
  await expect.poll(() => w.asked).toBe(asked + 1);
  await signOut(page);
  const said = await listen(page);
  go();
  await expect.poll(said).toContain('Demo Hobby: Nicht ausgeführt: Hier ist niemand mehr angemeldet');
  expect(sent).toEqual([]);
});

test('Maße: the vehicle was deleted meanwhile, the form says so and the plan is loaded again', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/1/dimensions'] = (route) => { w.spots = w.spots.filter((s) => s.id !== 11); return w.json(route, 404, { error: 'vehicle not found' }); };
  await open(page, w);
  await FORMS['Maße · Demo Hobby'](page);
  await page.locator('#modal').getByLabel('Länge (m)').fill('5');
  await page.locator('#modal-submit').click();
  await expect(page.locator('#modal-form-error')).toHaveText('Das Gefährt gibt es nicht mehr');
  await expect(page.locator('.pl-veh')).toHaveCount(1);
});

test('a spot that is gone by the time it is changed: the plan is loaded again', async ({ page }) => {
  const w = world();
  w.overrides['/spots/11'] = (route) => { w.spots = w.spots.filter((s) => s.id !== 11); return w.json(route, 404, { error: 'spot not found' }); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-statseg .hv-seg-btn', { hasText: 'Reserviert' }).click();
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  await expect(page.locator('.hv-counts')).toContainText('1 Gefährt');
});

for (const [what, says, fail] of [
  ['the server reports an error', 'Der Server meldet einen Fehler. Der Plan zeigt den Stand von', { status: 500, contentType: 'application/json', body: '{"error":"query failed"}' }],
  ['a proxy answers in its place', 'Keine Verbindung. Der Plan zeigt den Stand von', { status: 404, contentType: 'text/html', body: '<h1>Not Found</h1>' }],
]) test('the plan stays on screen and says why it is an old one: ' + what, async ({ page }) => {
  const w = world(), plan = w.overrides['/halls/1/plan'], note = page.locator('.hv-offline');
  let down = false;
  w.overrides['/halls/1/plan'] = (route) => (down ? route.fulfill(fail) : plan(route));
  await open(page, w);
  down = true;
  await reloaded(page);
  await expect(note).toContainText(says);
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  await note.getByRole('button', { name: 'Erneut laden' }).click();
  await expect(page.locator('#toast')).toContainText('Der Plan konnte nicht neu geladen werden');
  down = false;
  await note.getByRole('button', { name: 'Erneut laden' }).click();
  await expect(note).toBeHidden();
});

test('a hall deleted elsewhere is not offered any more after a reload; a list that fails to load stays', async ({ page }) => {
  const w = world(), all = w.overrides['/garages/1/halls'], pick = page.locator('.hv-hallpick'), other = page.locator('.hv-detail').getByRole('button', { name: 'In andere Halle' });
  let halls = all;
  w.overrides['/garages/1/halls'] = (route) => (halls ? w.json(route, 200, halls) : w.json(route, 500, { error: 'query failed' }));
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await expect(other).toBeVisible();
  halls = null;
  const failed = page.waitForResponse((r) => r.url().endsWith('/api/garages/1/halls'));
  await reloaded(page);
  await (await failed).finished();
  await page.evaluate(() => new Promise((r) => { setTimeout(r, 100); }));
  await expect(pick.locator('option')).toHaveText(['Halle Nord', 'Halle Süd']);
  await expect(other).toBeVisible();
  halls = all.slice(0, 1);
  await reloaded(page);
  await expect(other).toHaveCount(0);
  await expect(pick).toBeHidden();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby');
});

test('placing: measured by somebody else meanwhile, it goes on with the new size about the same centre', async ({ page }) => {
  const w = world(), size = page.locator('.hv-d-title p');
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  await page.locator('.hv-mode-rot').click();
  const ghost = () => page.locator('.pl-ghost').getAttribute('transform'), at = await ghost();
  // Nur der Strombedarf: die Stelle und die Größe bleiben.
  Object.assign(w.unplaced[0], { needs_power: true, height_m: 1.6 });
  await reloaded(page);
  await expect(page.locator('.hv-mode-why')).toContainText('Strom');
  await expect(size).toHaveText('4,2 × 1,7 m');
  expect(await ghost()).toBe(at);
  Object.assign(w.unplaced[0], { length_m: 5, width_m: 2 });
  await reloaded(page);
  await expect(size).toHaveText('5,0 × 2,0 m');
  expect(await ghost()).toBe(at);
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.map((x) => [x[0], x[1].geometry.w, x[1].geometry.h, x[1].expect_size])).toEqual([['place', 5, 2, { length_m: 5, width_m: 2 }]]);
});

test('placing: a new size that arrives while the vehicle is being dragged leaves it under the pointer', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
  await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
  // Seine Mitte auf dem Bildschirm und die Pixel je Meter.
  const centre = () => page.locator('.pl-ghost').evaluate((g) => { const t = g.getScreenCTM(); return { x: t.e, y: t.f, k: Math.hypot(t.a, t.b) }; });
  // Von seinem Platz auf freien Boden, wo es kein Platz in seine Mitte holt. Die Kanten der Nachbarn
  // ziehen es dort um höchstens ein paar Dezimeter an; das halbe Mehr an Länge sind 1,9 m.
  const from = await centre(), k = from.k, x = from.x + 20 + 1.5 * k, y = from.y + 8 - 7 * k;
  await page.mouse.move(from.x + 20, from.y + 8); await page.mouse.down(); await page.mouse.move(x, y, { steps: 8 });
  const before = await centre();
  expect(Math.hypot(x - 20 - before.x, y - 8 - before.y) / k).toBeLessThan(0.6);
  Object.assign(w.unplaced[0], { length_m: 8, width_m: 2.5 });
  await reloaded(page);
  await expect(page.locator('.hv-d-title p')).toHaveText('8,0 × 2,5 m');
  await page.mouse.move(x + 1, y); await page.mouse.move(x, y);
  const after = await centre();
  expect(Math.hypot(x - 20 - after.x, y - 8 - after.y) / k).toBeLessThan(0.6);
  await page.mouse.up();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.map((r) => [r[0], r[1].geometry.w, r[1].geometry.h])).toEqual([['place', 8, 2.5]]);
});

for (const here of [true, false]) {
  test('placing ends when the vehicle ' + (here ? 'stands in this hall by now: it is shown there' : 'cannot be placed any more'), async ({ page }) => {
    const w = world();
    await open(page, w);
    await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
    await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
    await expect(page.locator('.hv-mode-ok')).toBeVisible();
    w.unplaced = [];
    if (here) w.spots.push(spot(13, 3, 'Demo Käfer', 9.5, 8.4));
    await reloaded(page);
    await expect(page.locator('#toast')).toHaveText(here ? 'Demo Käfer steht inzwischen schon im Plan' : 'Demo Käfer kann nicht mehr eingestellt werden');
    await expect(page.locator('.hv-mode-ok')).toHaveCount(0);
    if (here) await expect(page.locator('.hv-detail h3')).toHaveText('Demo Käfer');
    else await expect(page.locator('.hv-detail')).toBeHidden();
    expect(w.writes).toEqual([]);
  });
}

// Höhe und Gewicht ändern den Vorschlag nicht, das nächste Formular geht aber von ihnen aus.
for (const named of [true, false]) {
  test('Maße before placing: a height left empty can be changed again, ' + (named ? 'the answer names the default' : 'the list names the default'), async ({ page }) => {
    const w = world(), sent = [], basis = { height_m: 2.8, weight_t: 1.5 };
    Object.assign(w.unplaced[0], { height_m: 3, weight_t: 2 });
    w.overrides['/vehicles/3/dimensions'] = (route) => {
      const b = route.request().postDataJSON(); sent.push(b);
      Object.assign(w.unplaced[0], { height_m: b.height_m || basis.height_m, weight_t: b.weight_t || basis.weight_t });
      if (named) w.failPlan = true;
      const { length_m, width_m, height_m, weight_t } = w.unplaced[0];
      return w.json(route, 200, named ? { status: 'ok', dims: { length_m, width_m, height_m, weight_t } } : { status: 'ok' });
    };
    await open(page, w);
    await page.getByRole('tab', { name: /^Nicht platziert/ }).click();
    await page.locator('.hv-row', { hasText: 'Demo Käfer' }).click();
    await page.locator('.hv-mode-size').click();
    await page.fill('#f_height_m', ''); await page.fill('#f_weight_t', '');
    const listed = named ? null : page.waitForResponse((r) => r.url().endsWith('/vehicles/unassigned')).then((r) => r.finished());
    await page.locator('#modal-submit').click();
    await expect(page.locator('#modal')).toBeHidden();
    if (named) await expect(page.locator('.hv-offline')).toBeVisible();
    await listed;
    await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
    await page.locator('.hv-mode-size').click();
    await expect(page.locator('#f_height_m')).toHaveValue('2.8');
    await expect(page.locator('#f_weight_t')).toHaveValue('1.5');
    await page.fill('#f_height_m', '2.9');
    await page.locator('#modal-submit').click();
    await expect.poll(() => sent.map((b) => [b.height_m, b.expect_dims.height_m, b.expect_dims.weight_t])).toEqual([[null, 3, 2], [2.9, 2.8, 1.5]]);
  });
}

test('symbol per vehicle: chosen in the detail, together with the need for power', async ({ page }) => {
  const w = world(), sent = [];
  w.overrides['/planner-icons'] = [{ id: 7, name: 'Oldtimer' }];
  w.overrides['/planner-icons/7'] = (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="4"/>' });
  w.overrides['/vehicles/1/planner'] = (route) => {
    const b = route.request().postDataJSON(); sent.push(b);
    Object.assign(w.spots[0], b);
    return route.fulfill({ status: 204 });
  };
  const requests = await open(page, w, { role: 'hallendienst' }), lists = () => requests.filter((r) => r.path === '/planner-icons').length;
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  const symbol = page.locator('.hv-symbol select');
  await expect(symbol).toHaveValue('');
  await expect(symbol.locator('option', { hasText: 'Eigenes: Oldtimer' })).toHaveCount(1);
  const read = lists();
  await symbol.selectOption({ label: 'Eigenes: Oldtimer' });
  await expect(symbol).toBeEnabled();
  await expect(symbol).toHaveValue('custom:7');
  await expect(page.locator('.hv-svg image[href="/api/planner-icons/7"]')).toHaveCount(1);
  await page.locator('.hv-power input').click();
  await expect(page.locator('.hv-power input')).toBeChecked();
  await expect(symbol).toBeEnabled();
  await symbol.selectOption('');
  // Nur das Geänderte: was jemand anders am zweiten geändert hat, bleibt.
  await expect.poll(() => sent).toEqual([{ planner_symbol: 'custom:7', partial: true }, { needs_power: true, partial: true }, { planner_symbol: null, partial: true }]);
  await expect(symbol).toHaveValue('');
  await expect(symbol).toBeEnabled();
  expect(lists(), 'gelungen: die Liste ist noch die richtige').toBe(read);
});

// Die eigenen Symbole, wie sie der Server gerade nennt (icons); null: Die Anfrage scheitert.
function ownIcons(w, icons) {
  const st = { icons };
  w.overrides['/planner-icons'] = (route) => (st.icons ? w.json(route, 200, st.icons) : w.json(route, 500, { error: 'query failed' }));
  w.overrides['/planner-icons/7'] = (route) => {
    if (route.request().method() !== 'DELETE') return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="4"/>' });
    st.icons = [];
    return w.json(route, 200, { status: 'ok' });
  };
  return st;
}
const OWN = [{ id: 7, name: 'Oldtimer' }];
test('symbol per vehicle: own ones that failed to load come with the next plan', async ({ page }) => {
  const w = world(), st = ownIcons(w, null), offered = page.locator('.hv-symbol option');
  w.overrides['/vehicles/1/planner'] = (route) => { w.spots[0].needs_power = true; return route.fulfill({ status: 204 }); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await expect(offered.filter({ hasText: 'PKW' })).toHaveCount(1); // die eingebauten stehen immer da
  await expect(offered.filter({ hasText: 'Oldtimer' })).toHaveCount(0);
  st.icons = OWN;
  await page.locator('.hv-power input').click();
  await expect(offered.filter({ hasText: 'Eigenes: Oldtimer' })).toHaveCount(1);
});

// Gefragt wird beim Öffnen und beim Neuladen. Die erste Antwort kommt zuletzt.
for (const [what, first, second] of [
  ['counts as long as no newer one has come', [200, OWN], [500, { error: 'query failed' }]],
  ['does not replace a newer one', [200, []], [200, OWN]],
]) test('symbol per vehicle: a late answer ' + what, async ({ page }) => {
  const w = world(), offered = page.locator('.hv-symbol option', { hasText: 'Eigenes: Oldtimer' });
  let release, n = 0;
  const held = new Promise((r) => { release = r; });
  w.overrides['/planner-icons'] = async (route) => { const early = ++n === 1; if (early) await held; return w.json(route, ...(early ? first : second)); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await reloaded(page);
  await expect.poll(() => n).toBeGreaterThan(1);
  await page.evaluate(() => fetch('/api/halls/1/plan').then((r) => r.text()));
  await expect(offered).toHaveCount(second[0] === 200 ? 1 : 0);
  const late = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/planner-icons').then((r) => r.finished());
  release(); await late;
  await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  await expect(offered).toHaveCount(1);
});

test('symbol per vehicle: one deleted meanwhile is refused in German and not offered any more', async ({ page }) => {
  const w = world(), st = ownIcons(w, OWN), symbol = page.locator('.hv-symbol select');
  w.overrides['/vehicles/1/planner'] = (route) => { st.icons = []; return w.json(route, 400, { error: 'Dieses Symbol gibt es nicht mehr' }); };
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await symbol.selectOption({ label: 'Eigenes: Oldtimer' });
  await expect(page.locator('#toast')).toHaveText('Dieses Symbol gibt es nicht mehr');
  await expect(symbol.locator('option', { hasText: 'Oldtimer' })).toHaveCount(0);
  await expect(symbol).toHaveValue('');
});

test('an icon deleted in „Icons“ is not offered any more once it is really deleted, also with the dialog closed', async ({ page }) => {
  const w = world();
  ownIcons(w, OWN);
  await page.clock.install();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  const offered = page.locator('.hv-symbol option', { hasText: 'Oldtimer' });
  await expect(offered).toHaveCount(1);
  await page.locator('.hv-icons').click();
  await page.locator('.iconmodal .icondel').click();
  await page.locator('#confirm-ok').click();
  await page.locator('.iconmodal').getByRole('button', { name: 'Schließen' }).click();
  await expect(page.locator('.iconmodal')).toHaveCount(0);
  await expect(page.locator('#toast')).toContainText('Icon wird gelöscht');
  await expect(offered).toHaveCount(1); // solange „Rückgängig“ noch geht
  await page.clock.runFor(6000);
  await expect(offered).toHaveCount(0);
});

// Der Icon-Dialog ist sofort offen, die Liste kommt nach. So kann er nicht erst aufgehen, wenn schon eine andere Seite da ist.
test('„Icons“ opens at once and goes with the hall, also while its list is still loading', async ({ page }) => {
  const w = world(), dlg = page.locator('.iconmodal');
  let held = null, release;
  w.overrides['/planner-icons'] = async (route) => { if (held) await held; return w.json(route, 200, OWN); };
  w.overrides['/planner-icons/7'] = (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="4"/>' });
  await hallFrom(page, w);
  await expect.poll(() => page.locator('.hv-icons').count()).toBe(1);
  held = new Promise((r) => { release = r; });
  await page.locator('.hv-icons').click();
  await expect(dlg).toBeVisible();
  await expect(dlg).toContainText('Wird geladen …');
  await expect(dlg.getByRole('button', { name: 'Schließen' })).toBeVisible();
  await back(page);
  await expect(dlg).toHaveCount(0);
  const list = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/planner-icons');
  release(); await (await list).finished();
  await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  held = null;
  await page.goForward();
  await page.locator('.hv-icons').click();
  await expect(dlg.locator('.iconcell').first()).toContainText('Oldtimer');
  await expect(dlg).not.toContainText('Wird geladen …');
  await back(page);
  await expect(dlg).toHaveCount(0);
});

for (const [what, before, answer, says] of [
  ['refused after the hall was left, the notice names the dialog', (page) => back(page), [409, { error: 'icon limit reached' }], 'Planer-Icons: icon limit reached'],
  ['that finds the session over, only that is said', null, OVER, EXPIRED],
  ['refused after its user signed out, that is said', async (page) => { await back(page); await signOut(page); }, OVER, 'Planer-Icons: ' + NOT_DONE],
]) test('„Icons“: an upload ' + what, async ({ page }) => {
  const w = world(), dlg = page.locator('.iconmodal');
  w.overrides['/auth/logout'] = { status: 'ok', ended: true };
  let release; const held = new Promise((r) => { release = r; });
  w.overrides['/planner-icons'] = async (route) => { if (route.request().method() === 'GET') return w.json(route, 200, []); await held; return w.json(route, ...answer); };
  await page.clock.install();
  await hallFrom(page, w);
  await page.locator('.hv-icons').click();
  await dlg.getByLabel('Name des Icons').fill('Oldtimer');
  await dlg.getByLabel(/^Bilddatei/).setInputFiles({ name: 'oldtimer.png', mimeType: 'image/png', buffer: Buffer.from('kein Bild') });
  const sent = page.waitForRequest((r) => r.method() === 'POST' && r.url().endsWith('/planner-icons'));
  await dlg.getByRole('button', { name: 'Hochladen' }).click(); await sent;
  if (before) { await before(page); await expect(dlg).toHaveCount(0); }
  const said = await listen(page);
  release();
  await expect.poll(said).toEqual([says]);
  await expect(dlg).toHaveCount(0);
  await page.clock.runFor(20000);
  expect(await said()).toEqual([says]);
});

for (const theme of ['light', 'dark']) test('„Icons“: everything in the dialog can be read and is named, ' + theme, async ({ page }) => {
  const w = world(), dlg = page.locator('.iconmodal');
  let list = OWN;
  w.overrides['/planner-icons'] = (route) => w.json(route, 200, list);
  w.overrides['/planner-icons/7'] = (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="4"/>' });
  await open(page, w);
  await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
  const check = async () => (await new AxeBuilder({ page }).include('.iconmodal').withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze()).violations.map((v) => v.id + ': ' + v.nodes.map((n) => n.target).join(' '));
  await page.locator('.hv-icons').click();
  await expect(dlg.locator('.iconcell').first()).toContainText('Oldtimer');
  await expect(page.getByRole('dialog', { name: 'Planer-Icons verwalten' })).toBeVisible();
  expect(await check()).toEqual([]);
  await dlg.locator('.iconedit').click();
  await expect(dlg.getByRole('button', { name: 'Speichern' })).toBeVisible();
  await expect(dlg.locator('.iconcell').first()).toContainText('Oldtimer');
  expect(await check()).toEqual([]);
  list = [];
  await dlg.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(dlg).toContainText('Noch keine eigenen Icons.');
  expect(await check()).toEqual([]);
});

test('„Icons“: the hall was deleted meanwhile, the dialog goes with the view; a list that cannot be loaded is not called empty', async ({ page }) => {
  const w = world(), gone = deletable(w), st = ownIcons(w, []), dlg = page.locator('.iconmodal');
  await open(page, w);
  await page.locator('.hv-icons').click();
  await expect(dlg).toContainText('Noch keine eigenen Icons.');
  await dlg.getByRole('button', { name: 'Schließen' }).click();
  st.icons = null;
  await page.locator('.hv-icons').click();
  await expect(dlg).toContainText('Die eigenen Icons konnten nicht geladen werden.');
  gone();
  await reloaded(page);
  await saysGone(page);
  await expect(dlg).toHaveCount(0);
});

test('symbol per vehicle: a refused one is taken back', async ({ page }) => {
  const w = world();
  w.overrides['/vehicles/1/planner'] = (route) => w.json(route, 400, { error: 'unknown symbol' });
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  const symbol = page.locator('.hv-symbol select');
  await symbol.selectOption('PKW');
  await expect(page.locator('#toast')).toBeVisible();
  await expect(symbol).toBeEnabled();
  await expect(symbol).toHaveValue('');
});

test('Maße: a refused value keeps the form open with the message, and nothing else is written', async ({ page }) => {
  const w = world();
  const dlg = await openDims(page, w, { dims: (route) => w.json(route, 400, { error: 'dimension out of range' }), spotPut: (route) => w.json(route, 200, {}) });
  await dlg.getByLabel('Länge (m)').fill('0');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg.locator('.form-error')).toHaveText('dimension out of range');
  await expect(dlg).toBeVisible();
  await expect(dlg.getByLabel('Länge (m)')).toHaveValue('0');
  expect(w.dims).toEqual([{ length_m: 0, width_m: 2.2, height_m: 2.6, weight_t: null, expect_spot_version: V0, expect_dims: { length_m: 6, width_m: 2.2, height_m: 2.6 } }]);
  expect(w.puts).toEqual([]);
});
test('Maße: a new length goes with the spot\'s footprint in one request, on the stand the form opened with', async ({ page }) => {
  const w = world();
  const dlg = await openDims(page, w, { dims: (route) => w.json(route, 200, { status: 'ok', spot_version: V1 }), spotPut: (route) => w.json(route, 200, {}) });
  w.hall.rev = 4; // a layout published while the form is open: the footprint was not checked against it
  await dlg.getByLabel('Länge (m)').fill('7');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg).toBeHidden();
  expect(w.dims).toEqual([{ length_m: 7, width_m: 2.2, height_m: 2.6, weight_t: null, expect_spot_version: V0, expect_dims: { length_m: 6, width_m: 2.2, height_m: 2.6 },
    spot_geometry: { x: 0.5, y: 1, w: 7, h: 2.2, rot: 0, status: 'busy' }, hall_rev: 3 }]);
  await page.waitForTimeout(300);
  expect(w.puts, 'no separate spot write').toEqual([]);
});
test('Maße: height alone leaves the spot as it stands', async ({ page }) => {
  const w = world();
  const dlg = await openDims(page, w, { dims: (route) => w.json(route, 200, { status: 'ok' }), spotPut: (route) => w.json(route, 200, {}) });
  await dlg.getByLabel('Höhe (m)').fill('2.9');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg).toBeHidden();
  expect(w.dims).toHaveLength(1);
  expect(w.dims[0].spot_geometry).toBeUndefined();
  await page.waitForTimeout(300);
  expect(w.puts).toEqual([]);
});
// A new size that does not stand where the vehicle is (outside the floor, in a wall, over
// another spot) is refused in the form: nothing is written, and the form says to move the
// vehicle first.
test('Maße: a new size that does not fit is refused in the form and nothing is written', async ({ page }) => {
  const w = world();
  const dlg = await openDims(page, w, { dims: (route) => w.json(route, 200, { status: 'ok', spot_version: V1 }), spotPut: (route) => w.json(route, 200, {}) });
  await dlg.getByLabel('Breite (m)').fill('8');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg.locator('.form-error')).toContainText('Die neue Größe passt hier nicht');
  await expect(dlg.locator('.form-error')).toContainText('Nichts gespeichert – bitte Demo Hobby zuerst an eine Stelle mit genug Platz umsetzen.');
  await expect(dlg).toBeVisible();
  await page.waitForTimeout(300);
  expect(w.dims).toEqual([]);
  expect(w.puts).toEqual([]);
});
// Nothing is stored when the server refuses: the form stays open, and a retry sends the same
// single request again.
test('Maße: a failed save keeps the form open, and a retry sends the footprint again', async ({ page }) => {
  const w = world();
  let fail = true;
  const dlg = await openDims(page, w, {
    dims: (route) => (fail ? w.json(route, 503, { error: 'database unavailable' }) : w.json(route, 200, { status: 'ok', spot_version: V1 })),
    spotPut: (route) => w.json(route, 200, {}),
  });
  await dlg.getByLabel('Länge (m)').fill('7');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg.locator('.form-error')).toHaveText('Der Server meldet einen Fehler');
  await expect(dlg).toBeVisible();
  fail = false;
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg).toBeHidden();
  expect(w.dims).toHaveLength(2);
  expect(w.dims[1]).toMatchObject({ length_m: 7, expect_spot_version: V0, spot_geometry: { w: 7, h: 2.2 }, hall_rev: 3 });
  expect(w.puts).toEqual([]);
});
// Das Formular kennt nur den Stand, mit dem es aufging: Ein zweites Speichern hilft bloß, wo
// jemand anderes im Weg steht (kleineres Maß).
for (const [code, says] of [
  ['changed', 'Der Stellplatz wurde inzwischen geändert – Plan neu geladen. Bitte schließen und neu öffnen.'],
  ['layout_changed', 'Der Grundriss wurde inzwischen geändert – Plan neu geladen. Bitte schließen und neu öffnen.'],
  ['resized', 'Das Gefährt wurde inzwischen neu vermessen – Plan neu geladen. Bitte schließen und neu öffnen.'],
  ['occupied', 'Dort steht inzwischen ein anderes Gefährt – Plan neu geladen'],
]) test('Maße: a refusal names the conflict, the reload and what to do: ' + code, async ({ page }) => {
  const w = world();
  const dlg = await openDims(page, w, { dims: (route) => w.json(route, 409, { error: 'refused', code }), spotPut: (route) => w.json(route, 200, {}) });
  await dlg.getByLabel('Breite (m)').fill('2.5');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg.locator('.form-error')).toHaveText(says);
  await expect(dlg).toBeVisible();
  expect(w.puts).toEqual([]);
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
    window.nextCode = () => { i++; }; // was die Kamera sieht, wechselt erst, wenn der Test so weit ist
    window.BarcodeDetector = class { async detect() { return values[i] ? [{ rawValue: values[i] }] : []; } };
  }, values);
}
test('scanner: a foreign code is refused, a vehicle label selects the vehicle, a place sign shows the place', async ({ page }) => {
  const w = world();
  await fakeCamera(page, ['https://example.org/#/users', 'https://parkrr.example/#/vehicles/2']);
  await open(page, w);
  await page.locator('.hv-scan-btn').click();
  await expect(page.locator('.hv-scan')).toContainText('Dieser Code gehört nicht zu Parkrr.');
  await page.evaluate(() => window.nextCode());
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
test('scanner: a place sign of another hall opens that hall', async ({ page }) => {
  const w = world();
  w.overrides['/halls/2/plan'] = { hall: { id: 2, garage_id: 1, name: 'Halle Süd', geometry: geometry(), sort_order: 1, rev: 0 }, garage_name: 'Demo-Garage', spots: [] };
  await fakeCamera(page, ['https://parkrr.example/#/hall/2?ansicht=neu&platz=A2']);
  await open(page, w);
  await page.locator('.hv-scan-btn').click();
  await expect(page.locator('.hv-name')).toHaveText('Halle Süd');
  await expect(page.locator('.hv-detail h3')).toHaveText('Platz A2');
  expect(page.url()).toMatch(/#\/hall\/2\?platz=A2$/);
});
test('scanner: a camera granted after the view was left is switched off again', async ({ page }) => {
  const w = world();
  await page.addInitScript(() => {
    const canvas = document.createElement('canvas'); canvas.width = 64; canvas.height = 48; canvas.getContext('2d').fillRect(0, 0, 64, 48);
    const cam = window.__cam = { calls: 0, track: null, grant: null };
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => new Promise((res) => {
      cam.calls++;
      cam.grant = () => { const s = canvas.captureStream(5); cam.track = s.getTracks()[0]; res(s); };
    }) } });
    window.BarcodeDetector = class { async detect() { return []; } };
  });
  await open(page, w);
  // Solange die Freigabe aussteht, fragt ein zweiter Druck nicht noch einmal.
  await page.locator('.hv-scan-btn').click();
  await page.locator('.hv-scan-btn').click();
  expect(await page.evaluate(() => window.__cam.calls)).toBe(1);
  await page.evaluate(() => { location.hash = '#/persons'; });
  await expect(page.locator('.hv')).toHaveCount(0);
  await page.evaluate(() => window.__cam.grant());
  await expect.poll(() => page.evaluate(() => window.__cam.track.readyState)).toBe('ended');
  await expect(page.locator('.hv-scan')).toHaveCount(0);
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
// Die Auswahl öffnet die Seitenleiste, der Plan rückt nach und zeichnet den Griff neu:
// erst greifen, wenn er steht.
async function settled(page) {
  await expect.poll(async () => {
    const a = await at(page, 4, 2.1);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
    const b = await at(page, 4, 2.1);
    return a[0] === b[0] && a[1] === b[1];
  }).toBe(true);
}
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
  await settled(page);
  const dot = await page.locator('.pl-rot-dot').boundingBox();
  const c = await at(page, 4, 2.1);
  // Der Griff steht über der Mitte; 15° nach rechts ist die Richtung (sin 15°, −cos 15°).
  await dragPx(page, [dot.x + dot.width / 2, dot.y + dot.height / 2], [c[0] + 120 * 0.2588, c[1] - 120 * 0.9659]);
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby umsetzen');
  await expect(page.locator('.hv-mode-why')).toHaveText('Freie Fläche · 15°');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0]).toEqual(['move', 11, { geometry: { x: 1, y: 1, w: 6, h: 2.2, rot: 15, status: 'busy' }, expect_version: V0, vehicle_id: 1, expect_away: false, hall_rev: 3 }]);
});

test('snap: dropped near a corner the vehicle lands flush on both edges', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await expect(page.locator('.hv-detail h3')).toHaveText('Demo Hobby');
  await settled(page);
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

test('place all: a numbered place without a way to the lane is left free', async ({ page }) => {
  const w = world();
  // Platz B1 liegt oben rechts hinter zwei Wandblöcken: ein Gefährt passt hinein, kommt aber nicht heraus.
  w.hall.geometry.excl.push(
    { kind: 'stell', x: 15, y: 0, w: 5, h: 3, rot: 0, label: 'Stellplatz', zid: 'zb1', name: 'B1' },
    { kind: 'wall', x: 14.5, y: 0, w: 0.5, h: 3.5, rot: 0, label: 'Säule/Wand' },
    { kind: 'wall', x: 14.5, y: 3, w: 5.5, h: 0.5, rot: 0, label: 'Säule/Wand' });
  w.unplaced.push({ id: 4, label: 'Demo MG', type: 'PKW', person_id: 4, person_name: 'Demo Person 4', length_m: 4, width_m: 1.6, needs_power: false, end_date: null });
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg).toContainText('Alle 2 Gefährte passen in die Halle. Jedes behält einen Weg zur Fahrstraße.');
  await dlg.getByRole('button', { name: 'Einstellen' }).click();
  await expect.poll(() => w.writes.length).toBe(2);
  // A2 nimmt das erste Gefährt; das zweite steht nicht auf B1, sondern auf freier Fläche.
  expect(w.writes[0][1]).toMatchObject({ vehicle_id: 3, geometry: { x: 10.4, y: 8.65 } });
  const g = w.writes[1][1].geometry;
  expect(g.x + g.w / 2 > 14.5 && g.y + g.h / 2 < 3.5).toBe(false);
});

test('place all: a refused placement stops the run, says how many stand and reloads', async ({ page }) => {
  const w = world();
  w.unplaced.push(
    { id: 4, label: 'Demo MG', type: 'PKW', person_id: 4, person_name: 'Demo Person 4', length_m: 4, width_m: 1.6, needs_power: false, end_date: null },
    { id: 5, label: 'Demo Mini', type: 'PKW', person_id: 5, person_name: 'Demo Person 5', length_m: 3.5, width_m: 1.5, needs_power: false, end_date: null });
  const place = w.overrides['/halls/1/placements'];
  let n = 0;
  w.overrides['/halls/1/placements'] = (route) => {
    if (++n !== 2) return place(route);
    w.writes.push(['refused', route.request().postDataJSON()]);
    return w.json(route, 409, { error: 'the space is occupied', code: 'occupied' });
  };
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg).toContainText('Alle 3 Gefährte passen in die Halle.');
  await dlg.getByRole('button', { name: 'Einstellen' }).click();
  await expect(page.locator('.toast')).toContainText('Dort steht inzwischen ein anderes Gefährt. 1 von 3 Gefährten eingestellt – Plan neu geladen');
  // Das dritte Gefährt wurde nicht mehr versucht.
  expect(w.writes.map((x) => x[0])).toEqual(['place', 'refused']);
  await expect(page.locator('.pl-veh')).toHaveCount(3);
});

for (const [what, body, text] of [
  ['without a code', { error: 'conflict' }, 'Der Plan wurde inzwischen geändert'],
  ['for a vehicle that stands on the plan by now', { error: 'this vehicle already stands on a spot', code: 'already_placed' }, 'Dieses Gefährt steht inzwischen schon im Plan'],
]) {
  test('place all: a 409 ' + what + ' stops the run too', async ({ page }) => {
    const w = world();
    w.unplaced.push(
      { id: 4, label: 'Demo MG', type: 'PKW', person_id: 4, person_name: 'Demo Person 4', length_m: 4, width_m: 1.6, needs_power: false, end_date: null },
      { id: 5, label: 'Demo Mini', type: 'PKW', person_id: 5, person_name: 'Demo Person 5', length_m: 3.5, width_m: 1.5, needs_power: false, end_date: null });
    const place = w.overrides['/halls/1/placements'];
    let n = 0;
    w.overrides['/halls/1/placements'] = (route) => {
      if (++n !== 2) return place(route);
      w.writes.push(['refused', route.request().postDataJSON()]);
      return w.json(route, 409, body);
    };
    await open(page, w);
    await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
    await page.locator('.hv-all').click();
    const dlg = page.locator('dialog[open]').first();
    await expect(dlg).toContainText('Alle 3 Gefährte passen in die Halle.');
    await dlg.getByRole('button', { name: 'Einstellen' }).click();
    await expect(page.locator('.toast').filter({ hasText: 'von 3' })).toContainText(text + '. 1 von 3 Gefährten eingestellt – Plan neu geladen');
    // Das dritte Gefährt wurde nicht mehr versucht; das erste lässt sich zurücknehmen.
    expect(w.writes.map((x) => x[0])).toEqual(['place', 'refused']);
    await expect(page.locator('.pl-veh')).toHaveCount(3);
    await expect(page.locator('.toast button', { hasText: 'Rückgängig' })).toBeVisible();
  });
}

test('place all: positions worked out for an older layout are refused, and the run stops', async ({ page }) => {
  const w = world();
  w.unplaced.push({ id: 4, label: 'Demo MG', type: 'PKW', person_id: 4, person_name: 'Demo Person 4', length_m: 4, width_m: 1.6, needs_power: false, end_date: null });
  w.overrides['/halls/1/placements'] = (route) => {
    const b = route.request().postDataJSON(); w.writes.push(['place', b]);
    if (b.hall_rev !== w.hall.rev) return w.json(route, 409, { error: 'the hall layout was changed in the meantime', code: 'layout_changed' });
    return w.json(route, 500, { error: 'unexpected' });
  };
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg).toContainText('Alle 2 Gefährte passen in die Halle.');
  // Solange die Frage offen ist, wird ein neuer Grundriss veröffentlicht und der Plan lädt neu:
  // die Stellen bleiben die des alten.
  w.hall.rev = 4;
  w.spots[1].geometry = { ...w.spots[1].geometry, y: 8.6 };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.pl-veh[data-spot="12"]')).toHaveAttribute('transform', 'translate(4.5 9.7) rotate(0)');
  await dlg.getByRole('button', { name: 'Einstellen' }).click();
  await expect(page.locator('.toast').filter({ hasText: 'von 2' })).toContainText('Der Grundriss wurde inzwischen geändert. 0 von 2 Gefährten eingestellt – Plan neu geladen');
  expect(w.writes.length).toBe(1);
  expect(w.writes[0][1].hall_rev).toBe(3);
});

test('place all: a numbered place close to the lane but behind a wall is left free', async ({ page }) => {
  const w = world();
  // Platz C1 endet 0,35 m vor der Fahrstraße (y 5), dazwischen steht eine Wand über die ganze Breite.
  // Demo Hobby steht schon hinter dieser Wand; das hält den Lauf für die anderen nicht auf.
  w.hall.geometry.excl.push(
    { kind: 'stell', x: 12, y: 2.75, w: 5, h: 1.9, rot: 0, label: 'Stellplatz', zid: 'zc1', name: 'C1' },
    { kind: 'wall', x: 0, y: 4.65, w: 20, h: 0.3, rot: 0, label: 'Säule/Wand' });
  w.unplaced.push({ id: 4, label: 'Demo MG', type: 'PKW', person_id: 4, person_name: 'Demo Person 4', length_m: 4, width_m: 1.6, needs_power: false, end_date: null });
  await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg).toContainText('Alle 2 Gefährte passen in die Halle. Jedes behält einen Weg zur Fahrstraße.');
  await dlg.getByRole('button', { name: 'Einstellen' }).click();
  await expect.poll(() => w.writes.length).toBe(2);
  // Keines steht hinter der Wand: weder auf C1 noch auf freier Fläche dort.
  for (const x of w.writes) expect(x[1].geometry.y + x[1].geometry.h / 2 > 4.95).toBe(true);
});

test('Abstand: only the two settings go to the server, with the revision; the plan is not sent', async ({ page }) => {
  const w = world();
  const sent = [];
  w.overrides['/halls/1/settings'] = (route) => {
    sent.push([route.request().method(), route.request().postDataJSON()]);
    w.hall.geometry.settings = { ...(w.hall.geometry.settings || {}), ...sent[sent.length - 1][1].settings }; w.hall.rev = 4;
    return w.json(route, 200, { id: 1, rev: 4 });
  };
  const requests = await open(page, w);
  await page.locator('.hv-head button', { hasText: 'Abstand' }).click();
  const dlg = page.locator('dialog[open]').first();
  await dlg.locator('label[for="f_buffer"]').click();
  await expect(dlg.locator('#f_buffer')).toBeChecked();
  await dlg.getByLabel('Abstand (m)').fill('0.5');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toEqual(['PUT', { settings: { buffer: true, bufferM: 0.5 }, rev: 3 }]);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  expect(writesOf(requests)).toEqual(['PUT /halls/1/settings']);
});

test('Abstand: a failure of the server and a gateway in its place are named in German, and the form stays open', async ({ page }) => {
  const w = world(), form = page.locator('dialog[open]').first();
  const answers = [(route) => w.json(route, 500, { error: 'could not update hall' }), (route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad Gateway</h1>' }), (route) => w.json(route, 200, { status: 'ok', rev: 4 })];
  w.overrides['/halls/1/settings'] = (route) => answers.shift()(route);
  await open(page, w);
  await page.locator('.hv-buffer').click();
  for (const says of ['Der Server meldet einen Fehler', 'Keine Antwort vom Server']) {
    await form.getByRole('button', { name: 'Speichern' }).click();
    await expect(form.locator('.form-error')).toHaveText(says);
  }
  await form.getByRole('button', { name: 'Speichern' }).click();
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});
test('Abstand: the form sends the revision it opened with, also after the plan was reloaded under it', async ({ page }) => {
  const w = world();
  const sent = [];
  w.overrides['/halls/1/settings'] = (route) => {
    const b = route.request().postDataJSON(); sent.push(b);
    if (b.rev !== w.hall.rev) return w.json(route, 409, { error: 'the hall layout was changed in the meantime', rev: w.hall.rev });
    return w.json(route, 200, { status: 'ok', rev: w.hall.rev + 1 });
  };
  await open(page, w);
  await page.locator('.hv-head button', { hasText: 'Abstand' }).click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg.getByLabel('Abstand (m)')).toBeVisible();
  // Ein anderer ändert den Abstand; der Plan dahinter lädt neu, das Formular zeigt noch die alten Werte.
  w.hall.rev = 4;
  w.hall.geometry.settings = { buffer: true, bufferM: 1 };
  w.spots[1].geometry = { ...w.spots[1].geometry, y: 8.6 };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.pl-veh[data-spot="12"]')).toHaveAttribute('transform', 'translate(4.5 9.7) rotate(0)');
  await dlg.getByLabel('Abstand (m)').fill('0.5');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].rev).toBe(3);
  await expect(dlg.locator('.form-error')).toHaveText('Der Grundriss wurde inzwischen geändert. Bitte abbrechen und neu öffnen.');
});

test('touch: after a pinch the finger that stays goes on moving the view', async ({ page }) => {
  const w = world();
  await open(page, w);
  const p = await at(page, 12, 3);
  const shift = () => page.evaluate(() => document.querySelector('.hv-svg .pl-world').getAttribute('transform').match(/matrix\(([^)]+)\)/)[1].split(' ').map(Number).slice(4));
  const touch = (type, id, x, y) => page.evaluate(([type, id, x, y]) => {
    document.querySelector('.hv-svg').dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: x, clientY: y, bubbles: true, cancelable: true }));
  }, [type, id, x, y]);
  await touch('pointerdown', 1, p[0], p[1]);
  await touch('pointerdown', 2, p[0] + 100, p[1]);
  await touch('pointerup', 2, p[0] + 100, p[1]);
  const before = await shift();
  await touch('pointermove', 1, p[0] + 40, p[1] + 30);
  const after = await shift();
  expect([Math.round(after[0] - before[0]), Math.round(after[1] - before[1])]).toEqual([40, 30]);
  await touch('pointerup', 1, p[0] + 40, p[1] + 30);
  // Der übrige Finger hat weder etwas angetippt noch aufgenommen.
  await expect(page.locator('.hv-detail')).toBeHidden();
});

test('move: an empty spot says that nobody stands on it, on the move and on its undo', async ({ page }) => {
  const w = world();
  w.spots[0] = spot(11, null, 'Lager', 1, 1, { label: 'Lager', vehicle_label: null, person_id: null, person_name: null });
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Lager' }).click();
  await page.locator('.hv-act-move').click();
  await page.locator('.hv-sugg-btn').first().click();
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  // Ohne Gefährt geht kein `vehicle_id` mit; ausgelassen hieße es „nicht prüfen“.
  expect(w.writes[0][2]).toEqual({ geometry: { x: 9.5, y: 8.4, w: 6, h: 2.2, rot: 0, status: 'busy' }, expect_version: V0, expect_empty: true, hall_rev: 3 });
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect.poll(() => w.writes.length).toBe(2);
  expect(w.writes[1][2]).toMatchObject({ geometry: { x: 1, y: 1 }, expect_empty: true, hall_rev: 3 });
  expect(w.writes[1][2]).not.toHaveProperty('vehicle_id');
});

test('move: no undo when a wall was published where the vehicle stood', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  await page.locator('.hv-act-move').click();
  await page.locator('.hv-sugg-btn').first().click();
  await expect(page.locator('.hv-mode-why')).toHaveText('Platz A2');
  // Solange die Wahl offen ist, wird ein Grundriss mit einer Wand quer über die alte Stelle
  // veröffentlicht, und der Plan lädt neu.
  w.hall.rev = 4;
  w.hall.geometry.excl.push({ kind: 'wall', x: 3, y: 0.5, w: 0.4, h: 3, rot: 0 });
  w.spots[1].geometry = { ...w.spots[1].geometry, y: 8.6 };
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(page.locator('.pl-veh[data-spot="12"]')).toHaveAttribute('transform', 'translate(4.5 9.7) rotate(0)');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(() => w.writes.length).toBe(1);
  expect(w.writes[0][2].hall_rev).toBe(4);
  // Der Zug gilt; zurück in die Wand führt kein Weg.
  await expect(page.locator('.toast')).toContainText('Demo Hobby umgesetzt');
  await expect(page.locator('.toast button', { hasText: 'Rückgängig' })).toHaveCount(0);
});

const extra = (id, label) => ({ id, label, type: 'PKW', person_id: id, person_name: 'Demo Person ' + id, length_m: 4, width_m: 1.6, needs_power: false, end_date: null });
async function runAll(page, n) {
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg).toContainText('Alle ' + n + ' Gefährte passen in die Halle.');
  await dlg.getByRole('button', { name: 'Einstellen' }).click();
}

test('remove: the delete names the stand and the vehicle; a spot changed since stays', async ({ page }) => {
  const w = world();
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  // Jemand anderes setzt das Gefährt um, bevor hier gedrückt wird.
  w.spots[0].geometry = { x: 12, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' };
  w.spots[0].updated_at = '2026-12-10T11:59:00.654321Z';
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.toast')).toContainText('Der Stellplatz wurde inzwischen geändert – Plan neu geladen');
  expect(w.writes).toEqual([['remove', 11, { expect_placeable: true, expect_away: false, expect_version: V0, vehicle_id: 1 }]]);
  await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveAttribute('transform', 'translate(15 2.1) rotate(0)');
  await expect(page.locator('.toast button', { hasText: 'Rückgängig' })).toHaveCount(0);
});

// Der Server wurde auf eine ältere Version zurückgestellt, die Seite ist noch die neue. Er lehnt
// ab, was er nicht kennt, statt es zu übergehen: keine Bedingung und kein Symbol gehen verloren.
test('a server of an older version refuses what it does not know, and the page says so', async ({ page }) => {
  const w = world(), toast = page.locator('#toast'), sent = [];
  w.unplaced.push(extra(4, 'Demo MG'));
  const refuse = (route) => { sent.push(route.request().postDataJSON()); return w.json(route, 400, { error: 'Der Server konnte die Anfrage nicht lesen. Bitte die Seite neu laden.' }); };
  const place = w.overrides['/halls/1/placements'];
  w.overrides['/halls/1/placements'] = (route) => (w.older ? refuse(route) : place(route));
  w.overrides['/halls/1/spots/geometry'] = w.overrides['/vehicles/1/planner'] = w.overrides['/vehicles/1/dimensions'] = refuse;
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
  // Auch eine, deren Plan sich nicht von dem der neuen unterscheidet.
  await page.locator('.hv-power input').click();
  await expect(toast).toContainText('Auf dem Server läuft inzwischen eine andere Version, bitte die Seite neu laden');
  await toast.waitFor({ state: 'hidden' });
  w.older = true; sent.length = 0;
  await page.locator('.hv-power input').click();
  await expect(toast).toContainText('Auf dem Server läuft inzwischen eine andere Version, bitte die Seite neu laden');
  await expect(page.locator('.hv-power input')).not.toBeChecked();
  await page.locator('.hv-act-remove').click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent).toEqual([{ needs_power: true, partial: true }, { remove: [{ id: 11, expect_version: V0, vehicle_id: 1, expect_away: false, expect_placeable: true }] }]);
  await expect(page.locator('.pl-veh[data-spot="11"]')).toHaveCount(1);
  const says = 'Auf dem Server läuft inzwischen eine andere Version, bitte die Seite neu laden';
  await page.locator('.hv-acts button', { hasText: 'Maße' }).click();
  await page.fill('#f_height_m', '2.4');
  await page.locator('#modal-submit').click();
  await expect(page.locator('dialog[open]').first()).toContainText(says);
  await page.keyboard.press('Escape');
  await page.locator('#confirm-ok').click();
  await runAll(page, 2);
  await expect(toast).toContainText('2 Gefährte konnten nicht gespeichert werden. ' + says);
  // Eingestellt, solange der Server noch der neue war, und erst danach zurückgenommen.
  w.older = false;
  await page.reload();
  await runAll(page, 2);
  await expect(toast).toContainText('2 Gefährte eingestellt');
  w.older = true;
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect(toast).toContainText('2 Gefährte konnten nicht zurückgenommen werden. ' + says);
});

test('remove: an empty spot is deleted on the condition that it is still empty', async ({ page }) => {
  const w = world();
  w.spots[0] = spot(11, null, 'Lager', 1, 1, { label: 'Lager', vehicle_label: null, person_id: null, person_name: null });
  await open(page, w);
  await page.locator('.hv-row', { hasText: 'Lager' }).click();
  await page.locator('.hv-act-remove').click();
  await expect(page.locator('.pl-veh')).toHaveCount(1);
  expect(w.writes).toEqual([['remove', 11, { expect_version: V0, expect_empty: true }]]);
});

test('place all: undo leaves a vehicle that someone moved since, takes the others back and says so', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await runAll(page, 2);
  await expect(page.locator('.pl-veh')).toHaveCount(4);
  await expect(page.locator('.toast')).toContainText('2 Gefährte eingestellt');
  // Jemand anderes setzt das zweite Gefährt um: gleicher Platz-Datensatz, neuer Stand.
  const moved = w.spots.find((x) => x.id === 21);
  moved.geometry = { ...moved.geometry, x: moved.geometry.x + 0.5 };
  moved.updated_at = '2026-12-10T12:00:01.000001Z';
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect(page.locator('.toast')).toContainText('1 Gefährt konnte nicht zurückgenommen werden');
  // Der Stand ist der aus der Antwort auf das Einstellen.
  expect(w.writes.filter((x) => x[0] === 'remove')).toEqual([['remove', 20, { expect_placeable: true, expect_away: false, expect_version: V0, vehicle_id: 3 }], ['remove', 21, { expect_placeable: true, expect_away: false, expect_version: V0, vehicle_id: 4 }]]);
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  await expect(page.locator('.pl-veh[data-spot="21"]')).toHaveCount(1);
});

test('place all: undo sends the version of the placement answer, also when the plan could not be reloaded', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  const place = w.overrides['/halls/1/placements'];
  // Nach dem Einstellen lädt der Plan nicht: die Ansicht kennt die neuen Plätze nur aus den Antworten.
  w.overrides['/halls/1/placements'] = (route) => { w.failPlan = true; return place(route); };
  await open(page, w);
  await runAll(page, 2);
  await expect(page.locator('.toast')).toContainText('2 Gefährte eingestellt');
  await expect(page.locator('.pl-veh')).toHaveCount(2);
  // Jede Anfrage nennt die Halle, für die der Weg hinaus gilt, samt den schon eingestellten, und die Maße.
  const placed = w.writes.filter((x) => x[0] === 'place').map((x) => x[1]);
  expect(placed.map((b) => b.spots_seen.map((x) => [x.id, x.version]))).toEqual([[[11, V0], [12, V0]], [[11, V0], [12, V0], [20, V0]]]);
  expect(placed[0].spots_seen[0]).toEqual({ id: 11, version: V0, x: 1, y: 1, w: 6, h: 2.2, rot: 0 });
  expect(placed[0].expect_size).toEqual({ length_m: 4.2, width_m: 1.7 });
  // Jemand anderes setzt das zweite Gefährt um: gleiches Gefährt, neuer Stand.
  const moved = w.spots.find((x) => x.id === 21);
  moved.geometry = { ...moved.geometry, x: moved.geometry.x + 0.5 };
  moved.updated_at = '2026-12-10T12:00:01.000001Z';
  w.failPlan = false;
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect(page.locator('.toast')).toContainText('1 Gefährt konnte nicht zurückgenommen werden');
  expect(w.writes.filter((x) => x[0] === 'remove')).toEqual([['remove', 20, { expect_placeable: true, expect_version: V0, vehicle_id: 3 }], ['remove', 21, { expect_placeable: true, expect_version: V0, vehicle_id: 4 }]]);
  expect(w.spots.map((x) => x.id)).toEqual([11, 12, 21]);
});

test('place all: placements whose answer names no version are not deleted, and the message says so', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  // Ein Server, der den Stand noch nicht nennt.
  w.overrides['/halls/1/placements'] = (route) => {
    const b = route.request().postDataJSON(); w.writes.push(['place', b]);
    const v = w.unplaced.find((x) => x.id === b.vehicle_id); w.unplaced = w.unplaced.filter((x) => x !== v);
    const id = w.nextSpot++; w.spots.push(spot(id, v.id, v.label, 0, 0, { geometry: b.geometry, vehicle_type: v.type, length_m: v.length_m, width_m: v.width_m }));
    return w.json(route, 201, { id, hall_id: 1 });
  };
  await open(page, w);
  await runAll(page, 2);
  await expect(page.locator('.toast')).toContainText('2 Gefährte eingestellt. Zurücknehmen ist hier nicht möglich');
  await expect(page.locator('.pl-veh')).toHaveCount(4);
  await expect(page.locator('.toast button', { hasText: 'Rückgängig' })).toHaveCount(0);
  expect(w.writes.map((x) => x[0])).toEqual(['place', 'place']);
});

test('place all: with only some versions known, undo takes those back and counts the rest as kept', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  const place = w.overrides['/halls/1/placements'];
  let n = 0;
  w.overrides['/halls/1/placements'] = async (route) => {
    if (++n !== 2) return place(route);
    const b = route.request().postDataJSON(); w.writes.push(['place', b]);
    const v = w.unplaced.find((x) => x.id === b.vehicle_id); w.unplaced = w.unplaced.filter((x) => x !== v);
    const id = w.nextSpot++; w.spots.push(spot(id, v.id, v.label, 0, 0, { geometry: b.geometry, vehicle_type: v.type, length_m: v.length_m, width_m: v.width_m }));
    return w.json(route, 201, { id, hall_id: 1 });
  };
  await open(page, w);
  await runAll(page, 2);
  await expect(page.locator('.toast')).toContainText('2 Gefährte eingestellt. 1 davon lässt sich nicht zurücknehmen');
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect(page.locator('.toast')).toContainText('1 Gefährt konnte nicht zurückgenommen werden');
  expect(w.writes.filter((x) => x[0] === 'remove')).toEqual([['remove', 20, { expect_placeable: true, expect_away: false, expect_version: V0, vehicle_id: 3 }]]);
  await expect(page.locator('.pl-veh[data-spot="21"]')).toHaveCount(1);
});

test('place all: leaving the hall closes the open question, and nothing is written', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  const requests = await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  await expect(page.locator('#confirm[open]')).toContainText('Alle 2 Gefährte passen in die Halle.');
  // „Zurück“ im Browser: die Ansicht wird abgeräumt, während die Frage offen ist.
  await page.evaluate(() => { location.hash = '#/persons'; });
  await expect(page.locator('.hv')).toHaveCount(0);
  await expect(page.locator('#confirm[open]')).toHaveCount(0);
  // Auch ein Druck auf den Knopf der abgeräumten Frage schreibt nichts mehr.
  await page.evaluate(() => document.getElementById('confirm-ok').click());
  await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  expect(writesOf(requests)).toEqual([]);
});

test('place all: an answer of yes that arrives after the hall was left writes nothing', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  const requests = await open(page, w);
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  await expect(page.locator('#confirm[open]')).toContainText('Alle 2 Gefährte passen in die Halle.');
  // Im selben Takt: die Ansicht geht, und der Knopf wird gedrückt, bevor die Frage als
  // geschlossen gemeldet ist.
  await page.evaluate(() => new Promise((done) => {
    window.addEventListener('hashchange', () => { queueMicrotask(() => { document.getElementById('confirm').showModal(); document.getElementById('confirm-ok').click(); done(); }); }, { once: true });
    location.hash = '#/persons';
  }));
  await expect(page.locator('.hv')).toHaveCount(0);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  expect(writesOf(requests)).toEqual([]);
});

test('place all: a vehicle moved while the run was still going is refused on undo and stays', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'));
  const place = w.overrides['/halls/1/placements'];
  let n = 0;
  w.overrides['/halls/1/placements'] = (route) => {
    // Mit der zweiten Anfrage steht das erste Gefährt schon woanders, mit neuem Stand.
    if (++n === 2) { const s = w.spots.find((x) => x.id === 20); s.geometry = { ...s.geometry, x: s.geometry.x + 0.5 }; s.updated_at = '2026-12-10T12:00:01.000001Z'; }
    return place(route);
  };
  await open(page, w);
  await runAll(page, 2);
  await expect(page.locator('.pl-veh')).toHaveCount(4);
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect(page.locator('.toast')).toContainText('1 Gefährt konnte nicht zurückgenommen werden');
  // Der neue Stand aus dem Plan würde die Bedingung erfüllen; genannt wird der aus der Antwort,
  // und den lehnt der Server ab.
  expect(w.writes.filter((x) => x[0] === 'remove')).toEqual([['remove', 20, { expect_placeable: true, expect_away: false, expect_version: V0, vehicle_id: 3 }], ['remove', 21, { expect_placeable: true, expect_away: false, expect_version: V0, vehicle_id: 4 }]]);
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  await expect(page.locator('.pl-veh[data-spot="20"]')).toHaveCount(1);
});

// Zurückgenommen heißt: der Platz ist weg UND das Gefährt steht wieder unter „Nicht platziert“.
// Ein Entfernen ohne Antwort und ein abgelehntes gehen beide durch diese Prüfung; offen ist
// danach nur, was ohne Antwort blieb.
const OPEN1 = 'Bei 1 Gefährt ist offen, ob es zurückgenommen wurde – bitte im Plan prüfen', KEPT1 = '1 Gefährt konnte nicht zurückgenommen werden';
const NONE = 'Keine Antwort vom Server. ', CHANGED1 = 'Der Stellplatz wurde inzwischen geändert. ' + KEPT1; // davor steht, warum
for (const [what, status, gone, free, reloads, text, left] of [
  ['without an answer, spot gone and vehicle unplaced again: taken back', 0, true, true, true, null, 2],
  ['without an answer, the reload fails too: open', 0, true, true, false, OPEN1, 4],
  ['without an answer, spot gone but the vehicle stands in another hall: open', 0, true, false, true, OPEN1, 2],
  ['without an answer, the spot still stands: open, the delete may yet arrive', 0, false, false, true, OPEN1, 3],
  ['refused, someone else took the vehicle off the plan: taken back', 409, true, true, true, null, 2],
  ['refused, the vehicle stands in another hall: kept', 409, true, false, true, KEPT1, 2],
]) {
  test('place all: an undo delete ' + what, async ({ page }) => {
    const w = world();
    w.unplaced.push(extra(4, 'Demo MG'));
    const remove = w.overrides['/halls/1/spots/geometry'];
    w.overrides['/halls/1/spots/geometry'] = (route) => {
      if (route.request().postDataJSON().remove[0].id !== 21) return remove(route);
      w.writes.push(['lost']);
      if (gone) w.spots = w.spots.filter((x) => x.id !== 21);
      if (free) w.unplaced.push(extra(4, 'Demo MG'));
      w.failPlan = !reloads;
      return status ? w.json(route, status, { error: 'the spot is gone', code: 'changed', id: 21 }) : route.abort();
    };
    await open(page, w);
    await runAll(page, 2);
    await expect(page.locator('.pl-veh')).toHaveCount(4);
    await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
    await expect.poll(() => w.writes.filter((x) => x[0] === 'lost').length).toBe(1);
    await expect(page.locator('.pl-veh')).toHaveCount(left);
    if (text) await expect(page.locator('.toast')).toContainText(text);
    else {
      // Nichts zu melden: die Ansicht zeigt beide wieder unter „Nicht platziert“.
      await expect(page.locator('.hv-tab', { hasText: 'Nicht platziert' })).toContainText('2');
      await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
      await expect(page.locator('.toast').filter({ hasText: 'offen, ob' })).toHaveCount(0);
    }
    if (text !== KEPT1) await expect(page.locator('.toast').filter({ hasText: 'nicht zurückgenommen' })).toHaveCount(0);
    if (text !== OPEN1) await expect(page.locator('.toast').filter({ hasText: 'offen, ob' })).toHaveCount(0);
  });
}

// Die Halle verlassen: Die laufende Anfrage darf enden, eine weitere beginnt nicht. Was eingestellt ist, lässt
// sich zurücknehmen wie jeder Schritt; das Entfernen davor käme sonst nicht mehr daran vorbei.
test('place all: leaving the hall during the run starts no further placement; what was placed and the step before go back', async ({ page }) => {
  const w = world(), [held, go] = hold(), sent = versioned(w), start = standing(w);
  await open(page, w);
  await STEPS.off(page);
  w.unplaced.push(extra(4, 'Demo MG')); // kommt nach Demo Hobby an die Reihe
  await reloaded(page);
  await expect(page.getByRole('tab', { name: /^Nicht platziert/ })).toContainText('3');
  w.late = (n) => (n === 3 ? held : null);
  await runAll(page, 3);
  await expect.poll(() => sent.slice(1).map((x) => x.vehicle_id)).toEqual([3, 1]);
  await leaveTo(page, '#/persons');
  const said = await listen(page);
  go();
  await expect(page.locator('#toast')).toContainText('Abgebrochen: 2 von 3 Gefährten eingestellt');
  await pause(page);
  expect(sent.length).toBe(3);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(6);
  await expect.poll(said, { timeout: 15000 }).toContain('Entfernen von Demo Hobby zurückgenommen');
  expect(await said()).toContain('Einstellen von 2 Gefährten zurückgenommen');
});
test('place all: left while the last one is on its way, nothing is cut short', async ({ page }) => {
  const w = world(), [held, go] = hold(), sent = versioned(w);
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  w.late = (n) => (n === 2 ? held : null);
  await runAll(page, 2);
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons');
  const said = await listen(page);
  go();
  await expect(page.locator('#toast').getByRole('button', { name: 'Rückgängig' })).toBeVisible();
  expect((await said()).join()).toMatch(/2 Gefährte eingestellt/);
  expect((await said()).join()).not.toMatch(/Abgebrochen/);
});
test('place all: refused after the hall was left, that is said and named', async ({ page }) => {
  const w = world(), [held, go] = hold(), sent = versioned(w);
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  w.gate = (n, route) => (n === 2 ? held.then(() => w.json(route, 409, { error: 'layout changed', code: 'layout_changed' })).then(() => true) : null);
  await runAll(page, 2);
  await expect.poll(() => sent.length).toBe(2);
  await leaveTo(page, '#/persons');
  const said = await listen(page);
  go();
  await expect.poll(said).toContain('Alle einstellen: Der Grundriss wurde inzwischen geändert. 1 von 2 Gefährten eingestellt');
  await expect(page.locator('#toast')).toContainText('1 Gefährt eingestellt', { timeout: 15000 });
  await expect(page.locator('#toast').getByRole('button', { name: 'Rückgängig' })).toBeVisible();
});
test('place all: the hall is deleted during the run, and only the page says so', async ({ page }) => {
  const w = world(), [held, go] = hold(), sent = versioned(w), gone = deletable(w);
  w.unplaced.push(extra(4, 'Demo MG'), extra(5, 'Demo Mini'));
  await open(page, w);
  w.gate = (n, route) => (n === 2 ? held.then(() => w.json(route, 404, { error: 'hall not found' })).then(() => true) : null);
  await runAll(page, 3);
  await expect.poll(() => sent.length).toBe(2);
  const said = await listen(page);
  gone(); go();
  await saysGone(page);
  await pause(page, 400);
  expect(await said()).toEqual([]);
});
// Ist niemand mehr angemeldet, lässt sich hier nichts zurücknehmen. Warum es nicht weiterging, sagt bei einer
// abgelaufenen Sitzung die App.
for (const [what, own, says] of [
  ['the session ends', false, ['Sitzung abgelaufen – bitte erneut anmelden.', 'Abgebrochen: 1 von 3 Gefährten eingestellt']],
  ['the user signs out', true, ['Alle einstellen: 1 Gefährt konnte nicht gespeichert werden', 'Abgebrochen: 1 von 3 Gefährten eingestellt']],
]) test('place all: ' + what + ' during the run, it says how many were placed and offers no way back', async ({ page }) => {
  const w = world(), [held, go] = hold(), sent = versioned(w);
  w.unplaced.push(extra(4, 'Demo MG'), extra(5, 'Demo Mini'));
  w.overrides['/auth/logout'] = { status: 'ok', ended: true };
  await page.clock.install();
  await open(page, w);
  w.gate = (n, route) => (n === 2 ? held.then(() => w.json(route, 401, { error: 'not authenticated', code: 'no_session' })).then(() => true) : null);
  await runAll(page, 3);
  await expect.poll(() => sent.length).toBe(2);
  if (own) { await leaveTo(page, '#/persons'); await signOut(page); }
  const heard = await listen(page), before = (await heard()).length, said = async () => (await heard()).slice(before);
  go();
  await expect(page.locator('#login-view')).toBeVisible();
  await expect.poll(async () => (await said()).length).toBeGreaterThan(0);
  await pause(page); // bis alles beantwortet ist
  await page.clock.runFor(20000);
  await expect.poll(said).toEqual(says);
  expect(sent.length).toBe(2);
});

for (const [stays, says] of [[null, 'Einstellen von 2 Gefährten zurückgenommen'], ['how many stay', 'Einstellen von 2 Gefährten zurücknehmen: ' + CHANGED1], ['how many are open', 'Einstellen von 2 Gefährten zurücknehmen: ' + NONE + OPEN1 + AGAIN]]) test('place all: undo pressed after the hall was left takes them back' + (stays ? ', and says ' + stays : ''), async ({ page }) => {
  const w = world(), toast = page.locator('#toast'), moved = stays === 'how many stay', lost = stays === 'how many are open';
  w.unplaced.push(extra(4, 'Demo MG'));
  const remove = w.overrides['/halls/1/spots/geometry'];
  w.overrides['/halls/1/spots/geometry'] = (route) => {
    const { id } = route.request().postDataJSON().remove[0];
    if (!lost || id !== 20) return remove(route);
    w.writes.push(['remove', id]);
    return route.abort();
  };
  await open(page, w);
  await runAll(page, 2);
  await expect(toast).toContainText('2 Gefährte eingestellt');
  await leaveTo(page, '#/persons');
  if (moved) w.spots.find((x) => x.id === 20).updated_at = '2026-12-10T12:00:01.000001Z';
  // Der Hinweis gehört der App und steht noch da.
  await toast.getByRole('button', { name: 'Rückgängig' }).click();
  await expect(toast).toHaveText(says);
  expect(w.writes.filter((x) => x[0] === 'remove').map((x) => x[1])).toEqual([20, 21]);
  expect(w.spots.map((x) => x.id)).toEqual(stays ? [11, 12, 20] : [11, 12]);
});

test('place all: one of two is taken back, the other one stays without an answer: pressed again, only that one is sent', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await STEPS.all(page);
  w.gate = (n, route) => (n === 4 ? route.abort().then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Einstellen von 2 Gefährten zurücknehmen: ' + NONE + OPEN1 + AGAIN);
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  expect(sent.length).toBe(4);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.slice(4).map((b) => b.remove[0].vehicle_id)).toEqual([sent[3].remove[0].vehicle_id]);
});
// Beim ersten Mal ausgeführt, nur weiß das niemand: Dann sagt eine Ablehnung nichts, bis ein Plan es zeigt.
test('place all: taken back without an answer, then refused, and the plan cannot be read: that stays open, and later the step before goes back as well', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  await page.clock.setFixedTime(Date.now()); // das Angebot des Schritts davor läuft unterdessen nicht ab
  await open(page, w);
  await STEPS.off(page); await STEPS.all(page);
  const n = sent.length, name = 'Einstellen von 2 Gefährten zurücknehmen: ';
  w.late = (k, route) => (k > n && k <= n + 2 ? route.abort().then(() => true) : null);
  w.failPlan = true;
  const said = await listen(page);
  for (let i = 1; i <= 2; i++) {
    await page.keyboard.press('Control+z');
    await expect.poll(() => sent.length).toBe(n + 2 * i);
    await expect(toast).toBeVisible();
    await expect(toast).toHaveText(name + (i > 1 ? 'Der Stellplatz wurde inzwischen geändert. ' : NONE) + 'Bei 2 Gefährten ist offen, ob sie zurückgenommen wurden – bitte im Plan prüfen' + AGAIN);
  }
  w.failPlan = false;
  const [held, go] = hold(); w.gate = (k) => (k === n + 5 ? held : null); // bis beides gedrückt ist: Der Fehler löst den Hinweis davor sonst ab
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z'); // und das Entfernen davor
  go();
  await expect.poll(() => standing(w)).toEqual(start);
  expect(await said()).toContain('Die Gefährte stehen schon nicht mehr im Plan');
  expect((await said()).join()).not.toContain('konnte');
});
// Beim zweiten Mal endet es schon beim ersten Gefährt. Auch von den anderen, die nicht mehr gesendet werden,
// weiß der Schritt davor dann, welchen Platz sie verlassen haben.
test('place all: taken back without an answer, then the sign-in is not confirmed, and the plan shows them off: the step before goes back as well', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  await page.clock.setFixedTime(Date.now());
  await open(page, w);
  await STEPS.groupOff(page); await STEPS.all(page);
  const n = sent.length, all = Object.keys(standing(w)).length;
  w.late = (k, route) => (k > n && k <= n + all ? route.abort().then(() => true) : null);
  w.gate = (k, route) => (k === n + all + 1 ? w.json(route, 412, { error: 'not confirmed' }).then(() => true) : null);
  w.failPlan = true;
  await page.keyboard.press('Control+z');
  await expect(toast).toContainText('ist offen, ob sie zurückgenommen wurden');
  expect(sent.length).toBe(n + all);
  w.failPlan = false;
  await page.keyboard.press('Control+z');
  await expect(page.locator('.pl-veh')).toHaveCount(0);
  expect(sent.length).toBe(n + all + 1);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
});
test('place all: one was taken back without an answer, the other one is refused: that is said, and not offered again', async ({ page }) => {
  const w = world(), sent = versioned(w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await STEPS.all(page);
  w.late = (n, route) => (n === 3 ? route.abort().then(() => true) : null);
  w.gate = (n, route) => (n === 4 ? w.json(route, 409, { error: 'the spot was changed in the meantime', code: 'changed' }).then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText(CHANGED1);
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  expect(sent.length).toBe(4);
});
test('place all: two are refused for different reasons: both are named', async ({ page }) => {
  const w = world(); versioned(w);
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await STEPS.all(page);
  w.gate = (n, route) => (n >= 3 ? w.json(route, 409, { error: 'refused', code: n === 3 ? 'changed' : 'away' }).then(() => true) : null);
  await page.keyboard.press('Control+z');
  await expect(page.locator('#toast')).toHaveText('Der Stellplatz wurde inzwischen geändert. Ein Gefährt ist inzwischen kurz weg, sein Platz ist gehalten. 2 Gefährte konnten nicht zurückgenommen werden');
});
test('place all: one is refused and the other one stays without an answer: each of the two notices says why', async ({ page }) => {
  const w = world(); versioned(w);
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await STEPS.all(page);
  w.gate = (n, route) => (n === 3 ? w.json(route, 409, { error: 'the spot was changed in the meantime', code: 'changed' }).then(() => true) : n === 4 ? route.abort().then(() => true) : null);
  const said = await listen(page);
  await page.keyboard.press('Control+z');
  await expect.poll(async () => (await said()).slice(-2), { timeout: 15000 }).toEqual([CHANGED1, 'Einstellen von 2 Gefährten zurücknehmen: ' + NONE + OPEN1 + AGAIN]);
});
for (const [what, both, says] of [['one of them moved', false, STANDS('Umsetzen von Demo MG') + '. ' + KEPT1],
  ['both moved together', true, 'Zuerst die spätere Änderung zurücknehmen („Verschieben rückgängig“ in der Hallenansicht). 2 Gefährte konnten nicht zurückgenommen werden']])
  test('place all, then ' + what + ', which cannot be taken back: the run says once that a later change stands', async ({ page }) => {
    const w = world(), sent = versioned(w);
    w.unplaced.push(extra(4, 'Demo MG'));
    await open(page, w);
    await STEPS.all(page);
    await pickTwo(page, 'Demo MG', both && 'Demo Käfer');
    if (both) await STEPS.group(page);
    else await step(page, async () => { await page.locator('.hv-act-move').click(); await page.locator('.hv-sugg-btn').first().click(); await page.locator('.hv-mode-ok').click(); });
    const said = await listen(page), go = refuseThird(w, OCCUPIED, 4);
    await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
    go();
    await expect.poll(async () => (await said()).at(-1), { timeout: 15000 }).toBe(says);
    expect(sent.length).toBe(both ? 4 : 5);
  });
test('place all, then one of them moved: taking the move back hangs, so the run is offered again for that one', async ({ page }) => {
  const w = world(), sent = versioned(w), start = standing(w), toast = page.locator('#toast'), [held, go] = hold();
  await page.clock.install();
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await STEPS.all(page);
  await page.locator('.hv-row', { hasText: 'Demo MG' }).click();
  await step(page, async () => { await page.locator('.hv-act-move').click(); await page.locator('.hv-sugg-btn').first().click(); await page.locator('.hv-mode-ok').click(); });
  w.gate = (n) => (n === 4 ? held : null);
  await page.keyboard.press('Control+z'); await page.keyboard.press('Control+z');
  await expect.poll(() => sent.length).toBe(4);
  await page.clock.runFor(10000);
  await expect.poll(() => sent.length).toBe(5); // das andere, das nicht umgesetzt wurde
  await expect(toast).toHaveText('Einstellen von 2 Gefährten zurücknehmen: ' + NOT_BACK + OPEN_LATER + ' („Umsetzen von Demo MG“). ' + KEPT1 + AGAIN);
  go();
  await pause(page);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(6);
});
test('place all: taken back while nobody can say who is signed in, that is offered again and goes back later', async ({ page }) => {
  const w = world(), signIn = accounts(page, w), sent = versioned(w), start = standing(w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await STEPS.all(page);
  await signIn(1, 'Demo');
  w.check = (route) => w.json(route, 503, { error: 'nicht erreichbar' });
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Einstellen von 2 Gefährten zurücknehmen: Nicht ausgeführt: Der Server hat die Anmeldung gerade nicht bestätigt, bitte erneut versuchen. 2 Gefährte konnten nicht zurückgenommen werden' + AGAIN);
  expect(sent.length).toBe(2);
  w.check = null;
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  expect(sent.length).toBe(4);
});

for (const out of [false, true]) test('place all: ' + (out ? 'signed out during undo, no further one is taken back, and that is said' : 'leaving the hall during undo does not stop it'), async ({ page }) => {
  const w = world(), toast = page.locator('#toast');
  w.overrides['/auth/logout'] = { status: 'ok', ended: true };
  w.unplaced.push(extra(4, 'Demo MG'));
  const del = w.overrides['/halls/1/spots/geometry'];
  let go; const wait = new Promise((r) => { go = r; });
  let n = 0;
  w.overrides['/halls/1/spots/geometry'] = async (route) => { n++; await wait; return del(route); };
  await open(page, w);
  await runAll(page, 2);
  await expect(page.locator('.pl-veh')).toHaveCount(4);
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect.poll(() => n).toBe(1);
  if (out) {
    await page.locator('#menu-btn').click();
    await page.locator('.menu-item', { hasText: 'Abmelden' }).click();
    await expect(page.locator('#login-view')).toBeVisible();
  } else await leaveTo(page, '#/persons');
  go();
  await expect(toast).toHaveText('Einstellen von 2 Gefährten ' + (out ? 'zurücknehmen: Nicht ausgeführt: Hier ist niemand mehr angemeldet. ' + KEPT1 : 'zurückgenommen'));
  expect(w.writes.filter((x) => x[0] === 'remove').map((x) => x[1])).toEqual(out ? [20] : [20, 21]);
  expect(w.spots.map((x) => x.id)).toEqual(out ? [11, 12, 21] : [11, 12]);
});

for (const [how, says, answer] of [['whose answer is lost', 'Keine Verbindung zum Server', (route) => route.abort()], ['stored before an error of the server', 'Der Server meldet einen Fehler', (route, w) => w.json(route, 500, { error: 'could not place vehicle' })]]) test('place all: a placement ' + how + ' stops the run and is never undo\'s to delete', async ({ page }) => {
  const w = world();
  w.unplaced.push(extra(4, 'Demo MG'), extra(5, 'Demo Mini'));
  const place = w.overrides['/halls/1/placements'];
  let n = 0;
  w.overrides['/halls/1/placements'] = (route) => {
    if (++n !== 2) return place(route);
    // Der Server speichert, die Antwort kommt nicht an.
    const b = route.request().postDataJSON(); w.writes.push(['lost', b]);
    const v = w.unplaced.find((x) => x.id === b.vehicle_id); w.unplaced = w.unplaced.filter((x) => x !== v);
    w.spots.push(spot(w.nextSpot++, v.id, v.label, 0, 0, { geometry: b.geometry, vehicle_type: v.type, length_m: v.length_m, width_m: v.width_m }));
    return answer(route, w);
  };
  await open(page, w);
  await runAll(page, 3);
  await expect(page.locator('.toast').filter({ hasText: 'von 3' })).toContainText(says + '. Demo MG ist vielleicht trotzdem gespeichert, bitte im Plan prüfen. 1 von 3 Gefährten eingestellt – Plan neu geladen');
  // Das dritte wurde nicht mehr versucht.
  expect(w.writes.map((x) => x[0])).toEqual(['place', 'lost']);
  await expect(page.locator('.pl-veh')).toHaveCount(4);
  // Der Plan zeigt das zweite Gefährt genau dort; wer es hingestellt hat, ist nicht zu sagen.
  await page.locator('.toast button', { hasText: 'Rückgängig' }).click();
  await expect(page.locator('.pl-veh')).toHaveCount(3);
  expect(w.writes.filter((x) => x[0] === 'remove').map((x) => x[1])).toEqual([20]);
  await expect(page.locator('.pl-veh[data-spot="21"]')).toHaveCount(1);
});

test('Abstand: disabled with the reason when the stored layout cannot take settings; an empty one can', async ({ page }) => {
  const w = world();
  w.hall.geometry = [1];
  const requests = await open(page, w);
  const b = page.locator('.hv-head .hv-buffer');
  await expect(b).toBeVisible();
  await expect(b).toBeDisabled();
  await expect(b).toHaveAttribute('title', 'Der Grundriss muss zuerst im Editor übernommen werden');
  // Eine leere Altlast ([] oder null) nimmt der Server an: dort bleibt der Knopf.
  w.hall.geometry = [];
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(b).toBeEnabled();
  await expect(page.locator('.hv-head .hv-buffer')).not.toHaveAttribute('title', /.+/);
  expect(writesOf(requests)).toEqual([]);
});

// Zwischen Drücken und Loslassen neu geladen: gezeichnet ist der Plan dann neu, gemeint ist
// weiter das Gefährt unter dem Zeiger.
test('a press on a vehicle selects it, also when the plan is loaded again meanwhile', async ({ page }) => {
  const w = world();
  await open(page, w);
  const veh = page.locator('.hv-svg g[data-spot="11"]').first(), box = await veh.boundingBox();
  await veh.evaluate((n) => { window.before = n; });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => page.evaluate(() => window.before.isConnected)).toBe(false);
  await page.mouse.up();
  await expect(page.locator('.hv-detail h3')).toBeVisible();
  await expect(page.locator('.hv-row.on')).toHaveAttribute('data-spot', '11');
});

// Wer weitergeht, während die Halle noch lädt, bekommt sie nicht mehr eingehängt: keine
// weiteren Abfragen, kein Dialog des Editors auf der neuen Seite.
for (const [name, hash, later] of [['Hallenansicht', '#/hall/1', '/vehicles/unassigned'], ['Editor', '#/hall/1?grundriss=1', '/halls/1/draft']]) {
  test(name + ': wer während des Ladens weitergeht, bekommt die Halle nicht mehr eingehängt', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const w = world(), plan = { hall: w.hall, garage_name: 'Demo-Garage', spots: w.spots };
    let release; const held = new Promise(resolve => { release = resolve; });
    const requests = await mockUI(page, { role: 'admin', overrides: { ...w.overrides,
      '/halls/1/plan': async route => { await held; return w.json(route, 200, plan); },
      // Ein fremder Entwurf: der Editor fragte beim Einhängen, ob man ihn übernimmt.
      '/halls/1/draft': (route) => w.json(route, 200, { geometry: geometry(), draft: { by_id: 2, by_name: 'Anna', at: '2026-12-17T09:00:00Z', base_rev: 3 }, rev: 3 }) } });
    await page.goto(origin + '/' + hash);
    await expect.poll(() => requests.some(r => r.path === '/halls/1/plan')).toBe(true);
    await page.evaluate(() => { location.hash = '#/persons'; });
    await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
    const answered = page.waitForResponse(r => new URL(r.url()).pathname === '/api/halls/1/plan');
    release();
    await answered;
    // Zeit für alles, was die überholte Route nach der Antwort noch anstoßen würde.
    await page.waitForTimeout(500);
    expect(requests.filter(r => r.path === later)).toEqual([]);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(page.locator('.hv, .he')).toHaveCount(0);
    expect(await page.evaluate(() => location.hash)).toBe('#/persons');
  });
}

test('a tap in the middle of a vehicle that is away selects it', async ({ page }) => {
  const w = world(); w.spots[0].away = true;
  await open(page, w);
  const veh = page.locator('.pl-veh.is-away'), box = await veh.locator('.pl-veh-body').boundingBox();
  // Knapp neben der Mitte: dort liegt kein Zeichen, nur die Fläche des Gefährts.
  await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await expect(veh).toHaveClass(/is-sel/);
});

// ---------- ohne Verbindung ----------
// Fehlt das Netz, sagt der Hinweis das, statt ein Gefährt vielleicht gespeichert oder offen zu nennen. Ganz
// sicher ist es nicht, also wird der Server gefragt, sobald er wieder da ist.
// answer: was er dann zu einer Änderung ohne Antwort sagt. Es steht bereit, bevor die Verbindung zurück ist,
// denn die Ansicht liest und fragt von selbst.
async function offline(page, w, off, answer = () => ({ done: false })) {
  const ask = '**/spots/batches/**';
  if (off) await page.context().setOffline(true);
  await page.unroute(ask);
  await page.route(ask, (route) => (off ? route.abort('internetdisconnected') : w.json(route, 200, { batch_epoch: ++w.epoch, batch_seq: 0, ...answer() })));
  w.gate = off ? async (n, route) => { await route.abort('internetdisconnected'); return true; } : null;
  w.failPlan = off;
  if (!off) await page.context().setOffline(false);
}
const LATER = 'Bitte erneut versuchen, sobald sie wieder da ist';
const NO_NET = 'Keine Verbindung zum Server', NOT_READ = ' – der Plan konnte nicht neu geladen werden';
test('without a connection: a group move says so, and its undo is offered again', async ({ page }) => {
  const w = world(); versioned(w); const start = standing(w), toast = page.locator('#toast');
  await open(page, w);
  await step(page, () => DO.group(page));
  const moved = standing(w);
  await offline(page, w, true);
  await page.keyboard.press('Control+z');
  await expect(toast).toContainText(NO_NET + '. ' + LATER);
  // Erst die Antwort abwarten: Mit der Frage gilt nicht mehr, was vorher begonnen wurde, auch kein neuer Druck.
  const answered = page.waitForResponse('**/spots/batches/**');
  await offline(page, w, false);
  await answered;
  await expect(page.locator('.hv-offline')).toBeHidden();
  await expect(toast.locator('.toast-undo')).toBeVisible();
  expect(standing(w)).toEqual(moved);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
  await offline(page, w, true);
  await DO.group(page);
  await expect(toast).toHaveText(NO_NET + '. ' + LATER + NOT_READ);
  expect(standing(w)).toEqual(start);
});
// Der Browser irrt sich: Er meldet kein Netz, die Änderung kommt trotzdem an, nur ihre Antwort nicht.
test('without a connection, or so the browser says: a move that did arrive can still be taken back', async ({ page }) => {
  const w = world(); versioned(w); const start = standing(w), toast = page.locator('#toast');
  await open(page, w);
  await offline(page, w, true);
  w.gate = null; w.late = async (n, route) => { await route.abort(); return true; };
  await DO.group(page);
  await expect(toast).toContainText(NO_NET);
  await expect(toast).not.toContainText('nichts geändert');
  w.late = null;
  expect(standing(w)).not.toEqual(start);
  await offline(page, w, false, () => ({ done: true, versions: Object.fromEntries(w.spots.map((x) => [x.id, x.updated_at])), placed: [] }));
  // Die Ansicht liest selbst neu und fragt nach.
  await expect(page.locator('.hv-offline')).toBeHidden();
  await expect(page.locator('.hv-unarrange')).toBeVisible();
  await page.locator('.hv-unarrange').click();
  await expect.poll(() => standing(w)).toEqual(start);
});
test('without a connection: "Alle einstellen" stops and does not call a vehicle perhaps placed', async ({ page }) => {
  const w = world(); versioned(w);
  await open(page, w);
  w.unplaced.push(extra(4, 'Demo MG'));
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.reload();
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  const dlg = page.locator('dialog[open]').first();
  await expect(dlg).toContainText('Alle 2 Gefährte');
  await offline(page, w, true);
  await dlg.getByRole('button', { name: 'Einstellen' }).click();
  await expect(page.locator('#toast')).toHaveText(NO_NET + '. 0 von 2 Gefährten eingestellt' + NOT_READ);
});
test('without a connection: the undo of placements says what stays, and goes through later', async ({ page }) => {
  const w = world(); versioned(w); const start = standing(w), toast = page.locator('#toast');
  w.unplaced.push(extra(4, 'Demo MG'));
  await open(page, w);
  await runAll(page, 2);
  await expect(toast).toHaveText('2 Gefährte eingestellt' + AGAIN);
  await offline(page, w, true);
  await page.keyboard.press('Control+z');
  await expect(toast).toHaveText('Einstellen von 2 Gefährten zurücknehmen: ' + NO_NET + '. 2 Gefährte konnten nicht zurückgenommen werden' + AGAIN);
  await offline(page, w, false);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
});
test('without a connection: a step whose undo did not go out does not hold up the one before', async ({ page }) => {
  const w = world(); versioned(w); const start = standing(w), toast = page.locator('#toast');
  await open(page, w);
  await step(page, () => DO.move(page));
  await offline(page, w, true);
  await page.keyboard.press('Control+z');
  await expect(toast).toContainText('Keine Verbindung zum Server');
  await expect(toast).not.toContainText('offen');
  await offline(page, w, false);
  await page.keyboard.press('Control+z');
  await expect.poll(() => standing(w)).toEqual(start);
});

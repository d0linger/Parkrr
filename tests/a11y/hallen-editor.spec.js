// Grundriss-Editor (Dezember 2026): Entwurf, Werkzeuge, Übernehmen. Synthetische
// Antworten, kein Backend. Geprüft wird, was an den Server geht: der gültige Grundriss
// wird erst durch „Übernehmen“ ersetzt, bis dahin nur der Entwurf.
const { test, expect } = require('@playwright/test');
const { mockUI, origin } = require('./helpers/ui-fixture');

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: 'reduce' }); });

function world({ draft = null, rev = 3 } = {}) {
  const w = {
    hall: { id: 1, garage_id: 1, name: 'Halle Nord', sort_order: 0, rev,
      geometry: { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 3, load: 5,
        excl: [{ kind: 'stell', x: 1, y: 8, w: 3, h: 3.5, rot: 0, label: 'Stellplatz', zid: 'za1', name: 'A1' }] } },
    spots: [{ id: 11, hall_id: 1, label: 'Demo Hobby #1', geometry: { x: 1, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' }, vehicle_id: 1, vehicle_label: 'Demo Hobby', vehicle_type: 'Wohnwagen', person_id: 1, person_name: 'Demo Person', length_m: 6, width_m: 2.2 }],
    draft, drafts: [], applied: [], deleted: 0, applyStatus: 200,
  };
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  w.overrides = {
    '/garages/1/halls': [{ id: 1, garage_id: 1, name: 'Halle Nord', sort_order: 0, rev }],
    '/halls/1/plan': (route) => json(route, 200, { hall: w.hall, garage_name: 'Demo-Garage', spots: w.spots }),
    '/vehicles/unassigned': [], '/planner-icons': [],
    '/halls/1/draft': (route) => {
      const m = route.request().method();
      if (m === 'GET') return json(route, 200, w.draft ? w.draft : { geometry: null, rev });
      if (m === 'PUT') { const b = route.request().postDataJSON(); w.drafts.push(b); return json(route, 200, { status: 'ok' }); }
      w.deleted++; return json(route, 200, { status: 'ok' });
    },
    '/halls/1/draft/apply': (route) => { w.applied.push(route.request().postDataJSON()); return w.applyStatus === 200 ? json(route, 200, { status: 'ok', rev: rev + 1 }) : json(route, 409, { error: 'the hall layout was changed in the meantime', rev: rev + 1 }); },
  };
  return w;
}
async function open(page, w, { width = 1440, role = 'admin' } = {}) {
  await page.setViewportSize({ width, height: 900 });
  const requests = await mockUI(page, { role, overrides: w.overrides });
  await page.goto(origin + '/#/hall/1?grundriss=1');
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  return requests;
}
// Bildschirmpunkt eines Planpunkts in Metern.
const at = (page, x, y) => page.evaluate(([x, y]) => {
  const g = document.querySelector('.he-svg .pl-world').getAttribute('transform').match(/matrix\(([^)]+)\)/)[1].split(' ').map(Number);
  const r = document.querySelector('.he-svg').getBoundingClientRect();
  return [r.left + x * g[0] + g[4], r.top + y * g[3] + g[5]];
}, [x, y]);
async function drag(page, a, b) {
  const p = await at(page, ...a), q = await at(page, ...b);
  await page.mouse.move(p[0], p[1]); await page.mouse.down();
  await page.mouse.move((p[0] + q[0]) / 2, (p[1] + q[1]) / 2, { steps: 4 }); await page.mouse.move(q[0], q[1], { steps: 4 });
  await page.mouse.up();
}
const ready = (page) => expect(page.locator('.he-status')).toHaveText('Noch keine Änderung');
const liveWrites = (requests) => requests.filter((r) => r.method !== 'GET' && !r.path.startsWith('/halls/1/draft')).map((r) => r.method + ' ' + r.path);

test('a change goes to the draft only; apply sends the checked layout with the loaded revision', async ({ page }) => {
  const w = world();
  const requests = await open(page, w);
  await ready(page);
  await expect(page.locator('.he-apply')).toBeDisabled();
  await page.keyboard.press('z');
  await page.locator('.he-opts .hv-seg-btn', { hasText: 'Fahrstraße' }).click();
  await drag(page, [0.5, 5], [19.5, 7]);
  await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Fahrstraße');
  await expect(page.locator('.he-status')).toHaveText(/Entwurf gespeichert/);
  expect(w.drafts.length).toBeGreaterThan(0);
  const last = w.drafts[w.drafts.length - 1];
  expect(last.base_rev).toBe(3);
  expect(last.geometry.excl.map((e) => e.kind)).toEqual(['stell', 'lane']);
  expect(last.geometry.excl[1]).toMatchObject({ x: 0.5, y: 5, w: 19, h: 2 });
  expect(last.geometry.excl[0]).toMatchObject({ zid: 'za1', name: 'A1' });
  expect(liveWrites(requests)).toEqual([]);
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await expect(dlg).toContainText('Flächen: 1 → 2');
  await dlg.locator('.he-apply-ok').click();
  await expect.poll(() => w.applied.length).toBe(1);
  expect(w.applied[0].rev).toBe(3);
  expect(w.applied[0].geometry.excl).toHaveLength(2);
  await expect(page.locator('.hv')).toBeVisible();
});

test('places: one drag creates numbered places; a duplicate number is refused; undo takes them back', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await page.keyboard.press('p');
  await drag(page, [5, 8], [17, 11.5]);
  await expect(page.locator('#modal-title')).toHaveText(/Plätze erzeugen · 12,0 × 3,5 m/);
  // A ist vergeben (A1), also schlägt der Dialog B vor.
  await expect(page.locator('#f_prefix')).toHaveValue('B');
  await page.fill('#f_prefix', 'A');
  await page.fill('#f_cols', '4');
  await page.fill('#f_rows', '1');
  await page.locator('#modal-submit').click();
  await expect(page.locator('#modal')).toContainText('Platz A1 gibt es schon');
  await page.fill('#f_start', '2');
  await page.locator('#modal-submit').click();
  await expect(page.locator('.pl-lab-place')).toHaveText(['A1', 'A2', 'A3', 'A4', 'A5']);
  await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('4 Flächen');
  await expect.poll(() => (w.drafts[w.drafts.length - 1] || { geometry: { excl: [] } }).geometry.excl.length).toBe(5);
  const made = w.drafts[w.drafts.length - 1].geometry.excl.slice(1);
  expect(made.map((e) => [e.name, e.x, e.y, e.w, e.h])).toEqual([['A2', 5, 8, 3, 3.5], ['A3', 8, 8, 3, 3.5], ['A4', 11, 8, 3, 3.5], ['A5', 14, 8, 3, 3.5]]);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+z');
  await expect(page.locator('.pl-lab-place')).toHaveText(['A1']);
  await page.keyboard.press('Control+y');
  await expect(page.locator('.pl-lab-place')).toHaveCount(5);
});

test('walls and openings: a rectangle hall, a wall by two clicks, a door in it, exact length by number', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await page.keyboard.press('b');
  await page.locator('.he-rect').click();
  await page.fill('#f_w', '24');
  await page.fill('#f_h', '14');
  await page.locator('#modal-submit').click();
  await expect(page.locator('.pl-wall')).not.toHaveCount(0);
  await page.keyboard.press('w');
  let p = await at(page, 12, 0); await page.mouse.click(p[0], p[1]);
  p = await at(page, 12, 5); await page.mouse.click(p[0], p[1]);
  await page.keyboard.press('Enter');
  await page.keyboard.press('t');
  await page.locator('.he-opts .hv-seg-btn', { hasText: 'Tür' }).click();
  p = await at(page, 12, 2.5); await page.mouse.click(p[0], p[1]);
  await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Tür');
  await page.keyboard.press('v');
  p = await at(page, 12, 4.5); await page.mouse.click(p[0], p[1]);
  await expect(page.locator('.he-insp .he-ihead')).toContainText('5,00 m lang');
  const len = page.locator('.he-insp .he-num').first();
  await len.fill('6.5'); await len.press('Tab');
  await expect(page.locator('.he-insp .he-ihead')).toContainText('6,50 m lang');
  await expect.poll(() => { const g = (w.drafts[w.drafts.length - 1] || {}).geometry; return g && g.walls ? g.walls.edges.length : 0; }).toBe(5);
  const g = w.drafts[w.drafts.length - 1].geometry;
  expect(g.floor).toEqual([[0, 0], [24, 0], [24, 14], [0, 14]]);
  const inner = g.walls.edges[4];
  expect([g.walls.nodes[inner.a], g.walls.nodes[inner.b]]).toEqual([{ x: 12, y: 0 }, { x: 12, y: 6.5 }]);
  expect(inner.ops).toHaveLength(1);
  expect(inner.ops[0].kind).toBe('door');
  expect(g.walls.edges[2].ops[0].kind).toBe('gate');
});

test('apply names what breaks: a vehicle inside a new blocked area, and a stale revision is refused', async ({ page }) => {
  const w = world();
  w.applyStatus = 409;
  await open(page, w);
  await ready(page);
  await page.keyboard.press('z');
  await page.locator('.he-opts .hv-seg-btn', { hasText: 'Wartung' }).click();
  await drag(page, [0.5, 0.5], [8, 4]);
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await expect(dlg.locator('.he-rv.warn')).toContainText('1 Gefährt steht danach ungültig');
  await expect(dlg.locator('.he-rv.warn')).toContainText('Demo Hobby');
  await dlg.locator('.he-apply-ok').click();
  await expect(dlg.locator('[role="alert"]')).toContainText('inzwischen von jemand anderem geändert');
  await expect(page.locator('.he')).toBeVisible();
});

test('a draft of another user is taken over only on request; a foreign draft declined leaves it alone', async ({ page }) => {
  const draftGeom = { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 3, load: 5, excl: [{ kind: 'power', x: 2, y: 2, w: 4, h: 3, rot: 0, zid: 'zp', label: 'Strom' }] };
  const w = world({ draft: { geometry: draftGeom, draft: { by_id: 77, by_name: 'anna', at: '2026-12-09T08:00:00Z', base_rev: 3 }, rev: 3 } });
  const requests = await open(page, w);
  const confirm = page.locator('#confirm-dialog, dialog[open]').first();
  await expect(confirm).toContainText('Entwurf von anna übernehmen?');
  await confirm.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(page.locator('.hv')).toBeVisible();
  expect(requests.filter((r) => r.method !== 'GET')).toEqual([]);
});

test('below 1024 px the editor explains itself and offers the hall view', async ({ page }) => {
  const w = world();
  await open(page, w, { width: 820 });
  await expect(page.locator('.he-narrow')).toContainText('ab 1024 Pixel');
  await page.locator('.he-narrow .btn').click();
  await expect(page.locator('.hv')).toBeVisible();
});

test('a reader cannot open the editor', async ({ page }) => {
  const w = world();
  await open(page, w, { role: 'viewer' });
  await expect(page.locator('.he')).toHaveCount(0);
});

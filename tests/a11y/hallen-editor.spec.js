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
    // log: Reihenfolge, in der Schreibzugriffe ankommen und beantwortet werden.
    // hold*: hält eine Antwort zurück; put/del/apply: eigene Antwort [Status, Körper].
    log: [], holdGet: null, holdPut: null, put: null, del: null, apply: null,
  };
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  w.overrides = {
    '/garages/1/halls': [{ id: 1, garage_id: 1, name: 'Halle Nord', sort_order: 0, rev }],
    '/halls/1/plan': (route) => json(route, 200, { hall: w.hall, garage_name: 'Demo-Garage', spots: w.spots }),
    '/vehicles/unassigned': [], '/planner-icons': [],
    '/halls/1/draft': async (route) => {
      const m = route.request().method();
      if (m === 'GET') { if (w.holdGet) await w.holdGet; return json(route, 200, w.draft ? w.draft : { geometry: null, rev }); }
      if (m === 'PUT') {
        const b = route.request().postDataJSON(); w.drafts.push(b); w.log.push('put');
        const n = w.drafts.length, wait = w.holdPut && w.holdPut(b, n);
        if (wait) await wait;
        const r = (w.put && w.put(b, n)) || [200, { status: 'ok', at: '2026-12-18T10:00:00Z' }];
        w.log.push('put ' + r[0]);
        return json(route, r[0], r[1]);
      }
      w.deleted++; w.log.push('delete');
      const r = (w.del && w.del(w.deleted)) || [200, { status: 'ok' }];
      return json(route, r[0], r[1]);
    },
    '/halls/1/draft/apply': (route) => {
      w.applied.push(route.request().postDataJSON()); w.log.push('apply');
      const r = (w.apply && w.apply(w.applied.length)) || (w.applyStatus === 200 ? [200, { status: 'ok', rev: rev + 1 }] : [409, { error: 'the hall layout was changed in the meantime', rev: rev + 1 }]);
      return json(route, r[0], r[1]);
    },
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
// Bedienbar ist der Editor erst, wenn der Entwurf geladen ist.
const loaded = (page) => expect(page.locator('.he')).toHaveAttribute('aria-busy', 'false');
const ready = async (page) => { await loaded(page); await expect(page.locator('.he-status')).toHaveText('Noch keine Änderung'); };
const gate = () => { let open; const p = new Promise((r) => { open = r; }); return { p, open }; };
async function zone(page, kind, a, b) {
  await page.keyboard.press('z');
  await page.locator('.he-opts .hv-seg-btn', { hasText: kind }).click();
  await drag(page, a, b);
  await expect(page.locator('.he-insp .he-ihead h3')).toHaveText(kind);
}
const saved = (page) => expect(page.locator('.he-status')).toHaveText(/Entwurf gespeichert/);
const kinds = (body) => body.geometry.excl.map((e) => e.kind);
async function rectHall(page) {
  await page.keyboard.press('b');
  await page.locator('.he-rect').click();
  await page.fill('#f_w', '24');
  await page.fill('#f_h', '14');
  await page.locator('#modal-submit').click();
  await expect(page.locator('.pl-wall')).not.toHaveCount(0);
}
const click = async (page, x, y) => { const p = await at(page, x, y); await page.mouse.click(p[0], p[1]); };
const liveWrites = (requests) => requests.filter((r) => r.method !== 'GET' && r.path !== '/halls/1/draft').map((r) => r.method + ' ' + r.path);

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
  // Gleich nach der Änderung, noch vor dem automatischen Speichern.
  await dlg.locator('.he-apply-ok').click();
  await expect(dlg.locator('[role="alert"]')).toContainText('inzwischen von jemand anderem geändert');
  // „Dein Entwurf ist gespeichert“ stimmt: Der Stand ging vor dem Übernehmen an den Server.
  await expect(dlg.locator('[role="alert"]')).toContainText('Dein Entwurf ist gespeichert');
  expect(w.log).toEqual(['put', 'put 200', 'apply']);
  expect(kinds(w.drafts[0])).toEqual(['stell', 'maint']);
  await expect(page.locator('.he')).toBeVisible();
  await dlg.getByRole('button', { name: 'Zurück zum Entwurf' }).click();
  await saved(page);
  // Danach speichert der Editor weiter von selbst.
  await drag(page, [10, 0.5], [14, 4]);
  await expect.poll(() => w.drafts.length).toBe(2);
});

test('apply waits for a draft write in flight and sends the newer change first', async ({ page }) => {
  const w = world();
  const first = gate();
  w.holdPut = (b, n) => (n === 1 ? first.p : null);
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await expect.poll(() => w.drafts.length).toBe(1);
  // Zweite Änderung, während die erste noch unterwegs ist.
  await drag(page, [9, 8.5], [13, 11]);
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  await page.waitForTimeout(300);
  expect(w.log).toEqual(['put']);
  first.open();
  await expect.poll(() => w.applied.length).toBe(1);
  expect(w.log).toEqual(['put', 'put 200', 'put', 'put 200', 'apply']);
  expect(kinds(w.drafts[1])).toEqual(['stell', 'lane', 'lane']);
  expect(w.applied[0].geometry.excl).toHaveLength(3);
  await expect(page.locator('.hv')).toBeVisible();
  // Kein später Schreibzugriff legt den Entwurf wieder an.
  await page.waitForTimeout(1500);
  expect(w.drafts).toHaveLength(2);
});

test('apply does not publish and does not claim a saved draft when the draft cannot be saved', async ({ page }) => {
  const w = world();
  w.put = (b, n) => (n === 1 ? [500, { error: 'could not save draft' }] : null);
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await dlg.locator('.he-apply-ok').click();
  await expect(dlg.locator('[role="alert"]')).toContainText('ließ sich nicht speichern');
  await expect(dlg.locator('[role="alert"]')).not.toContainText('ist gespeichert');
  expect(w.applied).toHaveLength(0);
  // Das automatische Speichern läuft weiter.
  await expect.poll(() => w.drafts.length, { timeout: 8000 }).toBe(2);
  await saved(page);
});

test('a failed discard keeps the pending change and keeps saving', async ({ page }) => {
  const w = world();
  w.del = () => [500, { error: 'could not discard draft' }];
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await drag(page, [9, 8.5], [13, 11]);
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#toast')).toContainText('could not discard draft');
  // Die zweite Änderung ist vor dem Löschversuch gespeichert worden.
  expect(w.log).toEqual(['put', 'put 200', 'put', 'put 200', 'delete']);
  expect(kinds(w.drafts[1])).toEqual(['stell', 'lane', 'lane']);
  await expect(page.locator('.he')).toBeVisible();
  await saved(page);
  await drag(page, [15, 8.5], [18, 11]);
  await expect.poll(() => w.drafts.length).toBe(3);
});

test('discard waits for a draft write in flight, so the draft is not created again', async ({ page }) => {
  const w = world();
  const first = gate();
  w.holdPut = (b, n) => (n === 1 ? first.p : null);
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await expect.poll(() => w.drafts.length).toBe(1);
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  await page.waitForTimeout(300);
  expect(w.deleted).toBe(0);
  first.open();
  await expect(page.locator('.hv')).toBeVisible();
  expect(w.log).toEqual(['put', 'put 200', 'delete']);
  await page.waitForTimeout(1500);
  expect(w.log).toHaveLength(3);
});

test('leaving during a save still saves the newer change; reopening waits for it', async ({ page }) => {
  const w = world();
  const first = gate(), second = gate();
  w.holdPut = (b, n) => (n === 1 ? first.p : n === 2 ? second.p : null);
  const requests = await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await expect.poll(() => w.drafts.length).toBe(1);
  await drag(page, [9, 8.5], [13, 11]);
  await page.getByRole('button', { name: '‹ Zur Halle' }).click();
  await expect(page.locator('.hv')).toBeVisible();
  expect(w.drafts).toHaveLength(1);
  first.open();
  await expect.poll(() => w.drafts.length).toBe(2);
  expect(kinds(w.drafts[1])).toEqual(['stell', 'lane', 'lane']);
  // Wieder öffnen, solange die letzte Speicherung läuft: Der Entwurf wird erst danach gelesen.
  const reads = () => requests.filter((r) => r.method === 'GET' && r.path === '/halls/1/draft').length;
  const before = reads();
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await page.waitForTimeout(300);
  expect(reads()).toBe(before);
  second.open();
  await loaded(page);
  expect(reads()).toBe(before + 1);
});

test('apply on a draft someone else took over publishes nothing and asks; taking it back names the draft seen', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  w.apply = (n) => (n === 1 ? [409, { error: 'another user holds the draft of this hall', code: 'draft_foreign', by_name: 'anna', at: '2026-12-18T09:00:00Z' }] : null);
  // Beim Zurückholen hat inzwischen bert gespeichert: noch einmal fragen.
  w.put = (b, n) => (n === 2 ? [409, { error: 'the draft was changed in the meantime', code: 'draft_changed', by_name: 'bert', at: '2026-12-18T09:05:00Z' }] : null);
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  const fg = page.locator('.he-foreign');
  await expect(fg).toContainText('anna hat den Entwurf übernommen');
  await expect(fg).toContainText('Es wurde nichts übernommen.');
  await expect(page.locator('#toast')).not.toContainText('Grundriss übernommen');
  await expect(page.locator('.he-status')).toHaveText(/gesperrt/);
  await fg.locator('.he-fg-take').click();
  await expect(fg).toContainText('bert hat den Entwurf übernommen');
  expect(w.drafts[1]).toMatchObject({ take: true, seen_at: '2026-12-18T09:00:00Z' });
  await fg.locator('.he-fg-take').click();
  await expect(fg).toHaveCount(0);
  await expect.poll(() => w.drafts.length).toBe(3);
  expect(w.drafts[2]).toMatchObject({ take: true, seen_at: '2026-12-18T09:05:00Z' });
  expect(kinds(w.drafts[2])).toEqual(['stell', 'lane']);
  await saved(page);
  // Der Entwurf gehört wieder hierher; Übernehmen geht jetzt.
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect.poll(() => w.applied.length).toBe(2);
  await expect(page.locator('.hv')).toBeVisible();
});

test('discard on a draft someone else took over deletes nothing; leaving writes nothing more', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  w.del = () => [409, { error: 'another user holds the draft of this hall', code: 'draft_foreign', by_name: 'anna', at: '2026-12-18T09:00:00Z' }];
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  const fg = page.locator('.he-foreign');
  await expect(fg).toContainText('anna hat den Entwurf übernommen');
  await expect(fg).toContainText('Es wurde nichts verworfen.');
  await expect(page.locator('#toast')).not.toContainText('Entwurf verworfen');
  await fg.locator('.he-fg-leave').click();
  await expect(page.locator('.hv')).toBeVisible();
  await page.waitForTimeout(1500);
  expect(w.log).toEqual(['put', 'put 200', 'delete']);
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

test('taking over names the draft that was shown; if it changed meanwhile the question comes again', async ({ page }) => {
  const geom = (kind) => ({ Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 3, load: 5, excl: [{ kind, x: 2, y: 2, w: 4, h: 3, rot: 0, zid: 'zp', label: 'x' }] });
  const w = world({ draft: { geometry: geom('power'), draft: { by_id: 77, by_name: 'anna', at: '2026-12-09T08:00:00Z', base_rev: 3 }, rev: 3 } });
  // Während der Rückfrage hat bert den Entwurf übernommen und geändert.
  w.put = (b, n) => {
    if (n !== 1) return null;
    w.draft = { geometry: geom('maint'), draft: { by_id: 78, by_name: 'bert', at: '2026-12-09T08:07:00Z', base_rev: 3 }, rev: 3 };
    return [409, { error: 'the draft was changed in the meantime', code: 'draft_changed', by_name: 'bert', at: '2026-12-09T08:07:00Z' }];
  };
  await open(page, w);
  const confirm = page.locator('#confirm');
  await expect(confirm).toContainText('Entwurf von anna übernehmen?');
  await page.locator('#confirm-ok').click();
  await expect(confirm).toContainText('Entwurf von bert übernehmen?');
  await expect(confirm).toContainText('inzwischen geändert');
  expect(w.drafts[0]).toMatchObject({ take: true, seen_at: '2026-12-09T08:00:00Z' });
  expect(kinds(w.drafts[0])).toEqual(['power']);
  // Bearbeiten geht erst, wenn die Übernahme entschieden ist.
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await page.locator('#confirm-ok').click();
  await loaded(page);
  expect(w.drafts).toHaveLength(2);
  expect(w.drafts[1]).toMatchObject({ take: true, seen_at: '2026-12-09T08:07:00Z' });
  expect(kinds(w.drafts[1])).toEqual(['maint']);
  await saved(page);
});

test('nothing can be edited before the draft is loaded', async ({ page }) => {
  const draftGeom = { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4.2, load: 5, excl: [] };
  const w = world({ draft: { geometry: draftGeom, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-09T08:00:00Z', base_rev: 3 }, rev: 3 } });
  const hold = gate();
  w.holdGet = hold.p;
  await open(page, w);
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  // Tastatur: weder Werkzeugwechsel noch Änderung.
  await page.keyboard.press('z');
  await expect(page.locator('.he-tool[data-tool="select"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.he-insp .he-num').first()).toHaveValue('3');
  hold.open();
  await loaded(page);
  await expect(page.locator('.he-status')).toHaveText('Entwurf geladen');
  await expect(page.locator('.he-insp .he-num').first()).toHaveValue('4.2');
  await expect(page.locator('.he-body')).not.toHaveAttribute('inert', '');
  await page.keyboard.press('z');
  await expect(page.locator('.he-tool[data-tool="zone"]')).toHaveAttribute('aria-pressed', 'true');
  expect(w.drafts).toHaveLength(0);
});

test('an opening that would overlap another is refused: set in, and moved by number', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await rectHall(page);
  // Die untere Wand hat ein 3 m breites Tor in der Mitte (10,5 bis 13,5 m).
  await page.keyboard.press('t');
  await click(page, 9.5, 14);
  await expect(page.locator('#toast')).toContainText('würde eine andere überschneiden');
  await expect(page.locator('.pl-open')).toHaveCount(1);
  await click(page, 5, 14);
  await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Tor');
  await expect(page.locator('.pl-open')).toHaveCount(2);
  // Abstand vom Wandanfang so, dass das neue Tor ins alte ragt.
  const dist = page.locator('.he-insp .he-num').nth(1);
  await expect(dist).toHaveValue('17.5');
  await dist.fill('10'); await dist.press('Tab');
  await expect(page.locator('#toast')).toContainText('dürfen sich nicht überschneiden');
  await saved(page);
  const ops = w.drafts[w.drafts.length - 1].geometry.walls.edges[2].ops;
  expect(ops).toHaveLength(2);
  expect(ops.map((o) => Math.round(o.c * 24 * 100) / 100)).toEqual([12, 19]);
  // Ohne Überschneidung geht es weiterhin.
  await page.keyboard.press('v');
  await click(page, 5, 14);
  const dist2 = page.locator('.he-insp .he-num').nth(1);
  await dist2.fill('14'); await dist2.press('Tab');
  await expect.poll(() => { const o = w.drafts[w.drafts.length - 1].geometry.walls.edges[2].ops; return Math.round(o[1].c * 24 * 100) / 100; }).toBe(15.5);
});

test('fitting the floor to the walls is refused for two separate outlines', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await rectHall(page);
  // Ein zweiter, geschlossener Umriss in der Halle.
  await page.keyboard.press('w');
  for (const [x, y] of [[4, 4], [8, 4], [8, 8], [4, 8], [4, 4]]) await click(page, x, y);
  await expect.poll(() => { const g = (w.drafts[w.drafts.length - 1] || {}).geometry; return g && g.walls ? g.walls.edges.length : 0; }).toBe(8);
  await page.keyboard.press('b');
  await page.locator('.he-opts .hv-seg-btn', { hasText: 'An Wände anpassen' }).click();
  await expect(page.locator('#toast')).toContainText('keinen geschlossenen Umriss');
  await expect(page.locator('#toast')).not.toContainText('Boden an die Wände angepasst');
  const n = w.drafts.length;
  await page.waitForTimeout(1500);
  expect(w.drafts).toHaveLength(n);
  expect(w.drafts[n - 1].geometry.floor).toEqual([[0, 0], [24, 0], [24, 14], [0, 14]]);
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

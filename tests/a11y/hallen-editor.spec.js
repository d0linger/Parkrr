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
    spots: [{ id: 11, hall_id: 1, label: 'Demo Hobby #1', geometry: { x: 1, y: 1, w: 6, h: 2.2, rot: 0, status: 'busy' }, vehicle_id: 1, vehicle_label: 'Demo Hobby', vehicle_type: 'Wohnwagen', person_id: 1, person_name: 'Demo Person', length_m: 6, width_m: 2.2, updated_at: '2026-12-18T09:00:00.000001Z' }],
    // draft: der gespeicherte Entwurf, wie ihn der Server hält. Ohne eigene Antwort
    // verhält sich der Entwurf wie am Server: Speichern legt ihn ab, Verwerfen und
    // Übernehmen räumen ihn weg, und jeder Schreibzugriff muss mit seen_at den Stand
    // nennen, den dieses Fenster zuletzt gesehen hat (sonst 409 draft_changed).
    draft, drafts: [], applied: [], deleted: 0, dels: [], gets: 0, applyStatus: 200,
    // log: Reihenfolge, in der Schreibzugriffe ankommen und beantwortet werden.
    // hold*: hält eine Antwort zurück; get/put/del/apply: eigene Antwort [Status, Körper].
    log: [], holdGet: null, holdPut: null, holdDel: null, holdApply: null, get: null, put: null, del: null, apply: null,
  };
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const storedAt = () => (w.draft && w.draft.geometry ? w.draft.draft.at : null);
  const refuse = (code) => [409, { error: code, code, by_name: w.draft ? w.draft.draft.by_name : '', at: storedAt() }];
  // Die Prüfung des Servers vor jedem Schreibzugriff: fremder Halter, dann der Stand.
  const check = (seen, take) => (w.draft && w.draft.draft.by_id !== 1 && !take ? refuse('draft_foreign') : (seen || null) !== storedAt() ? refuse('draft_changed') : null);
  w.overrides = {
    '/garages/1/halls': [{ id: 1, garage_id: 1, name: 'Halle Nord', sort_order: 0, rev }],
    '/halls/1/plan': (route) => json(route, 200, { hall: w.hall, garage_name: 'Demo-Garage', spots: w.spots }),
    '/vehicles/unassigned': [], '/planner-icons': [],
    '/halls/1/draft': async (route) => {
      const m = route.request().method();
      if (m === 'GET') {
        if (w.holdGet) await w.holdGet;
        // rev: wie am Server die Revision des Grundrisses im Augenblick der Abfrage.
        const r = (w.get && w.get(++w.gets)) || [200, { ...(w.draft || { geometry: null }), rev: w.hall.rev }];
        return json(route, r[0], r[1]);
      }
      if (m === 'PUT') {
        const b = route.request().postDataJSON(); w.drafts.push(b); w.log.push('put');
        const n = w.drafts.length, wait = w.holdPut && w.holdPut(b, n);
        if (wait) await wait;
        let r = (w.put && w.put(b, n)) || check(b.seen_at, b.take);
        if (!r) {
          const at = '2026-12-18T10:00:' + String(n).padStart(2, '0') + 'Z';
          w.draft = { geometry: b.geometry, draft: { by_id: 1, by_name: 'Demo', at, base_rev: b.base_rev }, rev };
          r = [200, { status: 'ok', at }];
        }
        w.log.push('put ' + r[0]);
        return json(route, r[0], r[1]);
      }
      const seen = new URL(route.request().url()).searchParams.get('seen_at');
      w.deleted++; w.dels.push(seen); w.log.push('delete');
      if (w.holdDel) await w.holdDel;
      let r = (w.del && w.del(w.deleted)) || check(seen, false);
      if (!r) { w.draft = null; r = [200, { status: 'ok' }]; }
      return json(route, r[0], r[1]);
    },
    '/halls/1/draft/apply': async (route) => {
      const b = route.request().postDataJSON();
      w.applied.push(b); w.log.push('apply');
      if (w.holdApply) await w.holdApply;
      // Wie am Server: erst der Stand des Entwurfs, dann die Revision des Grundrisses,
      // dann die Positionen der Gefährte, die die Prüfung gesehen hat (spots_seen).
      const seen = (list) => JSON.stringify(list.map((x) => [x.id, x.version]).sort((p, q) => p[0] - q[0]));
      let r = (w.apply && w.apply(w.applied.length))
        || check(b.seen_at, false)
        || (w.applyStatus === 200 && b.rev === w.hall.rev ? null : [409, { error: 'the hall layout was changed in the meantime', rev: w.hall.rev }])
        || (b.spots_seen && seen(b.spots_seen) !== seen(w.spots.map((x) => ({ id: x.id, version: x.updated_at }))) ? [409, { error: 'vehicles were placed or moved in the meantime', code: 'spots_changed' }] : null);
      if (!r) { w.draft = null; w.hall = { ...w.hall, rev: w.hall.rev + 1, geometry: b.geometry }; r = [200, { status: 'ok', rev: w.hall.rev }]; }
      return json(route, r[0], r[1]);
    },
  };
  return w;
}
// Ein anderer Benutzer hält jetzt den Entwurf (mit dem bisherigen Inhalt).
const heldBy = (w, id, name, at) => { w.draft = { geometry: (w.draft || w.hall).geometry, draft: { by_id: id, by_name: name, at, base_rev: 3 }, rev: 3 }; };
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
  // Übernehmen nennt den Entwurf, den dieses Fenster zuletzt gespeichert hat.
  expect(w.applied[0].seen_at).toBe('2026-12-18T10:00:0' + w.drafts.length + 'Z');
  await expect(page.locator('.hv')).toBeVisible();
});

test('rectangle hall: cancelled, plan and zoom stay as they are', async ({ page }) => {
  const w = world(), zoom = page.locator('.hv-zoom-pct');
  await open(page, w);
  await ready(page);
  const fitted = await zoom.textContent();
  await page.locator('.hv-zoom').getByRole('button', { name: 'Vergrößern' }).click();
  await expect(zoom).not.toHaveText(fitted);
  const chosen = await zoom.textContent();
  await page.keyboard.press('b');
  await page.locator('.he-rect').click();
  await page.fill('#f_w', '24');
  await page.locator('#modal-cancel').click();
  await expect(page.locator('#modal')).toBeHidden();
  await expect(zoom).toHaveText(chosen);
  await expect(page.locator('.he-status')).toHaveText('Noch keine Änderung');
  expect(w.drafts).toEqual([]);
});

test('the editor is left with a form open: the form goes with it, and nothing is drawn or saved any more', async ({ page }) => {
  const w = world(), errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await open(page, w);
  for (const opens of [
    async () => { await page.keyboard.press('b'); await page.locator('.he-rect').click(); await page.fill('#f_w', '24'); },
    async () => { await page.keyboard.press('p'); await drag(page, [5, 8], [17, 11.5]); await page.fill('#f_cols', '4'); },
  ]) {
    await ready(page);
    await opens();
    await expect(page.locator('#modal')).toBeVisible();
    await page.evaluate(() => { location.hash = '#/vehicles'; });
    await expect(page.locator('.he')).toHaveCount(0);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await page.goBack();
    await expect(page.locator('.he')).toBeVisible();
  }
  await ready(page);
  await expect(page.locator('.pl-lab-place')).toHaveText(['A1']);
  expect(w.drafts).toEqual([]);
  expect(errors).toEqual([]);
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

test('by keyboard: the panel keeps the focus after a change, and Tab after a number reaches the next field', async ({ page }) => {
  const w = world();
  w.hall.geometry.plan = { href: 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="8"/>'), x: 0, y: 0, w: 10, h: 8, opacity: 0.5 };
  await open(page, w); await ready(page);
  await page.keyboard.press('u');
  const field = (label) => page.locator('.he-field', { hasText: label }).locator('input'), opacity = field('Deckkraft');
  await opacity.focus();
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  await expect(opacity).toHaveValue('60');
  await expect(opacity).toBeFocused();
  const show = page.getByLabel('Im Editor zeigen');
  await show.focus();
  await page.keyboard.press('Space'); await page.keyboard.press('Space');
  await expect(show).toBeChecked();
  await expect(show).toBeFocused();
  await field('Breite').focus();
  await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type('12'); await page.keyboard.press('Tab');
  await expect(field('Tiefe')).toBeFocused();
  await page.keyboard.type('6'); await page.keyboard.press('Enter');
  await expect(field('Tiefe')).toHaveValue('6');
  await expect.poll(() => w.drafts.length && w.drafts[w.drafts.length - 1].geometry.plan).toMatchObject({ h: 6, opacity: 0.6 });
});

test('with the mouse: after a change in the panel the tool keys work again, and a button in it gets its click', async ({ page }) => {
  const w = world();
  await open(page, w); await ready(page);
  const active = (key) => expect(page.locator('.he')).toHaveAttribute('data-tool', key);
  await page.locator('[data-zone="za1"]').first().click();
  const kind = page.locator('.he-field', { hasText: 'Art' }).locator('select');
  await kind.click(); await page.keyboard.press('Escape');
  await kind.selectOption('maint');
  await expect(page.locator('.he-ihead h3')).toHaveText('Wartung');
  await page.keyboard.press('w');
  await active('wall');
  await expect(page.locator('.he-ihead h3')).not.toHaveText('Wand');
  await page.keyboard.press('v');
  await page.locator('[data-zone="za1"]').first().click();
  // Eine Zahl tippen und gleich „Duplizieren“ drücken: beides kommt an.
  await page.locator('.he-field', { hasText: 'Breite' }).locator('input').click();
  await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type('4');
  await page.getByRole('button', { name: 'Duplizieren', exact: true }).click();
  await expect.poll(() => w.drafts.length && w.drafts[w.drafts.length - 1].geometry.excl.filter((z) => z.kind === 'maint').map((z) => z.w)).toEqual([4, 4]);
  // Von Zahl zu Zahl geklickt: das zweite Feld behält den Fokus, die Löschtaste löscht nicht die Fläche.
  const size = (label) => page.locator('.he-field', { hasText: label }).locator('input');
  await size('Breite').click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.type('5');
  await size('Tiefe').click();
  await expect(size('Tiefe')).toBeFocused();
  await expect.poll(() => w.drafts[w.drafts.length - 1].geometry.excl.filter((z) => z.kind === 'maint').map((z) => z.w).sort()).toEqual([4, 5]);
  await expect(size('Tiefe')).toBeFocused();
  await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Backspace'); await page.keyboard.type('2'); await page.keyboard.press('Enter');
  await expect.poll(() => w.drafts[w.drafts.length - 1].geometry.excl.filter((z) => z.kind === 'maint').map((z) => z.h).sort()).toEqual([2, 3.5]);
  // Nach Enter im Feld gehört die nächste Taste wieder dem Plan.
  await page.locator('.he-field', { hasText: 'Name' }).locator('input').click();
  await page.keyboard.type('Grube'); await page.keyboard.press('Enter'); await expect(page.locator('.he-insp :focus, .he-field :focus')).toHaveCount(0);
  await page.keyboard.press('z');
  await active('zone');
  await expect.poll(() => w.drafts[w.drafts.length - 1].geometry.excl.map((z) => z.name || '')).toContain('Grube');
});

test('wall length: two changes before the panel is drawn anew give the last number', async ({ page }) => {
  const w = world();
  await open(page, w); await ready(page);
  await rectHall(page);
  await page.keyboard.press('v');
  await click(page, 12, 0);
  const length = page.locator('.he-field', { hasText: 'Länge' }).locator('input');
  await expect(length).toHaveValue('24');
  await length.evaluate((n) => { for (const v of ['25', '26']) { n.value = v; n.dispatchEvent(new Event('change')); } });
  await expect(length).toHaveValue('26');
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
  await expect(dlg.locator('[role="alert"]')).toContainText('inzwischen geändert, deshalb wurde nichts übernommen');
  // „Dein Entwurf ist gespeichert“ stimmt: Der Stand ging vor dem Übernehmen an den Server
  // und liegt dort noch (der Editor fragt nach, bevor er es sagt).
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
  // Verwerfen selbst speichert nichts vorher. Die zweite Änderung bleibt im Fenster
  // und wird, falls noch nicht geschehen, danach wieder von selbst gespeichert.
  expect(w.log.filter((x) => x === 'delete')).toHaveLength(1);
  await expect(page.locator('.he')).toBeVisible();
  await expect.poll(() => w.drafts.length).toBe(2);
  expect(kinds(w.drafts[1])).toEqual(['stell', 'lane', 'lane']);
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
  // anna hat den Entwurf übernommen; beim Zurückholen hat inzwischen bert gespeichert:
  // noch einmal fragen.
  heldBy(w, 77, 'anna', '2026-12-18T09:00:00Z');
  w.put = (b, n) => { if (n === 2) heldBy(w, 78, 'bert', '2026-12-18T09:05:00Z'); return null; };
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
  heldBy(w, 77, 'anna', '2026-12-18T09:00:00Z');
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

// Ein Übergabeprotokoll aus der Hallenansicht ist noch offen (mit „Vor“ zum Editor): Es bleibt
// stehen, anders als die Formulare des Plans. Seine Rückfrage kommt zuerst, die des Editors wartet.
for (const left of [false, true]) {
  test('a question that has to wait for another one is ' + (left ? 'not asked once the page was left' : 'asked after it'), async ({ page }) => {
    const w = world(), confirm = page.locator('#confirm'), go = (to) => page.evaluate((h) => { location.hash = h; }, to), beat = () => page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
    await open(page, w);
    await ready(page);
    await go('#/hall/1');
    await page.locator('.hv-row', { hasText: 'Demo Hobby' }).click();
    await page.locator('.hv-acts button', { hasText: 'Übergabe' }).click();
    await page.locator('#f_notes').fill('Tank halb voll');
    heldBy(w, 77, 'anna', '2026-12-18T09:00:00Z');
    const hold = gate(); w.holdGet = hold.p;
    const read = page.waitForResponse((r) => r.request().method() === 'GET' && /\/halls\/1\/draft$/.test(new URL(r.url()).pathname)).then((r) => r.finished());
    await go('#/hall/1?grundriss=1');
    await expect(page.locator('.he')).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(confirm).toContainText('Eingaben verwerfen?');
    hold.open(); await read; await beat();
    await expect(confirm).toContainText('Eingaben verwerfen?');
    if (!left) {
      await page.locator('#confirm-cancel').click();
      await expect(confirm).toContainText('Entwurf von anna übernehmen?');
      return;
    }
    // Wer die Seite verlässt, lehnt beide ab: die offene geht zu, die wartende kommt nicht mehr.
    await go('#/dashboard');
    await expect(page.locator('.he')).toHaveCount(0);
    await beat();
    await expect(confirm).toBeHidden();
    await expect(page.locator('#modal')).toBeVisible(); // verworfen wurde nichts
    await expect(page.locator('#f_notes')).toHaveValue('Tank halb voll');
  });
}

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

test('fitting the floor to the walls keeps the outside outline when walls branch off inside', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await rectHall(page);
  const edges = () => { const g = (w.drafts[w.drafts.length - 1] || {}).geometry; return g && g.walls ? g.walls.edges.length : 0; };
  await page.keyboard.press('w');
  // Eine Wand, die an einer Ecke abzweigt und frei endet …
  await click(page, 0, 0); await click(page, 6, 6);
  await page.keyboard.press('Enter');
  await expect.poll(edges).toBe(5);
  // … und ein geschlossener Raum in der Halle.
  for (const [x, y] of [[12, 4], [16, 4], [16, 8], [12, 8], [12, 4]]) await click(page, x, y);
  await expect.poll(edges).toBe(9);
  await page.keyboard.press('b');
  await page.locator('.he-opts .hv-seg-btn', { hasText: 'An Wände anpassen' }).click();
  await expect(page.locator('#toast')).toContainText('Boden an die Wände angepasst');
  const floor = w.drafts[w.drafts.length - 1].geometry.floor;
  expect(floor.map((p) => p.join()).sort()).toEqual(['0,0', '0,14', '24,0', '24,14']);
});

test('a wall point dragged past a floor corner leaves that corner where it is', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await rectHall(page);
  await page.keyboard.press('w');
  await click(page, 12, 4); await click(page, 20, 4);
  await page.keyboard.press('Enter');
  await page.keyboard.press('v');
  await click(page, 20, 4);
  const p = await at(page, 20, 4), corner = await at(page, 24, 0), end = await at(page, 20, 7);
  await page.mouse.move(...p); await page.mouse.down();
  await page.mouse.move(...corner, { steps: 6 }); await page.mouse.move(...end, { steps: 6 });
  await page.mouse.up();
  const last = () => (w.drafts[w.drafts.length - 1] || {}).geometry;
  await expect.poll(() => { const g = last(); return g && g.walls && g.walls.edges.length === 5 ? g.walls.nodes.map((n) => n.x + ',' + n.y) : []; }).toContain('20,7');
  expect(last().floor).toEqual([[0, 0], [24, 0], [24, 14], [0, 14]]);
});

test('fitting the floor to the walls is refused when walls cross', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  // Ein geschlossener Zug, dessen erste und dritte Wand sich kreuzen: zwei Dreiecke, die sich in einem Punkt berühren.
  await page.keyboard.press('w');
  for (const [x, y] of [[12, 2], [18, 8], [12, 8], [16, 2], [12, 2]]) await click(page, x, y);
  await expect.poll(() => { const g = (w.drafts[w.drafts.length - 1] || {}).geometry; return g && g.walls ? g.walls.edges.length : 0; }).toBe(4);
  await saved(page);
  await page.keyboard.press('b');
  await page.locator('.he-opts .hv-seg-btn', { hasText: 'An Wände anpassen' }).click();
  await expect(page.locator('#toast')).toContainText('keinen einfachen Umriss');
  const n = w.drafts.length;
  await page.waitForTimeout(1500);
  expect(w.drafts).toHaveLength(n);
  expect(w.drafts[n - 1].geometry.floor).toEqual([[0, 0], [20, 0], [20, 12], [0, 12]]);
});

test('nothing can be edited while discard is pending; a failed discard gives editing back', async ({ page }) => {
  const w = world();
  const hold = gate();
  w.holdDel = hold.p;
  w.del = () => [500, { error: 'could not discard draft' }];
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  await expect.poll(() => w.log.includes('delete')).toBe(true);
  // Plan und Eigenschaften sind stillgelegt, Tastatur und Verlauf ebenso.
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  await expect(page.getByRole('button', { name: 'Rückgängig' })).toBeDisabled();
  await expect(page.locator('.he-discard')).toBeDisabled();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Control+z');
  await page.keyboard.press('w');
  await expect(page.locator('.he-tool[data-tool="zone"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.pl-zone')).toHaveCount(2);
  hold.open();
  await expect(page.locator('#toast')).toContainText('could not discard draft');
  await expect(page.locator('.he-body')).not.toHaveAttribute('inert', '');
  // Nichts wurde verändert: Es gibt nichts nachzuspeichern.
  await page.waitForTimeout(1500);
  expect(w.log).toEqual(['put', 'put 200', 'delete']);
  // Jetzt geht es wieder: Die gewählte Fläche rückt 10 cm nach rechts.
  await page.keyboard.press('ArrowRight');
  await expect.poll(() => w.drafts.length).toBe(2);
  expect(w.drafts[1].geometry.excl[1]).toMatchObject({ kind: 'lane', x: 0.6 });
});

test('the apply dialog stays while apply is pending and nothing can be edited behind it', async ({ page }) => {
  const w = world();
  const hold = gate();
  w.holdApply = hold.p;
  w.apply = (n) => (n === 1 ? [500, { error: 'could not apply draft' }] : null);
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await dlg.locator('.he-apply-ok').click();
  await expect.poll(() => w.log.includes('apply')).toBe(true);
  await expect(dlg.getByRole('button', { name: 'Zurück zum Entwurf' })).toBeDisabled();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(dlg).toBeVisible();
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  await page.keyboard.press('Delete');
  hold.open();
  await expect(dlg.locator('[role="alert"]')).toContainText('could not apply draft');
  await expect(page.locator('.he-body')).not.toHaveAttribute('inert', '');
  await dlg.getByRole('button', { name: 'Zurück zum Entwurf' }).click();
  await expect(dlg).toHaveCount(0);
  await expect(page.locator('.pl-zone')).toHaveCount(2);
  await page.waitForTimeout(1500);
  expect(w.log).toEqual(['put', 'put 200', 'apply']);
  // Der zweite Versuch geht durch, mit dem Stand, den dieses Fenster zuletzt gespeichert hat.
  await page.locator('.he-apply').click();
  await dlg.locator('.he-apply-ok').click();
  await expect(page.locator('.hv')).toBeVisible();
  expect(w.applied[1].seen_at).toBe('2026-12-18T10:00:01Z');
});

test('a stale revision does not claim a saved draft when the draft is gone', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  // Der Grundriss wurde anderswo geändert, der Entwurf liegt beim Übernehmen noch da.
  // Verworfen wird er erst danach, bevor der Editor nachfragt, ob es ihn noch gibt.
  w.hall = { ...w.hall, rev: 4 };
  const reads = w.gets;
  w.get = (n) => { if (n > reads) w.draft = null; return null; };
  await page.locator('.he-apply').click();
  const alert = page.locator('.he-dialog [role="alert"]');
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect(alert).toContainText('deshalb wurde nichts übernommen');
  await expect(alert).toContainText('nicht mehr so vorhanden');
  await expect(alert).not.toContainText('ist gespeichert');
  await expect(alert).not.toContainText('Öffne den Editor neu');
  expect(w.applied).toHaveLength(1);
  expect(w.gets).toBe(reads + 1);
});

test('a draft applied in another window: reloading starts over on the new layout and can apply again', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  // Ein anderes Fenster hat denselben Entwurf übernommen: Er ist weg, der Grundriss neuer.
  const live = { ...w.hall.geometry, excl: [...w.hall.geometry.excl, { kind: 'power', x: 10, y: 1, w: 4, h: 3, rot: 0, zid: 'zp', label: 'Strom' }] };
  w.draft = null; w.hall = { ...w.hall, rev: 4, geometry: live };
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  // Der Server prüft zuerst den Stand des Entwurfs: draft_changed ohne Zeit.
  const dlg = page.locator('.he-changed');
  await expect(dlg).toContainText('gibt es nicht mehr');
  await expect(page.locator('.he-dialog:not(.he-changed)')).toHaveCount(0);
  expect(w.applied).toHaveLength(1);
  expect(w.applied[0]).toMatchObject({ rev: 3, seen_at: '2026-12-18T10:00:01Z' });
  await dlg.locator('.he-ch-reload').click();
  // Neu geladen wird auch der gültige Grundriss, nicht nur der Entwurf.
  await ready(page);
  await expect(page.locator('#toast')).toContainText('Der Editor zeigt jetzt den aktuellen Stand');
  await expect(page.locator('.pl-zone')).toHaveCount(2);
  await expect(page.locator('.he-reload')).toBeHidden();
  await zone(page, 'Wartung', [9, 8.5], [13, 11]);
  await saved(page);
  expect(w.drafts[1]).toMatchObject({ base_rev: 4, seen_at: null });
  expect(kinds(w.drafts[1])).toEqual(['stell', 'power', 'maint']);
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect(page.locator('.hv')).toBeVisible();
  expect(w.applied[1]).toMatchObject({ rev: 4, seen_at: '2026-12-18T10:00:02Z' });
  expect(w.hall.rev).toBe(5);
});

test('reloading a changed draft stays closed when the live layout cannot be read', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  w.draft = null;
  let down = true;
  const plan = w.overrides['/halls/1/plan'];
  await page.route('**/api/halls/1/plan', (route) => (down ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"could not load plan"}' }) : plan(route)));
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  await page.locator('.he-changed .he-ch-reload').click();
  await expect(page.locator('.he-status')).toHaveText('Grundriss konnte nicht geladen werden');
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  down = false;
  await page.locator('.he-reload').click();
  await ready(page);
  await expect(page.locator('.pl-zone')).toHaveCount(1);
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

for (const [what, answer] of [['', null], [', also when the server cannot say whether the hall still exists', [500, { error: 'query failed' }]]]) test('something saved on the page before leaves the editor and its undo steps alone' + what, async ({ page }) => {
  const w = world(), before = await lateSave(page, w, '#/hall/1?grundriss=1');
  await ready(page);
  const zones = page.locator('.pl-zone'), n = await zones.count();
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await expect(zones).toHaveCount(n + 1);
  const drafts = before.asked('/halls/1/draft');
  if (answer) w.get = () => answer;
  await before.release();
  // Er fragt nur, ob es die Halle noch gibt.
  await expect.poll(() => before.asked('/halls/1/draft')).toBe(drafts + 1);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  await expect(zones).toHaveCount(n + 1); // ein neu aufgebauter Editor zeigte hier n
  await page.keyboard.press('Control+z');
  await expect(zones).toHaveCount(n);
});

// Ab gone() gibt es die Halle nicht mehr: So antwortet der Server auf den Plan und auf den Entwurf.
function deletable(w) {
  const plan = w.overrides['/halls/1/plan'], missing = [404, { error: 'hall not found' }];
  let gone = false;
  w.overrides['/halls/1/plan'] = (route) => (gone ? route.fulfill({ status: missing[0], contentType: 'application/json', body: JSON.stringify(missing[1]) }) : plan(route));
  w.get = w.put = w.del = w.apply = () => (gone ? missing : null);
  return () => { gone = true; };
}
test('the hall was deleted by something done on the page before: the editor and its open question give way to a page that says so', async ({ page }) => {
  const w = world(), gone = deletable(w), confirm = page.locator('#confirm');
  const before = await lateSave(page, w, '#/hall/1?grundriss=1');
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await page.locator('.he-discard').click();
  await expect(confirm).toContainText('Entwurf verwerfen?');
  gone();
  await before.release();
  await expect(page.locator('.route-error')).toContainText('Diesen Eintrag gibt es nicht mehr');
  await expect(page.locator('.he')).toHaveCount(0);
  await expect(confirm).toBeHidden();
  expect(w.deleted, 'die Frage gilt als abgelehnt').toBe(0);
});

test('leaving with an unsaved change once the hall is deleted: nobody is sent back to its editor', async ({ page }) => {
  const w = world(), gone = deletable(w), refused = () => w.log.filter((x) => x === 'put 404').length;
  await open(page, w);
  await ready(page);
  gone();
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await expect.poll(refused).toBe(1);
  await page.evaluate(() => { location.hash = '#/garages'; });
  await expect.poll(refused).toBe(2);
  await expect(page.locator('.he')).toHaveCount(0);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  await expect(page.locator('#toast')).toBeHidden();
});

for (const [what, said] of [['Verwerfen', 'Der Entwurf wurde nicht verworfen.'], ['Übernehmen', 'Der Grundriss wurde nicht übernommen.']])
  test('leaving while „' + what + '“ still runs and the hall is deleted: the notice says so and sends nobody back', async ({ page }) => {
    const w = world(), gone = deletable(w), answer = gate();
    await open(page, w);
    await ready(page);
    await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
    await saved(page);
    if (what === 'Verwerfen') { gone(); w.holdDel = answer.p; } else w.holdPut = () => answer.p;
    // Diese Änderung kommt nicht mehr auf den Server.
    await zone(page, 'Fahrstraße', [10, 1], [14, 4]);
    if (what === 'Verwerfen') {
      await page.locator('.he-discard').click();
      await page.locator('#confirm-ok').click();
      await expect.poll(() => w.deleted).toBe(1);
    } else {
      await page.locator('.he-apply').click();
      await page.locator('.he-apply-ok').click();
      await expect.poll(() => w.drafts.length).toBeGreaterThan(1);
      gone();
    }
    await page.evaluate(() => { location.hash = '#/garages'; });
    await expect(page.locator('.he')).toHaveCount(0);
    answer.open();
    await expect(page.locator('#toast')).toHaveText(said + ' Diese Halle gibt es nicht mehr.');
  });

// Neu aufgebaut wird dieselbe Seite, wenn man sie noch einmal ansteuert. Die offene Frage bleibt
// stehen, danach fragt nur noch der Editor, der jetzt da ist.
test('a question still waiting is not asked for an editor that was rebuilt', async ({ page }) => {
  const w = world(), confirm = page.locator('#confirm'), asked = [];
  heldBy(w, 77, 'anna', '2026-12-18T09:00:00Z');
  await open(page, w);
  await expect(confirm).toContainText('Entwurf von anna übernehmen?');
  const rebuild = async () => {
    const read = page.waitForResponse((r) => r.request().method() === 'GET' && /\/halls\/1\/draft$/.test(new URL(r.url()).pathname)).then((r) => r.finished());
    await page.evaluate(() => { const t = document.querySelector('.tab[data-route]'), was = t.dataset.route; t.dataset.route = location.hash.slice(2); t.click(); t.dataset.route = was; });
    await read;
    await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
  };
  await rebuild(); await rebuild();
  for (let i = 0; i < 4 && await confirm.isVisible(); i++) {
    asked.push(await page.locator('#confirm-title').textContent());
    await page.locator('#confirm-cancel').click();
    await page.evaluate(() => new Promise((r) => setTimeout(r, 150)));
  }
  expect(asked).toEqual(['Entwurf von anna übernehmen?', 'Entwurf von anna übernehmen?']);
  await expect(page).toHaveURL(/#\/hall\/1$/);
});

// „Nein“ verwirft hier den eigenen Entwurf. Verlassen lehnt zwar ab, darf ihn aber nicht verwerfen.
test('leaving the page while an outdated draft is asked about keeps the draft', async ({ page }) => {
  const draftGeom = { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4.2, load: 5, excl: [] };
  const w = world({ draft: { geometry: draftGeom, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-09T08:00:00Z', base_rev: 2 }, rev: 3 } });
  await open(page, w);
  const confirm = page.locator('#confirm');
  await expect(confirm).toContainText('Grundriss inzwischen geändert');
  await page.evaluate(() => { location.hash = '#/dashboard'; });
  await expect(page.locator('.he')).toHaveCount(0);
  await expect(confirm).toBeHidden();
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  expect(w.dels).toEqual([]);
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  await expect(confirm).toContainText('Grundriss inzwischen geändert');
});

// Für jede andere Rückfrage gälte ein Ja dann nicht mehr. Hier hieße das, den Entwurf zu verwerfen.
const signInAgain = (page) => page.context().addCookies([{ name: 'parkrr_csrf', value: 'noch-eine-synthetic', url: origin }]);
test('keeping an outdated draft counts, even if the same account signed in anew while the question was open', async ({ page }) => {
  const draftGeom = { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4.2, load: 5, excl: [] };
  const w = world({ draft: { geometry: draftGeom, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-09T08:00:00Z', base_rev: 2 }, rev: 3 } });
  await open(page, w);
  await expect(page.locator('#confirm')).toContainText('Grundriss inzwischen geändert');
  await signInAgain(page);
  await page.locator('#confirm-ok').click();
  await loaded(page);
  await expect(page.locator('.he-insp .he-num').first()).toHaveValue('4.2');
  await expect(page.locator('#toast')).toBeHidden();
  expect([w.dels, w.drafts]).toEqual([[], []]);
});

// Übernehmen ersetzt für alle den gültigen Grundriss. Das Ja gilt darum nur in der Sitzung, in der gefragt wurde.
test('publishing counts only in the session its review was opened in; the draft stays and can be published then', async ({ page }) => {
  const w = world(), dlg = page.locator('.he-dialog');
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await page.locator('.he-apply').click();
  await expect(dlg).toContainText('Flächen: 1 → 2');
  await signInAgain(page);
  await dlg.locator('.he-apply-ok').click();
  await expect(dlg).toHaveCount(0);
  await expect(page.locator('#toast')).toHaveText('Nicht ausgeführt, weil die Sitzung vorher endete: Entwurf übernehmen');
  expect(w.applied).toEqual([]);
  // Der Editor geht weiter: Auch eine weitere Änderung wird gespeichert, und neu gefragt gilt es.
  const n = w.drafts.length;
  await zone(page, 'Fahrstraße', [0.5, 9], [6.5, 11]);
  await expect.poll(() => w.drafts.length).toBeGreaterThan(n);
  await saved(page);
  await page.locator('.he-apply').click();
  await expect(dlg).toContainText('Flächen: 1 → 3');
  await dlg.locator('.he-apply-ok').click();
  await expect.poll(() => w.applied.length).toBe(1);
  await expect(page.locator('.hv')).toBeVisible();
});

test('declining an outdated draft that cannot be discarded keeps the editor closed and offers to try again', async ({ page }) => {
  const draftGeom = { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4.2, load: 5, excl: [] };
  const w = world({ draft: { geometry: draftGeom, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-09T08:00:00Z', base_rev: 2 }, rev: 3 } });
  w.del = (n) => (n === 1 ? [500, { error: 'could not discard draft' }] : null);
  await open(page, w);
  const confirm = page.locator('#confirm');
  await expect(confirm).toContainText('Grundriss inzwischen geändert');
  await page.locator('#confirm-cancel').click();
  await expect(page.locator('#toast')).toContainText('Der Entwurf wurde nicht verworfen');
  await expect(page.locator('.he-status')).toHaveText('Entwurf konnte nicht verworfen werden');
  // Der Entwurf liegt noch am Server: nichts ist bedienbar, auch „Entwurf verwerfen“ nicht.
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  await expect(page.locator('.he-discard')).toBeDisabled();
  expect(w.dels).toEqual(['2026-12-09T08:00:00Z']);
  const retry = page.locator('.he-reload');
  await expect(retry).toHaveText('Erneut versuchen');
  await retry.click();
  // Die Entscheidung steht noch aus: dieselbe Frage, diesmal geht das Verwerfen durch.
  await expect(confirm).toContainText('Grundriss inzwischen geändert');
  await page.locator('#confirm-cancel').click();
  await ready(page);
  expect(w.deleted).toBe(2);
  expect(w.draft).toBe(null);
  await expect(page.locator('.he-insp .he-num').first()).toHaveValue('3');
  expect(w.drafts).toHaveLength(0);
});

test('declining an outdated draft that was changed meanwhile loads the current draft instead', async ({ page }) => {
  const geom = (tor) => ({ Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor, load: 5, excl: [] });
  const w = world({ draft: { geometry: geom(4.2), draft: { by_id: 1, by_name: 'Demo', at: '2026-12-09T08:00:00Z', base_rev: 2 }, rev: 3 } });
  await open(page, w);
  const confirm = page.locator('#confirm');
  await expect(confirm).toContainText('Grundriss inzwischen geändert');
  // Während der Frage speichert ein zweites Fenster einen Entwurf auf dem gültigen Stand.
  w.draft = { geometry: geom(4.8), draft: { by_id: 1, by_name: 'Demo', at: '2026-12-09T08:09:00Z', base_rev: 3 }, rev: 3 };
  await page.locator('#confirm-cancel').click();
  await loaded(page);
  await expect(page.locator('.he-status')).toHaveText('Entwurf geladen');
  await expect(page.locator('.he-insp .he-num').first()).toHaveValue('4.8');
  // Der Versuch nannte den alten Stand und wurde abgelehnt; gelöscht ist nichts.
  expect(w.dels).toEqual(['2026-12-09T08:00:00Z']);
  expect(w.draft.geometry.tor).toBe(4.8);
  const tor = page.locator('.he-insp .he-num').first();
  await tor.fill('5'); await tor.press('Tab');
  await expect.poll(() => w.drafts.length).toBe(1);
  expect(w.drafts[0]).toMatchObject({ seen_at: '2026-12-09T08:09:00Z', take: false });
});

// Ein Editor, dessen letzte Speicherung beim Verlassen scheitert; danach liegt ein
// anderer Entwurf am Server (zweites Fenster desselben Benutzers), und der Editor
// wird wieder geöffnet.
async function strandedOverNewer(page, { liveRev = 3 } = {}) {
  const w = world();
  let down = false;
  w.put = () => (down ? [500, { error: 'could not save draft' }] : null);
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  down = true;
  await drag(page, [9, 8.5], [13, 11]);
  await expect(page.locator('.pl-zone')).toHaveCount(3);
  await page.getByRole('button', { name: '‹ Zur Halle' }).click();
  await expect(page.locator('.hv')).toBeVisible();
  await expect(page.locator('#toast')).toContainText('Die letzte Änderung am Entwurf ist nicht gespeichert');
  down = false;
  const other = { ...w.hall.geometry, excl: [{ kind: 'power', x: 2, y: 2, w: 4, h: 3, rot: 0, zid: 'zp', label: 'Strom' }] };
  // liveRev 4: Der neuere Entwurf beruht auf einem inzwischen übernommenen Grundriss.
  w.hall = { ...w.hall, rev: liveRev };
  w.draft = { geometry: other, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-18T11:00:00Z', base_rev: liveRev }, rev: liveRev };
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  const dlg = page.locator('.he-newer');
  await expect(dlg).toContainText('Es gibt einen neueren Entwurf');
  await expect(dlg).toContainText('ersetzt er den neueren Entwurf vollständig');
  if (liveRev === 3) await expect(dlg.locator('.he-nw-live')).toHaveCount(0);
  // Die gewöhnliche Frage kommt nicht, und bis zur Antwort wird nichts geschrieben.
  await expect(page.locator('#confirm')).not.toBeVisible();
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.pl-zone')).toHaveCount(1);
  return { w, dlg, other, n: w.drafts.length };
}

test('recovered work over a newer draft: keeping the newer draft writes nothing', async ({ page }) => {
  const { w, dlg, other, n } = await strandedOverNewer(page);
  await dlg.locator('.he-nw-stored').click();
  await loaded(page);
  await expect(page.locator('.he-status')).toHaveText('Entwurf geladen');
  await expect(page.locator('.pl-zone')).toHaveCount(1);
  await page.waitForTimeout(1500);
  expect(w.drafts).toHaveLength(n);
  expect(w.draft.geometry).toEqual(other);
  // Entschieden: Die Frage kommt nicht wieder.
  await page.getByRole('button', { name: '‹ Zur Halle' }).click();
  await expect(page.locator('.hv')).toBeVisible();
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  await loaded(page);
  await expect(dlg).toHaveCount(0);
});

test('recovered work over a newer draft: restoring replaces it only on that choice; Esc decides later', async ({ page }) => {
  const { w, dlg, n } = await strandedOverNewer(page);
  // Esc: der neuere Entwurf bleibt, der eigene Stand auch; beim nächsten Öffnen wieder gefragt.
  await page.keyboard.press('Escape');
  await loaded(page);
  await expect(page.locator('.pl-zone')).toHaveCount(1);
  await page.waitForTimeout(1500);
  expect(w.drafts).toHaveLength(n);
  await page.getByRole('button', { name: '‹ Zur Halle' }).click();
  await expect(page.locator('.hv')).toBeVisible();
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  await expect(dlg).toContainText('Es gibt einen neueren Entwurf');
  await dlg.locator('.he-nw-mine').click();
  await loaded(page);
  await expect(page.locator('.pl-zone')).toHaveCount(3);
  await expect.poll(() => w.drafts.length).toBe(n + 1);
  expect(kinds(w.drafts[n])).toEqual(['stell', 'lane', 'lane']);
  expect(w.drafts[n]).toMatchObject({ seen_at: '2026-12-18T11:00:00Z', take: false });
  await saved(page);
  // Rückgängig führt zum neueren Entwurf zurück.
  await page.keyboard.press('Control+z');
  await expect(page.locator('.pl-zone')).toHaveCount(1);
  await expect.poll(() => w.drafts.length).toBe(n + 2);
  expect(kinds(w.drafts[n + 1])).toEqual(['power']);
});

test('discard does not need the pending change saved: it waits for the write in flight and deletes', async ({ page }) => {
  const w = world();
  const second = gate();
  // Die zweite Speicherung scheitert (etwa: Entwurf zu groß).
  w.holdPut = (b, n) => (n === 2 ? second.p : null);
  w.put = (b, n) => (n === 2 ? [400, { error: 'request body too large' }] : null);
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await drag(page, [9, 8.5], [13, 11]);
  await expect.poll(() => w.drafts.length).toBe(2);
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  await page.waitForTimeout(300);
  expect(w.deleted).toBe(0);
  second.open();
  await expect(page.locator('.hv')).toBeVisible();
  expect(w.log).toEqual(['put', 'put 200', 'put', 'put 400', 'delete']);
  // Gelöscht wird der Entwurf, den dieses Fenster zuletzt gespeichert hat.
  expect(w.dels).toEqual(['2026-12-18T10:00:01Z']);
  await page.waitForTimeout(1500);
  expect(w.log).toHaveLength(5);
});

test('a discard that finishes after leaving does not pull the user back', async ({ page }) => {
  const w = world();
  const hold = gate();
  w.holdDel = hold.p;
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  await expect.poll(() => w.log.includes('delete')).toBe(true);
  await page.evaluate(() => { location.hash = '#/settings'; });
  await expect(page.locator('.he')).toHaveCount(0);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  hold.open();
  await expect(page.locator('#toast')).toContainText('Entwurf verworfen');
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => location.hash)).toBe('#/settings');
  await expect(page.locator('.hv')).toHaveCount(0);
});

test('an editor reopened while apply is pending waits for it and starts on the applied layout', async ({ page }) => {
  const w = world();
  const hold = gate();
  w.holdApply = hold.p;
  const requests = await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect.poll(() => w.log.includes('apply')).toBe(true);
  const reads = () => requests.filter((r) => r.method === 'GET' && r.path === '/halls/1/draft').length;
  await page.evaluate(() => { location.hash = '#/settings'; });
  await expect(page.locator('.he')).toHaveCount(0);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  const before = reads();
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await page.waitForTimeout(300);
  expect(reads()).toBe(before);
  hold.open();
  await expect(page.locator('#toast')).toContainText('Grundriss übernommen');
  // Der Editor bleibt offen (kein Sprung zur Hallenansicht) und steht auf dem neuen Stand.
  await ready(page);
  expect(reads()).toBe(before + 1);
  await expect(page.locator('.pl-zone')).toHaveCount(2);
  await zone(page, 'Wartung', [9, 8.5], [13, 11]);
  await expect.poll(() => w.drafts.length).toBe(2);
  expect(w.drafts[1]).toMatchObject({ base_rev: 4, seen_at: null });
  expect(await page.evaluate(() => location.hash)).toBe('#/hall/1?grundriss=1');
});

test('a last save that fails on leaving keeps the change; reopening offers it and saves it again', async ({ page }) => {
  const w = world();
  // Nach der ersten Speicherung fällt der Server aus, bis der Editor wieder offen ist.
  let down = false;
  w.put = () => (down ? [500, { error: 'could not save draft' }] : null);
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  down = true;
  await drag(page, [9, 8.5], [13, 11]);
  await expect(page.locator('.pl-zone')).toHaveCount(3);
  await page.getByRole('button', { name: '‹ Zur Halle' }).click();
  await expect(page.locator('.hv')).toBeVisible();
  await expect(page.locator('#toast')).toContainText('Die letzte Änderung am Entwurf ist nicht gespeichert');
  expect(w.log[w.log.length - 1]).toBe('put 500');
  expect(kinds(w.draft)).toEqual(['stell', 'lane']);
  down = false;
  const n = w.drafts.length;
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  const confirm = page.locator('#confirm');
  await expect(confirm).toContainText('Nicht gespeicherte Änderung wiederherstellen?');
  // Bis zur Antwort ist der gespeicherte Entwurf zu sehen und nichts bedienbar.
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await signInAgain(page); // Ein Nein verwürfe die Änderung, also gilt das Ja auch in der neuen Sitzung.
  await page.locator('#confirm-ok').click();
  await loaded(page);
  await expect(page.locator('.pl-zone')).toHaveCount(3);
  await expect.poll(() => w.drafts.length).toBe(n + 1);
  expect(kinds(w.drafts[n])).toEqual(['stell', 'lane', 'lane']);
  expect(w.drafts[n].seen_at).toBe('2026-12-18T10:00:01Z');
  await saved(page);
  // Rückgängig führt zum gespeicherten Entwurf zurück.
  await page.keyboard.press('Control+z');
  await expect(page.locator('.pl-zone')).toHaveCount(2);
  // Einmal angeboten, nicht noch einmal.
  await saved(page);
  await page.getByRole('button', { name: '‹ Zur Halle' }).click();
  await expect(page.locator('.hv')).toBeVisible();
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  await loaded(page);
  await expect(page.locator('.he-status')).toHaveText('Entwurf geladen');
});

test('a draft that cannot be loaded keeps the editor closed and offers to try again', async ({ page }) => {
  const draftGeom = { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4.2, load: 5, excl: [] };
  const w = world({ draft: { geometry: draftGeom, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-09T08:00:00Z', base_rev: 3 }, rev: 3 } });
  w.get = (n) => (n === 1 ? [500, { error: 'could not load draft' }] : null);
  await open(page, w);
  await expect(page.locator('.he-status')).toHaveText('Entwurf konnte nicht geladen werden');
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  await expect(page.locator('.he-apply')).toBeDisabled();
  await expect(page.locator('.he-discard')).toBeDisabled();
  await page.keyboard.press('z');
  await expect(page.locator('.he-tool[data-tool="select"]')).toHaveAttribute('aria-pressed', 'true');
  const retry = page.locator('.he-reload');
  await expect(retry).toHaveText('Erneut versuchen');
  await retry.click();
  await loaded(page);
  await expect(page.locator('.he-status')).toHaveText('Entwurf geladen');
  await expect(retry).toBeHidden();
  await expect(page.locator('.he-insp .he-num').first()).toHaveValue('4.2');
  // Der gespeicherte Entwurf wurde nie mit dem gültigen Grundriss überschrieben.
  expect(w.drafts).toHaveLength(0);
  const tor = page.locator('.he-insp .he-num').first();
  await tor.fill('4.5'); await tor.press('Tab');
  await expect.poll(() => w.drafts.length).toBe(1);
  expect(w.drafts[0]).toMatchObject({ seen_at: '2026-12-09T08:00:00Z', take: false });
  expect(w.drafts[0].geometry.tor).toBe(4.5);
});

test('a hall that is gone when the draft is read keeps the editor closed', async ({ page }) => {
  // The server answers 200 without geometry for a hall without a draft; 404 means the
  // hall was deleted after the plan was read.
  const w = world();
  w.get = () => [404, { error: 'hall not found' }];
  await open(page, w);
  await expect(page.locator('.he-status')).toHaveText('Entwurf konnte nicht geladen werden');
  await expect(page.locator('#toast')).toHaveText('Diese Halle gibt es nicht mehr.');
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  await expect(page.locator('.he-apply')).toBeDisabled();
  await expect(page.locator('.he-reload')).toHaveText('Erneut versuchen');
  expect(w.drafts).toHaveLength(0);
});

test('a draft changed in another window locks the editor; reloading shows it and saving goes on from there', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  expect(w.drafts[0].seen_at).toBe(null);
  // Derselbe Benutzer speichert in einem zweiten Fenster einen anderen Stand.
  const other = { ...w.hall.geometry, excl: [{ kind: 'power', x: 2, y: 2, w: 4, h: 3, rot: 0, zid: 'zp', label: 'Strom' }] };
  w.draft = { geometry: other, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-18T11:00:00Z', base_rev: 3 }, rev: 3 };
  await drag(page, [9, 8.5], [13, 11]);
  const dlg = page.locator('.he-changed');
  await expect(dlg).toContainText('in einem anderen Fenster geändert');
  expect(w.drafts[1].seen_at).toBe('2026-12-18T10:00:01Z');
  // Esc: ansehen, aber nichts mehr ändern und nichts mehr schreiben.
  await page.keyboard.press('Escape');
  await expect(dlg).toHaveCount(0);
  await expect(page.locator('.he-status')).toHaveText(/gesperrt: an anderer Stelle geändert/);
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  await expect(page.locator('.he-apply')).toBeDisabled();
  await expect(page.locator('.he-discard')).toBeDisabled();
  await page.keyboard.press('Delete');
  await page.keyboard.press('Control+z');
  await expect(page.locator('.pl-zone')).toHaveCount(3);
  await page.waitForTimeout(1500);
  expect(w.log).toEqual(['put', 'put 200', 'put', 'put 409']);
  expect(w.draft.geometry).toEqual(other);
  // Neu laden zeigt den Stand des anderen Fensters; von dort geht es weiter.
  await page.locator('.he-reload').click();
  await loaded(page);
  await expect(page.locator('.he-status')).toHaveText('Entwurf geladen');
  await expect(page.locator('.pl-zone')).toHaveCount(1);
  await expect(page.locator('.he-reload')).toBeHidden();
  await zone(page, 'Wartung', [10, 1], [14, 4]);
  await expect.poll(() => w.drafts.length).toBe(3);
  expect(w.drafts[2]).toMatchObject({ seen_at: '2026-12-18T11:00:00Z', take: false });
  expect(kinds(w.drafts[2])).toEqual(['power', 'maint']);
  await saved(page);
});

test('apply and discard on a draft changed elsewhere write nothing; leaving writes nothing either', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  // Der Entwurf wurde anderswo verworfen: Es gibt keinen mehr.
  w.draft = null;
  await page.locator('.he-discard').click();
  await page.locator('#confirm-ok').click();
  const dlg = page.locator('.he-changed');
  await expect(dlg).toContainText('gibt es nicht mehr');
  await expect(page.locator('#toast')).not.toContainText('Entwurf verworfen');
  expect(w.dels).toEqual(['2026-12-18T10:00:01Z']);
  await dlg.locator('.he-ch-reload').click();
  await ready(page);
  await expect(page.locator('.pl-zone')).toHaveCount(1);
  // Neu begonnen, gespeichert; dann hat anna übernommen und es bert weitergegeben … der
  // Server nennt, wer den Entwurf zuletzt geändert hat.
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  w.apply = () => [409, { error: 'the draft was changed in the meantime', code: 'draft_changed', by_name: 'anna', at: '2026-12-18T12:00:00Z' }];
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect(dlg).toContainText('anna hat den Entwurf inzwischen geändert');
  await expect(page.locator('.he-dialog:not(.he-changed)')).toHaveCount(0);
  await expect(page.locator('#toast')).not.toContainText('Grundriss übernommen');
  const n = w.log.length;
  await dlg.locator('.he-ch-leave').click();
  await expect(page.locator('.hv')).toBeVisible();
  await page.waitForTimeout(1500);
  expect(w.log).toHaveLength(n);
});

test('reloading a changed draft also takes where the vehicles stand now, so apply warns about them', async ({ page }) => {
  const w = world();
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  // Im anderen Fenster: eine Wartungsfläche im Entwurf. Inzwischen wurde das Gefährt
  // genau dorthin umgestellt; das ändert die Revision des Grundrisses nicht.
  const other = { ...w.hall.geometry, excl: [{ kind: 'maint', x: 8, y: 6.5, w: 11, h: 5, rot: 0, zid: 'zm', label: 'Wartung' }] };
  w.draft = { geometry: other, draft: { by_id: 1, by_name: 'Demo', at: '2026-12-18T11:00:00Z', base_rev: 3 }, rev: 3 };
  w.spots = [{ ...w.spots[0], geometry: { ...w.spots[0].geometry, x: 11, y: 8.5 } }];
  await drag(page, [9, 1], [13, 4]);
  await page.locator('.he-changed .he-ch-reload').click();
  await loaded(page);
  await expect(page.locator('.he-status')).toHaveText('Entwurf geladen');
  await expect(page.locator('.pl-zone')).toHaveCount(1);
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await expect(dlg.locator('.he-rv.warn')).toContainText('1 Gefährt steht danach ungültig');
  await expect(dlg.locator('.he-rv.warn')).toContainText('Demo Hobby');
});

// Eine Wartungsfläche rechts unten; das Gefährt des Musters steht links oben, also frei.
const MOVED = 'Inzwischen wurden Gefährte umgestellt. Bitte die Prüfung erneut ansehen.';
async function maintDraft(page, w) {
  await open(page, w);
  await ready(page);
  await zone(page, 'Wartung', [8, 6.5], [19, 11.5]);
  await saved(page);
}
const second = { id: 12, hall_id: 1, label: 'Demo Zwei #1', geometry: { x: 11, y: 8.5, w: 6, h: 2.2, rot: 0, status: 'busy' }, vehicle_id: 2, vehicle_label: 'Demo Zwei', vehicle_type: 'Wohnwagen', person_id: 1, person_name: 'Demo Person', length_m: 6, width_m: 2.2, updated_at: '2026-12-18T09:30:00.000002Z' };

test('the apply review reads the vehicle positions first, and apply names the ones it showed', async ({ page }) => {
  const w = world();
  await maintDraft(page, w);
  // Seit dem Öffnen des Editors wurde das Gefährt in die neue Wartungsfläche gestellt.
  w.spots = [{ ...w.spots[0], geometry: { ...w.spots[0].geometry, x: 11, y: 8.5 }, updated_at: '2026-12-18T09:45:00.5Z' }];
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await expect(dlg.locator('.he-rv.warn')).toContainText('1 Gefährt steht danach ungültig');
  await expect(dlg.locator('.he-rv.warn')).toContainText('Demo Hobby');
  await dlg.locator('.he-apply-ok').click();
  await expect(page.locator('.hv')).toBeVisible();
  expect(w.applied).toHaveLength(1);
  // With the footprint the review drew: a spot sized by its vehicle changes when the vehicle leaves.
  expect(w.applied[0].spots_seen).toEqual([{ id: 11, version: '2026-12-18T09:45:00.5Z', x: 11, y: 8.5, w: 6, h: 2.2, rot: 0 }]);
  expect(w.hall.rev).toBe(4);
});

test('a vehicle placed after the review: apply is refused and the review comes again with it', async ({ page }) => {
  const w = world();
  await maintDraft(page, w);
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await expect(dlg).toContainText('Flächen: 1 → 2');
  await expect(dlg.locator('.he-rv.warn')).toHaveCount(0);
  // Während die Prüfung offen ist, stellt jemand ein Gefährt in die neue Fläche.
  w.spots = [...w.spots, second];
  await dlg.locator('.he-apply-ok').click();
  await expect(page.locator('#toast')).toContainText(MOVED);
  await expect(dlg).toHaveCount(1);
  await expect(dlg.locator('.he-rv.warn')).toContainText('1 Gefährt steht danach ungültig');
  await expect(dlg.locator('.he-rv.warn')).toContainText('Demo Zwei');
  // Nichts übernommen, der Entwurf liegt noch, und es wird nicht von selbst erneut gesendet.
  await page.waitForTimeout(300);
  expect(w.applied).toHaveLength(1);
  expect(w.applied[0].spots_seen).toEqual([expect.objectContaining({ id: 11, version: w.spots[0].updated_at })]);
  expect(w.hall.rev).toBe(3);
  expect(w.draft).not.toBeNull();
  await expect(dlg.locator('.he-apply-ok')).toBeEnabled();
  await dlg.locator('.he-apply-ok').click();
  await expect(page.locator('.hv')).toBeVisible();
  expect(w.applied[1].spots_seen).toEqual([expect.objectContaining({ id: 11, version: w.spots[0].updated_at }), expect.objectContaining({ id: 12, version: second.updated_at })]);
  expect(w.hall.rev).toBe(4);
});

test('a spot without a known version goes out blank, so the server refuses instead of skipping it', async ({ page }) => {
  const w = world();
  w.spots = [{ ...w.spots[0], updated_at: undefined }];
  await maintDraft(page, w);
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect(page.locator('#toast')).toContainText(MOVED);
  expect(w.applied[0].spots_seen).toEqual([expect.objectContaining({ id: 11, version: '' })]);
  expect(w.hall.rev).toBe(3);
});

test('the apply review does not open when the vehicle positions cannot be read', async ({ page }) => {
  const w = world();
  await maintDraft(page, w);
  let down = true;
  const plan = w.overrides['/halls/1/plan'];
  await page.route('**/api/halls/1/plan', (route) => (down ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"could not load plan"}' }) : plan(route)));
  await page.locator('.he-apply').click();
  await expect(page.locator('#toast')).toContainText('Positionen der Gefährte konnten nicht gelesen werden');
  await expect(page.locator('.he-dialog')).toHaveCount(0);
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('.he-body')).not.toHaveAttribute('inert', '');
  await expect(page.locator('.he-apply')).toBeEnabled();
  expect(w.applied).toHaveLength(0);
  // Nach einer Ablehnung ebenso: Lassen sich die Positionen nicht neu lesen, schließt die
  // Prüfung, und der Entwurf bleibt, wie er ist.
  down = false;
  await page.locator('.he-apply').click();
  const dlg = page.locator('.he-dialog');
  await expect(dlg).toContainText('Flächen: 1 → 2');
  w.spots = [...w.spots, second];
  down = true;
  await dlg.locator('.he-apply-ok').click();
  await expect(page.locator('#toast')).toContainText('deshalb wurde nichts übernommen');
  await expect(dlg).toHaveCount(0);
  expect(w.applied).toHaveLength(1);
  expect(w.hall.rev).toBe(3);
  expect(w.draft).not.toBeNull();
  await expect(page.locator('.he-body')).not.toHaveAttribute('inert', '');
  await expect(page.locator('.he-status')).toHaveText(/Entwurf gespeichert/);
});

test('leaving while the positions are read for the review opens nothing', async ({ page }) => {
  const w = world();
  await maintDraft(page, w);
  const hold = gate();
  const plan = w.overrides['/halls/1/plan'];
  let held = 0;
  await page.route('**/api/halls/1/plan', async (route) => { if (!held++) await hold.p; return plan(route); });
  // Zwei Klicks: nur eine Abfrage, nur eine Prüfung.
  await page.locator('.he-apply').click();
  await page.locator('.he-apply').click();
  await page.evaluate(() => { location.hash = '#/settings'; });
  await expect(page.locator('.he')).toHaveCount(0);
  hold.open();
  await page.waitForTimeout(300);
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  expect(held).toBe(1);
  expect(w.applied).toHaveLength(0);
});

test('an editor reopened while apply is pending stays closed when the layout cannot be read afterwards', async ({ page }) => {
  const w = world();
  const hold = gate();
  w.holdApply = hold.p;
  await open(page, w);
  await ready(page);
  await zone(page, 'Fahrstraße', [0.5, 5], [19.5, 7]);
  await saved(page);
  await page.locator('.he-apply').click();
  await page.locator('.he-dialog .he-apply-ok').click();
  await expect.poll(() => w.log.includes('apply')).toBe(true);
  await page.evaluate(() => { location.hash = '#/settings'; });
  await expect(page.locator('.he')).toHaveCount(0);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  // Wieder geöffnet mit dem Grundriss von vor dem Übernehmen (Revision 3).
  await page.evaluate(() => { location.hash = '#/hall/1?grundriss=1'; });
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  let down = true;
  const plan = w.overrides['/halls/1/plan'];
  await page.route('**/api/halls/1/plan', (route) => (down ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"could not load plan"}' }) : plan(route)));
  hold.open();
  await expect(page.locator('.he-status')).toHaveText('Grundriss konnte nicht geladen werden');
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  await expect(page.locator('.he-reload')).toHaveText('Erneut versuchen');
  down = false;
  await page.locator('.he-reload').click();
  await ready(page);
  await expect(page.locator('.pl-zone')).toHaveCount(2);
  await zone(page, 'Wartung', [9, 8.5], [13, 11]);
  await expect.poll(() => w.drafts.length).toBe(2);
  expect(w.drafts[1]).toMatchObject({ base_rev: 4, seen_at: null });
});

test('a layout applied between the plan read and the draft read: the editor starts on the new one', async ({ page }) => {
  const w = world();
  // Ein anderes Fenster übernimmt, nachdem der Grundriss gelesen wurde: Die Antwort
  // auf die Entwurfsabfrage nennt schon Revision 4, ohne Entwurf.
  const live = { ...w.hall.geometry, excl: [...w.hall.geometry.excl, { kind: 'power', x: 10, y: 1, w: 4, h: 3, rot: 0, zid: 'zp', label: 'Strom' }] };
  w.get = (n) => { if (n === 1) w.hall = { ...w.hall, rev: 4, geometry: live }; return null; };
  const requests = await open(page, w);
  await ready(page);
  await expect(page.locator('.pl-zone')).toHaveCount(2);
  expect(w.gets).toBe(2);
  expect(requests.filter((r) => r.method === 'GET' && r.path === '/halls/1/plan')).toHaveLength(2);
  await zone(page, 'Wartung', [9, 8.5], [13, 11]);
  await expect.poll(() => w.drafts.length).toBe(1);
  expect(w.drafts[0]).toMatchObject({ base_rev: 4, seen_at: null });
  expect(kinds(w.drafts[0])).toEqual(['stell', 'power', 'maint']);
});

test('a revision that never matches ends in the closed editor with a retry, not in a loop', async ({ page }) => {
  const w = world();
  w.get = () => [200, { geometry: null, rev: 99 }];
  const requests = await open(page, w);
  await expect(page.locator('.he-status')).toHaveText('Grundriss konnte nicht geladen werden');
  await expect(page.locator('.he-reload')).toHaveText('Erneut versuchen');
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('.he-body')).toHaveAttribute('inert', '');
  // Zwei neue Anläufe, dann Schluss.
  await page.waitForTimeout(400);
  expect(w.gets).toBe(3);
  expect(requests.filter((r) => r.method === 'GET' && r.path === '/halls/1/plan')).toHaveLength(3);
  expect(w.drafts).toHaveLength(0);
  w.get = null;
  await page.locator('.he-reload').click();
  await ready(page);
  await expect(page.locator('.he-reload')).toBeHidden();
});

test('a revision check whose plan read fails keeps the editor closed and offers to try again', async ({ page }) => {
  const w = world();
  let down = false;
  w.get = (n) => { if (n === 1) { w.hall = { ...w.hall, rev: 4 }; down = true; } return null; };
  const plan = w.overrides['/halls/1/plan'];
  w.overrides['/halls/1/plan'] = (route) => (down ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"could not load plan"}' }) : plan(route));
  await open(page, w);
  await expect(page.locator('.he-status')).toHaveText('Grundriss konnte nicht geladen werden');
  await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'true');
  down = false;
  await page.locator('.he-reload').click();
  await ready(page);
  await zone(page, 'Wartung', [9, 8.5], [13, 11]);
  await expect.poll(() => w.drafts.length).toBe(1);
  expect(w.drafts[0]).toMatchObject({ base_rev: 4, seen_at: null });
});

test('recovered work over a newer draft and a newer live layout: the question names both', async ({ page }) => {
  const { w, dlg, n } = await strandedOverNewer(page, { liveRev: 4 });
  await expect(dlg.locator('.he-nw-live')).toContainText('Auch der gültige Grundriss wurde seither geändert');
  await expect(dlg.locator('.he-nw-live')).toContainText('ersetzt er beim Übernehmen auch diese Änderung');
  await dlg.locator('.he-nw-mine').click();
  await loaded(page);
  await expect.poll(() => w.drafts.length).toBe(n + 1);
  expect(w.drafts[n]).toMatchObject({ base_rev: 4, seen_at: '2026-12-18T11:00:00Z' });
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

// Bauplan einlesen: das Lesen der Datei hält an, bis der Test es freigibt.
const picture = (page, width) => page.evaluate((w) => { const c = document.createElement('canvas'); c.width = w; c.height = 20; return c.toDataURL('image/png').split(',')[1]; }, width);
async function choosePlan(page, width) {
  await page.evaluate(() => { window.readOn = null; });
  await page.locator('.he-planfile').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: Buffer.from(await picture(page, width), 'base64') });
}
async function openForPlan(page, w) {
  await page.addInitScript(() => { const read = FileReader.prototype.readAsDataURL; FileReader.prototype.readAsDataURL = function (file) { window.readOn = () => read.call(this, file); }; });
  await open(page, w);
  await loaded(page);
  await page.keyboard.press('u');
}
const reading = (page) => expect.poll(() => page.evaluate(() => !!window.readOn)).toBe(true);

test('building plan: a drag under way does not bring the old one back over the one just read', async ({ page }) => {
  const w = world(), image = page.locator('.pl-under image');
  await openForPlan(page, w);
  await choosePlan(page, 40); await reading(page); await page.evaluate(() => window.readOn());
  await expect(image).toHaveCount(1);
  const first = await image.getAttribute('href');
  await choosePlan(page, 60); await reading(page);
  const box = await page.locator('.pl-ubox').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 3 });
  await page.evaluate(() => window.readOn());
  await expect(image).not.toHaveAttribute('href', first);
  const second = await image.getAttribute('href');
  await page.locator('.he svg').first().evaluate((n) => n.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', bubbles: true })));
  await page.mouse.up();
  await expect(image).toHaveAttribute('href', second);
  await expect.poll(() => w.drafts.length && w.drafts.at(-1).geometry.plan.href).toBe(second);
});

test('undo during a drag: calling the drag off afterwards does not bring the step back', async ({ page }) => {
  const w = world(), image = page.locator('.pl-under image');
  await openForPlan(page, w);
  await choosePlan(page, 40); await reading(page); await page.evaluate(() => window.readOn());
  await expect(image).toHaveCount(1);
  const box = await page.locator('.pl-ubox').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 3 });
  await page.keyboard.press('Control+z');
  await expect(image).toHaveCount(0);
  await page.locator('.he svg').first().evaluate((n) => n.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, pointerType: 'mouse', bubbles: true })));
  await page.mouse.up();
  await expect(image).toHaveCount(0);
});

test('building plan: read while someone else took the draft over, it is not reported as stored', async ({ page }) => {
  const w = world(), image = page.locator('.pl-under image');
  await openForPlan(page, w);
  await choosePlan(page, 40); await reading(page); await page.evaluate(() => window.readOn());
  await expect(image).toHaveCount(1);
  await expect(page.locator('.he-status')).toHaveText(/Entwurf gespeichert/);
  const first = await image.getAttribute('href');
  // Eine Änderung steht noch aus, während die Datei gelesen wird; ihr Speichern trifft auf den neuen Halter.
  w.draft.draft = { ...w.draft.draft, by_id: 2, by_name: 'Kollegin' };
  await page.locator('.he-insp .he-field', { hasText: 'Breite' }).locator('input').fill('6'); await page.keyboard.press('Tab');
  await choosePlan(page, 60); await reading(page);
  await expect(page.locator('#toast')).toContainText('Ein anderer Benutzer hat den Entwurf übernommen');
  await page.evaluate(() => window.readOn());
  await expect(page.locator('#toast')).toContainText('Der Bauplan wurde nicht hinterlegt: ein anderer Benutzer', { timeout: 15000 });
  await expect(image).toHaveAttribute('href', first);
  // Danach wird gar nicht erst gelesen.
  await choosePlan(page, 60);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 200)));
  expect(await page.evaluate(() => window.readOn)).toBe(null);
});

// Ein laufendes Ziehen kennt Grundriss und Auswahl, wie sie beim Anfassen waren. Was sonst
// etwas tut, bricht es deshalb zuerst ab; danach bewegt der Zeiger bis zum Loslassen nichts mehr.
test.describe('a drag held while something else happens', () => {
  const hold = async (page, a, b) => { const p = await at(page, ...a), q = await at(page, ...b); await page.mouse.move(p[0], p[1]); await page.mouse.down(); await page.mouse.move(q[0], q[1], { steps: 4 }); };
  const goOn = async (page, b) => { const q = await at(page, ...b); await page.mouse.move(q[0], q[1], { steps: 4 }); await page.mouse.up(); };
  const corners = (page) => page.locator('.pl-node').evaluateAll((l) => l.map((n) => [n.getAttribute('cx'), n.getAttribute('cy')]));
  const errorsOf = (page) => { const errors = []; page.on('pageerror', (e) => errors.push(e.message)); return errors; };

  test('Delete on a wall corner takes that corner away and moves no other', async ({ page }) => {
    const w = world(), errors = errorsOf(page);
    await open(page, w); await ready(page);
    await rectHall(page); await saved(page);
    await page.keyboard.press('v');
    const before = await corners(page), n = w.drafts.length, [x, y] = before[0].map(Number);
    expect(before).toHaveLength(4);
    await hold(page, [x, y], [x + 2, y + 2]);
    expect(await corners(page)).not.toEqual(before);
    await page.keyboard.press('Delete');
    await goOn(page, [x + 5, y + 4]);
    expect(await corners(page)).toEqual(before.slice(1));
    await expect.poll(() => w.drafts.length).toBe(n + 1);
    expect(w.drafts[n].geometry.walls.nodes).toHaveLength(3);
    expect(errors).toEqual([]);
  });

  test('Escape puts an area back, Delete removes it for good, a finger beside the plan ends the drag', async ({ page }) => {
    const w = world(), errors = errorsOf(page), places = page.locator('.pl-lab-place');
    const where = () => page.locator('[data-zone="za1"]').first().getAttribute('transform');
    await open(page, w); await ready(page);
    const before = await where();
    await hold(page, [2.5, 9.5], [8, 6]);
    expect(await where()).not.toBe(before);
    // Die Taste bleibt etwas länger gedrückt: auch dann nur das Ziehen abbrechen.
    await page.keyboard.down('Escape'); await page.keyboard.down('Escape'); await page.keyboard.up('Escape');
    await goOn(page, [12, 5]);
    expect(await where()).toBe(before);
    await ready(page);
    await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Stellplatz');
    await hold(page, [2.5, 9.5], [8, 6]);
    for (const type of ['pointerdown', 'pointerup']) await page.locator('.he-tools, .he-rail').first().dispatchEvent(type, { pointerId: 7, pointerType: 'touch' });
    await goOn(page, [12, 5]);
    expect(await where()).toBe(before);
    await ready(page);
    expect(w.drafts).toEqual([]);
    await hold(page, [2.5, 9.5], [8, 6]);
    await page.keyboard.press('Delete');
    await expect(places).toHaveCount(0);
    await page.locator('.he-svg').dispatchEvent('pointercancel', { pointerId: 1, pointerType: 'mouse' });
    await goOn(page, [12, 5]);
    await expect.poll(() => w.drafts.length).toBe(1);
    expect(kinds(w.drafts[0])).toEqual([]);
    await expect(places).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test('zooming by key goes on with the drag; undo while panning leaves no grabbing hand', async ({ page }) => {
    const w = world();
    await open(page, w); await ready(page);
    await hold(page, [2.5, 9.5], [5.5, 9.5]);
    await page.keyboard.press('Shift'); await page.keyboard.press('-');
    await goOn(page, [8.5, 9.5]);
    await expect.poll(() => w.drafts.length && w.drafts.at(-1).geometry.excl[0].x).toBeGreaterThan(6);
    await hold(page, [15, 9], [16, 9]);
    await expect(page.locator('.he-svg')).toHaveClass(/is-panning/);
    await page.keyboard.press('Control+z');
    await page.mouse.up();
    await expect(page.locator('.he-svg')).not.toHaveClass(/is-panning/);
  });

  // Ein Finger hält die Fläche, die Maus bedient den Bereich daneben: das Ziehen ist abgebrochen,
  // und die Bedienung gilt für die Fläche, wie sie davor war.
  test('a control beside the plan works at the first press and on the area as it was', async ({ page }) => {
    const w = world(), errors = errorsOf(page), cdp = await page.context().newCDPSession(page);
    const finger = (type, p) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p[0], y: p[1], id: 1 }] : [] });
    const where = () => page.locator('[data-zone="za1"]').first().getAttribute('transform');
    const holdByFinger = async () => {
      const a = await at(page, 2.5, 9.5), b = await at(page, 8, 6), before = await where();
      await finger('touchStart', a);
      for (const k of [0.3, 0.7, 1]) await finger('touchMove', [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]);
      await expect.poll(where).not.toBe(before);
    };
    const field = (name) => page.locator('.he-insp .he-field', { hasText: name }).locator('input');
    const areas = () => (w.drafts.length ? w.drafts.at(-1).geometry.excl.map((e) => [e.x, e.y, e.w, e.h]) : null);
    await open(page, w); await ready(page);
    await page.locator('[data-zone="za1"]').first().click();
    await holdByFinger();
    await field('Breite').click();
    await finger('touchEnd');
    await expect(field('Breite')).toBeFocused();
    await page.keyboard.press('Control+a'); await page.keyboard.type('5'); await page.keyboard.press('Tab');
    await expect.poll(areas).toEqual([[1, 8, 5, 3.5]]);
    await holdByFinger();
    await page.getByRole('button', { name: 'Duplizieren' }).click();
    await finger('touchEnd');
    await expect.poll(areas).toEqual([[1, 8, 5, 3.5], [1.5, 8.5, 5, 3.5]]);
    expect(errors).toEqual([]);
  });

  test('the panel shows what the drag has picked up, also while it is held', async ({ page }) => {
    const w = world(), errors = errorsOf(page), number = page.locator('.he-insp .he-field', { hasText: 'Platznummer' }).locator('input');
    w.hall.geometry.excl.push({ kind: 'stell', x: 10, y: 8, w: 3, h: 3.5, rot: 0, label: 'Stellplatz', zid: 'za2', name: 'A2' });
    await open(page, w); await ready(page);
    await page.locator('[data-zone="za1"]').first().click();
    await expect(number).toHaveValue('A1');
    await hold(page, [11.5, 9.5], [13, 7]);
    await expect(number).toHaveValue('A2');
    // Ein zweiter Finger auf einer Auswahlliste gibt ihr keinen Fokus; gezeichnet wird trotzdem.
    await goOn(page, [11.5, 9.5]);
    const width = page.locator('.he-insp .he-field', { hasText: 'Breite' }).locator('input');
    await hold(page, [13, 11.5], [15, 11.5]);
    await expect(width).toHaveValue('5');
    for (const type of ['pointerdown', 'pointerup']) await page.locator('.he-insp select').dispatchEvent(type, { pointerId: 7, pointerType: 'touch' });
    await expect(width).toHaveValue('3');
    await goOn(page, [16, 11.5]);
    await expect(width).toHaveValue('3');
    await ready(page);
    expect(errors).toEqual([]);
  });

  test('a number typed beside the plan counts before a finger on the plan picks something up', async ({ page }) => {
    const w = world(), errors = errorsOf(page), cdp = await page.context().newCDPSession(page);
    const finger = (type, p) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: p ? [{ x: p[0], y: p[1], id: 1 }] : [] });
    const areas = () => (w.drafts.length ? w.drafts.at(-1).geometry.excl.map((e) => [e.x, e.y, e.w]) : null);
    const type = async (v) => { await page.locator('.he-insp .he-field', { hasText: 'Breite' }).locator('input').click(); await page.keyboard.press('Control+a'); await page.keyboard.type(v); };
    w.hall.geometry.excl.push({ kind: 'stell', x: 10, y: 8, w: 3, h: 3.5, rot: 0, label: 'Stellplatz', zid: 'za2', name: 'A2' });
    await open(page, w); await ready(page);
    await page.locator('[data-zone="za1"]').first().click();
    await type('5');
    const a = await at(page, 11.5, 9.5), b = await at(page, 13.5, 7.5);
    await finger('touchStart', a);
    for (const k of [0.5, 1]) await finger('touchMove', [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]);
    await page.keyboard.press('Escape');
    await finger('touchEnd');
    await expect.poll(areas).toEqual([[1, 8, 5], [10, 8, 3]]);
    // Ein bloßes Antippen ebenso.
    await type('4');
    await finger('touchStart', await at(page, 2.5, 9.5)); await finger('touchEnd');
    await expect.poll(areas).toEqual([[1, 8, 5], [10, 8, 4]]);
    expect(errors).toEqual([]);
  });

  test('a number typed, then straight on to the next area by mouse: the click selects it, the drag moves it', async ({ page }) => {
    const w = world(), number = page.locator('.he-insp .he-field', { hasText: 'Platznummer' }).locator('input');
    const areas = () => (w.drafts.length ? w.drafts.at(-1).geometry.excl.map((e) => [e.x, e.y, e.w]) : null);
    const type = async (v) => { await page.locator('.he-insp .he-field', { hasText: 'Breite' }).locator('input').click(); await page.keyboard.press('Control+a'); await page.keyboard.type(v); };
    w.hall.geometry.excl.push({ kind: 'stell', x: 10, y: 8, w: 3, h: 3.5, rot: 0, label: 'Stellplatz', zid: 'za2', name: 'A2' });
    await open(page, w); await ready(page);
    await page.locator('[data-zone="za1"]').first().click();
    await type('5');
    await click(page, 11.5, 9.5);
    await expect(number).toHaveValue('A2');
    await type('4');
    await page.keyboard.down('Alt'); await drag(page, [3, 9.5], [3, 5.5]); await page.keyboard.up('Alt');
    await expect(number).toHaveValue('A1');
    await expect.poll(areas).toEqual([[1, 4, 5], [10, 8, 4]]);
  });

  // Die eingetippte Zahl verschiebt, woran gerade gezogen wird: gemeint bleibt, was gedrückt wurde.
  test('a number typed, then straight on to a handle: the handle stays the one that was pressed', async ({ page }) => {
    const w = world(), field = (name) => page.locator('.he-insp .he-field', { hasText: name }).locator('input');
    const type = async (name, v) => { await field(name).click(); await page.keyboard.press('Control+a'); await page.keyboard.type(v); };
    const area = () => { const e = w.drafts.length && w.drafts.at(-1).geometry.excl[0]; return e && [e.x, e.y, e.w, e.h]; };
    await open(page, w); await ready(page);
    await page.locator('[data-zone="za1"]').first().click();
    await type('Breite', '5');
    await drag(page, [4, 11.5], [7, 11]);
    await expect.poll(area).toEqual([1, 8, 6, 3]);
    await type('Breite', '2');
    await drag(page, [7, 11], [5, 11]);
    await expect.poll(area).toEqual([1, 8, 4, 3]);
    // Freier Boden bleibt freier Boden, auch wenn dort jetzt die Fläche liegt.
    await type('Breite', '9');
    await click(page, 8, 9.5);
    await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Halle');
    await rectHall(page);
    await page.keyboard.press('v');
    const nodes = () => page.locator('.pl-node').evaluateAll((l) => l.map((n) => [Number(n.getAttribute('cx')), Number(n.getAttribute('cy'))]));
    const start = await nodes(), [x, y] = start[2];
    await click(page, x, y);
    await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Wandpunkt');
    await type('X', String(x - 2));
    await page.keyboard.down('Alt'); await drag(page, [x, y], [x - 3, y - 1]); await page.keyboard.up('Alt');
    const now = await nodes();
    expect(now[2][0]).toBeCloseTo(x - 3, 1); expect(now[2][1]).toBeCloseTo(y - 1, 1);
    expect([now[0], now[1], now[3]]).toEqual([start[0], start[1], start[3]]);
  });

  test('a redraw waiting for one finger comes with the next press on the plan', async ({ page }) => {
    const w = world(), width = page.locator('.he-insp .he-field', { hasText: 'Breite' }).locator('input');
    await open(page, w); await ready(page);
    await page.locator('[data-zone="za1"]').first().click();
    await hold(page, [4, 11.5], [6, 11.5]);
    await expect(width).toHaveValue('5');
    await page.locator('.he-insp button').first().dispatchEvent('pointerdown', { pointerId: 7, pointerType: 'touch' });
    await page.mouse.up();
    await expect(width).toHaveValue('5');
    const p = await at(page, 15, 3); await page.mouse.move(p[0], p[1]); await page.mouse.down();
    await expect(width).toHaveValue('3');
    await page.mouse.up();
  });

  // Firefox meldet kein Verlassen, wenn das Feld mit dem Fokus entfernt wird: hier nachgestellt.
  test('a list opened again stays open: no earlier redraw is left waiting', async ({ page }) => {
    await page.addInitScript(() => { for (const t of ['blur', 'focusout']) window.addEventListener(t, (e) => { if (window.noBlur) e.stopImmediatePropagation(); }, true); });
    const w = world(), kind = page.locator('.he-insp .he-field', { hasText: 'Art' }).locator('select');
    await open(page, w); await ready(page);
    await page.locator('[data-zone="za1"]').first().click();
    await page.locator('.he-insp .he-field', { hasText: 'Breite' }).locator('input').click();
    await page.keyboard.press('Control+a'); await page.keyboard.type('5');
    const press = async () => { const r = await kind.boundingBox(); await page.mouse.move(r.x + 20, r.y + r.height / 2); await page.mouse.down(); await page.mouse.up(); };
    await press();
    await page.evaluate(() => { window.noBlur = true; });
    await kind.selectOption('power');
    await expect(page.locator('.he-insp .he-ihead h3')).toHaveText('Strom');
    await page.evaluate(() => { window.noBlur = false; });
    await kind.evaluate((n) => { n.dataset.same = '1'; });
    await press();
    await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
    await expect(kind).toHaveAttribute('data-same', '1');
  });

  test('Escape puts back a floor corner, an opening and the building plan', async ({ page }) => {
    const w = world(), errors = errorsOf(page);
    await openForPlan(page, w);
    await choosePlan(page, 40); await reading(page); await page.evaluate(() => window.readOn());
    await expect(page.locator('.pl-ubox')).toBeVisible();
    // Was gezogen wird, wo es angefasst wird und woran man seine Lage erkennt.
    const back = async (grab, by, where) => {
      const box = await grab.boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2, before = await where();
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + by[0], y + by[1], { steps: 4 });
      expect(await where()).not.toEqual(before);
      await page.keyboard.press('Escape');
      expect(await where()).toEqual(before);
      await page.mouse.move(x + 2 * by[0], y + 2 * by[1], { steps: 3 }); await page.mouse.up();
      expect(await where()).toEqual(before);
    };
    const attrs = (sel, names) => () => page.locator(sel).evaluateAll((l, ns) => l.map((n) => ns.map((k) => n.getAttribute(k))), names);
    const plan = attrs('.pl-ubox', ['x', 'y', 'width', 'height']);
    await back(page.locator('.pl-ubox'), [40, 20], plan);
    await back(page.locator('[data-uh="se"]'), [-60, -30], plan);
    await page.keyboard.press('b');
    await back(page.locator('.pl-fv').nth(2), [-50, -40], attrs('.pl-fv', ['x', 'y']));
    await rectHall(page);
    await page.keyboard.press('v');
    await expect(page.locator('.pl-open')).toHaveCount(1); // das Tor
    await back(page.locator('.pl-open'), [90, 60], () => page.locator('.pl-open').evaluate((n) => n.innerHTML));
    expect(errors).toEqual([]);
  });

  // Aus Zeichenprogrammen gewohnt: Leertaste oder H (Ansicht) halten und mit der Maus schieben.
  test('a key kept down from before does not stop the drag', async ({ page }) => {
    const w = world();
    await open(page, w); await ready(page);
    const view = () => page.locator('.he-svg .pl-world').getAttribute('transform');
    for (const key of [' ', 'h']) {
      const before = await view(), a = await at(page, 15, 9);
      await page.keyboard.down(key); await page.keyboard.down(key);
      await page.mouse.move(a[0], a[1]); await page.mouse.down(); await page.mouse.move(a[0] + 30, a[1], { steps: 3 });
      await page.keyboard.down(key);
      const half = await view();
      expect(half).not.toBe(before);
      await page.mouse.move(a[0] + 60, a[1], { steps: 3 }); await page.mouse.up(); await page.keyboard.up(key);
      expect(await view()).not.toBe(half);
    }
  });
});

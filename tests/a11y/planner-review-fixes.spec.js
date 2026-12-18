// Funde aus der Durchsicht zum bisherigen Planer (und einer zur neuen Ansicht):
// Pinch während einer Strukturbearbeitung, Abstand 0 m, Rückgängig nach „Entfernen“
// (Ursprung verschoben, Gefährt ohne Puffer) und der Tipp in ein „Kurz weg“-Gefährt.
// Alles gemockt, kein Backend.
const { test: base, expect } = require('@playwright/test');
const { mockUI, origin, classicHallView } = require('./helpers/ui-fixture');
const { overrides } = require('./helpers/overhaul-fixture');

const test = base.extend({
  browserErrors: [async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await use(errors);
    expect(errors, 'uncaught browser errors').toEqual([]);
  }, { auto: true }],
});
test.use({ serviceWorkers: 'block', locale: 'de-DE', timezoneId: 'Europe/Vienna', reducedMotion: 'reduce' });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-17T10:00:00Z'));
});

const json = (body, status = 200) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const bodyOf = route => JSON.parse(route.request().postData() || '{}');
const basePlan = overrides['/halls/1/plan'];
// Der Plan der Fixture, mit anderer Geometrie und anderen Plätzen.
const plan = ({ geometry = {}, spots = basePlan.spots } = {}) => ({ ...basePlan, hall: { ...basePlan.hall, geometry: { ...basePlan.hall.geometry, ...geometry } }, spots });
const spot = (id, x, y, extra = {}) => ({ ...basePlan.spots[0], id, vehicle_id: id, vehicle_label: 'Demo Wohnmobil ' + id, person_id: id,
  geometry: { x, y, w: 6, h: 2.4, ...extra } });
async function open(page, data, { classic = true } = {}) {
  if (classic) await classicHallView(page);
  const requests = await mockUI(page, { role: 'admin', overrides: { ...overrides, ...data } });
  await page.goto(origin + '/#/hall/1');
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  return requests;
}
// Ein Finger auf dem Plan: Playwrights Maus liefert pointerType „mouse“, die Gesten
// des Planers hören aber nur auf „touch“.
// Die Stelle muss im Fenster und über der Planfläche liegen: nur dort hört der Planer zu.
// Sonst bricht der Test mit einer klaren Meldung ab, statt den Finger woanders aufzusetzen.
const finger = (page, type, id, x, y) => page.evaluate(([t, pid, cx, cy]) => {
  const target = document.elementFromPoint(cx, cy);
  if (!target || !target.closest('.gp-planwrap')) throw new Error(`${t} bei ${Math.round(cx)}|${Math.round(cy)} trifft nicht die Planfläche, sondern ${target ? target.tagName + '.' + target.getAttribute('class') : 'nichts (außerhalb des Fensters)'}`);
  target.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, composed: true, pointerId: pid, pointerType: 'touch',
    isPrimary: pid === 11, clientX: cx, clientY: cy, button: 0, buttons: t === 'pointerup' ? 0 : 1 }));
}, [type, id, x, y]);

// Der Planer legt nach dem Öffnen und nach dem Moduswechsel verzögert neu aus
// (ResizeObserver, 60 ms) und baut dabei SVG und Blöcke neu auf. Erst wenn dasselbe
// Element eine Weile an derselben Stelle steht, taugt es für eine Geste. Gezählt werden
// Ablesungen, nicht Millisekunden: die Uhr der Seite steht.
async function settle(page, selector) {
  await expect(page.locator(selector).first()).toBeAttached();
  await page.evaluate(async (sel) => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const read = () => { const n = document.querySelector(sel), r = n && n.getBoundingClientRect(); return { n, at: r ? [r.x, r.y, r.width, r.height].join() : '' }; };
    await frame(); await frame();
    let last = read();
    for (let same = 0; same < 6;) {
      await new Promise(resolve => setTimeout(resolve, 50));
      const now = read();
      if (now.n && now.n === last.n && now.at === last.at) same++; else { same = 0; last = now; }
    }
  }, selector);
}
// Greift ein Element in seiner Mitte. Erst kommt es ins Bild (Seite und Rollbereich des
// Plans), dann folgen Ablesen, Treffer prüfen und pointerdown in einem Schritt, damit
// dazwischen kein Neuaufbau liegen kann. Trifft die Stelle etwas anderes, bricht der Test
// ab. Die Ebenen, die den ganzen Plan bedecken (Zeichenebene im Planmodus, Ebene der
// Gefährte), nehmen die Geste an und ordnen sie nach der Stelle zu: dann muss das Oberste
// darunter zum Element gehören. Liefert die Stelle des Fingers.
const grab = (page, selector, id) => page.evaluate(([sel, pid]) => {
  const el = document.querySelector(sel);
  if (!el) throw new Error('nichts zu greifen: ' + sel);
  document.querySelector('.gp-planwrap').scrollIntoView({ block: 'nearest', inline: 'nearest' });
  el.scrollIntoView({ block: 'center', inline: 'center' });
  const r = el.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  const below = hit && document.elementsFromPoint(x, y).find(n => !n.matches('.gp-drawoverlay, .gp-layer'));
  if (!below || !el.contains(below)) throw new Error(`${sel} ist bei ${Math.round(x)}|${Math.round(y)} nicht zu greifen: dort liegt ${below ? below.tagName + '.' + below.getAttribute('class') : 'nichts (außerhalb des Fensters)'}`);
  hit.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, composed: true, pointerId: pid,
    pointerType: 'touch', isPrimary: true, clientX: x, clientY: y, button: 0, buttons: 1 }));
  return { x, y };
}, [selector, id]);
// Lage von a gegenüber b in Pixeln (Mitte zu Mitte), auf Wunsch samt Größe von a: bleibt
// gleich, wenn der Plan als Ganzes wandert, etwa weil die Zeichenfläche wächst. Eine
// gewählte Wandecke ist größer gezeichnet, dort zählt nur die Lage.
const rel = (page, a, b, size = true) => page.evaluate(([sa, sb, withSize]) => {
  const ra = document.querySelector(sa).getBoundingClientRect(), rb = document.querySelector(sb).getBoundingClientRect();
  return [ra.x + ra.width / 2 - rb.x - rb.width / 2, ra.y + ra.height / 2 - rb.y - rb.height / 2, ra.width, ra.height].map(Math.round).slice(0, withSize ? 4 : 2);
}, [a, b, size]);
const walls = { nodes: [{ x: 0, y: 0 }, { x: 14, y: 0 }, { x: 14, y: 9 }, { x: 0, y: 9 }], edges: [{ a: 0, b: 1 }, { a: 1, b: 2 }, { a: 2, b: 3 }, { a: 3, b: 0 }] };
const NODE = '.gp-wnode[data-node="0"]', NEXT = '.gp-wnode[data-node="1"]', FAR = '.gp-wnode[data-node="2"]', ZONE = '.gp-block[data-id="x0"]';
// Öffnet den bisherigen Planer im Planmodus und wartet, bis er steht.
async function openPlanMode(page, data, selector = NODE) {
  const requests = await open(page, data);
  await page.getByRole('button', { name: 'Garagenplaner', exact: true }).click();
  await settle(page, selector);
  return requests;
}

test('Planer: ein zweiter Finger beendet das Ziehen einer Wandecke, sie steht wieder am alten Ort', async ({ page }) => {
  const requests = await openPlanMode(page, { '/halls/1/plan': plan({ geometry: { walls } }) });
  const before = await rel(page, NODE, FAR, false);
  const { x, y } = await grab(page, NODE, 11);
  await finger(page, 'pointermove', 11, x + 40, y + 30);
  expect(await rel(page, NODE, FAR, false), 'die Ecke folgt dem Finger').not.toEqual(before);

  // Zweiter Finger: Pinch. Die Ecke geht zurück.
  await finger(page, 'pointerdown', 12, x + 60, y + 10);
  expect(await rel(page, NODE, FAR, false)).toEqual(before);
  await finger(page, 'pointerup', 11, x + 40, y + 30);
  await finger(page, 'pointerup', 12, x + 60, y + 10);

  // Die nächste Bewegung über dem Plan zieht die alte Ecke nicht weiter, und das
  // Loslassen speichert nichts.
  const writesBefore = requests.filter(r => r.method !== 'GET').length;
  await finger(page, 'pointermove', 13, x + 50, y + 50);
  await finger(page, 'pointerup', 13, x + 50, y + 50);
  expect(await rel(page, NODE, FAR, false)).toEqual(before);
  await page.waitForTimeout(1200); // länger als die Speicherverzögerung
  expect(requests.filter(r => r.method !== 'GET').length).toBe(writesBefore);
});

// Zieht man an den linken oberen Rand, wächst die Zeichenfläche dorthin und alles
// rückt nach rechts unten. Der gemerkte Ausgangsstand muss mitrücken, sonst stellt
// der zweite Finger das Stück um genau diesen Versatz daneben.
const zonePlan = { '/halls/1/plan': plan({ geometry: { walls, excl: [{ kind: 'column', x: 8, y: 4, w: 2, h: 2, rot: 0 }] }, spots: [] }) };
for (const [name, data, subject, handle] of [
  ['eine Wandecke', { '/halls/1/plan': plan({ geometry: { walls } }) }, NODE, NODE],
  ['eine verschobene Fläche', zonePlan, ZONE, ZONE],
  ['eine in der Größe gezogene Fläche', zonePlan, ZONE, ZONE + ' .gp-rz-nw'],
  ['eine gedrehte Fläche', zonePlan, ZONE, ZONE + ' .gp-rot'],
]) {
  test('Planer: wächst die Zeichenfläche beim Ziehen, stellt der zweite Finger ' + name + ' an den alten Ort', async ({ page }) => {
    await openPlanMode(page, data, subject);
    if (handle !== subject) {
      // Griffe hat nur die gewählte Fläche: einmal antippen.
      const tap = await grab(page, subject, 9);
      await finger(page, 'pointerup', 9, tap.x, tap.y);
      await settle(page, handle);
    }
    const where = () => rel(page, subject, FAR, subject !== NODE);
    const before = await where();
    const far = async () => (await rel(page, FAR, '.gp-planwrap')).slice(0, 2);
    await grab(page, handle, 11);
    // Der Rand der Zeichenfläche muss mit dem Finger erreichbar sein: der Plan rollt an
    // seinen Anfang, die Seite zur linken oberen Ecke der Planfläche. Rollen ändert das
    // gegriffene Stück nicht. Die Stelle liegt knapp innerhalb der sichtbaren Ecke.
    const edge = await page.evaluate(() => {
      const w = document.querySelector('.gp-planwrap');
      w.scrollLeft = 0; w.scrollTop = 0;
      w.scrollIntoView({ block: 'start', inline: 'start' });
      const p = document.querySelector('.gp-plan').getBoundingClientRect(), r = w.getBoundingClientRect();
      return { x: Math.max(p.x, r.x, 0), y: Math.max(p.y, r.y, 0), reach: [p.x - r.x, p.y - r.y] };
    });
    expect(edge.reach.every(v => v >= 0), 'die linke obere Ecke des Plans ist sichtbar').toBe(true);
    // Erst nach dem Rollen ablesen: sonst gälte schon das Rollen als Wachsen.
    const farBefore = await far();
    const scrolled = () => page.evaluate(() => { const w = document.querySelector('.gp-planwrap'); return [w.scrollLeft, w.scrollTop, w.scrollWidth, w.scrollHeight].join(); });
    const sizeBefore = await scrolled();
    await finger(page, 'pointermove', 11, edge.x + 6, edge.y + 6);
    expect(await where(), 'das Stück folgt dem Finger').not.toEqual(before);
    expect([await scrolled(), await far()], 'die Zeichenfläche ist gewachsen').not.toEqual([sizeBefore, farBefore]);

    await finger(page, 'pointerdown', 12, edge.x + 60, edge.y + 40);
    expect(await where()).toEqual(before);
  });
}

// Ein Auto-Speichern mitten im Ziehen schreibt den halben Stand. Stellt der zweite
// Finger ihn zurück, muss der alte Stand hinterher, auch wenn das Speichern noch läuft.
for (const inFlight of [false, true]) {
  test('Planer: nach dem Auto-Speichern mitten im Ziehen speichert der zweite Finger den alten Stand' + (inFlight ? ', auch während das Speichern läuft' : ''), async ({ page }) => {
    const puts = []; let release = null;
    await openPlanMode(page, { '/halls/1/plan': plan({ geometry: { walls } }),
      '/halls/1': async route => {
        if (route.request().method() !== 'PUT') return json(basePlan.hall)(route);
        const n = puts.push(bodyOf(route));
        if (inFlight && n === 1) await new Promise(resolve => { release = resolve; });
        return json({ rev: n })(route);
      } });
    // Lage der Ecke 0 gegenüber Ecke 3 im gespeicherten Grundriss; keine der beiden
    // fasst die erste Änderung an.
    const saved = body => { const a = body.geometry.walls.nodes[0], b = body.geometry.walls.nodes[3]; return [Math.round((a.x - b.x) * 100) / 100, Math.round((a.y - b.y) * 100) / 100]; };

    // Erste Änderung (Ecke 1), losgelassen: der Plan ist geändert, das Speichern steht an.
    const first = await grab(page, NEXT, 11);
    await finger(page, 'pointermove', 11, first.x - 40, first.y + 30);
    await finger(page, 'pointerup', 11, first.x - 40, first.y + 30);
    expect(puts.length).toBe(0);
    // Gleich die nächste Ecke greifen und halten, bis das Auto-Speichern kommt.
    await settle(page, NODE);
    const before = await rel(page, NODE, FAR, false);
    const { x, y } = await grab(page, NODE, 11);
    await finger(page, 'pointermove', 11, x + 80, y + 60);
    await expect.poll(() => puts.length).toBe(1);
    expect(saved(puts[0]), 'gespeichert ist der halb gezogene Stand').not.toEqual([0, -9]);

    await finger(page, 'pointerdown', 12, x + 120, y + 20);
    expect(await rel(page, NODE, FAR, false)).toEqual(before);
    if (release) release();
    await expect.poll(() => puts.length, { timeout: 5000 }).toBe(2);
    expect(saved(puts[1])).toEqual([0, -9]);
  });
}

// Das Speichern des Grundrisses prüft dessen Revision. Wer nur ein Gefährt verschiebt,
// hängt daran nicht: der Grundriss geht dann gar nicht mit. Ist er aber geändert und der
// Server lehnt ihn ab, hält das Speichern an, bis neu geladen wird.
const VEH = '.gp-block.veh';
async function openWithSaves(page, wallNodes, layoutStatus, hold, { rev, spotAnswer } = {}) {
  const saves = { layout: [], spot: [] };
  const data = plan({ geometry: { walls: { ...walls, nodes: wallNodes } }, spots: [spot(1, 2, 2)] });
  await open(page, {
    '/halls/1/plan': rev == null ? data : { ...data, hall: { ...data.hall, rev } },
    '/halls/1': async route => {
      if (route.request().method() !== 'PUT') return json(basePlan.hall)(route);
      saves.layout.push(bodyOf(route));
      if (hold) await hold;
      return layoutStatus === 409 ? json({ error: 'layout changed', rev: 7 }, 409)(route) : json({ rev: (rev || 0) + saves.layout.length })(route);
    },
    '/spots/1': async route => { saves.spot.push(bodyOf(route)); return (spotAnswer ? await spotAnswer(saves.spot.length) : json({ ok: true }))(route); } });
  await settle(page, VEH);
  return saves;
}
// Zieht das Gefährt mit der Maus um dx Pixel nach rechts. Es rückt vorher in die Mitte
// des Fensters, weg von der Meldung am unteren Rand.
async function dragVehicle(page, dx) {
  await settle(page, VEH);
  await page.locator(VEH).evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
  const box = await page.locator(VEH).boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y, { steps: 4 });
  await page.mouse.move(x + dx, y, { steps: 4 });
  await page.mouse.up();
}

test('Planer: wer nur ein Gefährt verschiebt, schickt den Grundriss nicht mit', async ({ page }) => {
  // Die Wände liegen schon so, wie das Einpassen sie legt: beim Öffnen verschiebt sich nichts.
  const saves = await openWithSaves(page, walls.nodes.map(n => ({ x: n.x + 0.7, y: n.y + 0.7 })), 200);
  await dragVehicle(page, 90);
  await expect.poll(() => saves.spot.length).toBe(1);
  expect(saves.spot[0].geometry.x, 'das Gefährt steht weiter rechts').toBeGreaterThan(2);
  await expect(page.locator('.gp button', { hasText: '✓ Gespeichert' })).toBeVisible();
  expect(saves.layout).toEqual([]);
});

test('Planer: ein Konflikt am Grundriss hält das Speichern an, kein Platz wird geschrieben', async ({ page }) => {
  // Diese Wände rückt das Einpassen beim Öffnen um 0,5 m (auf 0,7 m Rand): der Grundriss
  // ist damit geändert, alle Plätze stehen im verschobenen Rahmen, und er geht mit dem
  // ersten Speichern mit. Der Server lehnt ihn ab: jemand anderes war schneller.
  const saves = await openWithSaves(page, walls.nodes.map(n => ({ x: n.x + 0.2, y: n.y + 0.2 })), 409);
  await dragVehicle(page, 90);
  await expect.poll(() => saves.layout.length).toBe(1);
  await expect(page.locator('#toast')).toContainText('Der Grundriss wurde inzwischen von einer anderen Sitzung geändert');
  await expect(page.locator('.gp button', { hasText: '● Speichern' })).toBeVisible();
  // Eine weitere Verschiebung löst kein Speichern mehr aus, weder Grundriss noch Platz.
  // Gewartet wird deutlich länger als die Entprellung (0,8 s).
  await dragVehicle(page, -60);
  await page.waitForTimeout(2500);
  expect(saves.layout.length).toBe(1);
  expect(saves.spot, 'kein Platz über den Stand der anderen Sitzung geschrieben').toEqual([]);
  // Auch „Speichern“ von Hand schickt nichts mehr: erst das Neuladen hebt das Anhalten auf.
  await page.locator('.gp button', { hasText: '● Speichern' }).click();
  await expect(page.locator('#toast')).toContainText('Speichern ist angehalten, bis die Seite neu geladen ist.');
  await page.waitForTimeout(1200);
  expect(saves.layout.length).toBe(1);
  expect(saves.spot).toEqual([]);
});

// Der Konflikt kommt, während schon die nächste Änderung auf ihr Speichern wartet: die
// Entprellung von vorher darf danach nicht mehr feuern, sonst gingen Grundriss oder Plätze
// doch noch hinaus.
test('Planer: ein Konflikt am Grundriss hält auch das Speichern an, das währenddessen schon anstand', async ({ page }) => {
  let release;
  const saves = await openWithSaves(page, walls.nodes.map(n => ({ x: n.x + 0.2, y: n.y + 0.2 })), 409, new Promise(resolve => { release = resolve; }));
  await dragVehicle(page, 90);
  await expect.poll(() => saves.layout.length).toBe(1);
  // Das Speichern des Grundrisses läuft noch. Rückgängig stellt das Gefährt zurück und
  // zieht die Entprellung neu auf; gleich danach antwortet der Server mit dem Konflikt.
  await page.keyboard.press('Control+z');
  await expect(page.locator('#toast')).toContainText('Rückgängig');
  release();
  await expect(page.locator('#toast')).toContainText('Der Grundriss wurde inzwischen von einer anderen Sitzung geändert');
  await page.waitForTimeout(2500); // deutlich länger als die Entprellung (0,8 s)
  expect(saves.layout.length).toBe(1);
  expect(saves.spot, 'kein Platz nach dem Konflikt geschrieben').toEqual([]);
  await expect(page.locator('.gp button', { hasText: '● Speichern' })).toBeVisible();
});

// Auch der einzelne Platz hängt am Grundriss: er trägt dessen Revision mit (hall_rev), und
// der Server lehnt ihn ab, wenn inzwischen jemand den Grundriss geändert hat.
const stale = json({ error: 'the hall layout was changed in the meantime', code: 'layout_changed', rev: 9 }, 409);
const still = walls.nodes.map(n => ({ x: n.x + 0.7, y: n.y + 0.7 })); // so legt das Einpassen die Wände: nichts verschiebt sich

test('Planer: der Platz trägt die Revision des Grundrisses mit', async ({ page }) => {
  const saves = await openWithSaves(page, still, 200, null, { rev: 4 });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.spot.length).toBe(1);
  expect(saves.spot[0].hall_rev).toBe(4);
  expect(saves.layout).toEqual([]);
});

test('Planer: nach dem eigenen Speichern des Grundrisses trägt der Platz dessen neue Revision', async ({ page }) => {
  // Das Einpassen verschiebt den Grundriss: er geht zuerst hinaus, der Platz danach.
  const saves = await openWithSaves(page, walls.nodes.map(n => ({ x: n.x + 0.2, y: n.y + 0.2 })), 200, null, { rev: 4 });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.spot.length).toBe(1);
  expect(saves.layout.map(b => b.rev)).toEqual([4]);
  expect(saves.spot[0].hall_rev, 'die Revision aus der Antwort auf den Grundriss').toBe(5);
  await expect(page.locator('.gp button', { hasText: '✓ Gespeichert' })).toBeVisible();
});

test('Planer: ein Platz gegen einen überholten Grundriss hält das Speichern an', async ({ page }) => {
  const saves = await openWithSaves(page, still, 200, null, { rev: 4, spotAnswer: () => stale });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.spot.length).toBe(1);
  await expect(page.locator('#toast')).toContainText('Der Grundriss wurde inzwischen von einer anderen Sitzung geändert');
  await expect(page.locator('.gp button', { hasText: '● Speichern' })).toBeVisible();
  // Eine weitere Verschiebung schreibt nichts mehr (Entprellung 0,8 s).
  await dragVehicle(page, -60);
  await page.waitForTimeout(2500);
  expect(saves.spot.length).toBe(1);
  expect(saves.layout).toEqual([]);
});

test('Planer: ein eingereihter Platz geht nach dem Konflikt nicht mehr hinaus', async ({ page }) => {
  // Zweimal „Pufferzone“ kurz nacheinander: der zweite PUT wartet hinter dem ersten.
  // Der erste bekommt den Konflikt; der zweite darf dann nicht mehr starten.
  let release; const held = new Promise(resolve => { release = resolve; });
  const saves = await openWithSaves(page, still, 200, null, { rev: 4, spotAnswer: async () => { await held; return stale; } });
  await page.locator(VEH).evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
  await page.locator(VEH).click();
  const toggle = page.locator('.gp button', { hasText: 'Pufferzone:' });
  await toggle.click();
  await expect.poll(() => saves.spot.length).toBe(1);
  await toggle.click();
  await expect(toggle).toContainText('Pufferzone: an');
  release();
  await expect(page.locator('#toast')).toContainText('Der Grundriss wurde inzwischen von einer anderen Sitzung geändert');
  await page.waitForTimeout(2500); // deutlich länger als die Entprellung (0,8 s)
  expect(saves.spot.length, 'nur der erste PUT ging hinaus').toBe(1);
  await expect(page.locator('.gp button', { hasText: '● Speichern' })).toBeVisible();
});

// Wer weitergeht, während die Halle noch lädt, bekommt sie nicht mehr eingehängt: keine
// weiteren Abfragen, kein Dialog des Editors auf der neuen Seite.
for (const [name, hash, later] of [['Hallenansicht', '#/hall/1', '/vehicles/unassigned'], ['Editor', '#/hall/1?grundriss=1', '/halls/1/draft']]) {
  test(name + ': wer während des Ladens weitergeht, bekommt die Halle nicht mehr eingehängt', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    let release; const held = new Promise(resolve => { release = resolve; });
    const requests = await mockUI(page, { role: 'admin', overrides: { ...overrides,
      '/halls/1/plan': async route => { await held; return json({ ...basePlan, hall: { ...basePlan.hall, rev: 3 } })(route); },
      // Ein fremder Entwurf: der Editor fragte beim Einhängen, ob man ihn übernimmt.
      '/halls/1/draft': json({ geometry: basePlan.hall.geometry, draft: { by_id: 2, by_name: 'Anna', at: '2026-12-17T09:00:00Z', base_rev: 3 }, rev: 3 }) } });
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

test('Planer: ein gespeicherter Abstand von 0 m bleibt 0 m', async ({ page }) => {
  await open(page, { '/halls/1/plan': plan({ geometry: { settings: { buffer: true, bufferM: 0 } } }) });
  await expect(page.locator('.gp-seg span', { hasText: /^0,0 m$/ })).toHaveCount(1);
});

test('Planer: ohne gespeicherten Abstand gilt weiter 1 m', async ({ page }) => {
  await open(page, { '/halls/1/plan': plan({ geometry: { settings: { buffer: true } } }) });
  await expect(page.locator('.gp-seg span', { hasText: /^1,0 m$/ })).toHaveCount(1);
});

async function removeFirst(page) {
  await page.locator('.gp-block.veh').first().click();
  await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('aus dem Plan entfernt');
}

test('Planer: Rückgängig nach „Entfernen“ trifft dieselbe Stelle, auch wenn „Passen“ den Ursprung verschoben hat', async ({ page }) => {
  let posted = null;
  await open(page, {
    '/halls/1/plan': plan({ spots: [spot(1, 1, 1), spot(2, 2, 4)] }),
    '/spots/1': json({ ok: true }),
    '/halls/1/spots': route => { posted = bodyOf(route); return json({ id: 50, label: posted.label }, 201)(route); },
    '/spots/50/vehicle': json({ ok: true }) });
  await removeFirst(page);
  // Ohne Wände richtet sich „Passen“ nach dem verbliebenen Gefährt (2 | 4) und rückt es
  // auf 0,4 m an den Rand: alles wandert um −1,6 | −3,6, auch die gemerkte Stelle.
  await page.locator('[title^="Einpassen"]').first().click();
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => posted).not.toBeNull();
  expect([posted.geometry.x, posted.geometry.y]).toEqual([-0.6, -2.6]);
});

test('Planer: Rückgängig legt ein Gefährt ohne Puffer wieder dicht neben das andere', async ({ page }) => {
  let posted = null;
  // 0,3 m Abstand bei 1 m Puffer: gültig nur, weil Gefährt 1 keinen Puffer hat.
  await open(page, {
    '/halls/1/plan': plan({ geometry: { settings: { buffer: true, bufferM: 1 } }, spots: [spot(1, 1, 1, { noBuf: true }), spot(2, 7.3, 1)] }),
    '/spots/1': json({ ok: true }),
    '/halls/1/spots': route => { posted = bodyOf(route); return json({ id: 50, label: posted.label }, 201)(route); },
    '/spots/50/vehicle': json({ ok: true }) });
  await removeFirst(page);
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => posted).not.toBeNull();
  expect(posted.geometry).toMatchObject({ x: 1, y: 1, noBuf: true });
  await expect(page.locator('.gp-block.veh')).toHaveCount(2);
});

test('Planer: Rückgängig lehnt eine Stelle weiter ab, an der inzwischen ein anderes Gefährt steht', async ({ page }) => {
  let posted = null;
  await open(page, {
    '/halls/1/plan': plan({ spots: [spot(1, 1, 1, { noBuf: true }), spot(2, 6, 2)] }),
    '/spots/1': json({ ok: true }),
    '/halls/1/spots': route => { posted = bodyOf(route); return json({ id: 50, label: posted.label }, 201)(route); } });
  // Gefährt 2 überlappt Gefährt 1 schon beim Laden: die echte Überlappung zählt auch ohne Puffer.
  await removeFirst(page);
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect(page.locator('#toast')).toContainText('Kein Platz frei');
  expect(posted).toBeNull();
});

test('Hallenansicht: ein Tipp mitten in ein „Kurz weg“-Gefährt wählt es aus', async ({ page }) => {
  await open(page, { '/halls/1/plan': plan({ spots: [{ ...basePlan.spots[0], away: true }] }) }, { classic: false });
  const veh = page.locator('.pl-veh.is-away');
  await expect(veh).toHaveCount(1);
  await settle(page, '.pl-veh.is-away .pl-veh-body');
  const box = await veh.locator('.pl-veh-body').boundingBox();
  // Knapp neben der Mitte: dort liegt kein Zeichen, nur die Fläche des Gefährts.
  await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await expect(veh).toHaveClass(/is-sel/);
});

test('Platz-Link: zeigt die neue Ansicht, ohne die gewählte bisherige Ansicht zu überschreiben', async ({ page }) => {
  await classicHallView(page);
  await mockUI(page, { role: 'admin', overrides });
  const stored = () => page.evaluate(() => localStorage.getItem('parkrr-hall-ui'));
  await page.goto(origin + '/#/hall/1?platz=A2');
  await expect(page.locator('.hv')).toBeVisible();
  expect(await stored()).toBe('alt');
  // Ohne Platz in der Adresse gilt wieder die gemerkte Wahl.
  await page.evaluate(() => { location.hash = '#/hall/1'; });
  await expect(page.locator('.gp')).toBeVisible();
  await expect(page.locator('.hv')).toHaveCount(0);
  expect(await stored()).toBe('alt');
  // ?ansicht= merkt sich die Wahl weiterhin.
  await page.evaluate(() => { location.hash = '#/hall/1?ansicht=neu'; });
  await expect(page.locator('.hv')).toBeVisible();
  expect(await stored()).toBe('neu');
});

// Auto-Anordnen und „Rückgängig“ gehören zur Route: wer den Planer verlässt, löst
// keinen weiteren Request mehr aus. Das Löschen des Auto-Anordnens hängt am Grundriss
// wie die übrigen Schreibzugriffe (hall_rev).
// Gefährte 1 und 2 sind länger als die Halle (14 m): für sie gibt es keinen Platz,
// Auto-Anordnen nimmt sie aus dem Plan. Gefährt 3 passt und wird nur verschoben.
// puts sammelt, was die PUTs auf einzelne Plätze schreiben (Pfad und Lage).
async function openArrange(page, answerDelete, before, { spots, puts } = {}) {
  const calls = [];
  const note = (answer) => async route => {
    const u = new URL(route.request().url());
    calls.push(route.request().method() + ' ' + u.pathname.slice(4) + u.search);
    if (puts && route.request().method() === 'PUT' && bodyOf(route).geometry) { const g = bodyOf(route).geometry; puts.push(u.pathname.slice(4) + ' ' + [g.x, g.y, g.rot].join('|')); }
    return (await answer(route))(route);
  };
  // Gefährt 3 zuerst: es ist schon umgestellt, wenn das erste Löschen beantwortet wird.
  const base = plan({ spots: spots || [spot(3, 1, 6), spot(1, 0, 0, { w: 20 }), spot(2, 0, 3, { w: 20 })] });
  await open(page, {
    '/halls/1/plan': { ...base, hall: { ...base.hall, rev: 4 } },
    '/spots/1': note(answerDelete), '/spots/2': note(() => json({ ok: true })),
    '/spots/3': note(() => json({ ok: true })),
    '/halls/1/spots/geometry': note(() => json({ ok: true })) });
  if (before) await before();
  await page.locator('button', { hasText: 'Platzierte anordnen' }).click();
  await page.locator('#confirm-ok').click();
  return calls;
}

test('Planer: wer während des Auto-Anordnens weitergeht, löst keinen weiteren Request aus', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const calls = await openArrange(page, async () => { await held; return json({ ok: true }); });
  await expect.poll(() => calls.length).toBe(1);
  await page.evaluate(() => { location.hash = '#/persons'; });
  await expect(page.locator('.gp')).toHaveCount(0);
  release();
  await expect(page.locator('#toast')).toContainText('Auto-Anordnen abgebrochen');
  await page.waitForTimeout(400);
  expect(calls, 'weder das zweite Löschen noch der Batch').toEqual(['DELETE /spots/1?hall_rev=4&vehicle_id=1']);
});

test('Planer: das Löschen beim Auto-Anordnen trägt die Revision, ein überholter Grundriss beendet den Lauf', async ({ page }) => {
  const calls = await openArrange(page, () => stale);
  await expect(page.locator('#toast')).toContainText('Der Grundriss wurde inzwischen von einer anderen Sitzung geändert');
  await page.waitForTimeout(400);
  expect(calls, 'nur das erste Löschen, mit hall_rev').toEqual(['DELETE /spots/1?hall_rev=4&vehicle_id=1']);
  await expect(page.locator('.gp-block.veh'), 'kein Gefährt wurde aus dem Plan genommen').toHaveCount(3);
});

// Bleibt der Platz, weil er inzwischen ein anderer ist (anderes Gefährt, ein „Kurz weg“
// kehrt dorthin zurück), war der Rest ohne ihn gepackt: kein Batch, und das Speichern
// hält an. Der Planer schreibt nichts zurück; was am Server gilt, zeigt das Neuladen.
const changed = json({ error: 'a paused vehicle returns to this spot', code: 'changed' }, 409);
test('Planer: lehnt der Server das Löschen beim Auto-Anordnen als geändert ab, endet der Lauf ohne Batch und hält an', async ({ page }) => {
  const puts = [];
  const calls = await openArrange(page, () => changed, undefined, { puts });
  await expect(page.locator('#toast')).toContainText('Auto-Anordnen abgebrochen: ein Stellplatz wurde inzwischen geändert. Bitte neu laden.');
  // Länger als die Entprellung des Speicherns: es geht nichts mehr hinaus.
  await page.waitForTimeout(1500);
  expect(calls, 'kein zweites Löschen, kein Batch, kein Zurückschreiben').toEqual(['DELETE /spots/1?hall_rev=4&vehicle_id=1']);
  expect(puts, 'keine Lage wird geschrieben').toEqual([]);
  await expect(page.locator('.gp-block.veh'), 'kein Gefährt wurde aus dem Plan genommen').toHaveCount(3);
  // Auch „Speichern“ hebt das Anhalten nicht auf: erst das Neuladen.
  await page.locator('.gp-tbtn', { hasText: 'Speichern' }).click();
  await expect(page.locator('#toast')).toContainText('Speichern ist angehalten, bis die Seite neu geladen ist.');
  await page.waitForTimeout(600);
  expect(calls, 'auch nach „Speichern“ kein Request').toEqual(['DELETE /spots/1?hall_rev=4&vehicle_id=1']);
});

// Ein Auto-Speichern während des Laufs (hier ausgelöst über den Status von Gefährt 3)
// legt den schon verschobenen Platz an der neuen Stelle ab. Lehnt der Server danach das
// Löschen ab, schreibt der Planer nichts nach: das Speichern hält an.
test('Planer: nach der Ablehnung beim Auto-Anordnen geht auch nach einem Zwischenspeichern nichts mehr hinaus', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const puts = [];
  // Die beiden zu langen Gefährte stehen unten, damit die neue Stelle von Gefährt 3
  // (oben links) gültig ist und das Auto-Speichern sie wirklich schreibt.
  const spots = [spot(3, 7, 1), spot(1, 0, 6.5, { w: 20 }), spot(2, 0, 9.5, { w: 20 })];
  const calls = await openArrange(page, async () => { await held; return changed; }, async () => {
    await page.locator('.gp-block.veh[data-id="3"]').click();
  }, { spots, puts });
  await expect.poll(() => calls.length).toBe(1);
  await page.locator('.gp-segd button').nth(1).click();
  await expect.poll(() => puts.length, 'das Auto-Speichern schreibt die neue Stelle').toBe(1);
  release();
  await expect(page.locator('#toast')).toContainText('Auto-Anordnen abgebrochen: ein Stellplatz wurde inzwischen geändert. Bitte neu laden.');
  await page.waitForTimeout(1500);
  expect(puts.length, 'kein weiteres Speichern nach dem Anhalten').toBe(1);
  expect(calls.filter(c => c.includes('geometry')), 'kein Batch').toEqual([]);
});

test('Planer: ein Platzieren, das hinter einem abgelehnten Grundriss wartet, geht nicht mehr hinaus', async ({ page }) => {
  // Das Einpassen verschiebt den Grundriss: nach dem Ziehen geht er zuerst hinaus und
  // bleibt hier hängen. „Rückgängig“ nach „Entfernen“ wartet dahinter.
  let release; const held = new Promise(resolve => { release = resolve; });
  let posted = 0;
  const saves = { layout: 0 };
  const data = plan({ geometry: { walls: { ...walls, nodes: walls.nodes.map(n => ({ x: n.x + 0.2, y: n.y + 0.2 })) } }, spots: [spot(1, 2, 2)] });
  await open(page, {
    '/halls/1/plan': { ...data, hall: { ...data.hall, rev: 4 } },
    '/halls/1': async route => {
      if (route.request().method() !== 'PUT') return json(basePlan.hall)(route);
      saves.layout++; await held;
      return json({ error: 'layout changed', rev: 7 }, 409)(route);
    },
    '/spots/1': json({ ok: true }),
    '/halls/1/spots': route => { posted++; return json({ id: 50, label: 'x' }, 201)(route); },
    '/spots/50/vehicle': json({ ok: true }) });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.layout).toBe(1);
  await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('aus dem Plan entfernt');
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await page.waitForTimeout(300);
  expect(posted, 'wartet auf den Grundriss').toBe(0);
  release();
  await expect(page.locator('#toast')).toContainText('Der Grundriss wurde inzwischen von einer anderen Sitzung geändert');
  await page.waitForTimeout(400);
  expect(posted, 'nach dem Konflikt nicht mehr geschickt').toBe(0);
  await expect(page.locator('#toast'), 'die Meldung zum Konflikt bleibt stehen').toContainText('Der Grundriss wurde inzwischen von einer anderen Sitzung geändert');
});

// Das Verknüpfen von Platz und Gefährt prüft den Grundriss am Server nicht. Hält ein
// Konflikt an anderer Stelle das Speichern an, während das Anlegen (oder der neue
// Zuschnitt) noch unterwegs ist, geht das Verknüpfen danach nicht mehr hinaus; ein eben
// angelegter Platz wird wieder weggeräumt.
const CONFLICT = 'Der Grundriss wurde inzwischen von einer anderen Sitzung geändert';
function linkCalls(held, more = {}) {
  const calls = [];
  const note = (answer, wait) => async route => {
    const u = new URL(route.request().url());
    calls.push(route.request().method() + ' ' + u.pathname.slice(4) + u.search);
    if (wait) await wait;
    return answer(route);
  };
  return { calls, data: {
    '/spots/1': note(stale),
    '/halls/1/spots': note(json({ id: 50, label: 'x' }, 201), held),
    '/spots/50': note(json({ ok: true })),
    '/spots/50/vehicle': note(json({ ok: true })),
    '/halls/1/spots/geometry': note(json({ ok: true })),
    ...Object.fromEntries(Object.entries(more).map(([path, [answer, wait]]) => [path, note(answer, wait)])) } };
}
// „Pufferzone“ am Gefährt 1 schreibt dessen Platz; der Server lehnt ihn als überholt ab.
async function selectFirst(page) {
  const veh = page.locator('.gp-block.veh[data-id="1"]');
  await veh.evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
  await veh.click();
  await expect(page.locator('.gp button', { hasText: 'Pufferzone:' })).toBeVisible();
}
async function haltByBuffer(page, calls, selected = false) {
  if (!selected) await selectFirst(page);
  await page.locator('.gp button', { hasText: 'Pufferzone:' }).click();
  await expect.poll(() => calls.filter(c => c === 'PUT /spots/1').length).toBe(1);
  await expect(page.locator('#toast')).toContainText(CONFLICT);
}

test('Planer: hält ein Konflikt das Speichern an, während ein Platz angelegt wird, wird nicht verknüpft und der Platz weggeräumt', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const { calls, data } = linkCalls(held, { '/spots/2': [json({ ok: true })] });
  await open(page, { '/halls/1/plan': plan({ spots: [spot(1, 1, 1), spot(2, 1, 5)] }), ...data });
  await page.locator('.gp-block.veh[data-id="2"]').click();
  await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('aus dem Plan entfernt');
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => calls.includes('POST /halls/1/spots')).toBe(true);
  await haltByBuffer(page, calls);
  release();
  await expect.poll(() => calls.includes('DELETE /spots/50?expect_empty=1')).toBe(true);
  await page.waitForTimeout(400);
  expect(calls.filter(c => c.startsWith('PUT /spots/50')), 'kein Verknüpfen nach dem Konflikt').toEqual([]);
  await expect(page.locator('.gp-block.veh'), 'das Gefährt steht nicht im Plan').toHaveCount(1);
  await expect(page.locator('#toast'), 'die Meldung zum Konflikt bleibt stehen').toContainText(CONFLICT);
});

test('Planer: hält ein Konflikt das Speichern beim Auto-Anordnen an, wird der angelegte Platz weggeräumt und der Lauf endet', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const { calls, data } = linkCalls(held);
  const base = plan({ spots: [spot(1, 1, 1)] });
  await open(page, { '/halls/1/plan': { ...base, hall: { ...base.hall, rev: 4 } }, ...data });
  await page.locator('button', { hasText: '+ „Nicht platzierte"' }).click();
  await page.locator('#confirm-ok').click();
  await expect.poll(() => calls.includes('POST /halls/1/spots')).toBe(true);
  await haltByBuffer(page, calls);
  release();
  await expect.poll(() => calls.includes('DELETE /spots/50?expect_empty=1')).toBe(true);
  await page.waitForTimeout(400);
  expect(calls, 'ein Anlegen, kein Verknüpfen, kein Batch').toEqual(['POST /halls/1/spots', 'PUT /spots/1', 'DELETE /spots/50?expect_empty=1']);
  await expect(page.locator('.gp-block.veh')).toHaveCount(1);
});

test('Planer: hält ein Konflikt das Speichern an, während der bisherige Platz zugeschnitten wird, wird nicht verknüpft', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const { calls, data } = linkCalls(null, { '/spots/3': [json({ id: 3 }), held], '/spots/3/vehicle': [json({ ok: true })] });
  const unassigned = overrides['/vehicles/unassigned'].map((v, i) => i === 0 ? { ...v, prev_spot_id: 3, prev_hall_id: 1, prev_from_copy: true } : v);
  await open(page, { '/vehicles/unassigned': unassigned, ...data,
    '/halls/1/plan': plan({ spots: [spot(1, 1, 1), { id: 3, label: 'Leerer Platz #3', geometry: { x: 7.5, y: 5, w: 6, h: 2.4, rot: 0 } }] }) });
  // Erst Gefährt 1 wählen: ist ein Gefährt bereit, legt ein Tipp auf den Plan es ab.
  await selectFirst(page);
  await page.locator('.gp-vehc', { hasText: unassigned[0].label }).locator('.gp-vpick').click();
  await page.getByRole('button', { name: /^Vorschlag 1 übernehmen: Vorjahresplatz/ }).click();
  await expect.poll(() => calls.includes('PUT /spots/3')).toBe(true);
  await haltByBuffer(page, calls, true);
  release();
  await page.waitForTimeout(500);
  expect(calls, 'nur der Zuschnitt und der abgelehnte Platz').toEqual(['PUT /spots/3', 'PUT /spots/1']);
  await expect(page.locator('.gp-vehc', { hasText: unassigned[0].label }), 'das Gefährt bleibt in „Nicht platziert“').toHaveCount(1);
  await expect(page.locator('#toast')).toContainText(CONFLICT);
});

// Das Wegräumen nennt den Stand, mit dem das Anlegen geantwortet hat (expect_version):
// einen Platz, den inzwischen jemand verschoben hat, löscht der Server damit nicht.
test('Planer: das Wegräumen trägt die Version des eben angelegten Platzes', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const { calls, data } = linkCalls(held, { '/spots/2': [json({ ok: true })],
    '/halls/1/spots': [json({ id: 50, label: 'x', updated_at: '2026-12-17T10:00:00.123456+01:00' }, 201), held] });
  await open(page, { '/halls/1/plan': plan({ spots: [spot(1, 1, 1), spot(2, 1, 5)] }), ...data });
  await page.locator('.gp-block.veh[data-id="2"]').click();
  await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('aus dem Plan entfernt');
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => calls.includes('POST /halls/1/spots')).toBe(true);
  await haltByBuffer(page, calls);
  release();
  await expect.poll(() => calls.filter(c => c.startsWith('DELETE /spots/50'))).toEqual(['DELETE /spots/50?expect_empty=1&expect_version=2026-12-17T10%3A00%3A00.123456%2B01%3A00']);
});

// Das Wegräumen löscht nur einen leeren Platz (expect_empty). Hat ihn inzwischen jemand
// belegt oder hängt ein „Kurz weg“ an ihm, bleibt er am Server. Der Planer erfindet ihn
// nicht im Plan nach (seine Lage kennt nur der Server), er hält das Speichern an.
test('Planer: ein Platz, den das Wegräumen nicht löschen darf, hält das Speichern an', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const { calls, data } = linkCalls(held, { '/spots/2': [json({ ok: true })], '/spots/50': [changed] });
  await open(page, { '/halls/1/plan': plan({ spots: [spot(1, 1, 1), spot(2, 1, 5)] }), ...data });
  await page.locator('.gp-block.veh[data-id="2"]').click();
  await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('aus dem Plan entfernt');
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => calls.includes('POST /halls/1/spots')).toBe(true);
  await haltByBuffer(page, calls);
  release();
  await expect.poll(() => calls.includes('DELETE /spots/50?expect_empty=1')).toBe(true);
  await expect(page.locator('.gp-block.veh[data-id="50"]'), 'kein erfundener Platz im Plan').toHaveCount(0);
  expect(calls.filter(c => c.startsWith('PUT /spots/50')), 'kein Verknüpfen').toEqual([]);
});

// Scheitert das Wegräumen eines eben angelegten Platzes aus einem anderen Grund, bleibt
// er leer am Server stehen: auch dann hält das Speichern an, bis neu geladen wird.
test('Planer: ein gescheitertes Wegräumen hält das Speichern an und sagt es', async ({ page }) => {
  const { calls, data } = linkCalls(null, {
    '/spots/2': [json({ ok: true })],
    '/spots/50/vehicle': [json({ error: 'boom' }, 500)],
    '/spots/50': [json({ error: 'boom' }, 500)],
    '/spots/1': [json({ ok: true })] });
  await open(page, { '/halls/1/plan': plan({ spots: [spot(1, 1, 1), spot(2, 1, 5)] }), ...data });
  await page.locator('.gp-block.veh[data-id="2"]').click();
  await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
  await expect(page.locator('#toast')).toContainText('aus dem Plan entfernt');
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect(page.locator('#toast')).toContainText('Ein nicht verknüpfter Stellplatz konnte nicht entfernt werden');
  // Danach geht kein Platz mehr hinaus, auch nicht über „Pufferzone“: der Schalter
  // wechselt (die Änderung ist da), geschrieben wird sie nicht.
  await selectFirst(page);
  const toggle = page.locator('.gp button', { hasText: 'Pufferzone:' });
  const was = await toggle.textContent();
  await toggle.click();
  await expect(toggle).not.toHaveText(was);
  await page.waitForTimeout(1500); // länger als die Entprellung (0,8 s)
  expect(calls.filter(c => c === 'PUT /spots/1'), 'angehalten').toEqual([]);
  await page.locator('.gp button', { hasText: '● Speichern' }).click();
  await expect(page.locator('#toast')).toContainText('Speichern ist angehalten, bis die Seite neu geladen ist.');
  expect(calls.filter(c => c === 'PUT /spots/1'), 'auch nach „Speichern“ nicht').toEqual([]);
});

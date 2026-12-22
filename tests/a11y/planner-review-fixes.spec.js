// Funde aus der Durchsicht zum bisherigen Planer (und einer zur neuen Ansicht):
// Pinch während einer Strukturbearbeitung, Abstand 0 m, Rückgängig nach „Entfernen“
// (Ursprung verschoben, Gefährt ohne Puffer), der Tipp in ein „Kurz weg“-Gefährt und die
// Schreibzugriffe: jeder nennt seinen Stand, eine Ablehnung hält das Speichern an.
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
// updated_at ist der Stand des Platzes, den jeder Schreibzugriff als expect_version nennt.
const spot = (id, x, y, extra = {}) => ({ ...basePlan.spots[0], id, vehicle_id: id, vehicle_label: 'Demo Wohnmobil ' + id, person_id: id,
  updated_at: 'v' + id, geometry: { x, y, w: 6, h: 2.4, ...extra } });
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
async function openWithSaves(page, wallNodes, layoutStatus, hold, { rev, spotAnswer, layoutAnswer, more = {}, spots = [spot(1, 2, 2)], prev = {} } = {}) {
  const saves = { layout: [], spot: [] };
  const data = plan({ geometry: { walls: { ...walls, nodes: wallNodes } }, spots });
  await open(page, {
    '/halls/1/plan': rev == null ? data : { ...data, hall: { ...data.hall, rev } },
    '/halls/1': async route => {
      if (route.request().method() !== 'PUT') return json(basePlan.hall)(route);
      const sent = bodyOf(route);
      saves.layout.push(sent);
      if (hold) await hold;
      if (layoutAnswer) return layoutAnswer(sent)(route);
      if (layoutStatus === 409) return json({ error: 'layout changed', rev: 7 }, 409)(route);
      // Wie der Server: die neue Revision und den neuen Stand jedes mitgeschickten Platzes;
      // mit shift den neuen Stand JEDES Platzes der Halle und den, den er vorher hatte
      // (prev: ein Platz, den eine andere Sitzung inzwischen geändert hat).
      const n = saves.layout.length, ids = sent.shift ? spots.map(s => s.id) : (sent.spots || []).map(s => s.id);
      const answer = { rev: (rev || 0) + n, versions: Object.fromEntries(ids.map(id => [id, 'L' + id + '-' + n])) };
      if (sent.shift) answer.prev_versions = Object.fromEntries(spots.map(s => [s.id, prev[s.id] || s.updated_at]));
      return json(answer)(route);
    },
    '/spots/1': async route => { saves.spot.push(bodyOf(route)); return (spotAnswer ? await spotAnswer(saves.spot.length) : json({ ok: true }))(route); }, ...more });
  await settle(page, VEH);
  return saves;
}
// Zieht das Gefährt mit der Maus um dx Pixel nach rechts. Es rückt vorher in die Mitte
// des Fensters, weg von der Meldung am unteren Rand.
async function dragVehicle(page, dx) {
  await settle(page, VEH);
  await page.locator(VEH).first().evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
  const box = await page.locator(VEH).first().boundingBox(), x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y, { steps: 4 });
  await page.mouse.move(x + dx, y, { steps: 4 });
  await page.mouse.up();
}
const LAYOUT = 'Der Grundriss wurde inzwischen von einer anderen Sitzung geändert';
const CHANGED_MSG = 'Der Plan wurde inzwischen an anderer Stelle geändert. Speichern ist angehalten, bitte neu laden.';
const stale = json({ error: 'the hall layout was changed in the meantime', code: 'layout_changed', rev: 9 }, 409);
const changed = json({ error: 'the spot was moved again in the meantime', code: 'changed' }, 409);
const still = walls.nodes.map(n => ({ x: n.x + 0.7, y: n.y + 0.7 })); // so legt das Einpassen die Wände: nichts verschiebt sich
// „Speichern“ von Hand hebt das Anhalten nicht auf: es wiederholt die Meldung, und es geht
// nichts hinaus.
async function saveByHand(page, message, sent) {
  const before = sent();
  await page.locator('.gp button', { hasText: '● Speichern' }).click();
  await expect(page.locator('#toast')).toContainText(message);
  await page.waitForTimeout(1200); // länger als die Entprellung (0,8 s)
  expect(sent(), 'auch nach „Speichern“ kein Request').toEqual(before);
}

test('Planer: wer nur ein Gefährt verschiebt, schickt den Grundriss nicht mit', async ({ page }) => {
  // Die Wände liegen schon so, wie das Einpassen sie legt: beim Öffnen verschiebt sich nichts.
  const saves = await openWithSaves(page, still, 200);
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
  await expect(page.locator('#toast')).toContainText(LAYOUT);
  await expect(page.locator('.gp button', { hasText: '● Speichern' })).toBeVisible();
  // Eine weitere Verschiebung löst kein Speichern mehr aus, weder Grundriss noch Platz.
  await dragVehicle(page, -60);
  await page.waitForTimeout(2500); // deutlich länger als die Entprellung (0,8 s)
  expect(saves.layout.length).toBe(1);
  expect(saves.spot, 'kein Platz über den Stand der anderen Sitzung geschrieben').toEqual([]);
  await saveByHand(page, LAYOUT, () => [saves.layout.length, saves.spot.length]);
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
  await expect(page.locator('#toast')).toContainText(LAYOUT);
  await page.waitForTimeout(2500); // deutlich länger als die Entprellung (0,8 s)
  expect(saves.layout.length).toBe(1);
  expect(saves.spot, 'kein Platz nach dem Konflikt geschrieben').toEqual([]);
  await expect(page.locator('.gp button', { hasText: '● Speichern' })).toBeVisible();
});

// Jeder Platz nennt, worauf er beruht: die Revision des Grundrisses (hall_rev) und den
// Stand des Platzes (expect_version), wie der Plan ihn geladen oder der letzte eigene
// Schreibzugriff ihn zurückgemeldet hat.
test('Planer: der Platz trägt die Revision des Grundrisses und seinen Stand mit', async ({ page }) => {
  const saves = await openWithSaves(page, still, 200, null, { rev: 4, spotAnswer: n => json({ ok: true, version: 'v1-' + n }) });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.spot.length).toBe(1);
  expect(saves.spot[0]).toMatchObject({ hall_rev: 4, expect_version: 'v1' });
  await dragVehicle(page, -60);
  await expect.poll(() => saves.spot.length).toBe(2);
  expect(saves.spot[1].expect_version, 'der Stand aus der Antwort davor').toBe('v1-1');
  expect(saves.layout).toEqual([]);
});

// Das Einpassen beim Öffnen verschiebt den Ursprung (diese Wände um 0,5 | 0,5 m): Grundriss
// und Plätze stehen damit in einem neuen Rahmen. Die Verschiebung geht mit dem Grundriss als
// shift hinaus, der Server verschiebt damit jeden Platz der Halle. Als Eintrag (spots, im
// neuen Rahmen) geht nur der Platz mit, der aus anderem Grund geändert ist; danach tragen
// Platz und Grundriss die neuen Stände.
const shiftedWalls = walls.nodes.map(n => ({ x: n.x + 0.2, y: n.y + 0.2 }));
test('Planer: ein verschobener Ursprung geht als shift mit, nur der geänderte Platz als Eintrag', async ({ page }) => {
  const saves = await openWithSaves(page, shiftedWalls, 200, null, { rev: 4 });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.layout.length).toBe(1);
  expect(saves.layout[0].rev).toBe(4);
  expect(saves.layout[0].shift, 'die Verschiebung des Ursprungs').toEqual({ dx: 0.5, dy: 0.5 });
  expect(saves.layout[0].spots, 'der gezogene Platz im neuen Rahmen, mit Stand und Gefährt').toEqual([
    { id: 1, geometry: expect.objectContaining({ y: 2.5, w: 6, h: 2.4 }), expect_version: 'v1', vehicle_id: 1 }]);
  await expect(page.locator('.gp button', { hasText: '✓ Gespeichert' })).toBeVisible();
  expect(saves.spot, 'kein eigener PUT für den Platz').toEqual([]);
  // Die nächste Änderung am Platz trägt die Revision und den Stand aus der Antwort, und sie
  // steht im Rahmen, den der Server jetzt hat.
  await dragVehicle(page, -60);
  await expect.poll(() => saves.spot.length).toBe(1);
  expect(saves.spot[0]).toMatchObject({ hall_rev: 5, expect_version: 'L1-1', vehicle_id: 1, geometry: expect.objectContaining({ y: 2.5 }) });
  expect(saves.layout.length, 'die Verschiebung geht nur einmal hinaus').toBe(1);
});

// Ein Platz, den nur die Verschiebung bewegt hat, geht nicht als Eintrag hinaus. Seinen neuen
// Stand übernimmt er aus der Antwort nur, wenn er vorher auf dem Stand war, den der Planer
// kennt; hat eine andere Sitzung ihn inzwischen geändert, bleibt der alte, und sein nächster
// Schreibzugriff nennt ihn (der Server lehnt ihn dann ab).
for (const [name, prev2, want] of [['übernimmt ein nur verschobener Platz den neuen Stand', 'v2', 'L2-1'],
  ['behält ein inzwischen anderswo geänderter Platz seinen Stand', 'v2-anderswo', 'v2']]) {
  test('Planer: nach der Verschiebung des Ursprungs ' + name, async ({ page }) => {
    const put2 = [];
    const saves = await openWithSaves(page, shiftedWalls, 200, null, { rev: 4, spots: [spot(1, 2, 2), spot(2, 2, 5.5)], prev: { 2: prev2 },
      more: { '/spots/2': route => { put2.push(bodyOf(route)); return json({ ok: true, version: 'v2-neu' })(route); } } });
    await dragVehicle(page, 90);
    await expect.poll(() => saves.layout.length).toBe(1);
    expect(saves.layout[0].shift).toEqual({ dx: 0.5, dy: 0.5 });
    expect(saves.layout[0].spots.map(s => s.id), 'Platz 2 hat nur die Verschiebung bewegt').toEqual([1]);
    await expect(page.locator('.gp button', { hasText: '✓ Gespeichert' })).toBeVisible();
    await page.locator('.gp-block.veh[data-id="2"]').click();
    await page.locator('.gp button', { hasText: 'Pufferzone:' }).click();
    await expect.poll(() => put2.length).toBe(1);
    expect(put2[0]).toMatchObject({ hall_rev: 5, expect_version: want, geometry: expect.objectContaining({ x: 2.5, y: 6 }) });
  });
}

// Bevor das Speichern des Grundrisses die Verschiebung hinausgetragen hat, steht der Server
// noch im alten Rahmen: ein Platz, der vorher hinausgeht, nennt seine Lage dort. Sonst
// verschöbe ihn der shift danach ein zweites Mal.
test('Planer: ein Platz vor dem Speichern der Verschiebung geht im Rahmen des Servers hinaus', async ({ page }) => {
  const saves = await openWithSaves(page, shiftedWalls, 200, null, { rev: 4 });
  await page.locator(VEH).evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
  await page.locator(VEH).click();
  await page.locator('.gp button', { hasText: 'Pufferzone:' }).click();
  await expect.poll(() => saves.spot.length).toBe(1);
  expect(saves.layout, 'der Grundriss ist noch nicht gespeichert').toEqual([]);
  expect(saves.spot[0].geometry, 'die Lage, wie der Server sie hat').toMatchObject({ x: 2, y: 2 });
});

// Mehr Einträge, als ein Speichern des Grundrisses annimmt: der Planer sagt, was zu tun ist,
// statt den Bauplan zu verdächtigen, und versucht es nicht endlos wieder.
test('Planer: zu viele Plätze für ein Speichern des Grundrisses sagt der Planer klar', async ({ page }) => {
  const saves = await openWithSaves(page, shiftedWalls, 200, null,
    { rev: 4, layoutAnswer: () => json({ error: 'too many spots in one layout save', code: 'too_many_spots', count: 5001, limit: 5000 }, 400) });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.layout.length).toBe(1);
  await expect(page.locator('#toast')).toContainText('Zu viele geänderte Plätze für ein Speichern (5001, höchstens 5000)');
  await page.waitForTimeout(2500); // deutlich länger als die Entprellung (0,8 s)
  expect(saves.layout.length, 'kein erneuter Versuch').toBe(1);
});

test('Planer: lehnt der Server einen mitgeschickten Platz ab, gilt auch der Grundriss nicht und das Speichern hält an', async ({ page }) => {
  const saves = await openWithSaves(page, walls.nodes.map(n => ({ x: n.x + 0.2, y: n.y + 0.2 })), 200, null,
    { rev: 4, layoutAnswer: () => json({ error: 'the spot was changed in the meantime', code: 'changed', id: 1 }, 409) });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.layout.length).toBe(1);
  await expect(page.locator('#toast')).toContainText(CHANGED_MSG);
  await dragVehicle(page, -60);
  await page.waitForTimeout(2500); // deutlich länger als die Entprellung (0,8 s)
  expect([saves.layout.length, saves.spot.length], 'danach nichts mehr').toEqual([1, 0]);
  await saveByHand(page, CHANGED_MSG, () => [saves.layout.length, saves.spot.length]);
});

// Ohne Verschiebung des Ursprungs geht der Grundriss allein hinaus und die Plätze danach: lehnt
// der Server einen Platz ab, ist die Arbeit am Grundriss trotzdem gespeichert.
test('Planer: ein abgelehnter Platz kostet nicht die Änderung am Grundriss', async ({ page }) => {
  // Der erste Schreibzugriff auf den Platz bleibt offen, bis Platz und Grundriss beide geändert
  // sind; das nächste Speichern hat dann beides vor sich. Der zweite Platz-Request wird abgelehnt.
  let release; const gate = new Promise(r => { release = r; });
  const saves = await openWithSaves(page, still, 200, null, { rev: 4, spotAnswer: async n => {
    if (n === 1) { await gate; return json({ ok: true, version: 'v1-1' }); }
    return json({ error: 'another vehicle stands there by now', code: 'occupied', id: 1 }, 409);
  } });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.spot.length).toBe(1);
  await dragVehicle(page, -60);
  await page.getByRole('button', { name: 'Garagenplaner', exact: true }).click();
  const tor = page.locator('.gp-field', { hasText: 'Torhöhe (m)' });
  const before = Number(await tor.locator('input').inputValue());
  await tor.getByRole('button', { name: '+' }).click();
  release();
  await expect.poll(() => saves.spot.length).toBe(2);
  expect(saves.layout.length, 'der Grundriss ist gespeichert').toBe(1);
  expect(saves.layout[0].geometry.tor).toBe(before + 0.5);
  expect('spots' in saves.layout[0], 'ohne Plätze').toBe(false);
});

// Lehnt der Server einen Platz ab, gleich mit welchem Grund, hält das Speichern an: eine
// Meldung je Grund, kein weiterer Request, „Speichern“ wiederholt nur die Meldung.
for (const [name, answer, message] of [['ein überholter Grundriss', stale, LAYOUT], ['ein inzwischen geänderter Platz', changed, CHANGED_MSG]]) {
  test('Planer: ' + name + ' hält das Speichern an, bis neu geladen ist', async ({ page }) => {
    const saves = await openWithSaves(page, still, 200, null, { rev: 4, spotAnswer: () => answer });
    await dragVehicle(page, 90);
    await expect.poll(() => saves.spot.length).toBe(1);
    await expect(page.locator('#toast')).toContainText(message);
    await expect(page.locator('.gp button', { hasText: '● Speichern' })).toBeVisible();
    await dragVehicle(page, -60);
    await page.waitForTimeout(2500); // deutlich länger als die Entprellung (0,8 s)
    expect(saves.spot.length).toBe(1);
    expect(saves.layout).toEqual([]);
    await saveByHand(page, message, () => [saves.layout.length, saves.spot.length]);
  });
}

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
  await expect(page.locator('#toast')).toContainText(LAYOUT);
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
// Einzelnes Platzieren (auch „Rückgängig“ nach „Entfernen“) ist ein Request: der Server legt
// den Platz an und verknüpft das Gefährt, das Label wählt er selbst.
const placements = (into) => route => { into.push(bodyOf(route)); return json({ id: 50, label: 'Demo #1', hall_id: 1, version: 'v50' }, 201)(route); };

test('Planer: Rückgängig nach „Entfernen“ trifft dieselbe Stelle, auch wenn „Passen“ den Ursprung verschoben hat', async ({ page }) => {
  const posted = [], deleted = [], layout = [];
  await open(page, {
    '/halls/1/plan': plan({ spots: [spot(1, 1, 1), spot(2, 2, 4)] }),
    '/halls/1': route => { if (route.request().method() === 'PUT') layout.push(bodyOf(route)); return json({ rev: 1 })(route); },
    '/spots/1': route => { deleted.push(route.request().method() + ' ' + new URL(route.request().url()).search); return json({ ok: true })(route); },
    '/halls/1/placements': placements(posted) });
  await removeFirst(page);
  // Gelöscht wird nur, solange auf dem Platz noch steht, was der Planer zeigt.
  expect(deleted).toEqual(['DELETE ?expect_version=v1&vehicle_id=1']);
  // Ohne Wände richtet sich „Passen“ nach dem verbliebenen Gefährt (2 | 4) und rückt es
  // auf 0,4 m an den Rand: alles wandert um −1,6 | −3,6, auch die gemerkte Stelle. Solange
  // der Grundriss diese Verschiebung nicht gespeichert hat, steht der Server im alten Rahmen:
  // dort ist die Stelle weiter 1 | 1.
  await page.locator('[title^="Einpassen"]').first().click();
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => posted.length).toBe(1);
  expect(layout, 'die Verschiebung ist noch nicht gespeichert').toEqual([]);
  expect([posted[0].geometry.x, posted[0].geometry.y]).toEqual([1, 1]);
});

test('Planer: Rückgängig legt ein Gefährt ohne Puffer wieder dicht neben das andere', async ({ page }) => {
  const posted = [];
  // 0,3 m Abstand bei 1 m Puffer: gültig nur, weil Gefährt 1 keinen Puffer hat.
  await open(page, {
    '/halls/1/plan': plan({ geometry: { settings: { buffer: true, bufferM: 1 } }, spots: [spot(1, 1, 1, { noBuf: true }), spot(2, 7.3, 1)] }),
    '/spots/1': json({ ok: true }),
    '/halls/1/placements': placements(posted) });
  await removeFirst(page);
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect.poll(() => posted.length).toBe(1);
  expect(posted[0], 'Gefährt, Lage, Revision und die Entfernung, die es zurücknimmt, kein Label').toEqual({ vehicle_id: 1, geometry: { x: 1, y: 1, w: 6, h: 2.4, rot: 0, status: 'busy', noBuf: true }, hall_rev: 0, undo_of_spot: 1 });
  await expect(page.locator('.gp-block.veh')).toHaveCount(2);
  await expect(page.locator('.gp-block.veh[data-id="50"]')).toHaveCount(1);
});

test('Planer: Rückgängig lehnt eine Stelle weiter ab, an der inzwischen ein anderes Gefährt steht', async ({ page }) => {
  const posted = [];
  await open(page, {
    '/halls/1/plan': plan({ spots: [spot(1, 1, 1, { noBuf: true }), spot(2, 6, 2)] }),
    '/spots/1': json({ ok: true }),
    '/halls/1/placements': placements(posted) });
  // Gefährt 2 überlappt Gefährt 1 schon beim Laden: die echte Überlappung zählt auch ohne Puffer.
  await removeFirst(page);
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect(page.locator('#toast')).toContainText('Kein Platz frei');
  expect(posted).toEqual([]);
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

// Auto-Anordnen geht als EIN Request hinaus: der Server nimmt aus dem Plan, was keinen
// Platz fand, verschiebt den Rest und legt die passenden „Nicht platzierten“ an, alles
// oder nichts, jeden Eintrag nur auf dem Stand, den der Planer kennt.
// Gefährte 1 und 2 sind länger als die Halle (14 m): für sie gibt es keinen Platz.
// Gefährt 3 passt und wird nur verschoben.
async function openArrange(page, answer, { scope = 'Platzierte anordnen', spots } = {}) {
  const calls = [], bodies = {};
  const note = (handler) => async route => {
    const u = new URL(route.request().url()), key = route.request().method() + ' ' + u.pathname.slice(4) + u.search;
    calls.push(key);
    if (route.request().postData()) (bodies[key] = bodies[key] || []).push(bodyOf(route));
    return (await handler(route))(route);
  };
  const base = plan({ spots: spots || [spot(3, 1, 6), spot(1, 0, 0, { w: 20 }), spot(2, 0, 3, { w: 20 })] });
  await open(page, {
    '/halls/1/plan': { ...base, hall: { ...base.hall, rev: 4 } },
    '/spots/1': note(() => json({ ok: true })), '/spots/2': note(() => json({ ok: true })), '/spots/3': note(() => json({ ok: true })),
    '/halls/1/placements': note(() => json({ id: 99 }, 201)),
    '/halls/1/spots/geometry': note(answer) });
  await page.locator('button', { hasText: scope }).click();
  await page.locator('#confirm-ok').click();
  return { calls, bodies };
}
const BATCH = 'PUT /halls/1/spots/geometry';
// „Pufferzone“ an Gefährt 3: ein einzelner Schreibzugriff auf seinen Platz.
async function toggleBuffer(page, id) {
  const veh = page.locator('.gp-block.veh[data-id="' + id + '"]');
  await veh.evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
  await veh.click();
  await page.locator('.gp button', { hasText: 'Pufferzone:' }).click();
}

test('Planer: Auto-Anordnen schickt Entfernen und Verschieben in einem Request und übernimmt die Stände der Antwort', async ({ page }) => {
  const { calls, bodies } = await openArrange(page, () => json({ updated: 1, removed: 2, placed: [], versions: { 3: 'v3-neu' } }));
  await expect(page.locator('#toast')).toContainText('1 angeordnet');
  expect(calls).toEqual([BATCH]);
  const sent = bodies[BATCH][0];
  expect(sent.hall_rev).toBe(4);
  expect(sent.remove).toEqual([{ id: 1, vehicle_id: 1, expect_version: 'v1' }, { id: 2, vehicle_id: 2, expect_version: 'v2' }]);
  expect(sent.spots).toEqual([{ id: 3, geometry: expect.objectContaining({ w: 6, h: 2.4 }), expect_version: 'v3', vehicle_id: 3 }]);
  expect(sent.place).toEqual([]);
  await expect(page.locator('.gp-block.veh'), 'die beiden zu langen sind aus dem Plan').toHaveCount(1);
  // Der nächste Schreibzugriff auf Gefährt 3 nennt den Stand aus der Antwort.
  await toggleBuffer(page, 3);
  await expect.poll(() => (bodies['PUT /spots/3'] || []).map(b => b.expect_version)).toEqual(['v3-neu']);
});

// Ein Platz, auf den eine laufende Ruhezeit ihr Gefährt zurückbringt, ist für die Anordnung
// fest: der Server nimmt ihn nicht heraus. Er geht weder als Entfernen noch als Verschieben
// hinaus, auch wenn er (wie hier, 20 m lang) sonst keinen Platz fände.
test('Planer: Auto-Anordnen lässt einen von einer Ruhezeit gehaltenen Platz stehen', async ({ page }) => {
  const heldSpot = { ...spot(1, 0, 0, { w: 20 }), vehicle_id: null, vehicle_label: null, person_id: null, held: true };
  const { calls, bodies } = await openArrange(page, () => json({ updated: 1, removed: 1, placed: [], versions: { 3: 'v3-neu' } }),
    { spots: [spot(3, 1, 6), heldSpot, spot(2, 0, 3, { w: 20 })] });
  await expect(page.locator('#toast')).toContainText('angeordnet');
  expect(calls).toEqual([BATCH]);
  const sent = bodies[BATCH][0];
  expect(sent.remove.map(r => r.id), 'nur der nicht gehaltene zu lange Platz').toEqual([2]);
  expect(sent.spots.map(r => r.id)).toEqual([3]);
});

test('Planer: Auto-Anordnen legt „Nicht platzierte“ im selben Request an, ohne Label', async ({ page }) => {
  const { calls, bodies } = await openArrange(page, route => {
    const sent = bodyOf(route);
    return json({ updated: 0, removed: 0, placed: sent.place.map((p, i) => ({ vehicle_id: p.vehicle_id, id: 60 + i, label: 'P' + i, version: 'p' + i })), versions: {} });
  }, { scope: '+ „Nicht platzierte"', spots: [] });
  await expect(page.locator('#toast')).toContainText('angeordnet');
  expect(calls).toEqual([BATCH]);
  const sent = bodies[BATCH][0];
  expect(sent.spots).toEqual([]);
  expect(sent.remove).toEqual([]);
  expect(sent.place.length).toBeGreaterThan(0);
  for (const p of sent.place) expect(Object.keys(p).sort()).toEqual(['geometry', 'vehicle_id']);
  await expect(page.locator('.gp-block.veh')).toHaveCount(sent.place.length);
  await expect(page.locator('.gp-block.veh[data-id="60"]')).toHaveCount(1);
});

// Lehnt der Server die Anordnung ab, hat er nichts davon übernommen: der Plan bleibt, wie er
// war, das Speichern hält an, und danach geht nichts mehr hinaus.
for (const [name, answer, message] of [['einen geänderten Platz', changed, CHANGED_MSG], ['einen überholten Grundriss', stale, LAYOUT]]) {
  test('Planer: lehnt der Server die Anordnung wegen ' + name + ' ab, bleibt der Plan und das Speichern hält an', async ({ page }) => {
    const { calls } = await openArrange(page, () => answer);
    await expect(page.locator('#toast')).toContainText(message);
    await expect(page.locator('.gp-block.veh'), 'kein Gefährt wurde aus dem Plan genommen').toHaveCount(3);
    await toggleBuffer(page, 3);
    await page.waitForTimeout(1500); // länger als die Entprellung (0,8 s)
    expect(calls, 'nach der Ablehnung kein Request mehr').toEqual([BATCH]);
    await saveByHand(page, message, () => calls.length);
  });
}

// „Pufferzone“ an einem ungültig stehenden Gefährt (hier: es steht in einem anderen) schreibt
// den Platz nicht: dieselbe Regel wie beim automatischen Speichern. Der Platz bleibt zu
// speichern, ohne Meldung.
test('Planer: „Pufferzone“ an einem ungültig stehenden Gefährt schickt nichts, der Platz bleibt zu speichern', async ({ page }) => {
  const calls = [];
  const note = route => { calls.push([route.request().method() + ' ' + new URL(route.request().url()).pathname.slice(4), bodyOf(route)]); return json({ ok: true })(route); };
  await open(page, { '/halls/1/plan': plan({ spots: [spot(1, 1, 1), spot(2, 3, 1)] }), '/spots/1': note, '/spots/2': note });
  await settle(page, VEH);
  await toggleBuffer(page, 2);
  await expect(page.locator('.gp button', { hasText: 'Pufferzone:' })).toContainText('Pufferzone: aus');
  await page.waitForTimeout(1500); // länger als die Entprellung (0,8 s)
  expect(calls, 'kein Schreibzugriff auf einen ungültigen Platz').toEqual([]);
  await expect(page.locator('#toast')).not.toContainText('fehlgeschlagen');
  // Geprüft wird, wenn der Request an der Reihe ist: steht das Gefährt wieder gültig (das andere
  // ist weg), geht derselbe Schalter hinaus.
  await page.keyboard.press('Escape');
  await page.locator('.gp-block.veh[data-id="1"]').click({ position: { x: 6, y: 6 } }); // links, wo das andere nicht darüber liegt
  await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
  await expect.poll(() => calls.map(c => c[0])).toEqual(['DELETE /spots/1']);
  await page.keyboard.press('Escape');
  await toggleBuffer(page, 2);
  await expect.poll(() => calls.map(c => c[0])).toEqual(['DELETE /spots/1', 'PUT /spots/2']);
  expect(calls[1][1]).toMatchObject({ geometry: { x: 3, y: 1 }, expect_version: 'v2', vehicle_id: 2 });
});

// Ein Server- oder Netzfehler ist keine Ablehnung: der Plan bleibt, und das Speichern läuft
// weiter.
test('Planer: scheitert die Anordnung am Server, bleibt der Plan und das Speichern läuft weiter', async ({ page }) => {
  const { calls } = await openArrange(page, () => json({ error: 'boom' }, 500));
  await expect(page.locator('#toast')).toContainText('boom');
  await expect(page.locator('.gp-block.veh')).toHaveCount(3);
  await toggleBuffer(page, 3);
  await expect.poll(() => calls).toContain('PUT /spots/3');
});

// Das Platzieren wartet auf ein laufendes Speichern des Grundrisses: gelingt es, trägt das
// Platzieren dessen neue Revision; lehnt der Server es ab oder ist der Planer inzwischen
// verlassen, geht das Platzieren nicht mehr hinaus.
for (const [name, layoutStatus, leave] of [['trägt dessen neue Revision', 200, false], ['geht nach dem Konflikt nicht mehr hinaus', 409, false], ['geht nach dem Verlassen nicht mehr hinaus', 200, true]]) {
  test('Planer: ein Platzieren hinter dem Speichern des Grundrisses ' + name, async ({ page }) => {
    let release; const held = new Promise(resolve => { release = resolve; });
    const posted = [], layout = [];
    // Das Einpassen verschiebt den Grundriss: nach dem Ziehen geht er zuerst hinaus.
    const data = plan({ geometry: { walls: { ...walls, nodes: walls.nodes.map(n => ({ x: n.x + 0.2, y: n.y + 0.2 })) } }, spots: [spot(1, 2, 2), spot(2, 2, 5.5)] });
    await open(page, {
      '/halls/1/plan': { ...data, hall: { ...data.hall, rev: 4 } },
      '/halls/1': async route => {
        if (route.request().method() !== 'PUT') return json(basePlan.hall)(route);
        layout.push(bodyOf(route)); await held;
        return (layoutStatus === 409 ? json({ error: 'layout changed', rev: 7 }, 409) : json({ rev: 5 }))(route);
      },
      '/spots/1': json({ ok: true }), '/spots/2': json({ ok: true }),
      '/halls/1/placements': placements(posted) });
    await page.locator('.gp-block.veh[data-id="2"]').click();
    await page.getByRole('button', { name: 'Entfernen', exact: true }).click();
    await expect(page.locator('#toast')).toContainText('aus dem Plan entfernt');
    await dragVehicle(page, 90);
    await expect.poll(() => layout.length).toBe(1);
    await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
    await page.waitForTimeout(300);
    expect(posted, 'wartet auf den Grundriss').toEqual([]);
    if (leave) {
      await page.evaluate(() => { location.hash = '#/persons'; });
      await expect(page.locator('.gp')).toHaveCount(0);
    }
    release();
    if (layoutStatus === 200 && !leave) {
      await expect.poll(() => posted.length).toBe(1);
      expect(posted[0].hall_rev, 'die Revision aus der Antwort auf den Grundriss').toBe(5);
      return;
    }
    if (!leave) await expect(page.locator('#toast')).toContainText(LAYOUT);
    await page.waitForTimeout(500);
    expect(posted, 'nicht mehr geschickt').toEqual([]);
  });
}

// Platzieren auf den bisherigen Platz: Zuschnitt und Verknüpfen in EINEM Request, auf dem
// Stand, den der Planer kennt. Lehnt der Server ihn ab, ist nichts davon geschrieben, und das
// Speichern hält an.
async function openPrevSpot(page, linkAnswer) {
  const calls = [];
  const note = (answer) => route => { calls.push([route.request().method() + ' ' + new URL(route.request().url()).pathname.slice(4), bodyOf(route)]); return answer(route); };
  const unassigned = overrides['/vehicles/unassigned'].map((v, i) => i === 0 ? { ...v, prev_spot_id: 3, prev_hall_id: 1, prev_from_copy: true } : v);
  await open(page, { '/vehicles/unassigned': unassigned,
    '/halls/1/plan': plan({ spots: [spot(1, 1, 1), { id: 3, label: 'Leerer Platz #3', updated_at: 'v3', geometry: { x: 7.5, y: 5, w: 6, h: 2.4, rot: 0 } }] }),
    '/spots/1': note(json({ ok: true })), '/spots/3': note(json({ ok: true })), '/spots/3/vehicle': note(linkAnswer) });
  await page.locator('.gp-vehc', { hasText: unassigned[0].label }).locator('.gp-vpick').click();
  await page.getByRole('button', { name: /^Vorschlag 1 übernehmen: Vorjahresplatz/ }).click();
  return { calls, veh: unassigned[0] };
}
test('Planer: der bisherige Platz wird in einem Request zugeschnitten und verknüpft', async ({ page }) => {
  const { calls, veh } = await openPrevSpot(page, json({ id: 3, version: 'v3-belegt' }));
  await expect(page.locator('#toast')).toContainText('steht wieder auf dem Platz vom Vorjahr');
  expect(calls.map(c => c[0])).toEqual(['PUT /spots/3/vehicle']);
  expect(calls[0][1]).toEqual({ vehicle_id: veh.id, geometry: expect.objectContaining({ status: 'busy', rot: 0 }), label: 'Leerer Platz #3', hall_rev: 0, expect_version: 'v3', expect_empty: true, expect_unplaced: true });
  await expect(page.locator('.gp-vehc', { hasText: veh.label })).toHaveCount(0);
});
test('Planer: lehnt der Server das Verknüpfen auf dem bisherigen Platz ab, hält das Speichern an', async ({ page }) => {
  const { calls, veh } = await openPrevSpot(page, changed);
  await expect(page.locator('#toast')).toContainText(CHANGED_MSG);
  expect(calls.map(c => c[0])).toEqual(['PUT /spots/3/vehicle']);
  await expect(page.locator('.gp-vehc', { hasText: veh.label }), 'das Gefährt bleibt in „Nicht platziert“').toHaveCount(1);
  await page.keyboard.press('Escape'); // das bereite Gefährt abwählen, sonst legte der Tipp es ab
  await toggleBuffer(page, 1);
  await page.waitForTimeout(1500); // länger als die Entprellung (0,8 s)
  expect(calls.length, 'danach kein Request mehr').toBe(1);
});

test('Planer: lehnt der Server ein Platzieren ab, bleibt das Gefährt in „Nicht platziert“ und das Speichern hält an', async ({ page }) => {
  const posted = [];
  const unassigned = overrides['/vehicles/unassigned'];
  const puts = [];
  await open(page, {
    '/spots/1': route => { puts.push(bodyOf(route)); return json({ ok: true })(route); },
    '/halls/1/placements': route => { posted.push(bodyOf(route)); return json({ error: 'another vehicle stands there by now', code: 'occupied' }, 409)(route); } });
  await page.locator('.gp-vehc', { hasText: unassigned[0].label }).locator('.gp-vpick').click();
  await page.getByRole('button', { name: /^Vorschlag 1 übernehmen/ }).click();
  await expect(page.locator('#toast')).toContainText(CHANGED_MSG);
  expect(posted.length).toBe(1);
  await expect(page.locator('.gp-vehc', { hasText: unassigned[0].label })).toHaveCount(1);
  await page.keyboard.press('Escape'); // das bereite Gefährt abwählen, sonst legte der Tipp es ab
  await toggleBuffer(page, 1);
  await page.waitForTimeout(1500); // länger als die Entprellung (0,8 s)
  expect(puts, 'danach kein Request mehr').toEqual([]);
});

// „Pufferzone“, während die Anordnung noch läuft: der PUT wartet hinter ihr und wird erst
// gebaut, wenn er an der Reihe ist. Er trägt die angeordnete Lage und den Stand aus der
// Antwort, nicht die Lage von vorher mit dem neuen Stand.
test('Planer: ein Puffer-Wechsel während der Anordnung schickt die angeordnete Lage', async ({ page }) => {
  let release; const held = new Promise(resolve => { release = resolve; });
  const { calls, bodies } = await openArrange(page, async () => { await held; return json({ updated: 1, removed: 2, placed: [], versions: { 3: 'v3-neu' } }); });
  await expect.poll(() => calls).toEqual([BATCH]);
  await toggleBuffer(page, 3);
  await page.waitForTimeout(300);
  expect(calls, 'der PUT wartet hinter der Anordnung').toEqual([BATCH]);
  release();
  await expect.poll(() => (bodies['PUT /spots/3'] || []).length).toBe(1);
  const arranged = bodies[BATCH][0].spots[0].geometry, put = bodies['PUT /spots/3'][0];
  expect([put.geometry.x, put.geometry.y, put.geometry.rot]).toEqual([arranged.x, arranged.y, arranged.rot]);
  expect(put).toMatchObject({ expect_version: 'v3-neu', vehicle_id: 3, hall_rev: 4, geometry: { noBuf: true } });
});

// Maße eines platzierten Gefährts: der Server ändert dessen Platz nur auf dem Stand, den der
// Planer kennt. Meldet er keinen neuen (nur die Höhe geändert), bleibt der bekannte Stand.
test('Planer: Maße nennen den Stand des Platzes, und ohne neuen Stand bleibt der bekannte', async ({ page }) => {
  const dims = [];
  const saves = await openWithSaves(page, still, 200, null, { rev: 4,
    more: { '/vehicles/1/dimensions': route => { dims.push(bodyOf(route)); return json({ status: 'ok' })(route); } } });
  await page.locator(VEH).first().evaluate(n => n.scrollIntoView({ block: 'center', inline: 'center' }));
  await page.locator(VEH).first().click();
  await page.locator('.gp button', { hasText: /^\s*Maße\s*$/ }).click();
  await page.getByLabel('Höhe (m)').fill('2.9');
  await page.locator('dialog[open]').getByRole('button', { name: 'Speichern' }).click();
  await expect.poll(() => dims.length).toBe(1);
  // Länge und Breite stehen im Formular: die Grundfläche des Platzes geht im selben Request
  // mit, auf dem bekannten Stand. Danach folgt der Platz noch einmal mit derselben Größe:
  // ein Speichern, das hinter den Maßen wartete, könnte die alte geschickt haben.
  expect(dims[0]).toEqual({ length_m: 6, width_m: 2.4, height_m: 2.9, weight_t: null, expect_spot_version: 'v1',
    spot_geometry: { x: 2, y: 2, w: 6, h: 2.4, rot: 0, status: 'busy' }, hall_rev: 4 });
  await expect.poll(() => saves.spot.length).toBe(1);
  expect(saves.spot[0]).toMatchObject({ geometry: { x: 2, y: 2, w: 6, h: 2.4 }, expect_version: 'v1', vehicle_id: 1, hall_rev: 4 });
});

// Ein Platzieren geht erst hinaus, wenn das Speichern davor gelungen ist: der Server prüft die
// Stelle gegen die Plätze, die er hat. Scheitert es, bleibt das Gefährt in „Nicht platziert“,
// und das Speichern versucht es weiter.
test('Planer: scheitert das Speichern vor dem Platzieren, geht das Platzieren nicht hinaus', async ({ page }) => {
  const posted = [];
  const saves = await openWithSaves(page, still, 200, null, { rev: 4, spotAnswer: () => json({ error: 'boom' }, 500),
    more: { '/halls/1/placements': placements(posted) } });
  await dragVehicle(page, 90);
  await expect.poll(() => saves.spot.length).toBe(1);
  const veh = overrides['/vehicles/unassigned'][0];
  await page.locator('.gp-vehc', { hasText: veh.label }).locator('.gp-vpick').click();
  await page.getByRole('button', { name: /^Vorschlag 1 übernehmen/ }).click();
  // Die Meldungen stehen in einer Schlange (je mindestens 1,5 s sichtbar): vor dieser
  // können „Verschoben“ und der Speicherfehler noch an der Reihe sein.
  await expect(page.locator('#toast')).toContainText('Erst speichern, dann platzieren – wird erneut versucht.', { timeout: 15000 });
  expect(posted).toEqual([]);
  await expect(page.locator('.gp-vehc', { hasText: veh.label })).toHaveCount(1);
  // Das Speichern läuft weiter (mit wachsender Wartezeit).
  await expect.poll(() => saves.spot.length, { timeout: 8000 }).toBeGreaterThan(2);
});

// Der Server lehnt eine Platzierung ab, die mehr als 1 cm in einen anderen Platz reicht; der
// Planer selbst lässt beim Ziehen 2 cm zu. Vor dem Senden gilt die Regel des Servers.
test('Planer: eine Platzierung 1,5 cm in einem anderen Platz wird hier abgelehnt, nicht am Server', async ({ page }) => {
  const posted = [];
  await open(page, {
    '/halls/1/plan': plan({ spots: [spot(1, 1, 1, { noBuf: true }), spot(2, 6.985, 1, { noBuf: true })] }),
    '/spots/1': json({ ok: true }),
    '/halls/1/placements': placements(posted) });
  await removeFirst(page);
  await page.locator('#toast').getByRole('button', { name: 'Rückgängig' }).click();
  await expect(page.locator('#toast')).toContainText('Kein Platz frei');
  await page.waitForTimeout(300);
  expect(posted).toEqual([]);
});

// Mehr als 500 Einträge nimmt der Server in einem Request nicht an: dann geht gar nichts
// hinaus, und der Planer sagt es.
test('Planer: eine Anordnung mit mehr als 500 Änderungen geht nicht hinaus', async ({ page }) => {
  const many = Array.from({ length: 501 }, (_, i) => spot(100 + i, 0, (i % 20) * 0.3, { w: 20 }));
  const { calls } = await openArrange(page, () => json({}), { spots: many });
  await expect(page.locator('#toast')).toContainText('Zu viele Änderungen für ein Anordnen (501, höchstens 500)');
  await page.waitForTimeout(300);
  expect(calls).toEqual([]);
  await expect(page.locator('.gp-block.veh')).toHaveCount(501);
});

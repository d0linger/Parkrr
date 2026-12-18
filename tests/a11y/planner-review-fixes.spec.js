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
const finger = (page, type, id, x, y) => page.evaluate(([t, pid, cx, cy]) => {
  const target = document.elementFromPoint(cx, cy);
  target.dispatchEvent(new PointerEvent(t, { bubbles: true, cancelable: true, composed: true, pointerId: pid, pointerType: 'touch',
    isPrimary: pid === 11, clientX: cx, clientY: cy, button: 0, buttons: t === 'pointerup' ? 0 : 1 }));
}, [type, id, x, y]);

test('Planer: ein zweiter Finger beendet das Ziehen einer Wandecke, sie steht wieder am alten Ort', async ({ page }) => {
  const walls = { nodes: [{ x: 0, y: 0 }, { x: 14, y: 0 }, { x: 14, y: 9 }, { x: 0, y: 9 }], edges: [{ a: 0, b: 1 }, { a: 1, b: 2 }, { a: 2, b: 3 }, { a: 3, b: 0 }] };
  const requests = await open(page, { '/halls/1/plan': plan({ geometry: { walls } }) });
  await page.getByRole('button', { name: 'Garagenplaner', exact: true }).click();
  const node = page.locator('.gp-wnode[data-node="0"]');
  await expect(node).toHaveCount(1);
  await node.scrollIntoViewIfNeeded();
  const at = async () => [await node.getAttribute('cx'), await node.getAttribute('cy')];
  const before = await at();
  const box = await node.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;

  await finger(page, 'pointerdown', 11, x, y);
  await finger(page, 'pointermove', 11, x + 40, y + 30);
  expect(await at(), 'die Ecke folgt dem Finger').not.toEqual(before);

  // Zweiter Finger: Pinch. Die Ecke geht zurück.
  await finger(page, 'pointerdown', 12, x + 60, y + 10);
  expect(await at()).toEqual(before);
  await finger(page, 'pointerup', 11, x + 40, y + 30);
  await finger(page, 'pointerup', 12, x + 60, y + 10);

  // Die nächste Bewegung über dem Plan zieht die alte Ecke nicht weiter, und das
  // Loslassen speichert nichts.
  const writesBefore = requests.filter(r => r.method !== 'GET').length;
  await finger(page, 'pointermove', 13, x + 50, y + 50);
  await finger(page, 'pointerup', 13, x + 50, y + 50);
  expect(await at()).toEqual(before);
  await page.waitForTimeout(1200); // länger als die Speicherverzögerung
  expect(requests.filter(r => r.method !== 'GET').length).toBe(writesBefore);
});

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
  const box = await veh.locator('.pl-veh-body').boundingBox();
  // Knapp neben der Mitte: dort liegt kein Zeichen, nur die Fläche des Gefährts.
  await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.5);
  await expect(veh).toHaveClass(/is-sel/);
});

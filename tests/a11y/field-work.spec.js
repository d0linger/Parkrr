const { test: base, expect } = require('@playwright/test');
const { mockUI, origin } = require('./helpers/ui-fixture');
const { overrides } = require('./helpers/overhaul-fixture');

// Arbeit am Gefährt und unterwegs: Vorschläge ohne Extratipp, Löschen mit Vorschau,
// Schutz ungespeicherter Eingaben, Erreichbarkeit des Servers, Übergabe von der Karte.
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
async function open(page, route) {
  await page.goto(origin + '/#/' + route);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
}
const json = (body, status = 200) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const bodyOf = route => JSON.parse(route.request().postData() || '{}');

test('Gefährt löschen: die Rückfrage nennt Kennzeichen und Person', async ({ page }) => {
  const fleet = overrides['/vehicles'];
  const v = { ...fleet[0], label: 'Hymer B 580', license_plate: 'W-482 CM', person_name: 'Eva Leitner' };
  const deletes = [];
  let preview = null;
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/vehicles': [v, ...fleet.slice(1)],
    '/vehicles/1/delete-check': route => { preview = { method: route.request().method(), body: bodyOf(route) }; return json({ deletable: true })(route); },
    '/vehicles/1': route => { deletes.push(route.request().method()); return json({})(route); } } });
  await open(page, 'vehicles');
  await page.getByRole('button', { name: 'Hymer B 580 löschen' }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Gefährt löschen?');
  await expect(page.locator('#confirm-body')).toHaveText('„Hymer B 580“ (W-482 CM · Eva Leitner) wird gelöscht.');
  // Die Vorschau nimmt Sperren wie das Löschen: POST mit CSRF, und mit der Person,
  // die die Rückfrage nennt.
  expect(preview).toEqual({ method: 'POST', body: { expect_person_id: v.person_id } });
  await page.locator('#confirm-cancel').click();
  expect(deletes.filter(m => m === 'DELETE')).toEqual([]);
});

test('Gefährt löschen: eine Sperre steht vor der Rückfrage da, gelöscht wird nichts', async ({ page }) => {
  const reason = 'Fahrzeug ist Teil einer Rechnung oder Zahlung und kann nicht gelöscht werden.';
  const methods = [];
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/vehicles/1/delete-check': json({ deletable: false, reason }),
    '/vehicles/1': route => { methods.push(route.request().method()); return json({})(route); } } });
  await open(page, 'vehicles');
  const title = overrides['/vehicles'][0].label;
  await page.getByRole('button', { name: title + ' löschen' }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Gefährt kann nicht gelöscht werden');
  await expect(page.locator('#confirm-body')).toContainText(reason);
  await expect(page.locator('#confirm-cancel')).toBeHidden();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#confirm')).toBeHidden();
  await expect(page.locator('#toast')).toBeHidden();
  expect(methods.filter(m => m === 'DELETE')).toEqual([]);
  // Der nächste Dialog hat wieder beide Knöpfe.
  await page.getByRole('button', { name: overrides['/vehicles'][1].label + ' löschen' }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Gefährt löschen?');
  await expect(page.locator('#confirm-cancel')).toBeVisible();
});

test('Person löschen: die Rückfrage zählt die Gefährte auf, die mitgehen', async ({ page }) => {
  let sent = 'none';
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/persons/1/delete-check': json({ deletable: true, vehicles: [
      { id: 11, label: 'Hymer B 580', license_plate: 'W-482 CM' }, { id: 12, label: '', license_plate: 'W-77 AB' }] }),
    '/persons/1': route => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      sent = bodyOf(route);
      return json({ status: 'deleted' })(route);
    } } });
  await page.clock.install();
  await open(page, 'persons/1');
  await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
  await page.locator('.person-danger').getByRole('button', { name: 'Person löschen' }).click();
  const body = page.locator('#confirm-body');
  await expect(body).toContainText('alle 2 zugehörigen Gefährte werden gelöscht');
  await expect(body).toContainText('• Hymer B 580 · W-482 CM');
  await expect(body).toContainText('• W-77 AB');
  // Gelöscht wird mit genau der gezeigten Liste: kam inzwischen ein Gefährt dazu,
  // lehnt der Server ab, statt es ungesehen mitzunehmen.
  await page.locator('#confirm-ok').click();
  await page.clock.runFor(6000); // Rückgängig-Fenster
  await expect.poll(() => sent).toEqual({ expect_vehicle_ids: [11, 12] });
});

test('Person löschen ohne Vorschau: die Rückfrage sagt, dass die Liste ungeprüft ist; lange Listen stehen ganz da', async ({ page }) => {
  let answer = route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' });
  const many = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, label: 'Wagen ' + (i + 1), license_plate: 'W-' + (i + 1) }));
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/persons/1/delete-check': route => answer(route) } });
  await open(page, 'persons/1');
  await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
  const del = page.locator('.person-danger').getByRole('button', { name: 'Person löschen' });
  await del.click();
  const body = page.locator('#confirm-body');
  await expect(body).toContainText('ließ sich gerade nicht prüfen');
  await page.locator('#confirm-cancel').click();

  answer = json({ deletable: true, vehicles: many });
  await del.click();
  await expect(body).toContainText('alle 12 zugehörigen Gefährte');
  await expect(body).toContainText('• Wagen 12 · W-12');
  await expect(body).not.toContainText('weitere');
  await page.locator('#confirm-cancel').click();
});

test('Eine offene Rückfrage geht mit der Seite: „Zurück“ lehnt sie ab', async ({ page }) => {
  const deleted = [];
  await page.clock.install();
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/vehicles/1/delete-check': { deletable: true } } });
  page.on('request', r => { if (r.method() === 'DELETE') deleted.push(r.url()); });
  await open(page, 'persons/1');
  await page.evaluate(() => { location.hash = '#/vehicles'; });
  const ask = page.locator('#page').getByRole('button', { name: overrides['/vehicles'][0].label + ' löschen', exact: true }), confirm = page.locator('#confirm'), title = page.locator('#confirm-title');
  await ask.click();
  await expect(title).toHaveText('Gefährt löschen?');
  await page.goBack();
  await expect(page).toHaveURL(/#\/persons\/1$/);
  await expect(confirm).toBeHidden();
  await page.clock.runFor(6000); // gelöscht würde erst nach dem Rückgängig-Fenster
  // Zurück auf der Seite geht die nächste ganz normal auf und nimmt die Antwort an.
  await page.goForward();
  await ask.click();
  await expect(title).toHaveText('Gefährt löschen?');
  expect(deleted).toEqual([]);
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#toast')).toContainText('Rückgängig');
});

test('Auch die Rückfrage zu einer Pauschale mit Gefährten geht mit der Seite', async ({ page }) => {
  const deleted = [], stats = overrides['/persons/1/stats'];
  const flat = { id: 5, person_id: 1, amount: 100, period: 'monthly', start_date: '2026-01-01', end_date: null, vehicle_ids: [1], accrued: 100, paid: 0 };
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/persons/1/stats': { ...stats, agreements: [flat] } } });
  page.on('request', r => { if (r.method() === 'DELETE') deleted.push(new URL(r.url()).pathname + new URL(r.url()).search); });
  await open(page, 'vehicles');
  await page.evaluate(() => { location.hash = '#/persons/1'; });
  const ask = page.getByRole('button', { name: /^Pauschale ab .+ löschen$/ }), modal = page.locator('#modal');
  await ask.click();
  await expect(page.locator('#modal-title')).toHaveText('Pauschale löschen?');
  await page.goBack();
  await expect(page).toHaveURL(/#\/vehicles$/);
  await expect(modal).toBeHidden();
  expect(deleted).toEqual([]);
  // Zurück auf der Seite geht sie ganz normal auf und nimmt die Antwort an.
  await page.goForward();
  await ask.click();
  await modal.getByRole('button', { name: /^Nur Pauschale löschen/ }).click();
  await expect.poll(() => deleted).toEqual(['/api/agreements/5']);
});

test('Rückfragen gehen mit der Sitzung: über der Anmeldung steht keine, auch keine, die noch wartete', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/garages': json({ error: 'not authenticated' }, 401), '/halls': json({ error: 'not authenticated' }, 401),
    '/persons/1/delete-check': async route => { await held; return json({ deletable: true, vehicles: [] })(route); } } });
  await open(page, 'persons/1');
  await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
  const dlg = page.locator('#modal'), pause = () => page.evaluate(() => new Promise(r => setTimeout(r, 150)));
  await dlg.locator('#f_phone').pressSequentially('0664');
  await page.locator('.person-danger').getByRole('button', { name: 'Person löschen' }).click();
  await dlg.getByRole('button', { name: 'Schließen' }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  const checked = page.waitForResponse(r => /\/persons\/1\/delete-check$/.test(new URL(r.url()).pathname));
  release();
  await (await checked).finished();
  await pause(); // die Rückfrage zum Löschen wartet jetzt
  // Eine Anfrage der Seite dahinter meldet, dass die Sitzung vorbei ist, ohne sie neu aufzubauen.
  await page.locator('#page').getByRole('button', { name: 'Im Plan platzieren' }).first().dispatchEvent('click');
  await expect(page.locator('#login-view')).toBeVisible();
  await pause();
  await expect(page.locator('#confirm')).toBeHidden();
});

test('Eine Löschvorschau, die erst nach dem Ende der Sitzung ankommt, fragt nichts mehr', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; }), label = overrides['/vehicles'][0].label;
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/garages': json({ error: 'not authenticated' }, 401), '/halls': json({ error: 'not authenticated' }, 401),
    '/vehicles/1/delete-check': async route => { await held; return json({ deletable: true })(route); } } });
  await open(page, 'persons/1');
  await page.locator('#page').getByRole('button', { name: label + ' löschen', exact: true }).click();
  const checked = page.waitForResponse(r => /\/vehicles\/1\/delete-check$/.test(new URL(r.url()).pathname));
  await page.locator('#page').getByRole('button', { name: 'Im Plan platzieren' }).first().click();
  await expect(page.locator('#login-view')).toBeVisible();
  release();
  await (await checked).finished();
  await page.evaluate(() => new Promise(r => setTimeout(r, 150)));
  await expect(page.locator('#confirm')).toBeHidden();
});

// Abmelden und im selben Tab wieder anmelden. Was ein Hinweis mit Knopf noch vorhat, gehört zur
// ersten Sitzung und geht mit ihr. Hier ist es dasselbe Konto: Einem anderen gehört danach eine
// frische Seite (page-account.spec.js), auf der ohnehin nichts davon übrig ist.
const again = { '/auth/logout': { status: 'ok', ended: true }, '/auth/login': { id: 1, username: 'Demo', role: 'editor', is_admin: false } };
const signOut = async page => { await page.locator('#menu-btn').click(); await page.locator('.menu-item', { hasText: 'Abmelden' }).click(); };
const signIn = async page => {
  await page.locator('#login-username').fill('Demo');
  await page.locator('#login-password').fill('x');
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page.locator('#app-view')).toBeVisible();
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
};
// Merkt sich, was gelöscht wird, und löscht wie jemand, der die Rückfrage bestätigt.
const deletable = (vehicles, deleted) => Object.fromEntries(vehicles.flatMap(v => [['/vehicles/' + v.id + '/delete-check', { deletable: true }],
  ['/vehicles/' + v.id, route => { if (route.request().method() === 'DELETE') { deleted.push(v.id); return json({ status: 'deleted' })(route); } return json(v)(route); }]]));
const deleteButton = (page, v) => page.locator('#page').getByRole('button', { name: v.label + ' löschen', exact: true });
const remove = async (page, v) => { await deleteButton(page, v).click(); await page.locator('#confirm-ok').click(); await expect(page.locator('#confirm')).toBeHidden(); };
// Nach dem Abmelden steht noch nicht fest, ob die Sitzung beendet ist, bei einer abgelaufenen schon.
const UNDONE = 'Nicht ausgeführt, weil vorher abgemeldet wurde: Gefährt löschen', EXPIRED = 'Nicht ausgeführt, weil die Sitzung vorher endete: Gefährt löschen';

for (const expired of [false, true]) test('Bestätigte Löschungen gehen mit der Sitzung (' + (expired ? 'abgelaufen' : 'abgemeldet') + '): Unter der nächsten Anmeldung wird nichts gelöscht', async ({ page }) => {
  const [a, b, c] = overrides['/vehicles'], deleted = [], toast = page.locator('#toast');
  let over = false;
  await page.clock.install();
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...again, ...deletable([a, b], deleted), ['/vehicles/' + c.id + '/paid']: { status: 'ok' } } });
  await page.route('**/api/**', route => (over && !/\/auth\//.test(route.request().url()) ? json({ error: 'not authenticated' }, 401)(route) : route.fallback()));
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  await remove(page, a);
  // Die Hinweise zu den nächsten beiden Schritten warten noch hinter dem ersten.
  await remove(page, b);
  const marked = page.waitForResponse(r => r.url().endsWith('/paid'));
  await page.getByRole('radiogroup', { name: 'Zahlstatus · ' + c.label, exact: true }).getByRole('radio', { name: 'Zahlung offen' }).click();
  await marked;
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  await expect(toast).toContainText('Gefährt wird gelöscht');
  await page.mouse.move(0, 0); // auf dem Hinweis hielte sie seine Zeit an
  if (expired) { over = true; await page.evaluate(() => { location.hash = '#/garages'; }); } else await signOut(page);
  await expect(page.locator('#login-view')).toBeVisible();
  await expect(toast).toHaveText((expired ? EXPIRED : UNDONE) + ' (2 ×)');
  if (expired) { await page.clock.runFor(1700); await expect(toast).toHaveText('Sitzung abgelaufen – bitte erneut anmelden.'); }
  over = false;
  await signIn(page);
  await page.clock.runFor(30000);
  await expect(toast).toBeHidden();
  expect(deleted).toEqual([]);
});

// Gesperrt ist die Seite, sobald jemand „Abmelden“ wählt, nicht erst mit der Antwort. Sonst ließe sich bis
// dahin noch etwas bestätigen, das losliefe, bevor sie da ist.
test('Während die Abmeldung unterwegs ist, ist die Seite gesperrt, und nichts anderes geht mehr hinaus', async ({ page }) => {
  const [a, b] = overrides['/vehicles'], deleted = [], toast = page.locator('#toast'), form = page.locator('#login-form');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.clock.install();
  const requests = await mockUI(page, { role: 'editor', overrides: { ...overrides, ...again, ...deletable([a, b], deleted),
    '/auth/logout': async route => { await held; return json(again['/auth/logout'])(route); } } });
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000);
  await remove(page, a);
  await expect(deleteButton(page, a)).toBeHidden();
  const before = requests.length;
  await signOut(page);
  await expect(page.locator('#logout-running')).toHaveText('Wird abgemeldet …');
  await expect(page.locator('#app-view')).toBeHidden();
  await expect(form).toBeHidden(); // Angemeldet wird erst wieder, wenn die Antwort da ist.
  await expect(toast).toHaveText(UNDONE);
  // Auch an der Oberfläche vorbei öffnet sich keine Rückfrage, und weder Tasten noch „Zurück“ laden etwas.
  await page.locator('#page').getByRole('button', { name: b.label + ' löschen', exact: true, includeHidden: true }).dispatchEvent('click');
  await page.keyboard.press('Control+z');
  await page.evaluate(() => { location.hash = '#/persons'; });
  await page.clock.runFor(7000); // länger, als eine Löschung wartet
  await expect(page.locator('dialog[open]')).toHaveCount(0);
  expect(requests.slice(before).map(r => r.method + ' ' + r.path)).toEqual(['POST /auth/logout']);
  release();
  await expect(form).toBeVisible();
  await expect(page.locator('#logout-running')).toHaveCount(0);
  await expect(page.locator('#login-username')).toBeFocused();
  await page.evaluate(() => { location.hash = '#/vehicles'; });
  await signIn(page);
  await expect(deleteButton(page, a)).toBeVisible(); // nicht gelöscht, also steht der Eintrag wieder da
  await page.clock.runFor(30000);
  expect(deleted).toEqual([]);
});

test('Kommt auf die Abmeldung keine Antwort, bleibt die Seite nicht ewig dabei, sondern bietet einen zweiten Versuch an', async ({ page }) => {
  let tries = 0;
  await page.clock.install();
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...again, '/auth/logout': route => (++tries === 1 ? new Promise(() => {}) : json(again['/auth/logout'])(route)) } });
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000);
  await signOut(page);
  await expect(page.locator('#logout-running')).toBeVisible();
  await expect.poll(() => tries).toBe(1);
  await page.clock.runFor(8000);
  await expect(page.locator('#logout-running')).toHaveCount(0);
  await expect(page.locator('#login-form')).toBeHidden();
  await page.getByRole('button', { name: 'Abmeldung erneut versuchen' }).press('Enter'); // der Fokus liegt schon darauf
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#login-username')).toBeFocused();
  expect(tries).toBe(2);
});

test('Ein „Rückgängig“ geht mit der Sitzung: Strg+Z nach der nächsten Anmeldung nimmt die Änderung davor nicht zurück', async ({ page }) => {
  const paid = overrides['/vehicles'].filter(v => v.paid).slice(0, 3), toast = page.locator('#toast');
  let release;
  const held = new Promise(resolve => { release = resolve; }), late = paid.pop();
  await page.clock.install();
  const requests = await mockUI(page, { role: 'editor', overrides: { ...overrides, ...again, ...Object.fromEntries(paid.map(v => ['/vehicles/' + v.id + '/paid', { status: 'ok' }])),
    ['/vehicles/' + late.id + '/paid']: async route => { await held; return json({ status: 'ok' })(route); } } });
  const mark = v => page.getByRole('radiogroup', { name: 'Zahlstatus · ' + v.label, exact: true }).getByRole('radio', { name: 'Zahlung offen' }).click();
  const posts = () => requests.filter(r => /\/paid$/.test(r.path)).map(r => r.path), lists = () => requests.filter(r => r.method === 'GET' && r.path === '/vehicles').length;
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000);
  for (const v of paid) { // der zweite Hinweis löst den ersten ab, der sonst wiederkäme
    const before = lists();
    await mark(v);
    await expect.poll(lists).toBe(before + 1);
    await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
    await expect(toast).toHaveText(/Als offen markiert\s+Rückgängig/);
  }
  await mark(late); // die Antwort kommt erst nach dem Abmelden
  await expect.poll(() => posts().length).toBe(3);
  await signOut(page);
  await expect(page.locator('#login-view')).toBeVisible();
  await page.clock.runFor(500);
  await expect(toast).toBeHidden(); // auch der abgelöste kommt nicht wieder
  release();
  await expect(toast).toHaveText('Als offen markiert');
  await signIn(page);
  await page.keyboard.press('Control+z');
  await page.clock.runFor(10000);
  await expect(toast).toBeHidden();
  expect(posts()).toEqual([...paid, late].map(v => '/vehicles/' + v.id + '/paid'));
});

test('Die Mehrfachauswahl der Zusatzkosten geht mit der Sitzung', async ({ page }) => {
  const charge = (id, description) => ({ id, person_id: 1, person_name: 'Demo Berger 1', description, amount: 45, quantity: 1, total: 45, charged_on: '2026-09-02', paid: false });
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...again, '/charges': [charge(1, 'Innenreinigung'), charge(2, 'Batterie laden')] } });
  const pick = page.getByRole('button', { name: 'Mehrfachauswahl' }), bar = page.locator('.bulk-bar');
  await open(page, 'finance');
  await pick.click();
  await page.getByRole('checkbox', { name: /Innenreinigung/ }).check();
  await expect(bar).toContainText('1 ausgewählt');
  await signOut(page);
  await expect(page.locator('#login-view')).toBeVisible();
  await signIn(page);
  await expect(pick).toHaveAttribute('aria-pressed', 'false');
  await expect(bar).toBeHidden();
  await pick.click();
  await expect(bar).toContainText('0 ausgewählt');
});

// Ein Löschen kann das vorige voraussetzen: Einen Tarif löscht der Server erst, wenn ihn kein
// Gefährt mehr nutzt. Ein neuer Hinweis löst deshalb keinen ab, an dessen Ende gelöscht wird.
test('Drei Löschungen nacheinander laufen in dieser Reihenfolge, jede genau einmal nach ihrem eigenen Hinweis', async ({ page }) => {
  const [a, b, c] = overrides['/vehicles'], deleted = [], toast = page.locator('#toast');
  const answer = v => route => { if (route.request().method() === 'DELETE') { deleted.push(v.id); return json({ status: 'deleted' })(route); } return json(v)(route); };
  await page.clock.install();
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    ...Object.fromEntries([a, b, c].flatMap(v => [['/vehicles/' + v.id, answer(v)], ['/vehicles/' + v.id + '/delete-check', { deletable: true }]])) } });
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  for (const v of [a, b, c]) {
    await page.locator('#page').getByRole('button', { name: v.label + ' löschen', exact: true }).click();
    await expect(page.locator('#confirm-title')).toHaveText('Gefährt löschen?');
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('Gefährt wird gelöscht');
    await page.clock.runFor(1000);
  }
  // Jeder Hinweis steht 4,5 s, der nächste kommt kurz danach. Jetzt ist es 3 s nach der ersten.
  expect(deleted).toEqual([]);
  await page.clock.runFor(2000);
  await expect.poll(() => deleted).toEqual([a.id]);
  await expect(toast).toContainText('Gefährt wird gelöscht');
  await page.clock.runFor(3500);
  expect(deleted).toEqual([a.id]);
  await page.clock.runFor(1500);
  await expect.poll(() => deleted).toEqual([a.id, b.id]);
  await page.clock.runFor(3000);
  expect(deleted).toEqual([a.id, b.id]);
  await page.clock.runFor(1500);
  await expect.poll(() => deleted).toEqual([a.id, b.id, c.id]);
  await page.clock.runFor(20000);
  expect(deleted).toEqual([a.id, b.id, c.id]);
});

test('Löschungen bleiben in ihrer Reihenfolge, auch wenn dazwischen etwas anderes geschah', async ({ page }) => {
  const [a, b, c, d] = overrides['/vehicles'], deleted = [], toast = page.locator('#toast');
  const answer = v => route => { if (route.request().method() === 'DELETE') { deleted.push(v.id); return json({ status: 'deleted' })(route); } return json(v)(route); };
  const button = (v, what) => page.locator('#page').getByRole('button', { name: v.label + ' ' + what, exact: true });
  const remove = async v => {
    await button(v, 'löschen').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#confirm')).toBeHidden();
  };
  await page.clock.install();
  const requests = await mockUI(page, { role: 'editor', overrides: { ...overrides, ['/vehicles/' + c.id + '/paid']: { status: 'ok' },
    ...Object.fromEntries([a, b, d].flatMap(v => [['/vehicles/' + v.id, answer(v)], ['/vehicles/' + v.id + '/delete-check', { deletable: true }]])) } });
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  await remove(a);
  await page.clock.runFor(1000);
  await remove(b);
  // Der dritte Schritt ist keine Löschung. Sein Hinweis kommt nach dem ersten, vor dem zweiten.
  const lists = () => requests.filter(r => r.method === 'GET' && r.path === '/vehicles').length, before = lists();
  await page.getByRole('radiogroup', { name: 'Zahlstatus · ' + c.label, exact: true }).getByRole('radio', { name: 'Zahlung offen' }).click();
  await expect.poll(lists).toBe(before + 1);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  await page.clock.runFor(4000);
  await expect.poll(() => deleted).toEqual([a.id]);
  await expect(toast).toContainText('markiert');
  await remove(d);
  for (const n of [2, 3]) {
    await page.clock.runFor(n === 2 ? 13000 : 6000);
    await expect.poll(() => deleted.length).toBe(n);
  }
  expect(deleted).toEqual([a.id, b.id, d.id]);
});

test('Löschen nach einem anderen Schritt: Strg+Z nimmt das Löschen zurück, nicht den Schritt davor', async ({ page }) => {
  const [a, , b] = overrides['/vehicles'], toast = page.locator('#toast');
  await page.clock.install();
  const requests = await mockUI(page, { role: 'editor', overrides: { ...overrides, ['/vehicles/' + b.id + '/paid']: { status: 'ok' }, ['/vehicles/' + a.id + '/delete-check']: { deletable: true } } });
  const sent = (method, path) => requests.filter(r => r.method === method && r.path === path).length;
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  await page.getByRole('radiogroup', { name: 'Zahlstatus · ' + b.label, exact: true }).getByRole('radio', { name: 'Zahlung offen' }).click();
  await expect(toast).toContainText('Als offen markiert');
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  await page.locator('#page').getByRole('button', { name: a.label + ' löschen', exact: true }).click();
  await page.locator('#confirm-ok').click();
  await expect(toast).toContainText('Gefährt wird gelöscht');
  await page.keyboard.press('Control+z');
  await page.clock.runFor(500);
  await expect(toast).toHaveText('Abgebrochen');
  await page.clock.runFor(20000);
  expect([sent('DELETE', '/vehicles/' + a.id), sent('POST', '/vehicles/' + b.id + '/paid')]).toEqual([0, 1]);
});

// Der Browser lässt :hover nach einem Tipp stehen. Hier steht dafür die Maus auf dem Hinweis,
// während ein Finger ihn verlässt.
for (const keys of [false, true]) test('Mit dem Finger berührt: Der Hinweis läuft nach dem Loslassen weiter, und gelöscht wird' + (keys ? ', auch wenn die Tastatur danach hinein- und wieder hinausspringt' : ''), async ({ page }) => {
  const [a] = overrides['/vehicles'], deleted = [], toast = page.locator('#toast');
  await page.clock.install();
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ['/vehicles/' + a.id + '/delete-check']: { deletable: true },
    ['/vehicles/' + a.id]: route => { if (route.request().method() === 'DELETE') deleted.push(a.id); return json({ status: 'deleted' })(route); } } });
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000);
  await page.locator('#page').getByRole('button', { name: a.label + ' löschen', exact: true }).click();
  await page.locator('#confirm-ok').click();
  await expect(toast).toContainText('Gefährt wird gelöscht');
  await toast.hover();
  await toast.getByRole('button').focus();
  await toast.getByRole('button').blur();
  // Die Zeit steht: Der Hinweis ist noch da, gelöscht ist nichts.
  const stopped = async () => { await page.clock.runFor(20000); await expect(toast.filter({ hasText: 'Gefährt wird gelöscht' })).toBeVisible(); expect(deleted).toEqual([]); };
  await stopped();
  await toast.dispatchEvent('pointerleave', { pointerType: 'touch' });
  if (keys) {
    await toast.getByRole('button').focus();
    await stopped();
    await toast.getByRole('button').blur();
  }
  await page.clock.runFor(6000);
  await expect.poll(() => deleted).toEqual([a.id]);
});

for (const [what, icons, shown, saved] of [
  ['die Symbole sind gerade nicht zu laden: das eigene bleibt', json({ error: 'query failed' }, 500), 'Eigenes Symbol', 'custom:7'],
  ['das eigene Symbol ist inzwischen gelöscht: es gilt „Automatisch“', [], 'Automatisch (aus Typ)', null],
]) test('Gefährt bearbeiten, ' + what, async ({ page }) => {
  const v = { ...overrides['/vehicles'][0], planner_symbol: 'custom:7' }, sent = [];
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/vehicles': [v], '/planner-icons': icons,
    ['/vehicles/' + v.id]: route => { if (route.request().method() === 'PUT') sent.push(bodyOf(route)); return json(v)(route); } } });
  await open(page, 'vehicles');
  await page.locator('#page').getByRole('button', { name: v.label + ' bearbeiten', exact: true }).click();
  await expect(page.locator('#f_planner_symbol option:checked')).toHaveText(shown);
  await page.locator('#modal-submit').click();
  await expect.poll(() => sent.map(b => b.planner_symbol)).toEqual([saved]);
});

// Ein Formular lädt oft erst etwas nach. Endet die Sitzung in dieser Zeit, läge es sonst mit den
// Kundendaten der beendeten Sitzung über der Anmeldung.
test('Ein Formular, dessen Daten erst nach dem Ende der Sitzung ankommen, öffnet sich nicht mehr', async ({ page }) => {
  let release, asked = 0;
  const held = new Promise(resolve => { release = resolve; });
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/garages': json({ error: 'not authenticated' }, 401), '/halls': json({ error: 'not authenticated' }, 401),
    '/planner-icons': async route => { asked++; await held; return json([])(route); } } });
  await open(page, 'persons/1');
  await page.locator('#page').getByRole('button', { name: overrides['/vehicles'][0].label + ' bearbeiten', exact: true }).click();
  await expect.poll(() => asked).toBe(1);
  const loaded = page.waitForResponse(r => /\/planner-icons$/.test(new URL(r.url()).pathname));
  await page.locator('#page').getByRole('button', { name: 'Im Plan platzieren' }).first().click();
  await expect(page.locator('#login-view')).toBeVisible();
  release();
  await (await loaded).finished();
  await page.evaluate(() => new Promise(r => setTimeout(r, 150)));
  await expect(page.locator('dialog[open]')).toHaveCount(0);
});

test('Eine verspätete Löschvorschau beantwortet nicht die Rückfrage zum Formular', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/persons/1/delete-check': async route => { await held; return json({ deletable: false, reason: 'Person hat erfasste Zahlungen.' })(route); } } });
  await open(page, 'persons/1');
  await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
  const dlg = page.locator('#modal');
  await expect(dlg.locator('#f_phone')).toBeVisible();
  await dlg.locator('#f_phone').pressSequentially('0664');
  await page.locator('.person-danger').getByRole('button', { name: 'Person löschen' }).click();
  await dlg.getByRole('button', { name: 'Schließen' }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  release();
  // Die Sperrmeldung wartet, bis die offene Rückfrage beantwortet ist.
  await page.waitForTimeout(300);
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  await page.locator('#confirm-cancel').click();
  await expect(page.locator('#confirm-title')).toHaveText('Person kann nicht gelöscht werden');
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#confirm')).toBeHidden();
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('#f_phone')).toHaveValue(/0664/);
});

// In diesem Dialog ist nichts abzusenden, sein Knopf schließt nur.
test('Self-Service: Enter schließt den Dialog nicht, und der Link, den es nur dieses eine Mal zu sehen gibt, bleibt stehen', async ({ page }) => {
  let made = 0;
  await mockUI(page, { role: 'editor', overrides: { ...overrides, '/auth/capabilities': { mail: true }, '/persons/1/portal-links': [],
    '/persons/1/portal-link': route => { made++; return json({ link: '/#/portal/synthetic', has_email: true, emailed: true })(route); } } });
  await open(page, 'persons/1');
  await page.getByRole('button', { name: 'Self-Service' }).click();
  const dlg = page.locator('#modal'), link = dlg.locator('input[readonly]');
  const holds = async field => { await field.press('Enter'); await page.waitForTimeout(100); await expect(dlg).toBeVisible(); };
  await holds(dlg.getByRole('combobox'));
  await holds(dlg.getByRole('checkbox'));
  expect(made).toBe(0);
  await dlg.getByRole('button', { name: '+ Link erzeugen' }).press('Enter');
  await holds(link);
  await expect(link).toHaveValue(origin + '/#/portal/synthetic');
  await dlg.locator('#modal-submit').click();
  await expect(dlg).toBeHidden();
  expect(made).toBe(1);
});

test('Formular: ungespeicherte Eingaben überleben Escape und den Tipp daneben', async ({ page }) => {
  await mockUI(page, { role: 'editor', overrides });
  await open(page, 'persons/1');
  const dlg = page.locator('#modal');
  const confirm = page.locator('#confirm');

  // Unverändert schließt Escape wie bisher, ohne Rückfrage.
  await page.getByRole('button', { name: '+ Position' }).click();
  await expect(dlg.locator('#f_description')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dlg).toBeHidden();
  await expect(confirm).toBeHidden();

  await page.getByRole('button', { name: '+ Position' }).click();
  // Erst tippen, wenn das neue Formular steht: die Felder des vorigen liegen noch im
  // geschlossenen Dialog, und Tasten dorthin gingen ins Leere.
  await expect(dlg.locator('#f_amount')).toBeVisible();
  await dlg.locator('#f_amount').pressSequentially('45'); // echte Tasten: nur die zählen als Eingabe
  await page.keyboard.press('Escape');
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  await page.locator('#confirm-cancel').click();
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('#f_amount')).toHaveValue('45');

  // Escape hält auch beim zweiten und dritten Mal (der Browser lässt das
  // cancel-Ereignis nicht beliebig oft aufhalten).
  for (let i = 0; i < 2; i++) {
    await dlg.locator('#f_quantity').pressSequentially('2');
    await page.keyboard.press('Escape');
    await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
    await expect(confirm).toBeVisible();
    await page.keyboard.press('Escape'); // schließt nur die Rückfrage
    await expect(confirm).toBeHidden();
    await expect(dlg).toBeVisible();
  }
  // Nach der Rückfrage lässt sich weiterschreiben.
  await expect(dlg.locator('#f_quantity')).toHaveValue('221'); // Cursor steht vorn

  // Schließt der Browser trotz Einspruch (Zurück-Geste: cancel nicht aufhaltbar),
  // kommt das Formular mit Inhalt zurück und fragt.
  await dlg.evaluate(node => { node.dispatchEvent(new Event('cancel', { cancelable: false })); node.close(); });
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  await expect(confirm).toBeVisible();
  await page.locator('#confirm-cancel').click();
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('#f_amount')).toHaveValue('45');

  // Tipp neben den Dialog (Backdrop).
  await dlg.click({ position: { x: 2, y: 2 }, force: true });
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  await page.locator('#confirm-cancel').click();
  await expect(dlg.locator('#f_amount')).toHaveValue('45');

  // Das ✕ fragt ebenfalls, „Verwerfen“ schließt.
  await dlg.getByRole('button', { name: 'Schließen' }).click();
  await page.locator('#confirm-ok').click();
  await expect(dlg).toBeHidden();

  // „Abbrechen“ bleibt ein Tipp.
  await page.getByRole('button', { name: '+ Position' }).click();
  // Erst tippen, wenn das neue Formular steht: die Felder des vorigen liegen noch im
  // geschlossenen Dialog, und Tasten dorthin gingen ins Leere.
  await expect(dlg.locator('#f_amount')).toBeVisible();
  await dlg.locator('#f_amount').pressSequentially('45'); // echte Tasten: nur die zählen als Eingabe
  await dlg.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(dlg).toBeHidden();
  await expect(confirm).toBeHidden();
});

// Dass ein Dialog zu ist, meldet der Browser einen Takt später. Kommt dazwischen heraus, dass die Sitzung zu Ende ist,
// hat das Abmelden diesen Dialog schon nicht mehr offen gesehen.
test('Schließt der Browser ein Formular beim Speichern und endet dabei die Sitzung, geht es nicht über der Anmeldung wieder auf', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...again,
    '/charges': async route => { if (route.request().method() === 'GET') return json([])(route); await held; return json({ error: 'not authenticated' }, 401)(route); } } });
  await open(page, 'persons/1');
  await page.getByRole('button', { name: '+ Position' }).click();
  const dlg = page.locator('#modal');
  await dlg.locator('#f_description').fill('Strom');
  await dlg.locator('#f_amount').fill('45');
  await dlg.locator('#modal-submit').click();
  await expect(dlg.locator('#modal-submit')).toBeDisabled();
  await dlg.evaluate(d => {
    d.addEventListener('close', e => e.stopImmediatePropagation(), { capture: true, once: true });
    d.dispatchEvent(new Event('cancel', { cancelable: false })); d.close();
  });
  release();
  await expect(page.locator('#login-view')).toBeVisible();
  await dlg.evaluate(d => d.dispatchEvent(new Event('close')));
  await page.waitForTimeout(100); // Zeit, doch aufzugehen
  await expect(dlg).toBeHidden();
  await signIn(page);
  await expect(dlg).toBeHidden();
});

test('Server nicht erreichbar: Hinweis erscheint, die Eingabe bleibt, und er verschwindet von selbst', async ({ page }) => {
  let reachable = true, probes = 0;
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/charges': route => {
      if (route.request().method() !== 'POST') return json(overrides['/charges'])(route);
      return reachable ? json({ id: 99 }, 201)(route) : route.abort('connectionreset');
    } } });
  await page.route('**/healthz', route => { probes++; return reachable ? json({ status: 'ok' })(route) : route.abort('connectionreset'); });
  await open(page, 'persons/1');
  const banner = page.locator('.offline-banner');
  await expect(banner).toBeHidden();

  reachable = false;
  await page.getByRole('button', { name: '+ Position' }).click();
  const dlg = page.locator('#modal');
  await expect(dlg.locator('#f_description')).toBeVisible();
  await dlg.locator('#f_description').fill('Innenreinigung');
  await dlg.locator('#f_amount').fill('45');
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  // Der Browser meldet weiter „online“; der fehlgeschlagene Abruf ist das Signal.
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  await expect(dlg.locator('#modal-form-error')).toContainText('Keine Verbindung zum Server');
  await expect(banner).toHaveText(/Server nicht erreichbar/);
  await expect(dlg.locator('#f_description')).toHaveValue('Innenreinigung');

  // Solange nichts antwortet, bleibt der Hinweis; danach räumt ihn die Nachfrage ab.
  await page.clock.runFor(5000);
  await expect.poll(() => probes).toBeGreaterThan(0);
  await expect(banner).toBeVisible();
  reachable = true;
  await page.clock.runFor(10000);
  await expect(banner).toBeHidden();
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg).toBeHidden();
});

test('Übergabeprotokoll öffnet direkt von der Gefährtkarte', async ({ page }) => {
  await mockUI(page, { role: 'hallendienst', overrides });
  await open(page, 'vehicles');
  const title = overrides['/vehicles'][0].label;
  await page.getByRole('button', { name: 'Übergabeprotokoll für ' + title, exact: true }).click();
  await expect(page.locator('#modal-title')).toHaveText('Übergabeprotokoll');
  expect(new URL(page.url()).hash).toBe('#/vehicles');
  // Das Formular nennt, wofür unterschrieben wird.
  await expect(page.locator('#modal .ho-for')).toContainText(title);
  // Die Art-Knöpfe setzen ihren Wert per Skript; auch das ist eine Eingabe.
  const dlg = page.locator('#modal');
  await dlg.getByRole('button', { name: 'Auslagerung', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  await page.locator('#confirm-ok').click();
  await expect(dlg).toBeHidden();

  // Ein Knopf, der nur eine Zeile anlegt, meldet kein Feld-Ereignis; auch er zählt.
  await page.getByRole('button', { name: 'Übergabeprotokoll für ' + title, exact: true }).click();
  await expect(page.locator('#modal-title')).toHaveText('Übergabeprotokoll');
  await dlg.getByRole('button', { name: '+ Schaden' }).click();
  await dlg.getByRole('button', { name: 'Schaden 1 entfernen' }).click();
  await dlg.getByRole('button', { name: 'Schließen' }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Eingaben verwerfen?');
  await page.locator('#confirm-ok').click();
  await expect(dlg).toBeHidden();
});

test('Übergabeprotokoll: zeigt die Ansicht noch die alte Person, wird nicht still umgeschwenkt', async ({ page }) => {
  const v = overrides['/vehicles'][0];
  await mockUI(page, { role: 'hallendienst', overrides: { ...overrides,
    ['/vehicles/' + v.id]: json({ ...v, person_id: v.person_id + 500, person_name: 'Neue Halterin' }) } });
  await open(page, 'vehicles');
  await page.getByRole('button', { name: 'Übergabeprotokoll für ' + v.label, exact: true }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Gefährt gehört inzwischen einer anderen Person');
  await expect(page.locator('#confirm-body')).toContainText('„' + v.label + '“ ist jetzt „Neue Halterin“ zugeordnet');
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#confirm')).toBeHidden();
  await expect(page.locator('#modal')).toBeHidden();
});

test('Übergabeprotokoll speichert für die Person, für die es geöffnet wurde', async ({ page }) => {
  const v = overrides['/vehicles'][0];
  let saved = null, returned = null;
  await mockUI(page, { role: 'hallendienst', overrides: { ...overrides,
    ['/persons/' + v.person_id + '/access-media']: [{ id: 71, medium_id: 7, kind: 'karte', label: 'K-7', issued_on: '2026-10-01' }],
    ['/vehicles/' + v.id + '/handovers']: route => {
      if (route.request().method() !== 'POST') return json([])(route);
      saved = bodyOf(route);
      return json({ id: 5, vehicle_id: v.id, direction: saved.direction, photos: [], damages: [] }, 201)(route);
    },
    '/access-media/7/return': route => { returned = bodyOf(route); return json({ id: 7 })(route); } } });
  await open(page, 'vehicles');
  await page.getByRole('button', { name: 'Übergabeprotokoll für ' + v.label, exact: true }).click();
  const dlg = page.locator('#modal');
  await expect(page.locator('#modal-title')).toHaveText('Übergabeprotokoll');
  await dlg.locator('.ho-key input').check();
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect.poll(() => saved && saved.expect_person_id).toBe(v.person_id);
  // Zurückgenommen wird genau die gezeigte Ausgabe, nicht eine spätere desselben Mittels.
  await expect.poll(() => returned).toEqual({ loan_id: 71 });
});

test('Hallenansicht: ein Übergabeprotokoll geht nicht mehr auf, wenn die Auswahl gewechselt hat', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let asked = 0, vehicleId = 0;
  await mockUI(page, { role: 'admin', overrides });
  // Das Gefährt ist geladen, die früheren Protokolle hängen, bis die Auswahl gewechselt hat.
  // (Hängt schon das Gefährt, fragt das Formular nichts weiter ab: nächster Test.)
  await page.route('**/api/vehicles/*/handovers', async route => {
    asked++;
    vehicleId = Number(new URL(route.request().url()).pathname.split('/').at(-2));
    await held;
    return route.fallback();
  });
  await open(page, 'hall/1');
  const row = page.locator('.hv-list .hv-row').first(), handover = page.locator('.hv-detail').getByRole('button', { name: 'Übergabe', exact: true });
  await row.click();
  await handover.click();
  await expect.poll(() => asked).toBe(1);
  await page.keyboard.press('Escape'); // Auswahl aufheben; die Seite wird dabei nicht neu aufgebaut
  await expect(handover).toHaveCount(0);
  // Danach prüft das Formular die Auswahl. finished() heißt, der Inhalt ist ganz beim
  // Browser angekommen.
  const last = page.waitForResponse(r => new URL(r.url()).pathname === '/api/vehicles/' + vehicleId + '/handovers').then(r => r.finished());
  release();
  await last;
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(300);
  await expect(page.locator('#modal')).toBeHidden();

  // Ohne Wechsel der Auswahl geht es wie gewohnt auf und nennt das Gefährt.
  await row.click();
  await handover.click();
  await expect(page.locator('#modal-title')).toHaveText('Übergabeprotokoll');
  const selected = overrides['/vehicles'].find(v => v.id === vehicleId);
  await expect(page.locator('#modal .ho-for')).toContainText(selected.label);
});

test('Hallenansicht: ein Übergabeprotokoll geht nicht mehr auf, wenn auf dem Platz inzwischen ein anderes Gefährt steht', async ({ page }) => {
  let release, asked = 0, other = false;
  const held = new Promise(resolve => { release = resolve; });
  await mockUI(page, { role: 'admin', overrides });
  await page.route('**/api/vehicles/*/handovers', async route => { asked++; await held; return route.fallback(); });
  await page.route('**/api/halls/1/plan', async route => {
    if (!other) return route.fallback();
    const plan = overrides['/halls/1/plan'];
    return json({ ...plan, spots: plan.spots.map(s => (s.vehicle_id ? { ...s, vehicle_id: s.vehicle_id + 700, vehicle_label: 'Anderes Gefährt' } : s)) })(route);
  });
  await open(page, 'hall/1');
  const handover = page.locator('.hv-detail').getByRole('button', { name: 'Übergabe', exact: true });
  await page.locator('.hv-list .hv-row').first().click();
  await handover.click();
  await expect.poll(() => asked).toBe(1);
  other = true;
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await expect(page.locator('.hv-detail h3')).toHaveText('Anderes Gefährt'); // derselbe Platz, noch ausgewählt
  const last = page.waitForResponse(r => /\/handovers$/.test(new URL(r.url()).pathname)).then(r => r.finished());
  release();
  await last;
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(300);
  await expect(page.locator('#modal')).toBeHidden();
});

test('Übergabeprotokoll: lässt sich das Gefährt nicht laden, geht kein Formular auf', async ({ page }) => {
  const v = overrides['/vehicles'][0];
  await mockUI(page, { role: 'hallendienst', overrides: { ...overrides,
    ['/vehicles/' + v.id]: route => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }) } });
  await open(page, 'vehicles');
  await page.getByRole('button', { name: 'Übergabeprotokoll für ' + v.label, exact: true }).click();
  await expect(page.locator('#toast')).toContainText('ließ sich nicht laden');
  await expect(page.locator('#modal')).toBeHidden();
});

test('Hallenansicht: der Hinweis auf eine andere Person erscheint nicht über einer anderen Auswahl', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await mockUI(page, { role: 'admin', overrides });
  await page.route('**/api/vehicles/*', async route => {
    const id = Number(new URL(route.request().url()).pathname.split('/').pop()), v = overrides['/vehicles'].find(x => x.id === id);
    if (route.request().method() !== 'GET' || !v) return route.fallback();
    await held;
    return json({ ...v, person_id: v.person_id + 500, person_name: 'Neue Halterin' })(route);
  });
  await open(page, 'hall/1');
  const handover = page.locator('.hv-detail').getByRole('button', { name: 'Übergabe', exact: true });
  await page.locator('.hv-list .hv-row').first().click();
  await handover.click();
  await page.keyboard.press('Escape');
  await expect(handover).toHaveCount(0);
  const answered = page.waitForResponse(r => /\/api\/vehicles\/\d+$/.test(new URL(r.url()).pathname));
  release();
  await (await answered).finished();
  await page.evaluate(() => new Promise(r => setTimeout(r, 100)));
  await expect(page.locator('#confirm')).toBeHidden();
  // Bleibt die Auswahl, steht er da.
  await page.locator('.hv-list .hv-row').first().click();
  await handover.click();
  await expect(page.locator('#confirm-title')).toHaveText('Gefährt gehört inzwischen einer anderen Person');
});

for (const other of [false, true]) {
  test('Hallenansicht: der Hinweis auf eine andere Person wartet auf eine offene Rückfrage und ' + (other ? 'entfällt, wenn auf dem Platz ein anderes Gefährt steht' : 'kommt danach'), async ({ page }) => {
    let release, changed = false;
    const held = new Promise(resolve => { release = resolve; }), title = page.locator('#confirm-title');
    await mockUI(page, { role: 'admin', overrides });
    await page.route('**/api/vehicles/*', async route => {
      const id = Number(new URL(route.request().url()).pathname.split('/').pop()), v = overrides['/vehicles'].find(x => x.id === id);
      if (route.request().method() !== 'GET' || !v) return route.fallback();
      await held;
      return json({ ...v, person_id: v.person_id + 500, person_name: 'Neue Halterin' })(route);
    });
    // Zwei Gefährte, damit es etwas anzuordnen gibt und die Rückfrage dazu.
    await page.route('**/api/halls/1/plan', route => {
      const plan = overrides['/halls/1/plan'], [one] = plan.spots, two = { ...one, id: 2, vehicle_id: 2, vehicle_label: 'Demo Zweites', geometry: { ...one.geometry, x: 9, y: 5 } };
      return json({ ...plan, spots: [changed ? { ...one, vehicle_id: 701, vehicle_label: 'Anderes Gefährt' } : one, two] })(route);
    });
    await open(page, 'hall/1');
    await page.locator('.hv-list .hv-row', { hasText: overrides['/halls/1/plan'].spots[0].vehicle_label }).click();
    await page.locator('.hv-detail').getByRole('button', { name: 'Übergabe', exact: true }).click();
    await page.locator('.hv-arrange').click();
    await expect(title).toHaveText('Gefährte neu anordnen');
    const answered = page.waitForResponse(r => /\/api\/vehicles\/\d+$/.test(new URL(r.url()).pathname));
    release();
    await (await answered).finished();
    await page.evaluate(() => new Promise(r => setTimeout(r, 100)));
    await expect(title).toHaveText('Gefährte neu anordnen');
    if (other) {
      changed = true;
      await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
      await expect(page.locator('.hv-detail h3')).toHaveText('Anderes Gefährt');
    }
    await page.locator('#confirm-cancel').click();
    if (!other) { await expect(title).toHaveText('Gefährt gehört inzwischen einer anderen Person'); return; }
    await page.evaluate(() => new Promise(r => setTimeout(r, 100)));
    await expect(page.locator('#confirm')).toBeHidden();
  });
}

// Ein Kalendertag kommt als Mitternacht UTC oder ohne Uhrzeit. Er ist überall derselbe Tag, ein Zeitpunkt nicht.
test.describe('Browser westlich von UTC', () => {
  test.use({ timezoneId: 'America/New_York' });

  test('Kalendertage stehen an Person, Rechnung, Wunsch und Portal so da, wie sie sind', async ({ page }) => {
    const plain = overrides['/invoices/1'];
    const invoice = { ...plain, issued_on: '2026-09-01T00:00:00Z', due_on: '2026-09-15T00:00:00Z',
      leistung_from: '2026-01-01T00:00:00Z', leistung_to: '2026-08-31T00:00:00Z', seller: { ...plain.seller, iban: 'AT00 0000 0000 0000 0000' } };
    const wish = (id, kind, payload) => ({ id, kind, payload, person_id: 1, person_name: 'Demo Berger 1', status: 'offen', created_at: '2026-12-10T02:30:00.5Z' });
    await mockUI(page, { role: 'admin', overrides: { ...overrides,
      '/persons/1/payments': [{ id: 1, person_id: 1, amount: 85, paid_on: '2026-12-01T00:00:00Z', method: 'bar', note: '' }],
      '/persons/1/invoices': [invoice], '/invoices/1': invoice,
      '/persons/1/timeline': [{ kind: 'handover', text: 'Übergabe', at: '2026-12-10T02:30:00.5Z' }, { kind: 'payment', text: 'Zahlung 85,00 €', at: '2026-12-01T00:00:00Z' }],
      '/portal-requests': [wish(1, 'extend', { vehicle: 'Hymer', vehicle_id: 1, until: '2027-01-31' }), wish(2, 'pause', { vehicle: 'Hymer', vehicle_id: 1, from: '2026-12-20', until: '2026-12-27' })],
      '/portal/summary': { ...overrides['/portal/summary'], invoices: [{ id: 1, number: '2026-0012', issued_on: '2026-09-01T00:00:00Z', total: 680, status: 'offen' }],
        vehicles: [{ id: 1, label: 'Demo Wohnmobil 1', status: 'stored', end_date: '2026-11-30' }] } } });
    const question = page.locator('#confirm-body'), cancel = page.locator('#confirm-cancel');
    await open(page, 'person/1');
    await expect(page.locator('.pay-card .pay-date', { hasText: '1.12.2026' })).toHaveCount(1);
    await expect(page.locator('.pay-date', { hasText: /^1\.9\.2026/ })).toHaveCount(1);
    await expect(page.locator('.tl-date')).toHaveText(['9.12.2026', '1.12.2026']); // die Übergabe ist ein Zeitpunkt
    await page.getByRole('button', { name: 'Zahlung stornieren' }).click();
    await expect(question).toContainText('vom 1.12.2026 wird');
    await cancel.click();
    await open(page, 'invoices/1');
    await expect(page.locator('.inv-meta')).toContainText('Rechnungsdatum1.9.2026');
    await expect(page.locator('.inv-meta')).toContainText('Fällig am15.9.2026');
    await expect(page.locator('.inv-meta')).toContainText('1.1.2026 – 31.8.2026');
    await expect(page.locator('.inv-pay')).toContainText('bis 15.9.2026');
    await open(page, 'dashboard');
    const wishes = page.locator('.pr-row');
    await expect(wishes.first()).toContainText('Hymer bis 31.1.2027 · 9.12.2026');
    await expect(wishes.last()).toContainText('Hymer ab 20.12.2026, zurück 28.12.2026');
    await wishes.first().getByRole('button', { name: 'Übernehmen' }).click();
    await expect(question).toContainText('wird bis 31.1.2027 verlängert');
    await cancel.click();
    await wishes.last().getByRole('button', { name: 'Übernehmen' }).click();
    await expect(question).toContainText('ab 20.12.2026, zurück am 28.12.2026');
    await cancel.click();
    await page.goto('about:blank');
    await page.goto(origin + '/#/portal/' + 'a'.repeat(43));
    await expect(page.locator('#portal-view')).toContainText('1.9.2026');
    const stay = page.locator('#portal-view option').filter({ hasText: 'Demo Wohnmobil 1 (' });
    await expect(stay).toHaveText('Demo Wohnmobil 1 (30.11.2026)');
    await page.locator('.portal-lang').click();
    await expect(stay).toHaveText('Demo Wohnmobil 1 (30.11.2026)'); // wie die übrigen Daten im Portal
  });
});

const { test: base, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { mockUI, origin, listen } = require('./helpers/ui-fixture');
const { overrides, invoice } = require('./helpers/overhaul-fixture');

// Eine geladene Seite gehört einem Konto, die Anmeldung dagegen dem ganzen Browser. Meldet sich
// in einem anderen Tab jemand anderes an, läuft hier nichts mehr unter dessen Namen.
const test = base.extend({
  browserErrors: [async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await use(errors);
    expect(errors, 'uncaught browser errors').toEqual([]);
  }, { auto: true }],
});
test.use({ serviceWorkers: 'block', locale: 'de-DE', timezoneId: 'Europe/Vienna', reducedMotion: 'reduce' });

const account = (id, username, role = 'editor') => ({ id, username, role, is_admin: role === 'admin' });
const anna = account(1, 'anna'), berta = account(2, 'berta');
const SAID = 'In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „anna“';
const json = (body, status = 200) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

const nobody = json({ error: 'not authenticated', code: 'no_session' }, 401);

// Ein Server mit Sitzungen: Wie der echte führt er nur aus, was den Schlüssel der laufenden Sitzung
// mitbringt; abmelden geht auch, wenn sie schon beendet ist. sent: was er ausführt, [Konto, Methode, Pfad].
// refused: was ankommt und abgelehnt wird. read: was er zu lesen gibt, [Konto, Pfad]; dafür verlangt er
// keinen Schlüssel, sagt aber zu jeder Antwort, für welches Konto sie ist. check: was statt seiner auf die
// Frage antwortet, wer angemeldet ist. arrives: was noch geschieht, bis eine Anfrage bei ihm ankommt.
const labelled = (route, user) => {
  const fulfill = route.fulfill.bind(route);
  route.fulfill = answer => fulfill(answer.status === 401 ? answer : { ...answer, headers: { ...answer.headers, 'X-Parkrr-Account': String(user.id) } });
};
async function serve(page, extra = {}, me = anna) {
  const server = { user: null, token: '', count: 0, sent: [], refused: [], read: [], asked: 0, check: null, arrives: null, me };
  server.signIn = async user => {
    Object.assign(server, { user, token: user ? user.username + '-' + ++server.count + '-synthetic' : '' });
    await page.context().addCookies([{ name: 'parkrr_csrf', value: server.token || 'x', url: origin, expires: server.token ? -1 : 1 }]);
  };
  const who = route => { server.asked++; return (server.check || (server.user ? json(server.user) : nobody))(route); };
  await mockUI(page, { overrides: { ...overrides, '/auth/me': who,
    '/auth/login': async route => { await server.signIn([anna, berta].find(u => u.username === route.request().postDataJSON().username)); return json(server.user)(route); },
    '/auth/logout': async route => { const ended = !!server.user; await server.signIn(null); return json(ended ? { status: 'ok', ended } : { status: 'no_session' })(route); }, ...extra } });
  await page.route('**/api/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname.slice(4);
    if (server.arrives) await server.arrives(request.method() + ' ' + path);
    if (server.user && !(path === '/auth/me' && server.check) && !/^\/auth\/(login|logout|capabilities)/.test(path)) labelled(route, server.user);
    if (/^\/auth\/(me|login|capabilities)/.test(path) || (path === '/auth/logout' && !server.user)) return route.fallback();
    if (!server.user) return nobody(route);
    if (request.method() === 'GET') { server.read.push([server.user.username, path]); return route.fallback(); }
    const call = [server.user.username, request.method(), path];
    if (request.headers()['x-csrf-token'] !== server.token) { server.refused.push(call); return json({ error: 'invalid CSRF token' }, 403)(route); }
    server.sent.push(call);
    return route.fallback();
  });
  await server.signIn(me);
  return server;
}
async function open(page, route) {
  await page.goto(origin + '/#/' + route);
  await settled(page);
}
const settled = async page => { await expect(page.locator('#app-view')).toBeVisible(); await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false'); };
const banner = page => page.locator('.offline-banner'), lines = page => banner(page).locator('div');
// Was der Streifen sagt, wenn eine Abmeldung aufgegeben ist und nicht feststeht, ob die Sitzung beendet ist.
const notConfirmed = name => 'Die Abmeldung von „' + name + '“ ist nicht bestätigt. Ob die Sitzung beendet ist, zeigt „Aktive Sitzungen“ in den Einstellungen dieses Kontos. Verstanden';
const openMenu = page => page.locator('#menu-btn').click();
const signOut = async page => { await openMenu(page); await page.locator('.menu-item', { hasText: 'Abmelden' }).click(); };
const signInHere = async (page, name) => {
  await page.locator('#login-username').fill(name);
  await page.locator('#login-password').fill('x');
  await page.locator('#login-form button[type="submit"]').click();
};
// Statt der acht Sekunden, die eine Frage höchstens dauert; sonst dauert es hier nur länger. Safari 15 kennt
// AbortSignal.timeout nicht, dort setzt die Seite einen Zeitgeber.
const shortLimit = (page, safari15 = false) => page.addInitScript(old => {
  const limit = AbortSignal.timeout.bind(AbortSignal), later = window.setTimeout;
  if (!old) { AbortSignal.timeout = ms => limit(ms / 20); return; }
  delete AbortSignal.timeout;
  window.setTimeout = (run, ms, ...rest) => later(run, ms === 8000 ? ms / 20 : ms, ...rest);
}, safari15);
// Woran zu sehen ist, dass die Seite noch dieselbe ist oder eine frische.
const mark = page => page.evaluate(() => { window.samePage = true; });
const same = page => page.evaluate(() => window.samePage === true);
const comeBack = page => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
const newCharge = async page => {
  await page.getByRole('button', { name: '+ Position' }).click();
  const dlg = page.locator('#modal');
  await dlg.locator('#f_description').fill('Innenreinigung');
  await dlg.locator('#f_amount').fill('45');
  return dlg;
};

test('Eine hier bestätigte Löschung läuft nicht unter dem Konto, das sich inzwischen in einem anderen Tab angemeldet hat', async ({ page }) => {
  const v = overrides['/vehicles'][0], toast = page.locator('#toast');
  await page.clock.install();
  const server = await serve(page, { ['/vehicles/' + v.id + '/delete-check']: { deletable: true } });
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  await page.locator('#page').getByRole('button', { name: v.label + ' löschen', exact: true }).click();
  await page.locator('#confirm-ok').click();
  await expect(toast).toContainText('Gefährt wird gelöscht');
  await page.mouse.move(0, 0); // auf dem Hinweis hielte sie seine Zeit an
  server.sent.length = 0;
  await server.signIn(berta);
  await page.clock.runFor(5000);
  await expect(toast).toHaveText(SAID + ', bitte die Seite neu laden');
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
  await settled(page); // sonst verginge die Minute auch für eine Anfrage, die noch auf Antwort wartet
  await page.clock.runFor(60000);
  expect([server.sent, server.refused]).toEqual([[], []]);
  // Nach dem Neuladen gehört die Seite dem Konto, das angemeldet ist, und das Gefährt steht noch da.
  await banner(page).getByRole('button', { name: 'Neu laden' }).click();
  await settled(page);
  await expect(banner(page)).toBeHidden();
  await expect(page.locator('#page').getByRole('button', { name: v.label + ' löschen', exact: true })).toBeVisible();
  await openMenu(page);
  await expect(page.locator('.menu-sheet, #menu')).toContainText('berta');
  expect([server.sent, server.refused]).toEqual([[], []]);
});

// Bis der Hinweis abläuft, wartet eine Löschung. Bestätigt ist sie für die Sitzung von eben, nicht für
// die nächste, auch wenn sich dasselbe Konto anmeldet.
test('Eine bestätigte Löschung geht auf keine neue Sitzung über, auch nicht auf eine desselben Kontos', async ({ page }) => {
  const [v, w] = overrides['/vehicles'], toast = page.locator('#toast'), left = 'Nicht ausgeführt, weil die Sitzung vorher endete: Gefährt löschen';
  const del = x => page.locator('#page').getByRole('button', { name: x.label + ' löschen', exact: true }), button = del(v);
  await page.clock.install();
  const server = await serve(page, { ['/vehicles/' + v.id + '/delete-check']: { deletable: true }, ['/vehicles/' + w.id + '/delete-check']: { deletable: true }, ['/vehicles/' + v.id]: json({ status: 'deleted' }) });
  const deletes = () => server.sent.filter(([, method]) => method === 'DELETE');
  await open(page, 'vehicles');
  await page.clock.pauseAt(Date.now() + 60000); // ab hier vergeht Zeit nur mit runFor
  const confirm = async (button = del(v)) => {
    await button.click();
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('Gefährt wird gelöscht');
    await expect(button).toBeHidden();
    await page.mouse.move(0, 0); // auf dem Hinweis hielte sie seine Zeit an
  };
  for (const known of [false, true]) { // die Seite weiß von der neuen Sitzung noch nichts, oder sie hat schon gefragt
    await confirm();
    await server.signIn(anna);
    if (known) { const asked = server.asked; await comeBack(page); await expect.poll(() => server.asked, 'gefragt, und danach die Anfrage selbst').toBe(asked + 2); }
    await page.clock.runFor(5000);
    await expect(toast).toHaveText(left);
    await expect(button).toBeVisible(); // nicht gelöscht, also steht der Eintrag wieder da
    await settled(page);
    await page.clock.runFor(10000);
    await expect(toast).toBeHidden();
    expect([deletes(), server.refused]).toEqual([[], []]);
  }
  // In der neuen Sitzung bestätigt, läuft sie dort.
  await confirm();
  await page.clock.runFor(5000);
  await expect(toast).toHaveText('Gelöscht');
  expect(deletes()).toEqual([['anna', 'DELETE', '/vehicles/' + v.id]]);
  await expect(button).toBeHidden(); // gelöscht, auch wenn die Liste es noch nennt
  // Endet sie ganz, sagt der Hinweis auch das, und nicht nur, dass niemand angemeldet ist.
  await settled(page);
  await page.clock.runFor(10000);
  await confirm(del(w));
  await server.signIn(null);
  await page.clock.runFor(5000);
  await expect(page.locator('#login-view')).toBeVisible();
  await expect(toast).toHaveText('Sitzung abgelaufen – bitte erneut anmelden.');
  await page.clock.runFor(1700);
  await expect(toast).toHaveText(left);
  expect(deletes().length).toBe(1);
});

// Bis zur Antwort steht eine Rückfrage da, so lange man will. Ein Ja gilt für die Sitzung, in der gefragt
// wurde, bei allem, was danach an den Server geht. Ebenso in einem Dialog, der selbst ausführt, was sich
// nicht zurücknehmen lässt.
const flat = { id: 5, person_id: 1, amount: 100, period: 'monthly', start_date: '2026-01-01', end_date: null, vehicle_ids: [1], accrued: 100, paid: 0 };
for (const [what, { route, ask, name, call, dialog = '#confirm', yes = '#confirm-ok', fill = async () => {}, done = async () => {} }] of Object.entries({
  'zu einer Pauschale mit Gefährten': { route: 'persons/1', name: 'Pauschale löschen', call: ['DELETE', '/agreements/5'], dialog: '#modal', yes: 'button.btn-danger',
    ask: page => page.getByRole('button', { name: /^Pauschale ab .+ löschen$/ }) },
  'zu einer Löschung': { route: 'vehicles', name: 'Gefährt löschen', call: ['DELETE', '/vehicles/' + overrides['/vehicles'][0].id],
    ask: page => page.locator('#page').getByRole('button', { name: overrides['/vehicles'][0].label + ' löschen', exact: true }) },
  'zu etwas anderem': { route: 'settings', name: 'Andere Sitzungen abmelden', call: ['POST', '/auth/sessions/revoke-others'],
    ask: page => page.getByRole('button', { name: 'Andere abmelden' }) },
  'zu den Erinnerungen an alle': { route: 'invoices', name: 'Überfällige erinnern', call: ['POST', '/invoices/remind'], dialog: '#modal', yes: '.btn-row .btn-primary',
    ask: page => page.getByRole('button', { name: 'Überfällige erinnern' }), done: opened => opened.getByRole('button', { name: 'Fertig' }).click() },
  'mit roter Warnung im Formular': { route: 'settings', name: '2FA deaktivieren', call: ['POST', '/auth/2fa/disable'], dialog: '#modal', yes: '#modal-submit',
    ask: page => page.getByRole('button', { name: /^2FA deaktivieren/ }), fill: opened => opened.getByLabel(/^Passwort zur Bestätigung/).fill('synthetic') },
})) test('Eine offene Rückfrage gilt nur in der Sitzung, in der sie gestellt wurde: ' + what, async ({ page }) => {
  const v = overrides['/vehicles'][0], confirm = page.locator(dialog), toast = page.locator('#toast'), own = { ...anna, totp_enabled: true };
  await page.clock.install();
  const server = await serve(page, { ['/vehicles/' + v.id + '/delete-check']: { deletable: true }, ['/vehicles/' + v.id]: json({ status: 'deleted' }), '/auth/sessions/revoke-others': json({ status: 'ok' }),
    '/persons/1/stats': { ...overrides['/persons/1/stats'], agreements: [flat] }, '/agreements/5': json({ status: 'deleted' }), '/auth/capabilities': { mail: true }, '/invoices': [invoice],
    '/invoices/remind': json({ sent: 1, results: [{ invoice_id: invoice.id, sent: true }] }), '/auth/2fa/disable': json({ status: 'ok' }) }, own);
  const sent = () => server.sent.filter(([, , path]) => !path.endsWith('/delete-check')); // ändert nichts
  await open(page, route);
  const answer = async () => {
    await fill(confirm);
    await confirm.locator(yes).click();
    await page.mouse.move(0, 0); // auf dem Hinweis hielte sie seine Zeit an
  };
  // Während sie offen steht, meldet sich in einem anderen Tab dasselbe Konto neu an, danach ein anderes.
  for (const [next, says] of [[own, 'Nicht ausgeführt, weil die Sitzung vorher endete: ' + name], [berta, SAID + ', bitte die Seite neu laden']]) {
    await ask(page).click();
    await expect(confirm).toBeVisible();
    await server.signIn(next);
    await answer();
    await expect(confirm).toBeHidden();
    await expect(toast).toHaveText(says);
    await expect(ask(page)).toBeVisible(); // auch der Eintrag steht noch da
    await page.clock.runFor(20000);
    expect([sent(), server.refused]).toEqual([[], []]);
  }
  // Noch einmal gefragt, gilt es in dieser Sitzung, und es läuft einmal.
  await server.signIn(own);
  await ask(page).click();
  await answer();
  await page.clock.runFor(5000);
  await expect.poll(sent).toEqual([['anna', ...call]]);
  await done(confirm);
  await expect(confirm).toBeHidden();
  await page.clock.runFor(20000);
  await settled(page);
  expect([sent(), server.refused]).toEqual([[['anna', ...call]], []]);
});

// Wem die Sitzung gehört, kann nur der Server sagen. Bis er es sagt, geht nichts hinaus: weder was
// speichert, noch was nur liest, denn auch das käme unter dem anderen Konto zurück.
const UNSURE = 'Nicht ausgeführt: Der Server hat die Anmeldung gerade nicht bestätigt, bitte erneut versuchen';
const AWAY = json({ error: 'Die Datenbank antwortet gerade nicht, bitte gleich erneut versuchen' }, 503);
for (const [why, answer, says, { cut = false, safari15 = false } = {}] of [
  ['die Datenbank ist weg', AWAY, 'Die Datenbank antwortet gerade nicht'],
  ['es kommt keine Antwort', route => route.abort('failed'), 'Keine Verbindung zum Server', { cut: true }],
  ['die Antwort lässt auf sich warten', () => {}, 'Keine Verbindung zum Server'],
  ['die Antwort lässt auf sich warten, und der Browser kennt keine Frist (Safari 15)', () => {}, 'Keine Verbindung zum Server', { safari15: true }],
]) test('Solange nicht feststeht, wer angemeldet ist, wird nichts geladen und nichts gespeichert: ' + why, async ({ page }) => {
  await shortLimit(page, safari15);
  const server = await serve(page, { '/charges': route => (route.request().method() === 'POST' ? json({ id: 99 }, 201)(route) : json([])(route)) });
  await open(page, 'persons/1');
  await mark(page);
  const dlg = await newCharge(page);
  await server.signIn(berta);
  server.check = answer; server.read.length = 0;
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg.locator('#modal-form-error')).toContainText(UNSURE);
  await expect(dlg.locator('#f_description')).toHaveValue('Innenreinigung');
  await dlg.getByRole('button', { name: 'Abbrechen' }).click();
  await page.locator('.tab[data-route="vehicles"]').click();
  await expect(page.locator('.route-error')).toContainText(says);
  await expect(banner(page)).not.toContainText('berta'); // nichts behauptet, was niemand gesagt hat
  if (!cut) await expect(banner(page)).toBeHidden(); // auch nicht, dass der Server weg ist: Er kann bloß langsam sein
  expect([server.read, server.sent, server.refused]).toEqual([[], [], []]);
  // Sobald er es sagt, steht es da; und mit dem eigenen Konto geht es auf derselben Seite weiter.
  server.check = null;
  await page.locator('.route-error').getByRole('button', { name: 'Erneut versuchen' }).click();
  await expect(page.locator('.route-error')).toContainText(SAID);
  expect([server.read, server.sent, server.refused]).toEqual([[], [], []]);
  await server.signIn(anna);
  await comeBack(page);
  await page.locator('.tab[data-route="persons"]').click();
  await settled(page);
  await expect(page.locator('.route-error')).toHaveCount(0);
  await expect(banner(page)).toBeHidden();
  expect(new Set(server.read.map(([name]) => name))).toEqual(new Set(['anna']));
  expect(await same(page)).toBe(true);
});

test('Die Vorschau einer Löschung wartet nicht länger als vier Sekunden und fragt danach nicht mehr', async ({ page }) => {
  const v = overrides['/vehicles'][0], preview = '/vehicles/' + v.id + '/delete-check';
  await page.clock.install();
  const server = await serve(page, { [preview]: { deletable: false, reasons: [{ code: 'invoices', count: 1 }] } });
  await open(page, 'vehicles');
  let answer;
  await server.signIn(anna);
  server.check = route => new Promise(resolve => { answer = () => resolve(json(anna)(route)); });
  await page.locator('#page').getByRole('button', { name: v.label + ' löschen', exact: true }).click();
  await expect.poll(() => !!answer).toBe(true);
  await page.clock.runFor(4000);
  await expect(page.locator('#confirm-ok')).toHaveText('Löschen'); // ohne Vorschau, der Server entscheidet
  server.check = null;
  await answer();
  await page.locator('#confirm-cancel').click();
  await page.evaluate(() => new Promise(requestAnimationFrame));
  expect(server.sent).toEqual([]);
  // Mit der Antwort steht der Schlüssel fest, und die nächste Vorschau kommt durch.
  await page.locator('#page').getByRole('button', { name: v.label + ' löschen', exact: true }).click();
  await expect(page.locator('#confirm-ok')).toHaveText('Verstanden');
  expect(server.sent).toEqual([['anna', 'POST', preview]]);
});

test('Ein offenes Formular behält seine Eingaben und speichert erst wieder unter dem eigenen Konto', async ({ page }) => {
  const server = await serve(page, { '/charges': route => (route.request().method() === 'POST' ? json({ id: 99 }, 201)(route) : json([])(route)) });
  await open(page, 'persons/1');
  await mark(page);
  const dlg = await newCharge(page);
  await server.signIn(berta);
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg.locator('#modal-form-error')).toContainText(SAID + ', bitte die Seite neu laden');
  await expect(dlg.locator('#f_description')).toHaveValue('Innenreinigung');
  expect([server.sent, server.refused]).toEqual([[], []]);
  // Das eigene Konto ist zurück, mit einer neuen Sitzung: Es geht einfach weiter.
  await server.signIn(anna);
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg).toBeHidden();
  expect(server.sent).toEqual([['anna', 'POST', '/charges']]);
  expect(server.refused).toEqual([]);
  await expect(banner(page)).toBeHidden();
  expect(await same(page)).toBe(true);
});

test('Dasselbe Konto mit neuer Sitzung arbeitet weiter, ohne etwas davon zu merken', async ({ page }) => {
  const server = await serve(page, { '/charges': route => (route.request().method() === 'POST' ? json({ id: 99 }, 201)(route) : json([])(route)) });
  await open(page, 'persons/1');
  const dlg = await newCharge(page);
  await server.signIn(anna); // in einem anderen Tab abgemeldet und wieder angemeldet, oder das Passwort geändert
  const asked = server.asked;
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg).toBeHidden();
  await settled(page);
  expect(server.sent).toEqual([['anna', 'POST', '/charges']]);
  expect(server.refused).toEqual([]);
  expect(server.asked - asked, 'einmal gefragt, nicht bei jeder Anfrage').toBe(1);
  await expect(banner(page)).toBeHidden();
});

test('Eine Ansicht wird unter dem anderen Konto nicht geladen; der Knopf lädt die Seite neu', async ({ page }) => {
  const server = await serve(page);
  await open(page, 'persons');
  await mark(page);
  await server.signIn(berta);
  await page.locator('.tab[data-route="vehicles"]').click();
  await expect(page.locator('.route-error')).toContainText(SAID + ', bitte die Seite neu laden');
  await page.locator('.route-error').getByRole('button', { name: 'Erneut versuchen' }).click();
  await expect(page.locator('.route-error')).toHaveCount(0);
  await settled(page);
  expect(await same(page)).toBe(false);
  expect(new URL(page.url()).hash).toBe('#/vehicles');
  await expect(banner(page)).toBeHidden();
});

// Angemeldet ist hier noch das eigene Konto, wenn die Anfrage hinausgeht, aber schon das andere, wenn sie
// ankommt. Was der Server dann zu lesen gibt, ist für das andere Konto.
test('Was für das andere Konto ist, zeigt die Seite nicht, auch wenn es sich eben erst angemeldet hat', async ({ page }) => {
  const [v, ...rest] = overrides['/vehicles'], secret = 'Nur für berta';
  const server = await serve(page, { '/vehicles': route => json(server.user === berta ? [{ ...v, label: secret }] : [v, ...rest])(route) });
  await open(page, 'persons');
  server.read.length = 0;
  server.arrives = async call => { if (call === 'GET /vehicles') await server.signIn(berta); };
  await page.locator('.tab[data-route="vehicles"]').click();
  await expect(page.locator('.route-error')).toContainText(SAID + ', bitte die Seite neu laden');
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
  expect(server.read, 'der Server hat es herausgegeben').toContainEqual(['berta', '/vehicles']);
  await expect(page.locator('body')).not.toContainText(secret);
  server.arrives = null;
  await page.locator('.route-error').getByRole('button', { name: 'Erneut versuchen' }).click(); // lädt die Seite neu
  await expect(page.locator('#page')).toContainText(secret);
  expect(server.refused).toEqual([]);
});

test('Was der Server ablehnt, weil sich eben ein anderes Konto angemeldet hat, sagt, wer angemeldet ist', async ({ page }) => {
  const server = await serve(page);
  await open(page, 'persons/1');
  const dlg = await newCharge(page);
  server.arrives = async call => { if (call === 'POST /charges') await server.signIn(berta); };
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await expect(dlg.locator('#modal-form-error')).toContainText(SAID + ', bitte die Seite neu laden');
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
  await expect(dlg.locator('#f_description')).toHaveValue('Innenreinigung');
  expect([server.sent, server.refused]).toEqual([[], [['berta', 'POST', '/charges']]]);
});

// Ein Foto geht auf einem eigenen Weg hinaus, weil es seinen Fortschritt zeigt. Die Antwort ist eine wie jede andere.
for (const [who, user, says] of [
  ['ein anderes Konto', berta, SAID + ', bitte die Seite neu laden'],
  ['dasselbe Konto neu', anna, 'Nicht ausgeführt: Die Anmeldung in diesem Browser hat sich gerade geändert, bitte erneut versuchen'],
]) test('Auch ein Foto, das der Server ablehnt, weil sich eben ' + who + ' angemeldet hat, sagt das und geht danach mit dem eigenen Konto', async ({ page }) => {
  const server = await serve(page, { '/vehicles/1/photos': route => (route.request().method() === 'POST' ? json({ id: 900 }, 201)(route) : json([])(route)) });
  await open(page, 'vehicles/1');
  const pick = page.locator('#page input[type=file][accept="image/jpeg,image/png"]').first(), toast = page.locator('#toast');
  const send = () => pick.setInputFiles({ name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('synthetic') });
  server.arrives = async call => { if (call === 'POST /vehicles/1/photos') await server.signIn(user); };
  await send();
  await expect(toast).toHaveText(says);
  await expect(page.locator('#app-view')).toBeVisible();
  expect([server.sent, server.refused]).toEqual([[], [[user.username, 'POST', '/vehicles/1/photos']]]);
  server.arrives = null;
  if (user !== anna) await server.signIn(anna);
  await send();
  await expect(toast).toHaveText('Foto hochgeladen');
  expect(server.sent).toEqual([['anna', 'POST', '/vehicles/1/photos']]);
});

// Eine Anfrage ist noch unterwegs, während sich das Konto in einem anderen Tab ein neues Passwort gibt: Der
// Server kennt die alte Sitzung nicht mehr und sagt es. Die neue hat damit nichts zu tun.
test('Die Ablehnung einer Sitzung, die der Browser nicht mehr hat, beendet nicht die neue', async ({ page }) => {
  let late = true;
  const server = await serve(page, { '/vehicles': async route => { if (!late) return json(overrides['/vehicles'])(route); late = false; await server.signIn(anna); return nobody(route); } });
  late = false;
  await open(page, 'persons');
  await mark(page);
  late = true;
  await page.locator('.tab[data-route="vehicles"]').click();
  await expect(page.locator('.route-error')).toContainText('Die Anmeldung in diesem Browser hat sich gerade geändert, bitte erneut versuchen');
  await page.locator('.route-error').getByRole('button', { name: 'Erneut versuchen' }).click();
  await expect(page.locator('#page')).toContainText(overrides['/vehicles'][0].label);
  await settled(page);
  expect(await same(page)).toBe(true);
  await expect(banner(page)).toBeHidden();
  expect([server.sent, server.refused, server.user]).toEqual([[], [], anna]);
});

test('Zurück im Tab steht gleich da, wer angemeldet ist, oder die Anmeldung', async ({ page }) => {
  const server = await serve(page);
  await open(page, 'persons');
  const asked = server.asked;
  await comeBack(page);
  await server.signIn(anna);
  await comeBack(page);
  await expect.poll(() => server.asked).toBeGreaterThan(asked);
  await expect(banner(page)).toBeHidden();
  await server.signIn(berta);
  await comeBack(page);
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
  await expect(page.locator('.route-error')).toHaveCount(0); // was dasteht, bleibt stehen
  await server.signIn(null);
  await comeBack(page);
  await expect(page.locator('#login-view')).toBeVisible();
  await expect(banner(page)).toBeHidden();
});

test('Fehlt die Verbindung, sagt der Streifen das; danach wieder, wer angemeldet ist', async ({ page, context }) => {
  const server = await serve(page);
  await open(page, 'persons');
  await server.signIn(berta);
  await comeBack(page);
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
  await context.setOffline(true);
  await expect(banner(page)).toHaveText(/^Keine Internetverbindung/);
  await expect(banner(page).getByRole('button')).toHaveCount(0);
  await context.setOffline(false);
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
});

// Ein Protokoll mit zwei Fotos und einem zurückgegebenen Schlüssel: vier Anfragen nacheinander.
async function protocol(page) {
  const v = overrides['/vehicles'][0], ho = '/vehicles/' + v.id + '/handovers';
  let release, started;
  const held = new Promise(resolve => { release = resolve; }), first = new Promise(resolve => { started = resolve; });
  const server = await serve(page, { [ho]: route => (route.request().method() === 'POST' ? json({ id: 77 }, 201)(route) : json([])(route)),
    ['/persons/' + v.person_id + '/access-media']: [{ id: 5, medium_id: 6, kind: 'key', label: 'Tor 2', issued_on: '2026-10-01' }],
    '/access-media/6/return': { status: 'ok' },
    '/handovers/77/photos': async route => { started(); await held; return json({ id: 900 }, 201)(route); } });
  await open(page, 'vehicles');
  await page.getByRole('button', { name: 'Übergabeprotokoll für ' + v.label, exact: true }).click();
  const dlg = page.locator('#modal');
  await expect(page.locator('#modal-title')).toHaveText('Übergabeprotokoll');
  const photo = { mimeType: 'image/png', buffer: Buffer.from('synthetic') };
  await dlg.locator('.ho-slot[data-view="schaden"] input[type=file]').setInputFiles([{ name: 'a.png', ...photo }, { name: 'b.png', ...photo }]);
  await dlg.locator('.ho-key input').check();
  await dlg.getByRole('button', { name: 'Speichern' }).click();
  await first;
  return { server, release, steps: [['anna', 'POST', ho], ['anna', 'POST', '/handovers/77/photos']] };
}

test('Was aus mehreren Schritten besteht, hört auf, sobald ein anderes Konto angemeldet ist', async ({ page }) => {
  const { server, release, steps } = await protocol(page);
  expect(server.sent).toEqual(steps);
  await server.signIn(berta);
  release();
  await expect(page.locator('#toast')).toContainText('1 Foto nicht hochgeladen');
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
  expect(server.sent).toEqual(steps); // weder das zweite Foto noch der Schlüssel
  expect(server.refused).toEqual([]);
});

test('Was aus mehreren Schritten besteht, geht weiter, wenn sich dasselbe Konto inzwischen neu angemeldet hat', async ({ page }) => {
  const { server, release, steps } = await protocol(page);
  await server.signIn(anna); // etwa ein neues Passwort in einem anderen Tab
  release();
  await expect.poll(() => server.sent).toEqual([...steps, ['anna', 'POST', '/handovers/77/photos'], ['anna', 'POST', '/access-media/6/return']]);
  expect(server.refused).toEqual([]);
});

// Niemand ist mehr angemeldet, bis der nächste Schritt käme, oder auf dieser Seite schon ein anderes Konto.
test('Endet die Sitzung mitten darin, unterbleibt der Rest, und die nächste Anmeldung holt ihn nicht nach', async ({ page }) => {
  for (const next of ['anna', 'berta']) {
    const { server, release, steps } = await protocol(page);
    await mark(page);
    await server.signIn(null);
    await comeBack(page);
    await expect(page.locator('#login-view')).toBeVisible();
    if (next === 'berta') await signInHere(page, next); // das andere Konto bekommt eine frische Seite
    release();
    if (next === 'anna') { await expect(page.locator('#toast')).toContainText('1 Foto nicht hochgeladen'); await signInHere(page, next); }
    await settled(page);
    expect(await same(page)).toBe(next === 'anna');
    await page.evaluate(() => new Promise(r => setTimeout(r, 300)));
    expect(server.sent, next).toEqual(steps);
    expect(server.refused).toEqual([]);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.goto('about:blank');
  }
});

// Ob ein „Senden“ noch gilt, sagt der Server. Steht bis dahin schon ein anderer Dialog da, schließt nicht dieser.
test('Gilt ein „Senden“ nicht mehr, schließt das keinen anderen Dialog, der inzwischen offen ist', async ({ page }) => {
  let answer = null;
  const server = await serve(page, { '/auth/capabilities': { mail: true }, '/invoices': [invoice] });
  await open(page, 'invoices');
  await page.getByRole('button', { name: 'Überfällige erinnern' }).click();
  server.check = route => new Promise(resolve => { answer = () => { server.check = null; resolve(json(anna)(route)); }; });
  await server.signIn(anna);
  await page.locator('#modal').getByRole('button', { name: 'Senden' }).click();
  await expect.poll(() => !!answer).toBe(true);
  await page.locator('#modal').evaluate(dlg => dlg.close()); // wie die Zurück-Geste am Telefon
  await expect(page.locator('#modal')).toBeHidden();
  await page.keyboard.press('?');
  await expect(page.locator('#modal-title')).toHaveText('Tastaturkürzel');
  answer();
  await expect(page.locator('#toast')).toHaveText('Nicht ausgeführt, weil die Sitzung vorher endete: Überfällige erinnern');
  await expect(page.locator('#modal')).toBeVisible();
  await expect(page.locator('#modal-title')).toHaveText('Tastaturkürzel');
  expect([server.sent, server.refused]).toEqual([[], []]);
});

// Mit der Sitzung schließt auch ein Formular, das gerade speichert. Kommt die Antwort erst, wenn nach der
// neuen Anmeldung schon das nächste offen ist, betrifft sie dieses nicht.
for (const [what, late] of [['gespeichert', json({ id: 901 }, 201)], ['abgelehnt', json({ error: 'synthetic' }, 500)]])
test('Eine Antwort für ein Formular der vorigen Sitzung lässt das nächste, wie es ist: ' + what, async ({ page }) => {
  const held = [], server = await serve(page, { '/charges': route => (route.request().method() === 'POST' ? new Promise(done => held.push(answer => done(answer(route)))) : json([])(route)) });
  await open(page, 'persons/1');
  const save = page.locator('#modal-submit');
  await newCharge(page);
  await save.click();
  await expect.poll(() => held.length).toBe(1);
  await server.signIn(null);
  await comeBack(page);
  await expect(page.locator('#login-view')).toBeVisible();
  await signInHere(page, 'anna');
  await settled(page);
  const dlg = await newCharge(page);
  await save.click();
  await expect.poll(() => held.length).toBe(2);
  await Promise.all([page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/charges')), held[0](late)]);
  await page.waitForTimeout(100); // was die Seite daraufhin täte, hat sie dann getan
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('#f_description')).toHaveValue('Innenreinigung');
  await expect(save).toBeDisabled(); // es speichert noch
  await held[1](json({ id: 902 }, 201));
  await expect(dlg).toBeHidden();
});

// Die Sammel-Erinnerung sagt auch dann, wie weit sie kam. Über der Anmeldung nennt sie keine Rechnungen.
for (const [what, inBackground] of [['ein Tab im Hintergrund', true], ['erst die nächste Anfrage bemerkt es', false]])
test('Endet die Sitzung, während Erinnerungen hinausgehen, sagt ein Hinweis nur noch, wie viele es waren: ' + what, async ({ page }) => {
  let release, started;
  const held = new Promise(resolve => { release = resolve; }), first = new Promise(resolve => { started = resolve; });
  const server = await serve(page, { '/auth/capabilities': { mail: true }, '/invoices': Array.from({ length: 12 }, (_, i) => ({ ...invoice, id: 100 + i, number: '2026-' + (100 + i) })),
    '/invoices/remind': async route => { const { ids } = route.request().postDataJSON(); started(); await held; return json({ sent: ids.length, results: ids.map(id => ({ invoice_id: id, sent: true })) })(route); } });
  await open(page, 'invoices');
  await page.getByRole('button', { name: 'Überfällige erinnern' }).click();
  await page.locator('#modal').getByRole('button', { name: 'Senden' }).click();
  await first;
  await server.signIn(null);
  if (inBackground) {
    // Dort zeichnet der Browser nichts, und das close-Ereignis eines Dialogs kommt erst mit dem nächsten Bild.
    await page.evaluate(() => document.addEventListener('close', e => e.stopImmediatePropagation(), true));
    await comeBack(page);
    await expect(page.locator('#login-view')).toBeVisible();
  }
  release();
  await expect(page.locator('#login-view')).toBeVisible();
  await expect(page.locator('#modal')).toBeHidden();
  await expect(page.locator('#toast')).toHaveText('Überfällige erinnern: 10 von 12 versendet.', { timeout: 15000 });
  expect(server.sent).toEqual([['anna', 'POST', '/invoices/remind']]);
});

test('Was eine Ansicht beim Abmelden noch laden wollte, holt sie nicht unter dem nächsten Konto', async ({ page }) => {
  let release, started;
  const held = new Promise(resolve => { release = resolve; }), first = new Promise(resolve => { started = resolve; });
  const server = await serve(page, { '/vehicles/1': async route => { started(); await held; return json(overrides['/vehicles'][0])(route); } });
  await open(page, 'persons');
  await page.evaluate(() => { location.hash = '#/vehicles/1'; });
  await first;
  await signOut(page);
  await expect(page.locator('#login-form')).toBeVisible();
  await server.signIn(berta);
  server.read.length = 0;
  release();
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)));
  expect(server.read).toEqual([]);
  await expect(page.locator('#login-form')).toBeVisible();
});

test('Abmelden beendet nur die eigene Sitzung, nicht die des anderen Kontos', async ({ page }) => {
  const server = await serve(page);
  await open(page, 'persons');
  await mark(page);
  await server.signIn(berta);
  await signOut(page);
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#logout-pending')).toHaveCount(0); // es gibt nichts zu wiederholen
  await expect(lines(page)).toHaveText([SAID + '. Neu laden', notConfirmed('anna')]);
  expect([server.sent, server.refused]).toEqual([[], []]);
  expect(server.user).toBe(berta);
  // Hier wieder angemeldet, gehört auch die Anmeldung wieder dem ersten Konto.
  await signInHere(page, 'anna');
  await settled(page);
  await expect(lines(page)).toHaveText([notConfirmed('anna')]);
  await banner(page).getByRole('button', { name: 'Verstanden' }).click();
  await expect(banner(page)).toBeHidden();
  expect(await same(page)).toBe(true);
  // Jetzt ist es die eigene Sitzung, und Abmelden beendet sie. Bestätigt, gibt es dazu nichts zu sagen.
  await signOut(page);
  await expect(page.locator('#login-form')).toBeVisible();
  expect(server.sent).toEqual([['anna', 'POST', '/auth/logout']]);
  await expect(banner(page)).toBeHidden();
});

// Abgemeldet fragt die Seite nicht mehr nach. Meldet sich auch das andere Konto ab, behauptet sie trotzdem
// nicht länger, dass es hier angemeldet ist.
test('Auf der Anmeldeseite steht ein anderes Konto nur, solange der Browser dessen Sitzung hat', async ({ page }) => {
  const server = await serve(page);
  await open(page, 'persons');
  await server.signIn(berta);
  await signOut(page);
  await expect(lines(page)).toHaveText([SAID + '. Neu laden', notConfirmed('anna')]);
  const asked = server.asked;
  await comeBack(page);
  await expect(lines(page)).toHaveText([SAID + '. Neu laden', notConfirmed('anna')]);
  await server.signIn(null);
  await comeBack(page);
  await expect(lines(page)).toHaveText([notConfirmed('anna')]);
  expect(server.asked).toBe(asked);
});

// Zwischen dem Blick auf den Schlüssel und der Anfrage verschwindet das Cookie. Der Server hat dann nichts
// zu beenden. Er antwortet trotzdem ohne Fehler, und die Sitzung, die enden sollte, besteht vielleicht noch.
test('Kommt eine Abmeldung ohne die Sitzung beim Server an, steht das da, bis es jemand gelesen hat', async ({ page }) => {
  const server = await serve(page), read = banner(page).getByRole('button', { name: 'Verstanden' });
  await open(page, 'persons');
  server.arrives = async call => { if (call === 'POST /auth/logout') { server.arrives = null; await server.signIn(null); } };
  await signOut(page);
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#logout-pending')).toHaveCount(0); // ohne das Cookie kann ein zweiter Versuch sie auch nicht beenden
  await expect(lines(page)).toHaveText([notConfirmed('anna')]);
  // Es übersteht das Neuladen und die nächste Anmeldung.
  await page.reload();
  await expect(lines(page)).toHaveText([notConfirmed('anna')]);
  await signInHere(page, 'berta');
  await settled(page);
  await expect(lines(page)).toHaveText([notConfirmed('anna')]);
  // Ändert sich am Streifen nichts, behält sein Knopf den Fokus.
  await read.focus();
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect(read).toBeFocused();
  await read.press('Enter');
  await expect(banner(page)).toBeHidden();
  await page.reload();
  await settled(page);
  await expect(banner(page)).toBeHidden();
  expect(server.refused).toEqual([]);
});

test('Abmelden ohne klare Antwort bleibt offen, auch nach dem Neuladen, und gilt dann nur dem eigenen Konto', async ({ page }) => {
  const server = await serve(page), again = page.locator('#logout-pending').getByRole('button');
  const stored = () => page.evaluate(() => ['parkrr.logoutPending', 'parkrr.logoutAccount', 'parkrr.logoutGivenUp'].map(key => sessionStorage.getItem(key)));
  await open(page, 'persons');
  await server.signIn(berta);
  server.check = AWAY; server.read.length = 0;
  await signOut(page);
  await expect(page.locator('#logout-pending')).toBeVisible();
  // Die 1 allein, wie sie auch eine ältere Version versteht; wessen Abmeldung es ist, steht daneben,
  // und welcher Sitzung sie gilt, nur am Anfang des Schlüssels.
  expect(await stored()).toEqual(['1', JSON.stringify({ id: 1, name: 'anna', of: 'berta-2-' }), null]);
  // Ein 401 ohne Begründung sagt nicht, dass es keine Sitzung gibt: so antwortet eine ältere Version auch, wenn sie nicht nachsehen konnte.
  for (const answer of [AWAY, json({ error: 'not authenticated' }, 401)]) {
    server.check = answer;
    await page.reload();
    await expect(page.locator('#logout-pending')).toBeVisible();
    await again.click();
    await expect(again).toBeEnabled();
  }
  expect([server.read, server.sent, server.refused]).toEqual([[], [], []]);
  server.check = null;
  await again.click();
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#logout-pending')).toHaveCount(0);
  await expect(lines(page)).toHaveText([SAID + '. Neu laden', notConfirmed('anna')]);
  expect(await stored()).toEqual([null, null, '["anna"]']);
  expect([server.read, server.sent, server.refused, server.user]).toEqual([[], [], [], berta]);
});

// Der Betrieb verlangt einen zweiten Faktor, das Konto hat einen Passkey, angemeldet wurde mit dem
// Passwort: Diese Sitzung kann nur noch abgemeldet werden.
test('Eine Anmeldung ohne den verlangten zweiten Faktor führt zurück zur Anmeldung', async ({ page }) => {
  const server = await serve(page);
  const half = json({ error: '2fa_authentication_required' }, 403);
  await server.signIn(null);
  await page.route('**/api/**', route => (server.user && !/\/auth\//.test(route.request().url()) ? half(route) : route.fallback()));
  await page.goto(origin + '/');
  await expect(page.locator('#login-form')).toBeVisible();
  server.check = route => { if (!server.user) return nobody(route); labelled(route, server.user); return half(route); };
  await signInHere(page, 'anna');
  await expect(page.locator('#toast')).toHaveText('Bitte erneut mit Passkey oder Zwei-Faktor-Code anmelden.');
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('#logout-pending')).toHaveCount(0);
  await expect(banner(page)).toBeHidden(); // Der Server sagt, dass es die Sitzung dieses Kontos war. Beendet ist sie.
  expect([server.sent, server.refused, server.user]).toEqual([[['anna', 'POST', '/auth/logout']], [], null]);
});

// Die Abmeldung kam nicht durch, und die Seite wird neu geladen: Sie versucht es noch einmal, solange
// der Browser die Sitzung noch hat, die enden sollte. Hat sich seither jemand neu angemeldet, findet die
// nächste Seite nichts mehr vor: Eine ältere Version (nach einem Rollback) beendete sonst die neue Sitzung.
// Stürzt der Tab ab, steht der Vermerk noch da, gilt aber ebenso nur der Sitzung, für die er war.
// said: Mit der Sitzung, die der Browser dann hat, ist nicht zu klären, ob die gemeinte beendet ist, und das steht da.
const PENDING = 'parkrr.logoutPending', WHOSE = 'parkrr.logoutAccount', GIVEN_UP = 'parkrr.logoutGivenUp';
for (const [next, { change = () => {}, crashed = false, found = '1', stays = null, said = !!stays }] of Object.entries({
  'die Sitzung ist noch da': {},
  'niemand ist mehr angemeldet': { change: ({ server }) => server.signIn(null), said: true },
  // Das Cookie mit dem Schlüssel ist noch da. Der Server antwortet wie bei einer beendeten Sitzung, sie kann aber noch gelten.
  'nur das Cookie der Sitzung ist weg': { change: ({ server }) => { server.user = null; }, said: true },
  'ein anderes Konto hat sich angemeldet': { change: ({ server }) => server.signIn(berta), found: null, stays: berta },
  'dasselbe Konto hat sich neu angemeldet': { change: ({ server }) => server.signIn(anna), found: null, stays: anna },
  'ein anderes Konto hat sich angemeldet, und der Tab ist abgestürzt': { change: ({ server }) => server.signIn(berta), crashed: true, stays: berta },
  'dasselbe Konto hat sich neu angemeldet, und der Tab ist abgestürzt': { change: ({ server }) => server.signIn(anna), crashed: true, stays: anna },
})) test('Eine ausstehende Abmeldung gilt nach dem Neuladen nur ihrer Sitzung: ' + next, async ({ page }) => {
  let lost = true;
  const server = await serve(page, { '/auth/logout': async route => {
    if (lost) return route.abort('failed');
    const ended = !!server.user; // ohne ihr Cookie gibt es nichts zu beenden
    await server.signIn(null);
    return json(ended ? { status: 'ok', ended } : { status: 'no_session' })(route);
  } });
  await open(page, 'persons');
  await signOut(page);
  await expect(page.locator('#logout-pending')).toBeVisible();
  lost = false; server.sent.length = 0;
  await change({ server, page });
  // Nach einem Absturz steht wieder da, was dastand, und erst danach wird nachgesehen.
  await page.addInitScript(([key, left]) => {
    if (!sessionStorage.getItem('restored')) for (const [name, value] of [['restored', '1'], ...left]) sessionStorage.setItem(name, value);
    window.found = sessionStorage.getItem(key);
  }, [PENDING, crashed ? await page.evaluate(keys => keys.map(key => [key, sessionStorage.getItem(key)]), [PENDING, WHOSE]) : []]);
  await page.reload();
  await expect(page.locator(stays ? '#app-view' : '#login-form')).toBeVisible();
  if (stays) await settled(page);
  expect(await page.evaluate(() => window.found), 'was die nächste Seite vorfindet').toBe(found);
  await expect(page.locator('#logout-pending')).toHaveCount(0);
  await expect(page.locator('#login-view')).toBeVisible({ visible: !stays });
  expect(server.refused).toEqual([]);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('parkrr.logout')))).toEqual(said ? [GIVEN_UP] : []);
  expect(server.user).toBe(stays);
  if (stays) expect(server.sent).toEqual([]);
  if (said) await expect(lines(page)).toHaveText([notConfirmed('anna')]); else await expect(banner(page)).toBeHidden();
});

// So hinterlässt es eine ältere Version. Inzwischen kann hier ein anderes Konto angemeldet sein.
test('Ist nicht vermerkt, wessen Abmeldung aussteht, beendet erst ein Klick die Sitzung, die da ist', async ({ page }) => {
  const server = await serve(page, {}, berta), pending = page.locator('#logout-pending');
  await page.addInitScript(key => { if (!sessionStorage.getItem('left')) { sessionStorage.setItem('left', '1'); sessionStorage.setItem(key, '1'); } }, PENDING);
  await page.goto(origin + '/#/persons');
  for (const load of [async () => {}, () => page.reload()]) {
    await load();
    await expect(pending).toContainText('Ein neuer Versuch meldet ab, wer jetzt in diesem Browser angemeldet ist.');
    await expect(pending.getByRole('button')).toBeFocused();
    await expect(page.locator('html')).not.toHaveClass(/preboot/);
  }
  expect([server.read, server.sent, server.refused, server.asked, server.user]).toEqual([[], [], [], 0, berta]);
  await pending.getByRole('button', { name: 'Abmeldung erneut versuchen' }).click();
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(pending).toHaveCount(0);
  expect([server.sent, server.refused, server.user]).toEqual([[['berta', 'POST', '/auth/logout']], [], null]);
  await expect(banner(page)).toBeHidden();
  await page.reload();
  await expect(page.locator('#login-form')).toBeVisible();
});

// Was er kann, fragt eine geladene Seite zuerst. Auch wenn darauf nichts Brauchbares kommt, geht es weiter. Und wessen
// Sitzung die Abmeldung beendet, wusste die Seite schon vor dem Neuladen: Darauf braucht es keine Antwort.
for (const [what, { answer = json({}), check = null }] of Object.entries({
  'was er kann: es antwortet eine Wartungsseite': { answer: route => route.fulfill({ contentType: 'text/html', body: '<h1>Wartung</h1>' }) },
  'was er kann: ein Gateway verlangt eine Anmeldung': { answer: json({ error: 'unauthorized' }, 401) },
  'wessen Sitzung es ist: die Datenbank ist weg': { check: AWAY },
  'wessen Sitzung es ist: die Antwort bleibt aus': { check: () => {} },
})) test('Eine ausstehende Abmeldung wird nach dem Neuladen nachgeholt, auch wenn der Server nicht sagt, ' + what, async ({ page }) => {
  let lost = true, can = json({});
  const server = await serve(page, { '/auth/capabilities': route => can(route),
    '/auth/logout': async route => { if (lost) return route.abort('failed'); await server.signIn(null); return json({ status: 'ok', ended: true })(route); } });
  await open(page, 'persons');
  await signOut(page);
  await expect(page.locator('#logout-pending')).toBeVisible();
  lost = false; can = answer; server.check = check; server.sent.length = 0;
  await page.reload();
  await expect(page.locator('#login-form')).toBeVisible();
  await expect(page.locator('html')).not.toHaveClass(/preboot/);
  expect([server.sent, server.refused, server.user]).toEqual([[['anna', 'POST', '/auth/logout']], [], null]);
  await expect(banner(page)).toBeHidden();
  server.check = null;
  await signInHere(page, 'anna');
  await settled(page);
});

// Die Abmeldung geht gleich hinaus. Womit man sich danach anmelden kann, steht erst mit dieser Antwort fest: Sonst stünde
// das Passwort da, wo der Server nur den Passkey nimmt, und der geöffneten Seite fehlten die Mails.
for (const only of [false, true]) test('Eine ausstehende Abmeldung wartet nicht darauf, was der Server kann, die Anmeldung danach schon: ' + (only ? 'nur mit dem Passkey' : 'auch mit dem Passkey'), async ({ page }) => {
  let lost = true, can = json({}), say;
  const said = new Promise(resolve => { say = resolve; });
  await page.addInitScript(() => { window.PublicKeyCredential = class {}; });
  const server = await serve(page, { '/invoices': [invoice], '/auth/capabilities': route => can(route),
    '/auth/logout': async route => { if (lost) return route.abort('failed'); await server.signIn(null); return json({ status: 'ok', ended: true })(route); } });
  await open(page, 'invoices');
  await signOut(page);
  const again = page.locator('#logout-pending').getByRole('button'), form = page.locator('#login-form');
  await expect(again).toBeVisible();
  can = async route => { await said; return json({ mail: true, passkeys: true, passkey_only: only })(route); };
  await page.reload();
  await mark(page);
  await expect(again).toBeFocused(); // Noch einmal gescheitert: Das steht gleich da.
  await expect(form).toBeHidden();
  lost = false;
  await again.click();
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), PENDING)).toBe(null); // beendet
  expect(server.user).toBe(null);
  await expect(page.locator('#logout-running')).toBeVisible();
  await expect(form).toBeHidden();
  say();
  const name = page.locator('#login-username'), passkey = page.locator('#passkey-login');
  await expect(passkey).toBeVisible();
  await expect(page.locator('#logout-running')).toHaveCount(0);
  await expect(page.locator('#login-or')).toBeVisible({ visible: !only });
  if (only) { // Mit dem Passwort ließe der Server niemanden hinein.
    for (const field of [name, page.locator('#login-password'), page.locator('#login-form button[type="submit"]')]) await expect(field).toBeHidden();
    await expect(passkey).toBeFocused();
    return;
  }
  await expect(name).toBeFocused();
  await signInHere(page, 'anna');
  await settled(page);
  await expect(page.getByRole('button', { name: 'Überfällige erinnern' })).toBeVisible();
  expect(await same(page)).toBe(true);
});

// Nach einem Absturz steht der Vermerk auch da, wenn er nicht mehr gilt. Dann ist es ein Start wie jeder andere.
test('Galt die vermerkte Abmeldung einer früheren Sitzung, wartet die Seite darauf, was der Server kann', async ({ page }) => {
  let say;
  const said = new Promise(resolve => { say = resolve; });
  await page.addInitScript(([marks]) => { if (!sessionStorage.getItem('left')) for (const [key, value] of [['left', '1'], ...marks]) sessionStorage.setItem(key, value); },
    [[[PENDING, '1'], [WHOSE, JSON.stringify({ id: 1, name: 'anna', of: 'earlier-', own: true })]]]);
  const server = await serve(page, { '/invoices': [invoice], '/auth/capabilities': async route => { await said; return json({ mail: true })(route); } });
  await page.goto(origin + '/#/invoices');
  await page.waitForTimeout(500); // Zeit, sich zu früh zu öffnen
  await expect(page.locator('#app-view')).toBeHidden();
  expect(server.read).toEqual([]);
  say();
  await settled(page);
  await expect(page.getByRole('button', { name: 'Überfällige erinnern' })).toBeVisible();
  expect([server.user, server.refused]).toEqual([anna, []]);
});

test('Steht keine Abmeldung aus, wartet die Seite länger auf die Antwort, was der Server kann, und nützt sie', async ({ page }) => {
  await shortLimit(page);
  await serve(page, { '/auth/capabilities': async route => { await new Promise(go => setTimeout(go, 1500)); return json({ mail: true })(route); }, '/invoices': [invoice] });
  await open(page, 'invoices');
  await expect(page.getByRole('button', { name: 'Überfällige erinnern' })).toBeVisible();
});

// Bis zur ersten Antwort hat die Seite nichts zu zeigen. Bleibt der Server still, sagt sie es, statt leer zu bleiben, und
// wartet weiter. Kommt die Antwort doch noch, geht es weiter wie sonst.
const silence = page => page.locator('#start-waiting');
const stillness = (path, until, answer) => ({ [path]: async route => { await until; return answer(route); } });
for (const [what, { hangs, late, me = anna }] of Object.entries({
  'was er kann': { hangs: '/auth/capabilities', late: json({ mail: true }) },
  'wessen Sitzung es ist': { hangs: '/auth/me', late: json(anna) },
  'wessen Sitzung es ist, und es ist niemand angemeldet': { hangs: '/auth/me', late: nobody, me: null },
})) test('Schweigt der Server beim Start, steht es da, und mit der späten Antwort geht es weiter: ' + what, async ({ page }) => {
  let say;
  const said = new Promise(resolve => { say = resolve; });
  // Die Uhr der Seite steht, bis der Test sie stellt: Ein langsamer Rechner verbraucht sonst schon beim Laden davon.
  const start = Date.now();
  await page.clock.install({ time: start });
  await page.clock.pauseAt(start + 1);
  const server = await serve(page, { '/invoices': [invoice], '/auth/capabilities': json({ mail: true }), ...(hangs === '/auth/me' ? {} : stillness(hangs, said, late)) }, me);
  if (hangs === '/auth/me') server.check = async route => { await said; server.check = null; return late(route); };
  await page.goto(origin + '/#/invoices');
  await page.clock.fastForward(3999);
  await expect(page.locator('#login-view')).toBeHidden(); // Eine langsame Verbindung ist noch keine Meldung wert.
  await page.clock.fastForward(1);
  await page.clock.resume();
  await expect(silence(page)).toHaveText('Der Server antwortet noch nicht. Sobald er antwortet, geht es hier von selbst weiter.Neu laden');
  await expect(silence(page).getByRole('button')).toBeFocused();
  await expect(page.locator('#login-form')).toBeHidden(); // Womit man sich anmelden kann, steht nicht fest, und vielleicht ist man es.
  await expect(page.locator('html')).not.toHaveClass(/preboot/);
  const results = await new AxeBuilder({ page }).include('#login-view').withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
  expect(results.violations.filter(v => ['serious', 'critical'].includes(v.impact))).toEqual([]);
  await page.clock.fastForward(120000);
  await expect(silence(page)).toBeVisible();
  say();
  if (me) {
    await settled(page);
    await expect(page.getByRole('button', { name: 'Überfällige erinnern' })).toBeVisible();
    await expect(page.locator('#login-view')).toBeHidden();
  } else {
    await expect(page.locator('#login-username')).toBeFocused();
  }
  await expect(silence(page)).toHaveCount(0);
});

test('Schweigt der Server beim Start, lädt der Knopf die Seite neu', async ({ page }) => {
  const never = new Promise(() => {}), extra = stillness('/auth/capabilities', never, json({}));
  await page.clock.install();
  await serve(page, { '/auth/capabilities': route => extra['/auth/capabilities'](route) });
  await page.goto(origin + '/#/persons');
  await mark(page);
  await page.clock.fastForward(4100);
  await expect(silence(page)).toBeVisible();
  extra['/auth/capabilities'] = json({});
  await silence(page).getByRole('button', { name: 'Neu laden' }).click();
  await settled(page);
  expect(await same(page)).toBe(false);
  await page.clock.fastForward(10000);
  await expect(page.locator('#app-view')).toBeVisible(); // Nach der Antwort kommt der Hinweis nicht mehr.
  await expect(silence(page)).toHaveCount(0);
});

// Abgemeldet ist sie dann schon. Nur womit man sich wieder anmelden kann, steht nicht fest.
test('Schweigt der Server nach einer nachgeholten Abmeldung, bleibt es nicht bei „Wird abgemeldet …“', async ({ page }) => {
  let lost = true, can = json({}), say;
  const said = new Promise(resolve => { say = resolve; });
  await page.clock.install();
  const server = await serve(page, { '/auth/capabilities': route => can(route),
    '/auth/logout': async route => { if (lost) return route.abort('failed'); await server.signIn(null); return json({ status: 'ok', ended: true })(route); } });
  await open(page, 'persons');
  await signOut(page);
  await expect(page.locator('#logout-pending')).toBeVisible();
  lost = false; can = stillness('', said, json({}))[''];
  await page.reload();
  await expect.poll(() => page.evaluate(key => sessionStorage.getItem(key), PENDING)).toBe(null); // beendet
  await expect(page.locator('#logout-running')).toBeVisible();
  await page.clock.fastForward(4100);
  await expect(silence(page)).toBeVisible();
  await expect(page.locator('#logout-running')).toHaveCount(0);
  await expect(page.locator('#login-form')).toBeHidden();
  say();
  await expect(page.locator('#login-username')).toBeFocused();
  await expect(silence(page)).toHaveCount(0);
  expect(server.user).toBe(null);
});

// Auch der Kunde sieht im Portal sonst nur Platzhalter.
for (const [lang, text, again] of [['de', 'Der Server antwortet noch nicht. Sobald er antwortet, geht es hier von selbst weiter.', 'Erneut versuchen'],
  ['en', 'The server is not answering yet. This page goes on by itself as soon as it does.', 'Try again']]) {
  test('Schweigt der Server, sagt es auch das Kundenportal: ' + lang, async ({ page }) => {
    const answers = [], summary = { operator_name: 'Halle Nord', person_name: 'Demo Berger 1', open_total: 0, vehicles: [], invoices: [] };
    await page.clock.install();
    await page.addInitScript(l => localStorage.setItem('parkrr_portal_lang', l), lang);
    await mockUI(page, { overrides: { '/portal/summary': async route => json(await new Promise(resolve => answers.push(resolve)))(route) } });
    await page.goto(origin + '/#/portal/synthetic');
    const portal = page.locator('#portal-view'), notice = portal.locator('.load-notice');
    await expect(portal).toHaveAttribute('aria-busy', 'true');
    await page.clock.fastForward(4100);
    await expect(notice).toHaveText(text + again);
    await expect(portal).toHaveAttribute('aria-busy', 'false');
    await notice.getByRole('button', { name: again }).click();
    await expect.poll(() => answers.length).toBe(2);
    await expect(notice).toHaveCount(0);
    answers[0]({ ...summary, operator_name: 'Zu spät' }); // überholt vom neuen Versuch
    await page.clock.fastForward(4100);
    await expect(notice).toBeVisible();
    answers[1](summary);
    const overview = portal.getByRole('heading', { name: 'Halle Nord' });
    await expect(overview).toBeVisible();
    await portal.locator('.portal-lang').click(); // lädt noch einmal, und diesmal kommt die Antwort gleich
    await expect.poll(() => answers.length).toBe(3);
    answers[2](summary);
    await expect(overview).toBeVisible();
    await page.clock.fastForward(10000);
    await expect(overview).toBeVisible();
    await expect(notice).toHaveCount(0);
  });
}

// Dieselbe Seite, nicht neu geladen: Hier steht noch „Abmeldung erneut versuchen“, während sich das Konto
// in einem anderen Tab neu anmeldet.
test('Noch einmal versucht, beendet eine Abmeldung nicht die Sitzung, die dasselbe Konto seither begonnen hat', async ({ page }) => {
  let lost = true;
  const server = await serve(page, { '/auth/logout': async route => { if (lost) return route.abort('failed'); await server.signIn(null); return json({ status: 'ok', ended: true })(route); } });
  await open(page, 'persons');
  await mark(page);
  await signOut(page);
  await expect(page.locator('#logout-pending')).toBeVisible();
  lost = false; server.sent.length = 0;
  await server.signIn(anna);
  await page.locator('#logout-pending').getByRole('button').click();
  await settled(page); // geöffnet mit dieser Sitzung, wie nach dem Neuladen
  expect(await same(page)).toBe(false);
  expect([server.sent, server.refused, server.user]).toEqual([[], [], anna]);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter(key => key.startsWith('parkrr.logout')))).toEqual([GIVEN_UP]);
  await expect(lines(page)).toHaveText([notConfirmed('anna')]);
  // „Abmelden“ gilt jetzt ihr.
  await signOut(page);
  await expect(page.locator('#login-form')).toBeVisible();
  expect([server.sent, server.user]).toEqual([[['anna', 'POST', '/auth/logout']], null]);
});

test('Eine Datensicherung wird nicht unter dem anderen Konto gezogen', async ({ page }) => {
  const admin = account(1, 'anna', 'admin');
  const server = await serve(page, { '/backup': route => route.fulfill({ status: 200, contentType: 'application/octet-stream', body: 'synthetic' }) }, admin);
  await open(page, 'backup');
  const button = page.getByRole('button', { name: 'Sofort herunterladen' });
  await server.signIn({ ...berta, role: 'admin', is_admin: true });
  await button.click();
  await expect(page.locator('#toast')).toHaveText(SAID + ', bitte die Seite neu laden');
  expect([server.sent, server.refused]).toEqual([[], []]);
  await server.signIn(admin);
  const download = page.waitForEvent('download');
  await button.click();
  await download;
  expect(server.sent).toEqual([['anna', 'POST', '/backup']]);
});

// Ein Link trägt keinen Schlüssel: Der Browser holt ihn unter dem Konto, das er gerade hat. Darum nennt er das der
// Seite, und bei einem anderen geht er gar nicht erst hinaus.
test('Ein Download läuft nur unter dem Konto der Seite, auf der sein Link steht', async ({ page }) => {
  const asked = [];
  page.on('download', download => asked.push(download.url().replace(origin, '')));
  const server = await serve(page);
  await open(page, 'dashboard');
  const link = page.locator('a[href^="/api/export/invoices"]'), OWN = '/api/export/invoices?account=1';
  const downloaded = async () => { const download = page.waitForEvent('download'); await link.click(); await download; };
  await downloaded();
  await server.signIn(berta);
  await link.click();
  await expect(page.locator('#toast')).toHaveText(SAID + ', bitte die Seite neu laden');
  await expect(banner(page)).toHaveText(SAID + '. Neu laden');
  expect(asked).toEqual([OWN]);
  await server.signIn(anna); // dasselbe Konto, neue Sitzung
  await downloaded();
  expect(asked).toEqual([OWN, OWN]);
  await server.signIn(null);
  await link.click();
  await expect(page.locator('#login-view')).toBeVisible();
  expect(asked).toEqual([OWN, OWN]);
});
// „Link speichern unter“ kommt ohne Klick aus: Der Rechtsklick davor trägt das Konto ein, und der Server prüft es.
test('Ein Rechtsklick auf einen Download trägt das Konto der Seite ein', async ({ page }) => {
  await serve(page);
  await open(page, 'dashboard');
  await page.locator('a[href="/api/export/invoices"]').click({ button: 'right' });
  await expect(page.locator('a[href="/api/export/invoices?account=1"]')).toHaveCount(1);
});

// Eine Webseite, die an Stelle des Servers antwortet, ist keine Sicherung, und ein Gateway nennt keinen Grund.
// Nennt der Server einen, steht er da.
const withS3 = { '/backup/status': { ...overrides['/backup/status'], s3: true, s3_bucket: 'demo', s3_files: [] } };
for (const [button, path, failed] of [['Sofort herunterladen', '/backup', 'Backup fehlgeschlagen'], ['Verbindung testen', '/backup/s3/test', 'S3-Verbindung fehlgeschlagen'], ['Jetzt in S3 sichern', '/backup/s3', 'S3-Upload fehlgeschlagen']])
  test('Datensicherung, „' + button + '“: Antwortet statt des Servers eine Webseite, gilt das nicht als gelungen', async ({ page }) => {
    const html = status => route => route.fulfill({ status, contentType: 'text/html', body: '<h1>Willkommen</h1>' }), reason = failed + ': Ziel unbekannt';
    const answers = [html(200), html(502), json({ error: reason }, 502)], saved = [];
    const server = await serve(page, { ...withS3, [path]: route => answers.shift()(route) }, account(1, 'anna', 'admin'));
    page.on('download', file => saved.push(file.suggestedFilename()));
    await open(page, 'backup');
    for (const says of ['Keine Verbindung zum Server – bitte erneut versuchen.', failed, reason]) {
      await page.getByRole('button', { name: button }).click();
      await expect(page.locator('#toast')).toHaveText(says);
      await expect(page.getByRole('button', { name: button })).toBeEnabled();
    }
    expect(server.sent).toEqual([0, 1, 2].map(() => ['anna', 'POST', path]));
    expect(saved).toEqual([]);
  });
for (const [button, path] of [['Verbindung testen', '/backup/s3/test'], ['Jetzt in S3 sichern', '/backup/s3']])
  test('Datensicherung, „' + button + '“: Dass die Sitzung endete, steht nur einmal da', async ({ page }) => {
    await serve(page, { ...withS3, [path]: nobody }, account(1, 'anna', 'admin'));
    await open(page, 'backup');
    const said = await listen(page), toast = page.locator('#toast');
    await page.getByRole('button', { name: button }).click();
    await expect(toast).toHaveText('Sitzung abgelaufen – bitte erneut anmelden.');
    await expect(toast).toBeHidden({ timeout: 15000 });
    await page.waitForTimeout(500); // zwischen zwei Hinweisen liegen 150 ms
    expect(await said()).toEqual(['Sitzung abgelaufen – bitte erneut anmelden.']);
    expect(await toast.isVisible()).toBe(false);
  });

test.describe('auf dem Telefon', () => {
test.use({ viewport: { width: 360, height: 740 }, hasTouch: true, isMobile: true });
for (const scheme of ['light', 'dark']) test('Der Streifen ist lesbar und bedienbar (' + scheme + ')', async ({ page }) => {
  await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
  const server = await serve(page);
  await open(page, 'persons');
  await server.signIn(account(2, 'eine-lange-anmeldung@beispielbetrieb.example'));
  await comeBack(page);
  const button = banner(page).getByRole('button', { name: 'Neu laden' });
  await expect(button).toBeVisible();
  const box = await button.boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const { violations } = await new AxeBuilder({ page }).include('.offline-banner').analyze();
  expect(violations.map(x => x.id)).toEqual([]);
  if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT + '-' + scheme + '.png' });
});

// Dort gibt es unten keine Leiste, über der er stehen könnte. Er steht unter der Seite statt darüber.
for (const [width, height, count] of [[360, 740, 1], [320, 568, 2]]) test('Auf der Anmeldeseite verdeckt der Streifen nichts, höchstens muss man rollen (' + width + ' × ' + height + ', Meldungen: ' + count + ')', async ({ page }) => {
  await page.setViewportSize({ width, height });
  const server = await serve(page), card = page.locator('#login-form');
  await open(page, 'persons');
  if (count === 2) await server.signIn(account(2, 'eine-lange-anmeldung@beispielbetrieb.example'));
  else server.arrives = async call => { if (call === 'POST /auth/logout') await server.signIn(null); };
  await signOut(page);
  await expect(lines(page)).toHaveCount(count);
  await expect(card).toBeVisible();
  const { scrollWidth, scrollHeight } = await page.evaluate(() => { const { scrollWidth, scrollHeight } = document.documentElement; return { scrollWidth, scrollHeight }; });
  expect(scrollWidth).toBeLessThanOrEqual(width);
  if (count === 1) expect(scrollHeight, 'passt ohne Rollen').toBeLessThanOrEqual(height);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const [form, strip] = await Promise.all([card.boundingBox(), banner(page).boundingBox()]);
  expect(form.y + form.height).toBeLessThanOrEqual(strip.y);
  expect(strip.y + strip.height).toBeLessThanOrEqual(height);
  const { violations } = await new AxeBuilder({ page }).include('.offline-banner').analyze();
  expect(violations.map(x => x.id)).toEqual([]);
});
});

test('Endet die Sitzung, während die Suche offen ist, geht sie zu und verdeckt die Anmeldung nicht', async ({ page }) => {
  const server = await serve(page);
  await open(page, 'persons');
  await page.keyboard.press('Control+k');
  await expect(page.locator('#cmdk')).toBeVisible();
  await server.signIn(null);
  await page.locator('.cmdk-input').fill('berger');
  await expect(page.locator('#login-username')).toBeVisible();
  await expect(page.locator('#cmdk')).toHaveCount(0);
});

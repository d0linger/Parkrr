// @ts-check
// E2E für die Anmeldewege (Hundert 93): Passwort (falsch/richtig), 2FA-Einrichtung
// samt Login mit echtem TOTP-Code und Recovery-Code, Passkey über den virtuellen
// WebAuthn-Authenticator von Chromium. Bisher war der komplette Anmeldepfad nur
// serverseitig getestet — der Browseranteil (Masken, Codefelder, Redirects) nie.
const { test, expect } = require('@playwright/test');
const crypto = require('crypto');
test.setTimeout(90000);
// Ein Klick auf etwas, das nicht da ist, scheitert dort. Sonst wartete er bis zum Ende, und gemeldet würde das Aufräumen.
test.use({ actionTimeout: 20000 });

const ADMIN = process.env.PARKRR_E2E_USER || 'admin';
const APASS = process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password';

// RFC-6238-TOTP in 15 Zeilen Node — der Test rechnet den Code selbst aus, statt
// einem gemockten Validator zu glauben.
function totp(secretB32, at = Date.now()) {
  const alph = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secretB32.replace(/=+$/, '').toUpperCase()) {
    const v = alph.indexOf(c);
    if (v < 0) continue;
    bits += v.toString(2).padStart(5, '0');
  }
  const bytes = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = crypto.createHmac('sha1', bytes).update(counter).digest();
  const off = h[h.length - 1] & 0x0f;
  const code = ((h.readUInt32BE(off) & 0x7fffffff) % 1e6).toString().padStart(6, '0');
  return code;
}

function nextTOTP(secret, consumedStep) {
  const currentStep = Math.floor(Date.now() / 30000);
  // The server accepts one step of clock skew; avoid sleeping or reusing the
  // enrollment code, including when the browser crosses a 30-second boundary.
  return totp(secret, Math.max(consumedStep + 1, currentStep) * 30000);
}

async function submitLoginTOTP(page, code) {
  for (let i = 0; i < 6; i++) await page.fill('#login-otp-' + i, code[i]);
  const response = page.waitForResponse(res =>
    new URL(res.url()).pathname === '/api/auth/login' && res.request().method() === 'POST');
  await page.click('#login-form button[type="submit"]');
  return response;
}

async function loginAs(page, user, pass) {
  await page.goto('/');
  await page.waitForSelector('#login-view:not([hidden])', { timeout: 15000 });
  await page.fill('#login-username', user);
  await page.fill('#login-password', pass);
  await page.click('#login-form button[type="submit"]');
}

// Admin-API-Aufruf im Seitenkontext (trägt Sitzung + CSRF).
async function apiCall(page, method, path, body) {
  return page.evaluate(async ({ method, path, body }) => {
    const csrf = document.cookie.split('; ').find((c) => c.startsWith('parkrr_csrf='))?.split('=')[1];
    const r = await fetch('/api' + path, {
      method, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let data = null; try { data = await r.json(); } catch (e) { /* leer */ }
    return { status: r.status, data };
  }, { method, path, body });
}

test('Login: falsches Passwort bleibt draußen, richtiges kommt hinein', async ({ page }) => {
  await loginAs(page, ADMIN, 'definitiv-falsch');
  // Die Maske bleibt stehen und meldet den Fehler; die App öffnet sich nicht.
  await page.waitForTimeout(800);
  await expect(page.locator('#app-view')).toBeHidden();
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
});

test('2FA: Einrichtung, Login mit TOTP-Code und mit Recovery-Code', async ({ page }) => {
  const uname = 'e2e2fa' + Date.now();
  const upass = 'e2e-zwei-faktor-passwort';

  // Benutzer als Admin anlegen.
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const created = await apiCall(page, 'POST', '/users', { username: uname, email: uname + '@example.com', role: 'editor', password: upass });
  expect(created.status, JSON.stringify(created.data)).toBe(201);
  await apiCall(page, 'POST', '/auth/logout');

  // Als neuer Benutzer: 2FA über die API des eigenen Kontos einrichten (die
  // Step-up-Regel erlaubt das direkt nach dem Login ohne erneutes Passwort).
  await loginAs(page, uname, upass);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const setup = await apiCall(page, 'POST', '/auth/2fa/setup');
  expect(setup.status, JSON.stringify(setup.data)).toBe(200);
  const secret = setup.data.secret;
  const enrolledAt = Date.now();
  const enrollmentCode = totp(secret, enrolledAt);
  // setup_id bindet die Aktivierung an genau diese Einrichtung (sonst 400 "start setup first").
  const enable = await apiCall(page, 'POST', '/auth/2fa/enable', { code: enrollmentCode, setup_id: setup.data.setup_id });
  expect(enable.status, JSON.stringify(enable.data)).toBe(200);
  const backupCodes = enable.data.backup_codes || [];
  expect(backupCodes.length).toBeGreaterThan(0);
  await apiCall(page, 'POST', '/auth/logout');

  // Login-Maske: Passwort → 2FA-Schritt erscheint → echter TOTP-Code über die
  // sechs Ziffernfelder.
  await loginAs(page, uname, upass);
  await page.waitForSelector('#login-totp-wrap:not([hidden])', { timeout: 15000 });
  expect((await submitLoginTOTP(page, enrollmentCode)).status()).toBe(401);
  await expect(page.locator('#app-view')).toBeHidden();
  expect((await submitLoginTOTP(page, nextTOTP(secret, Math.floor(enrolledAt / 30000)))).status()).toBe(200);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  await apiCall(page, 'POST', '/auth/logout');

  // Und derselbe Weg mit einem Recovery-Code (Modus wechseln).
  await loginAs(page, uname, upass);
  await page.waitForSelector('#login-totp-wrap:not([hidden])', { timeout: 15000 });
  await page.click('#login-backup-toggle');
  await page.fill('#login-backup', backupCodes[0]);
  await page.click('#login-form button[type="submit"]');
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });

  // Aufräumen als Admin.
  await apiCall(page, 'POST', '/auth/logout');
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const list = await apiCall(page, 'GET', '/users');
  const hit = (list.data || []).find((u) => u.username === uname);
  if (hit) await apiCall(page, 'DELETE', '/users/' + hit.id);
});

test('2FA: deaktivieren und neu einrichten verwirft alte Codes und verbraucht den neuen Einrichtungscode', async ({ page }) => {
  test.skip(process.env.PARKRR_E2E_ISOLATED !== '1' ||
    !['http://localhost:18099', 'http://localhost:18101', 'http://localhost:18102'].includes(process.env.PARKRR_BASE_URL),
  'Requires an explicitly disposable E2E server.');
  const username = 'e2e2falifecycle' + Date.now();
  const password = 'e2e-zwei-faktor-neue-einrichtung';
  await loginAs(page, ADMIN, APASS);
  await expect(page.locator('#app-view')).toBeVisible();
  const created = await apiCall(page, 'POST', '/users', {
    username, email: username + '@example.invalid', role: 'editor', password,
  });
  expect(created.status, JSON.stringify(created.data)).toBe(201);
  try {
    await apiCall(page, 'POST', '/auth/logout');
    await loginAs(page, username, password);
    await expect(page.locator('#app-view')).toBeVisible();
    await page.goto('/#/settings');
    const enroll = async () => {
      const setupResponse = page.waitForResponse(res =>
        new URL(res.url()).pathname === '/api/auth/2fa/setup' && res.request().method() === 'POST');
      await page.getByRole('button', { name: '2FA einrichten', exact: true }).click();
      const setup = await setupResponse;
      expect(setup.status()).toBe(200);
      const { secret } = await setup.json();
      const enrolledAt = Date.now();
      const code = totp(secret, enrolledAt);
      await page.getByLabel('6-stelligen Code aus der App eingeben', { exact: true }).fill(code);
      const enabled = page.waitForResponse(res =>
        new URL(res.url()).pathname === '/api/auth/2fa/enable' && res.request().method() === 'POST');
      await page.getByRole('button', { name: 'Aktivieren', exact: true }).click();
      expect((await enabled).status()).toBe(200);
      await expect(page.locator('.backup-codes code')).toHaveCount(10);
      const backupCodes = await page.locator('.backup-codes code').allTextContents();
      await page.getByRole('checkbox', { name: 'Ich habe die Codes sicher gespeichert.', exact: true }).check();
      await page.getByRole('button', { name: 'Erledigt', exact: true }).click();
      await expect(page.locator('#modal')).toBeHidden();
      return { secret, code, backupCodes, step: Math.floor(enrolledAt / 30000) };
    };
    const first = await enroll();
    await page.getByRole('button', { name: /^2FA deaktivieren/ }).click();
    await page.getByLabel(/^Passwort zur Bestätigung/).fill(password);
    const disabled = page.waitForResponse(res =>
      new URL(res.url()).pathname === '/api/auth/2fa/disable' && res.request().method() === 'POST');
    await page.locator('#modal').getByRole('button', { name: 'Deaktivieren', exact: true }).click();
    expect((await disabled).status()).toBe(200);
    await expect(page.locator('#modal')).toBeHidden();
    await expect(page.getByRole('button', { name: '2FA einrichten', exact: true })).toBeVisible();
    expect((await apiCall(page, 'GET', '/auth/me')).data.totp_enabled).toBe(false);

    const second = await enroll();
    expect(second.secret).not.toBe(first.secret);
    expect((await apiCall(page, 'GET', '/auth/me')).data.totp_enabled).toBe(true);
    await apiCall(page, 'POST', '/auth/logout');
    await loginAs(page, username, password);
    await expect(page.locator('#login-totp-wrap')).toBeVisible();
    await page.locator('#login-backup-toggle').click();
    await page.locator('#login-backup').fill(first.backupCodes[0]);
    const oldRecovery = page.waitForResponse(res =>
      new URL(res.url()).pathname === '/api/auth/login' && res.request().method() === 'POST');
    await page.locator('#login-form button[type="submit"]').click();
    expect((await oldRecovery).status()).toBe(401);
    await expect(page.locator('#app-view')).toBeHidden();
    await page.locator('#login-backup-toggle').click();
    expect((await submitLoginTOTP(page, second.code)).status()).toBe(401);
    await expect(page.locator('#app-view')).toBeHidden();
    expect((await submitLoginTOTP(page, nextTOTP(second.secret, second.step))).status()).toBe(200);
    await expect(page.locator('#app-view')).toBeVisible();
  } finally {
    await apiCall(page, 'POST', '/auth/logout').catch(() => {});
    await loginAs(page, ADMIN, APASS);
    await expect(page.locator('#app-view')).toBeVisible();
    const list = await apiCall(page, 'GET', '/users');
    const account = (list.data || []).find(user => user.username === username);
    if (account) await apiCall(page, 'DELETE', '/users/' + account.id);
  }
});

test('Passkey: registrieren, abmelden, per Passkey anmelden', async ({ page }) => {
  const caps = await page.request.get('/api/auth/capabilities');
  const capsJson = await caps.json();
  test.skip(!capsJson.passkeys, 'WebAuthn ist auf dieser Instanz nicht konfiguriert (PARKRR_WEBAUTHN_RP_ID)');

  // Virtueller Authenticator (CDP): resident key + user verification, damit auch
  // der benutzerlose Passkey-Login (discoverable credential) funktioniert.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true },
  });

  const uname = 'e2epk' + Date.now();
  const upass = 'e2e-passkey-passwort';
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const created = await apiCall(page, 'POST', '/users', { username: uname, email: uname + '@example.com', role: 'editor', password: upass });
  expect(created.status).toBe(201);
  await apiCall(page, 'POST', '/auth/logout');

  await loginAs(page, uname, upass);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  // Registrierung über die Einstellungen (der echte UI-Weg).
  await page.goto('/#/settings');
  await page.waitForSelector('#page:not(:empty)', { timeout: 30000 });
  const addBtn = page.getByRole('button', { name: /\+ Passkey/ });
  await expect(addBtn.first()).toBeVisible({ timeout: 15000 });
  await addBtn.first().click();
  // Erfolg: Der Server führt ihn. Der virtuelle Authenticator bestätigt von selbst, das Speichern dauert unter Last.
  await expect.poll(async () => ((await apiCall(page, 'GET', '/passkeys')).data || []).length, { message: 'Passkey wurde nicht registriert', timeout: 15000 }).toBeGreaterThan(0);
  await apiCall(page, 'POST', '/auth/logout');

  // Login NUR per Passkey.
  await page.goto('/');
  await page.waitForSelector('#login-view:not([hidden])', { timeout: 15000 });
  const pkBtn = page.locator('#passkey-login');
  await expect(pkBtn).toBeVisible();
  await pkBtn.click();
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  // Die Antwort nennt dasselbe Konto wie /auth/me, sonst hielte die Seite sich für die eines anderen.
  await page.locator('.tab[data-route="persons"]').click();
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator('#page-title')).toHaveText('Personen');
  await expect(page.locator('.offline-banner')).toBeHidden();

  // Ein GESPERRTES Konto darf auch mit gültigem Passkey nicht hineinkommen. Die
  // Assertion beweist den Besitz des Schlüssels, nicht die Berechtigung — und beim
  // Sperren werden gerade alle Sitzungen gelöscht, was wertlos wäre, wenn der
  // Passkey-Weg sofort eine neue anlegt.
  await apiCall(page, 'POST', '/auth/logout');
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const users = await apiCall(page, 'GET', '/users');
  const acct = (users.data || []).find((u) => u.username === uname);
  expect(acct, 'Testkonto nicht gefunden').toBeTruthy();
  const lock = await apiCall(page, 'PUT', '/users/' + acct.id,
    { username: uname, email: uname + '@example.com', role: 'editor', disabled: true });
  expect(lock.status).toBe(200);
  await apiCall(page, 'POST', '/auth/logout');

  await page.goto('/');
  await page.waitForSelector('#login-view:not([hidden])', { timeout: 15000 });
  await page.locator('#passkey-login').click();
  // Die Anmeldung muss scheitern: die App-Ansicht darf nicht erscheinen.
  await page.waitForTimeout(2500);
  await expect(page.locator('#app-view')).toBeHidden();
  await expect(page.locator('#login-view')).toBeVisible();

  // Aufräumen.
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const list = await apiCall(page, 'GET', '/users');
  const hit = (list.data || []).find((u) => u.username === uname);
  if (hit) await apiCall(page, 'DELETE', '/users/' + hit.id);
});

// Zwei Tabs teilen sich die Anmeldung des Browsers. Was im ersten noch aussteht, gehört trotzdem dem
// Konto, das es bestätigt hat, und läuft nicht unter dem, das sich im zweiten angemeldet hat. Was
// zählt, ist der Datensatz am Server, nicht der Hinweis.
const said = (page) => page.locator('#toast');
const signOutHere = async (page) => {
  await page.locator('#menu-btn').click();
  await page.locator('.menu-item', { hasText: 'Abmelden' }).click();
  await signedOut(page);
};
// Gesperrt ist die Seite sofort. Was aus der Sitzung wurde, steht erst mit der Antwort des Servers fest.
const signedOut = async (page) => {
  await page.waitForSelector('#login-view:not([hidden])', { timeout: 15000 });
  await expect(page.locator('#logout-running')).toHaveCount(0, { timeout: 15000 });
};
const notConfirmed = (name) => 'Die Abmeldung von „' + name + '“ ist nicht bestätigt';
const signInHere = async (page, user, pass) => {
  await page.fill('#login-username', user);
  await page.fill('#login-password', pass);
  await page.click('#login-form button[type="submit"]');
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
};
// Bis alles geladen ist: Erst dann ändert sich der Titel. Stellt eine Seite noch Anfragen, während im anderen
// Tab eine neue Sitzung beginnt, kann sie danach bei der Anmeldung stehen („Abgemeldet im Moment …“ zeigt es).
const loaded = (page, title) => expect(page.locator('#page-title')).toHaveText(title, { timeout: 15000 });
const whoIs = async (context) => (await (await context.request.get('/api/auth/me')).json()).username;

test('Zwei Tabs, zwei Konten: jede Seite handelt nur unter ihrem eigenen', async ({ page, context }) => {
  const tag = Date.now().toString(36), name = 'zweittab-' + tag, pass = 'e2e-zweiter-tab-passwort';
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const user = await apiCall(page, 'POST', '/users', { username: name, email: name + '@example.com', role: 'editor', password: pass });
  expect(user.status, JSON.stringify(user.data)).toBe(201);
  const person = await apiCall(page, 'POST', '/persons', { first_name: 'Zwei', last_name: 'Tabs ' + tag });
  expect(person.status, JSON.stringify(person.data)).toBe(201);
  const there = async () => (await (await context.request.get('/api/persons')).json()).some((p) => p.id === person.data.id);
  const remove = async () => {
    await page.getByRole('button', { name: 'Bearbeiten', exact: true }).first().click();
    await page.locator('#modal').getByRole('button', { name: 'Person löschen' }).click();
    await page.locator('#confirm-ok').click();
    await expect(said(page)).toContainText('Person wird gelöscht');
  };
  const other = await context.newPage();
  try {
    await page.goto('/#/persons/' + person.data.id);
    expect(await there()).toBe(true);
    await other.goto('/');
    await other.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
    // Auch dasselbe Konto beginnt eine neue Sitzung, und die Löschung war für die davor bestätigt.
    for (const [who, secret, says] of [
      [ADMIN, APASS, 'Nicht ausgeführt, weil die Sitzung vorher endete: Person löschen'],
      [name, pass, 'In diesem Browser ist jetzt „' + name + '“ angemeldet, nicht mehr „' + ADMIN + '“'],
    ]) {
      await remove();
      await said(page).hover(); // solange der Zeiger darauf steht, läuft der Hinweis nicht ab
      await signOutHere(other);
      await signInHere(other, who, secret);
      expect(await whoIs(context)).toBe(who);
      await page.mouse.move(0, 0);
      await expect(said(page)).toContainText(says, { timeout: 15000 });
      expect(await there(), 'nicht gelöscht: ' + who).toBe(true);
      await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
    }

    // Abmelden beendet hier nur, was dieser Seite gehört: Der zweite Tab arbeitet weiter.
    await signOutHere(page);
    await expect(page.locator('#logout-pending')).toHaveCount(0);
    expect(await whoIs(context)).toBe(name);
    await other.locator('.tab[data-route="persons"]').click();
    await loaded(other, 'Personen');
    await expect(other.locator('.offline-banner')).toBeHidden();

    // Wieder angemeldet, löscht die erste Seite selbst; jetzt ist es der zweite Tab, der nichts mehr darf.
    await signInHere(page, ADMIN, APASS);
    await expect(page.locator('.offline-banner')).toContainText(notConfirmed(ADMIN)); // die eigene Sitzung war nicht mehr da
    await page.locator('.offline-banner').getByRole('button', { name: 'Verstanden' }).click();
    await expect(page.locator('.offline-banner')).toBeHidden();
    await other.locator('.tab[data-route="vehicles"]').click();
    await expect(other.locator('.route-error')).toContainText('In diesem Browser ist jetzt „' + ADMIN + '“ angemeldet, nicht mehr „' + name + '“');
    await remove();
    await expect.poll(there, { timeout: 15000 }).toBe(false);

    // Eine Abmeldung kommt nicht durch, und danach meldet sich das andere Konto an. Neu geladen beendet
    // der erste Tab dessen Sitzung nicht, er zeigt sie.
    await page.route('**/api/auth/logout', (route) => route.abort('failed'));
    await signOutHere(page);
    await expect(page.locator('#logout-pending')).toBeVisible();
    await page.unroute('**/api/auth/logout');
    await signOutHere(other);
    await signInHere(other, name, pass);
    await page.reload();
    await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
    expect(await whoIs(context)).toBe(name);
    await expect(page.locator('.offline-banner')).toContainText(notConfirmed(ADMIN));
    await page.locator('#menu-btn').click();
    await expect(page.locator('#menu')).toContainText(name);
  } finally {
    await other.close();
    expect((await context.request.post('/api/auth/login', { data: { username: ADMIN, password: APASS } })).status()).toBe(200);
    await page.goto('about:blank');
    await page.goto('/');
    await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
    await apiCall(page, 'DELETE', '/persons/' + person.data.id);
    expect((await apiCall(page, 'DELETE', '/users/' + user.data.id)).status).toBe(200);
  }
});

// Im anderen Tab meldet sich jemand neu an (oder ändert sein Passwort): Der Server hat die neue Sitzung
// schon, ihre Cookies sind noch unterwegs. Was diese Seite gerade lädt, lehnt er ab, und sie meldet sich ab.
// Bis die Antwort darauf da ist, hat der Browser die neuen Cookies. Sie bleiben.
test('Zwei Tabs: Abgemeldet im Moment einer neuen Anmeldung, nimmt eine Seite deren Sitzung nicht mit', async ({ page, context, playwright, baseURL }) => {
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false', { timeout: 15000 }); // ihre Anmeldung steht fest
  const other = await playwright.request.newContext({ baseURL, storageState: await context.storageState() });
  try {
    expect((await other.post('/api/auth/login', { data: { username: ADMIN, password: APASS } })).status()).toBe(200);
    const { cookies } = await other.storageState();
    let signOuts = 0;
    await page.route('**/api/auth/logout', async (route) => {
      signOuts++;
      const response = await route.fetch();
      await context.addCookies(cookies);
      await route.fulfill({ response });
    });
    await page.locator('.tab[data-route="persons"]').click();
    await signedOut(page);
    expect(signOuts).toBe(1);
    expect(await whoIs(context)).toBe(ADMIN);
    await page.reload();
    await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  } finally { await other.dispose(); }
});

// Das Cookie verschwindet, während die Abmeldung schon unterwegs ist. Der Server hat dann nichts zu
// beenden, und die Sitzung gilt weiter. Die Seite darf das nicht für bestätigt halten.
test('Kommt eine Abmeldung ohne die Sitzung beim Server an, besteht diese weiter, und die Seite sagt es', async ({ page, context, playwright, baseURL }) => {
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false', { timeout: 15000 });
  const kept = await playwright.request.newContext({ baseURL, storageState: await context.storageState() });
  try {
    await page.route('**/api/auth/logout', async (route) => { await context.clearCookies({ name: 'parkrr_session' }); await route.continue(); });
    const answer = page.waitForResponse('**/api/auth/logout');
    await signOutHere(page);
    expect(await (await answer).json()).toEqual({ status: 'no_session' });
    expect((await kept.get('/api/auth/me')).status(), 'die Sitzung besteht noch').toBe(200);
    await expect(page.locator('#login-form')).toBeVisible();
    await expect(page.locator('.offline-banner')).toContainText(notConfirmed(ADMIN));
    // Mit ihr abgemeldet, ist sie beendet.
    const token = (await kept.storageState()).cookies.find((c) => c.name === 'parkrr_csrf').value;
    expect(await (await kept.post('/api/auth/logout', { headers: { 'X-CSRF-Token': token } })).json()).toEqual({ status: 'ok', ended: true });
    expect((await kept.get('/api/auth/me')).status()).toBe(401);
  } finally { await kept.dispose(); }
});

// Ein neues Passwort beendet jede Sitzung des Kontos und beginnt eine neue. Der andere Tab gehört
// demselben Konto und arbeitet damit weiter.
test('Zwei Tabs, ein Konto: nach einer Passwortänderung im einen speichert der andere weiter', async ({ page, context }) => {
  const tag = Date.now().toString(36), name = 'passwort-' + tag, pass = 'e2e-altes-passwort-1', next = 'e2e-neues-passwort-2';
  await loginAs(page, ADMIN, APASS);
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
  const user = await apiCall(page, 'POST', '/users', { username: name, email: name + '@example.com', role: 'editor', password: pass });
  expect(user.status, JSON.stringify(user.data)).toBe(201);
  const other = await context.newPage();
  let person = null;
  try {
    await signOutHere(page);
    await signInHere(page, name, pass);
    await other.goto('/');
    await other.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
    await loaded(other, 'Übersicht');
    await page.goto('/#/persons');
    await page.getByRole('button', { name: '+ Person' }).first().click();
    const dlg = page.locator('#modal');
    await dlg.locator('#f_first_name').fill('Passwort');
    await dlg.locator('#f_last_name').fill('Wechsel ' + tag);
    expect((await apiCall(other, 'POST', '/auth/change-password', { current_password: pass, new_password: next })).status).toBe(200);
    const saved = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/persons' && r.request().method() === 'POST');
    await dlg.getByRole('button', { name: 'Speichern' }).click();
    const answer = await saved;
    expect(answer.status()).toBe(201);
    person = (await answer.json()).id;
    await expect(dlg).toBeHidden();
    await expect(page.locator('.offline-banner')).toBeHidden();
    await expect(page.locator('#login-view')).toBeHidden();
    // Abmelden trifft die neue Sitzung: Auch nach dem Neuladen ist niemand mehr angemeldet.
    await signOutHere(page);
    await expect(page.locator('#logout-pending')).toHaveCount(0);
    expect((await context.request.get('/api/auth/me')).status()).toBe(401);
    await page.reload();
    await page.waitForSelector('#login-view:not([hidden])', { timeout: 15000 });
  } finally {
    await other.close();
    expect((await context.request.post('/api/auth/login', { data: { username: ADMIN, password: APASS } })).status()).toBe(200);
    await page.goto('about:blank');
    await page.goto('/');
    await page.waitForSelector('#app-view:not([hidden])', { timeout: 15000 });
    if (person) await apiCall(page, 'DELETE', '/persons/' + person);
    expect((await apiCall(page, 'DELETE', '/users/' + user.data.id)).status).toBe(200);
  }
});

const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { mockUI, origin } = require('./helpers/ui-fixture');

test.use({ serviceWorkers: 'block', locale: 'de-DE', reducedMotion: 'reduce' });

const json = (body, status = 200) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const WRONG = 'Der Code stimmt nicht oder ist abgelaufen. Bitte den aktuellen aus der App eingeben.';
const ALREADY = 'Zwei-Faktor ist bereits aktiviert. Fehlen die Backup-Codes, bitte in den Einstellungen neue erstellen.';
const CODES = Array.from({ length: 10 }, (_, i) => 'DEMO-CODE-000' + i);
const qr = n => 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><rect width="${n}" height="9"/></svg>`);

// Wie der echte Server. asks: Die Anmeldung ist länger her, er will auch das Passwort. on: schon eingeschaltet.
// answer: was auf das Einschalten ankommt, sonst die Backup-Codes. busy: zu viele Versuche.
async function settings(page, start = {}) {
  const server = { asks: false, on: false, answer: null, busy: false, setups: 0, sent: [], ...start };
  await mockUI(page, { overrides: {
    '/auth/me': route => json({ id: 1, username: 'Demo', role: 'editor', is_admin: false, totp_enabled: server.on })(route),
    '/auth/2fa/backup-codes': { remaining: 10, enabled: true },
    '/auth/2fa/backup-codes/regenerate': { backup_codes: CODES },
    '/auth/2fa/setup': route => {
      if (server.on) return json({ error: 'Zwei-Faktor ist bereits aktiviert' }, 409)(route);
      server.setups++;
      return json({ qr: qr(server.setups), secret: 'SYNTHETIC' + server.setups, setup_id: 'setup-' + server.setups })(route);
    },
    '/auth/2fa/enable': route => {
      const { code, password, setup_id } = route.request().postDataJSON();
      server.sent.push([code, password, setup_id]);
      if (server.asks && !password) return json({ error: 'reauth_required' }, 403)(route);
      if (server.asks && password !== 'richtig') return json({ error: 'Passwort ist falsch' }, 403)(route);
      if (server.busy) return json({ error: 'Zu viele Versuche – bitte in 5 Minuten erneut versuchen' }, 429)(route);
      if (server.on) return json({ error: ALREADY }, 409)(route);
      if (code !== '123456') return json({ error: WRONG }, 400)(route);
      server.on = true;
      return (server.answer || json({ status: 'enabled', backup_codes: CODES }))(route);
    },
  } });
  await page.goto(origin + '/#/settings');
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  return server;
}
async function begin(page) {
  await page.getByRole('button', { name: '2FA einrichten', exact: true }).click();
  const dlg = page.locator('#modal');
  await expect(dlg.getByRole('heading', { name: '2FA einrichten' })).toBeVisible();
  return { dlg, code: dlg.getByLabel(/^6-stelligen Code aus der App eingeben/), password: dlg.locator('#f_password'), go: dlg.getByRole('button', { name: 'Aktivieren', exact: true }) };
}
const accessible = async page => {
  const results = await new AxeBuilder({ page }).include('#modal').withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
  expect(results.violations.filter(v => ['serious', 'critical'].includes(v.impact))).toEqual([]);
};
const status = page => page.locator('.tf-status');
const noAnswer = route => route.abort('failed');

// Die App am Telefon hat den QR-Code dann schon gescannt. Ein neuer wäre dort ein zweiter Eintrag.
test('Ein falsches Passwort oder ein falscher Code lässt die Einrichtung mit ihrem QR-Code stehen', async ({ page }) => {
  const server = await settings(page, { asks: true });
  await expect(page.locator('button:not([type])')).toHaveCount(0); // so einer sendete in einem Dialog ab und schlösse ihn
  const { dlg, code, password, go } = await begin(page);
  await expect(code).toBeFocused();
  await expect(password).toBeHidden();
  await accessible(page);
  await code.fill('111 222');
  await code.press('Enter');
  await expect(password).toBeFocused();
  await expect(dlg.locator('label[for="f_password"]')).toHaveText('Kontopasswort *');
  await expect(password).toHaveAttribute('aria-required', 'true');
  await expect(dlg.locator('[role="alert"]:visible')).toHaveCount(0); // danach ist gefragt, falsch ist noch nichts
  await go.click();
  await expect(dlg.locator('#err_password')).toBeVisible(); // Den Satz dazu schreibt der Browser.
  expect(server.sent.length).toBe(1);
  await password.fill('falsch');
  await password.press('Enter');
  await expect(dlg.locator('#err_password')).toHaveText('Passwort ist falsch');
  await expect(password).toBeFocused();
  await page.keyboard.type('richtig'); // Das alte ist markiert.
  await go.click();
  await expect(dlg.locator('#err_code')).toHaveText(WRONG);
  await expect(code).toBeFocused();
  await expect(code).toHaveAttribute('aria-invalid', 'true');
  await accessible(page);
  await expect(dlg.locator('.qr-box img')).toHaveAttribute('src', qr(1));
  await expect(dlg.locator('.secret')).toContainText('SYNTHETIC1');
  await page.keyboard.type('123456');
  await expect(dlg.locator('#err_code')).toBeHidden();
  await code.press('Enter');
  await expect(dlg.locator('.backup-codes code')).toHaveText(CODES);
  expect(server.setups).toBe(1);
  expect(server.sent).toEqual([['111222', '', 'setup-1'], ['111222', 'falsch', 'setup-1'], ['111222', 'richtig', 'setup-1'], ['123456', 'richtig', 'setup-1']]);
});

test('Kurz nach der Anmeldung genügt der Code, und nach einem falschen geht es im selben Dialog weiter', async ({ page }) => {
  const server = await settings(page), { dlg, code, password, go } = await begin(page);
  await go.click();
  await expect(dlg.locator('#err_code')).toBeVisible();
  await code.fill('12345');
  await go.click();
  await expect(dlg.locator('#err_code')).toHaveText('Mindestens 6 Zeichen');
  expect(server.sent).toEqual([]);
  await code.fill('654321');
  await go.click();
  await expect(dlg.locator('#err_code')).toHaveText(WRONG);
  await expect(password).toBeHidden();
  await code.fill('123456');
  await go.click();
  await expect(dlg.locator('.backup-codes code')).toHaveCount(10);
  expect([server.setups, server.sent.length]).toEqual([1, 2]);
});

// Diese Codes zeigt der Server nur dieses eine Mal.
const closesNot = async (page, dlg) => {
  const saved = dlg.getByRole('checkbox', { name: 'Ich habe die Codes sicher gespeichert.' });
  await saved.focus();
  for (const key of ['Enter', 'Escape', 'Escape', 'Escape']) await page.keyboard.press(key); // Das zweite Escape hintereinander ließe der Browser durch.
  await page.waitForTimeout(100); // Zeit, doch zuzugehen
  await expect(dlg).toBeVisible();
  await expect(saved).toBeFocused(); // nicht zu und gleich wieder auf
  // Die Zurück-Geste am Telefon ist nicht aufzuhalten. Dann geht der Dialog gleich wieder auf.
  await dlg.evaluate(node => { node.dispatchEvent(new Event('cancel', { cancelable: false })); node.close(); });
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('.backup-codes code')).toHaveCount(10);
  await expect(saved).not.toBeChecked();
  await saved.check();
};
for (const [how, leave] of Object.entries({
  'mit „Erledigt“': dlg => dlg.getByRole('button', { name: 'Erledigt' }).click(),
  'mit dem X': dlg => dlg.locator('#modal-close').click(),
})) test('Enter und Escape schließen die Backup-Codes nicht ungesichert, und danach steht die Seite richtig da: ' + how, async ({ page }) => {
  await settings(page);
  const { dlg, code, go } = await begin(page);
  await code.fill('123456');
  await go.click();
  await closesNot(page, dlg);
  await leave(dlg);
  await expect(dlg).toBeHidden();
  await expect(status(page)).toHaveText('✓ Aktiv');
});

test('Auch neu erstellte Backup-Codes schließen Enter und Escape nicht ungesichert', async ({ page }) => {
  await settings(page, { on: true });
  await page.getByRole('button', { name: /^Wiederherstellungscodes/ }).click();
  await page.locator('#tf-regen-pw').fill('richtig');
  const again = page.getByRole('button', { name: 'Neue Codes erstellen', exact: true }), dlg = page.locator('#modal');
  await again.click();
  await closesNot(page, dlg);
  await dlg.locator('#modal-close').click();
  await expect(dlg).toBeHidden();
  await expect(page.getByRole('button', { name: /^Wiederherstellungscodes/ })).toHaveAttribute('aria-expanded', 'false'); // neu geladen
});

// Der gedrückte Knopf ist gesperrt und der Fokus damit nicht mehr im Dialog: Hier schließt das dritte Escape ihn wirklich.
test('Während der Code geprüft wird, bleibt der Dialog bei Escape stehen, ohne etwas zu fragen, und zeigt dann die Backup-Codes', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await settings(page, { answer: async route => { await held; await json({ status: 'enabled', backup_codes: CODES })(route); } });
  const { dlg, code, go } = await begin(page);
  await code.pressSequentially('123456'); // echte Tasten: nur die zählen als Eingabe
  await go.click();
  await expect(dlg.locator('#modal-submit')).toBeDisabled();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(50); // Zeit, zu- und wieder aufzugehen
    await expect(page.locator('#confirm')).toBeHidden();
  }
  await page.evaluate(() => { location.hash = '#/persons'; }); // Auch „Zurück“ im Browser nimmt ihn nicht mit.
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  await expect(dlg.getByRole('heading', { name: '2FA einrichten' })).toBeVisible();
  release();
  await expect(dlg.locator('.backup-codes code')).toHaveText(CODES);
});

// Am Telefon käme mit dem Feld die Tastatur, und der QR-Code samt dem Schlüssel darunter wäre aus dem Bild.
test('Am Telefon beginnt die Einrichtung beim Schlüssel, nicht im Feld für den Code', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true, hasTouch: true, serviceWorkers: 'block', locale: 'de-DE' });
  const page = await context.newPage();
  await settings(page);
  const { dlg } = await begin(page);
  await expect(dlg.getByRole('button', { name: 'Kopieren' })).toBeFocused();
  await expect(dlg.locator('.qr-box img')).toBeInViewport({ ratio: 1 });
  await context.close();
});

// Beim zweiten Versuch ist die 2FA schon an. Die Seite darf danach nicht weiter „2FA einrichten“ anbieten.
test('Ging die Antwort auf das Einschalten verloren, sagt es der nächste Versuch, und die Seite zeigt, dass die 2FA an ist', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 480 });
  const server = await settings(page, { answer: noAnswer }), { dlg, code, go } = await begin(page);
  const said = dlg.locator('#modal-form-error');
  await code.fill('123456');
  await go.click();
  await expect(said).toHaveText('Keine Verbindung zum Server – bitte erneut versuchen.');
  await expect(said).toBeInViewport({ ratio: 0.9 }); // Er steht über dem QR-Code, der Knopf darunter.
  await go.click();
  await expect(said).toHaveText(ALREADY);
  await dlg.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(status(page)).toHaveText('✓ Aktiv');
  expect(server.sent.length).toBe(2);
});

// Der Fehler, der zuletzt dasteht, sagt nicht, ob es geklappt hat. Nach dem Abbrechen gilt, was der Server sagt.
for (const [how, { answer, next }] of Object.entries({
  'die Verbindung brach ab': { answer: noAnswer },
  'ein Gateway gab auf': { answer: json({ error: 'Bad Gateway' }, 502) },
  'die Verbindung brach ab, und der nächste Versuch kommt nicht an': { answer: noAnswer, next: async (page, dlg, go) => {
    await page.route('**/api/auth/2fa/enable', route => route.abort());
    const tried = page.waitForEvent('requestfailed');
    await go.click();
    await tried;
    await expect(dlg.locator('#modal-form-error')).toHaveText('Keine Verbindung zum Server – bitte erneut versuchen.');
  } },
})) test('Ging die Antwort auf das Einschalten verloren, zeigt die Seite nach dem Abbrechen, dass die 2FA an ist, und nennt die Backup-Codes: ' + how, async ({ page }) => {
  const server = await settings(page, { answer }), { dlg, code, go } = await begin(page);
  await code.fill('123456');
  await go.click();
  await expect(dlg.locator('#modal-form-error')).toBeVisible();
  if (next) await next(page, dlg, go);
  await dlg.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(status(page)).toHaveText('✓ Aktiv');
  await expect(page.locator('#toast')).toHaveText('Zwei-Faktor ist aktiviert. Fehlen die Backup-Codes, bitte neue erstellen.');
  expect(server.sent.length).toBe(1);
});

test('Nach einem falschen Code und „Abbrechen“ bleibt die Seite, wie sie war', async ({ page }) => {
  await settings(page);
  const { dlg, code, go } = await begin(page), view = page.locator('.route-view');
  await view.evaluate(v => { v.dataset.seen = 'yes'; });
  await code.fill('654321');
  await go.click();
  await expect(dlg.locator('#err_code')).toHaveText(WRONG);
  const asked = page.waitForResponse(r => r.url().endsWith('/api/auth/me'));
  await dlg.getByRole('button', { name: 'Abbrechen' }).click();
  await (await asked).finished();
  await expect(status(page)).toHaveText('Inaktiv');
  await expect(view).toHaveAttribute('data-seen', 'yes');
  await expect(page.locator('#toast')).toBeHidden();
});

test('Hat ein anderer Tab die 2FA schon eingeschaltet, zeigt es die Seite', async ({ page }) => {
  const server = await settings(page);
  await expect(status(page)).toHaveText('Inaktiv');
  server.on = true;
  await page.getByRole('button', { name: '2FA einrichten', exact: true }).click();
  await expect(page.locator('#toast')).toHaveText('Zwei-Faktor ist bereits aktiviert');
  await expect(status(page)).toHaveText('✓ Aktiv');
  await expect(page.locator('#modal')).toBeHidden();
});

test('Zu viele Versuche: Das steht im Formular, und Code und Passwort bleiben stehen', async ({ page }) => {
  const server = await settings(page, { asks: true }), { dlg, code, password, go } = await begin(page);
  await code.fill('123456');
  await go.click();
  await password.fill('richtig');
  server.busy = true;
  await go.click();
  await expect(dlg.locator('#modal-form-error')).toHaveText('Zu viele Versuche – bitte in 5 Minuten erneut versuchen');
  await expect(code).toHaveValue('123456');
  await expect(password).toHaveValue('richtig');
  server.busy = false;
  await go.click();
  await expect(dlg.locator('.backup-codes code')).toHaveCount(10);
});

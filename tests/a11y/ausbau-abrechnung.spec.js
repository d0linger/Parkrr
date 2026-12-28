const { test: base, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { mockUI, origin } = require('./helpers/ui-fixture');
const { overrides, invoice } = require('./helpers/overhaul-fixture');

// Ausbauplan Paket 4 (Abrechnung und Mail): Rechnung per Mail mit Versandstand,
// Sammel-Erinnerung, Vorschau des Rechnungslaufs, Mail-Automatik und „nicht mahnen“.
const test = base.extend({
  browserErrors: [async ({ page }, use) => {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await use(errors);
    expect(errors, 'uncaught browser and console errors').toEqual([]);
  }, { auto: true }],
});
test.use({ serviceWorkers: 'block', locale: 'de-DE', timezoneId: 'Europe/Vienna', reducedMotion: 'reduce' });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-16T10:00:00Z'));
});
async function open(page, route) {
  await page.goto(origin + '/#/' + route);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
}
const json = (body, status = 200) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const mailOn = { '/auth/capabilities': { mail: true } };

test('Rechnung: per Mail senden und Versandstand mit „Erneut senden“', async ({ page }) => {
  const calls = [];
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...mailOn,
    '/invoices/1/send': route => { calls.push(route.request().method() + ' send'); return json({ queued: true, to: 'demo0@example.invalid', outbox_id: 7 }, 202)(route); },
    '/invoices/1/mailings': json([
      { id: 7, kind: 'invoice', recipient: 'demo0@example.invalid', status: 'sent', attempts: 1, created_at: '2026-10-16T09:00:00Z', sent_at: '2026-10-16T09:00:20Z', next_attempt_at: '2026-10-16T09:00:00Z' },
      { id: 6, kind: 'reminder', level: 1, recipient: 'demo0@example.invalid', status: 'failed', attempts: 6, last_error: 'Endgültig fehlgeschlagen nach 6 Versuchen: 550 mailbox unavailable', created_at: '2026-10-10T09:00:00Z', next_attempt_at: '2026-10-11T09:00:00Z' }]),
    '/mail-outbox/6/retry': route => { calls.push('retry 6'); expect(route.request().postDataJSON()).toEqual({ next_attempt_at: '2026-10-11T09:00:00Z' }); return json({ queued: true })(route); } } });
  await open(page, 'invoices/1');
  const versand = page.locator('.invoice-mailings');
  await expect(versand).toContainText('Rechnung als PDF');
  await expect(versand).toContainText('zugestellt');
  await expect(versand).toContainText('Zahlungserinnerung');
  await expect(versand).toContainText('550 mailbox unavailable');
  expect((await new AxeBuilder({ page }).include('.invoice-mailings').analyze()).violations.map(v => v.id)).toEqual([]);
  await versand.getByRole('button', { name: 'Erneut senden' }).click();
  await expect.poll(() => calls).toContain('retry 6');
  await page.getByRole('button', { name: 'Per Mail' }).click();
  await page.locator('#confirm').getByRole('button', { name: 'Senden' }).click();
  await expect.poll(() => calls).toContain('POST send');
});

test('Rechnung: eine Mahnung mit unklarer Zustellung lässt sich als angekommen vermerken', async ({ page }) => {
  let confirmed = 0, recipient = 'demo0@example.invalid';
  const reminder = { id: 8, kind: 'reminder', level: 1, recipient: 'demo0@example.invalid', status: 'failed', attempts: 1, needs_review: true,
    last_error: 'Versand wurde unterbrochen, Zustellung unklar.', created_at: '2026-10-10T09:00:00Z', next_attempt_at: '2026-10-10T09:00:00Z' };
  await mockUI(page, { role: 'admin', overrides: { ...overrides, ...mailOn,
    '/invoices/1/mailings': route => json([confirmed ? { ...reminder, status: 'sent', needs_review: false, last_error: '', sent_at: '2026-10-10T09:00:10Z' } : reminder])(route),
    '/mail-log': [], '/mail-outbox': [reminder],
    '/mail-outbox/8/delivered': route => {
      expect(route.request().postDataJSON()).toEqual({ next_attempt_at: reminder.next_attempt_at });
      confirmed++;
      return json({ sent_at: '2026-10-10T09:00:10Z', recipient })(route);
    } } });
  await open(page, 'invoices/1');
  const versand = page.locator('.invoice-mailings');
  await expect(versand.locator('.badge')).toHaveText('Zustellung unklar');
  await expect(versand.getByRole('button', { name: 'Erneut senden' })).toBeVisible();
  expect((await new AxeBuilder({ page }).include('.invoice-mailings').analyze()).violations.map(v => v.id)).toEqual([]);
  await versand.getByRole('button', { name: 'Ist angekommen' }).click();
  await expect(versand.locator('.badge')).toHaveText('zugestellt');
  await expect(versand.getByRole('button')).toHaveCount(0);
  expect(confirmed).toBe(1);

  // In the window of all mails the row itself has to follow, only the page behind it is drawn anew.
  // This one comes from a restored backup: nobody knows where it went.
  confirmed = 0; recipient = '';
  await open(page, 'audit');
  await page.getByRole('button', { name: /E-Mail-Versand/ }).click();
  const row = page.locator('#modal .outbox-row');
  await expect(row.locator('.badge')).toHaveText('Zustellung unklar');
  await row.getByRole('button', { name: 'Ist angekommen' }).click();
  await expect(row.locator('.badge')).toHaveText('zugestellt');
  await expect(row.getByRole('button')).toHaveCount(0);
  await expect(row).toContainText('Adresse unbekannt · als angekommen vermerkt');
  await expect(row).toBeFocused();
  expect(confirmed).toBe(1);
});

test('Rechnung: hat inzwischen jemand anderes entschieden, zeigt die Zeile den jetzigen Stand', async ({ page, browserErrors }) => {
  let row = { id: 8, kind: 'reminder', level: 1, recipient: 'demo0@example.invalid', status: 'failed', attempts: 1, needs_review: true, created_at: '2026-10-10T09:00:00Z', next_attempt_at: '2026-10-10T09:00:00Z' };
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...mailOn,
    '/invoices/1/mailings': route => json([row])(route), '/mail-outbox': route => json([row])(route),
    '/mail-outbox/8/delivered': route => {
      row = { ...row, status: 'queued', attempts: 0, needs_review: false, next_attempt_at: '2026-10-12T09:00:00Z' };
      return json({ error: 'Die Mail wurde inzwischen verändert. Bitte neu laden.' }, 409)(route);
    } } });
  await open(page, 'invoices/1');
  const versand = page.locator('.invoice-mailings');
  await versand.getByRole('button', { name: 'Ist angekommen' }).click();
  await expect(versand.locator('.badge')).toHaveText('wartet');
  await expect(versand.getByRole('button')).toHaveCount(0);
  browserErrors.splice(0, browserErrors.length, ...browserErrors.filter(e => !/409/.test(e))); // the answer itself
});

test('Rechnung: bleibt eine Mahnung von Hand unklar, steht sie gleich unter „Versand“', async ({ page, browserErrors }) => {
  let tried = false;
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...mailOn,
    '/invoices/1/mailings': route => json(tried ? [{ id: 9, kind: 'reminder', level: 1, recipient: 'demo0@example.invalid', status: 'failed', attempts: 1, needs_review: true, created_at: '2026-10-16T09:00:00Z', next_attempt_at: '2026-10-16T09:00:00Z' }] : [])(route),
    '/invoices/1/remind': route => { tried = true; return json({ error: 'Zustellung unklar' }, 502)(route); } } });
  await open(page, 'invoices/1');
  await expect(page.locator('.invoice-mailings')).toBeHidden();
  await page.getByRole('button', { name: /mahnen|erinner/i }).first().click();
  await page.locator('#confirm').getByRole('button', { name: 'Senden' }).click();
  await expect(page.locator('.invoice-mailings').getByRole('button', { name: 'Ist angekommen' })).toBeVisible();
  browserErrors.splice(0, browserErrors.length, ...browserErrors.filter(e => !/502/.test(e))); // the answer itself
});

test('Rechnungsliste: Überfällige erinnern schickt in Paketen und nennt Fehler', async ({ page }) => {
  const overdue = Array.from({ length: 12 }, (_, i) => ({ ...invoice, id: 100 + i, number: '2026-' + (100 + i), person_name: 'Demo Gruber ' + i, reminder_count: i % 3 }));
  const posted = [];
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...mailOn,
    '/invoices': overdue,
    '/invoices/remind': route => {
      const ids = JSON.parse(route.request().postData()).ids;
      posted.push(ids.length);
      return json({ sent: ids.length - (ids.includes(101) ? 1 : 0), results: ids.map(id => ({ invoice_id: id, sent: id !== 101, error: id === 101 ? 'Kein E-Mail-Kontakt für diese Person hinterlegt' : undefined })) })(route);
    } } });
  await open(page, 'invoices');
  await page.getByRole('button', { name: 'Überfällige erinnern' }).click();
  const dlg = page.locator('#modal');
  await expect(dlg.locator('.remind-row')).toHaveCount(12);
  await expect(dlg.locator('.remind-row').nth(2)).toContainText('2. Mahnung');
  await dlg.getByRole('button', { name: 'Senden' }).click();
  await expect(dlg.locator('.remind-out')).toContainText('11 von 12 versendet.');
  await expect(dlg.locator('.remind-out li')).toHaveText([/2026-101: Kein E-Mail-Kontakt/]);
  expect(posted).toEqual([10, 2]);
  // „Fertig“ schließt nur: kein zweiter Versand, also keine nächste Mahnstufe.
  await dlg.getByRole('button', { name: 'Fertig' }).click();
  await expect(dlg).toBeHidden();
  expect(posted).toEqual([10, 2]);
});

// Zwölf überfällige Rechnungen, geführt wie auf dem Server: Wer erinnert ist, steht danach mit der nächsten
// Stufe da. fails: bei wem es nicht geht. posted: was gesendet werden sollte. lists: wie oft die Liste geladen ist.
async function overdue(page, { fails, hold = null }) {
  const list = Array.from({ length: 12 }, (_, i) => ({ ...invoice, id: 100 + i, number: '2026-' + (100 + i), person_name: 'Demo Gruber ' + i, reminder_count: 0 }));
  const server = { fails, posted: [], lists: 0 };
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...mailOn,
    '/invoices': route => { server.lists++; return json(list)(route); },
    '/invoices/remind': async route => {
      const ids = JSON.parse(route.request().postData()).ids;
      server.posted.push(ids);
      await hold;
      const results = ids.map(id => (server.fails.includes(id) ? { invoice_id: id, sent: false, error: 'E-Mail konnte nicht gesendet werden' } : { invoice_id: id, sent: true }));
      for (const { invoice_id: id } of results.filter(r => r.sent)) Object.assign(list[id - 100], { reminder_count: list[id - 100].reminder_count + 1, last_reminded_at: '2026-10-16T09:59:00Z' });
      return json({ sent: results.filter(r => r.sent).length, results })(route);
    } } });
  await open(page, 'invoices');
  return { server, dlg: page.locator('#modal'), remind: page.getByRole('button', { name: 'Überfällige erinnern' }), send: page.locator('#modal').getByRole('button', { name: 'Senden' }) };
}
const reloaded = async (page, server, before) => { await expect.poll(() => server.lists).toBe(before + 1); await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false'); };

// Was verschickt ist, holt niemand zurück. Auf keinem Weg hinaus darf die Liste danach noch die alte sein: Sie
// böte dieselben Rechnungen gleich wieder an, und wer nur die eine nachholen will, mahnte alle.
for (const [way, leave] of Object.entries({
  '„Fertig“': dlg => dlg.getByRole('button', { name: 'Fertig' }).click(),
  '„Schließen“': dlg => dlg.locator('#modal-cancel').click(),
  'das X': dlg => dlg.locator('#modal-close').click(),
  'Escape': dlg => dlg.page().keyboard.press('Escape'),
  'einen Tipp daneben': dlg => dlg.page().mouse.click(4, 4),
})) test('Überfällige erinnern: Geschlossen über ' + way + ', holt ein zweites Senden nur nach, was nicht ging', async ({ page }) => {
  const { server, dlg, remind, send } = await overdue(page, { fails: [101] });
  await remind.click();
  await send.click();
  await expect(dlg.locator('.remind-out')).toContainText('11 von 12 versendet.');
  const before = server.lists;
  await leave(dlg);
  await expect(dlg).toBeHidden();
  await reloaded(page, server, before);
  expect(server.posted.map(ids => ids.length), 'nichts ein zweites Mal').toEqual([10, 2]);
  server.fails = [];
  await remind.click();
  await expect(dlg.locator('.remind-row').nth(0)).toContainText('1. Mahnung · heute schon erinnert');
  await expect(dlg.locator('.remind-row').nth(1)).toContainText(/Zahlungserinnerung$/);
  await expect(dlg.locator('.remind-row input:checked')).toHaveCount(1);
  await send.click();
  await expect(dlg.locator('.remind-out')).toHaveText('1 von 1 versendet.');
  expect(server.posted.at(-1)).toEqual([101]);
});

test('Überfällige erinnern: Am Telefon ist zu sehen, was herauskam, auch unter einer langen Liste', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  const { dlg, remind, send } = await overdue(page, { fails: [101] });
  await remind.click();
  await send.click();
  await expect(dlg.locator('.remind-out li')).toBeInViewport({ ratio: 1 });
});

test('Überfällige erinnern: Ohne Auswahl wird nichts gesendet, und der Dialog bleibt, wie er war', async ({ page }) => {
  const { server, dlg, remind, send } = await overdue(page, { fails: [] });
  await remind.click();
  for (const box of await dlg.locator('.remind-row input').all()) await box.uncheck();
  await send.click();
  await expect(dlg.locator('.remind-out')).toHaveText('Keine Rechnung gewählt.');
  const before = server.lists;
  await dlg.locator('#modal-cancel').click();
  await expect(dlg).toBeHidden();
  expect([server.posted, server.lists]).toEqual([[], before]);
});

test('Überfällige erinnern: Enter auf einem Haken schließt den Dialog nicht und sendet nichts', async ({ page }) => {
  const { server, dlg, remind } = await overdue(page, { fails: [] });
  await remind.click();
  const box = dlg.locator('.remind-row input').first();
  await box.uncheck();
  await box.press('Enter');
  await page.waitForTimeout(100); // Zeit, doch zuzugehen
  await expect(dlg).toBeVisible();
  await expect(box).not.toBeChecked();
  expect(server.posted).toEqual([]);
});

// Während gesendet wird, ist der Dialog wie ein Formular beim Speichern: Auch ein zweites Escape schließt ihn nicht,
// und nach der Zurück-Geste am Telefon, die nicht aufzuhalten ist, geht er wieder auf. Zu geht er mit der Sitzung;
// hier schließt ihn das Skript.
test('Überfällige erinnern: Geht der Dialog mitten im Senden zu, sagt ein Hinweis, was herauskam, und erst dann öffnet er sich wieder', async ({ page }) => {
  let release;
  const { server, dlg, remind, send } = await overdue(page, { fails: [101, 103, 104, 105], hold: new Promise(resolve => { release = resolve; }) });
  const toast = page.locator('#toast');
  await remind.click();
  await send.click();
  await expect(dlg.locator('.remind-out')).toHaveText('Sende 10 von 12 …');
  for (const button of ['#modal-cancel', '#modal-close']) await expect(dlg.locator(button)).toBeDisabled();
  for (let i = 0; i < 3; i++) await page.keyboard.press('Escape');
  await page.mouse.click(4, 4);
  await page.waitForTimeout(100); // Zeit, doch zuzugehen
  await expect(dlg).toBeVisible();
  await dlg.evaluate(d => { d.dispatchEvent(new Event('cancel', { cancelable: false })); d.close(); });
  await expect(dlg).toBeVisible();
  await expect(dlg.locator('.remind-out')).toHaveText('Sende 10 von 12 …');
  await dlg.evaluate(d => d.close());
  await remind.click();
  await expect(toast).toHaveText('„Überfällige erinnern“ läuft noch, das Ergebnis kommt als Hinweis');
  await expect(dlg).toBeHidden();
  const before = server.lists;
  release();
  await expect(toast).toHaveText('Überfällige erinnern: 8 von 12 versendet. Nicht: 2026-101, 2026-103, 2026-104 und 1 weitere', { timeout: 15000 });
  await reloaded(page, server, before);
  await remind.click();
  await expect(dlg.locator('.remind-row input:checked')).toHaveCount(4);
  for (const button of ['#modal-cancel', '#modal-close']) await expect(dlg.locator(button)).toBeEnabled();
  expect(server.posted.map(ids => ids.length)).toEqual([10, 2]);
});

// In einem Tab im Hintergrund meldet der Browser das Schließen erst, wenn er wieder zeichnet.
test('Überfällige erinnern: Ist die Arbeit fertig, ehe der Dialog nach der Zurück-Geste wieder aufgeht, bleibt er zu', async ({ page }) => {
  let release;
  const { dlg, remind, send } = await overdue(page, { fails: [], hold: new Promise(resolve => { release = resolve; }) });
  await remind.click();
  await send.click();
  await expect(dlg.locator('.remind-out')).toHaveText('Sende 10 von 12 …');
  await dlg.evaluate(d => {
    d.addEventListener('close', e => e.stopImmediatePropagation(), { capture: true, once: true });
    d.dispatchEvent(new Event('cancel', { cancelable: false })); d.close();
  });
  release();
  await expect(page.locator('#toast')).toHaveText('Überfällige erinnern: 12 von 12 versendet.');
  await dlg.evaluate(d => d.dispatchEvent(new Event('close')));
  await page.waitForTimeout(100); // Zeit, doch aufzugehen
  await expect(dlg).toBeHidden();
});

test('Überfällige erinnern: Wer inzwischen auf einer anderen Seite ist, bekommt den Hinweis, und die Seite bleibt, wie sie ist', async ({ page }) => {
  let release;
  const { dlg, remind, send } = await overdue(page, { fails: [], hold: new Promise(resolve => { release = resolve; }) });
  await remind.click();
  await send.click();
  await expect(dlg.locator('.remind-out')).toHaveText('Sende 10 von 12 …');
  await dlg.evaluate(d => d.close());
  await page.evaluate(() => { location.hash = '#/persons'; });
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  const view = page.locator('.route-view');
  await expect(view).toContainText('Personen');
  await view.evaluate(v => { v.dataset.seen = 'yes'; });
  release();
  await expect(page.locator('#toast')).toHaveText('Überfällige erinnern: 12 von 12 versendet.');
  await expect(view).toHaveAttribute('data-seen', 'yes');
});

test('Nach einem gespeicherten Formular lässt sich der nächste Dialog mit „Schließen“ und mit dem X schließen', async ({ page }) => {
  await mockUI(page, { role: 'editor', overrides: { ...overrides, ...mailOn, '/invoices': [{ ...invoice, id: 100, number: '2026-100' }],
    '/garages': route => (route.request().method() === 'POST' ? json({ id: 77, name: 'Neu' }, 201)(route) : json([])(route)) } });
  await open(page, 'garages');
  const dlg = page.locator('#modal');
  await page.getByRole('button', { name: '+ Garage' }).click();
  await dlg.locator('input').first().fill('Neu');
  await dlg.locator('#modal-submit').click();
  await expect(dlg).toBeHidden();
  await open(page, 'invoices');
  for (const button of ['#modal-cancel', '#modal-close']) {
    await page.getByRole('button', { name: 'Überfällige erinnern' }).click();
    await dlg.locator(button).click();
    await expect(dlg).toBeHidden();
  }
});

test('Rechnungsliste: Vorschau Rechnungslauf zeigt Beträge und Hinweise', async ({ page }) => {
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/invoices/preview': json({ count: 2, total: 765.5, as_of: '2026-10-16T10:00:00Z', persons: [
      { person_id: 1, name: 'Demo Berger 1', subtotal: 680, total: 680, lines: [{ label: 'Einstellplatz: Demo Wohnmobil 1 · 2026-09', amount: 680 }], warnings: [] },
      { person_id: 2, name: 'Demo Gruber 2', subtotal: 85.5, total: 85.5, lines: [{ label: 'Innenreinigung', amount: 85.5 }], warnings: ['Keine E-Mail-Adresse: Versand nur auf Papier oder über das Portal.'] }] }) } });
  await open(page, 'invoices');
  await page.getByRole('button', { name: 'Vorschau Rechnungslauf' }).click();
  const dlg = page.locator('#modal');
  await expect(dlg).toContainText('2 Rechnungen über zusammen 765,50 €');
  await expect(dlg.locator('.preview-person.has-warn')).toHaveCount(1);
  await dlg.locator('.preview-person.has-warn summary').click();
  await expect(dlg.locator('.preview-person.has-warn')).toContainText('Keine E-Mail-Adresse');
  await expect(dlg.locator('.preview-person.has-warn').getByRole('button', { name: 'Rechnung erstellen' })).toBeVisible();
});

test('Einstellungen: Mail-Automatik speichern; Person: nicht automatisch mahnen', async ({ page }) => {
  const puts = [];
  await mockUI(page, { role: 'admin', overrides: { ...overrides, ...mailOn,
    '/mail-automation': route => {
      if (route.request().method() === 'PUT') { puts.push(JSON.parse(route.request().postData())); return json(puts.at(-1))(route); }
      return json({ auto_send_invoices: false, auto_dunning: false, dunning_days: 14 })(route);
    },
    '/persons/1/dunning': route => { puts.push({ person: JSON.parse(route.request().postData()) }); return json({ no_dunning: true })(route); } } });
  await open(page, 'billing');
  const card = page.locator('.mail-automation');
  await card.getByText('Automatisch mahnen').click();
  await card.locator('#ma_days').fill('21');
  await card.getByRole('button', { name: 'Mail-Automatik speichern' }).click();
  await expect(card.locator('.mail-feedback')).toHaveText('Gespeichert.');
  expect(puts[0]).toEqual({ auto_send_invoices: false, auto_dunning: true, dunning_days: 21, end_reminder_days: 0 });
  await open(page, 'persons/1');
  await page.getByText('Nicht automatisch mahnen').click();
  await expect.poll(() => puts.length).toBe(2);
  expect(puts[1]).toEqual({ person: { no_dunning: true } });
});

// Gespeichert wird die ganze Einstellung. Mit leeren Werten gezeigt, schaltete „Speichern“ die Automatik aus.
test('Einstellungen: Eine Mail-Automatik, die nicht geladen werden konnte, lässt sich nicht überschreiben', async ({ page, browserErrors }) => {
  const saved = { auto_send_invoices: true, auto_dunning: true, dunning_days: 21, end_reminder_days: 7 }, puts = [];
  let down = true, gets = 0, release;
  const held = new Promise(resolve => { release = resolve; });
  await mockUI(page, { role: 'admin', overrides: { ...overrides, ...mailOn,
    '/mail-automation': async route => {
      if (route.request().method() === 'PUT') { puts.push(JSON.parse(route.request().postData())); return json(puts.at(-1))(route); }
      gets++;
      if (down) return json({ error: 'synthetic' }, 503)(route);
      await held;
      return json(saved)(route);
    } } });
  await open(page, 'billing');
  const card = page.locator('.mail-automation'), save = card.getByRole('button', { name: 'Mail-Automatik speichern' }), again = card.getByRole('button', { name: 'Erneut versuchen' });
  await expect(card).toContainText('Die Einstellung konnte nicht geladen werden. Ändern geht erst, wenn sie da ist.');
  await expect(save).toHaveCount(0);
  expect((await new AxeBuilder({ page }).include('.mail-automation').analyze()).violations.map(v => v.id)).toEqual([]);
  const failed = page.waitForResponse(r => r.url().endsWith('/api/mail-automation'));
  await again.click();
  await failed;
  await expect(again).toBeVisible();
  down = false;
  await again.dblclick();
  await expect(again).toBeDisabled();
  release();
  await expect(card.locator('#ma_send')).toBeChecked();
  expect(gets).toBe(3); // beim Öffnen, der vergebliche Versuch und dieser eine
  await save.click();
  await expect(card.locator('.mail-feedback')).toHaveText('Gespeichert.');
  expect(puts).toEqual([saved]);
  const logged = browserErrors.splice(0); // die beiden 503 schreibt der Browser selbst ins Protokoll
  expect(logged.filter(line => !/status of 503/.test(line))).toEqual([]);
  expect(logged).toHaveLength(2);
});

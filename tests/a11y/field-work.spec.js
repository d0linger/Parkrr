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

test('Planer: die Vorschläge stehen mit dem bereiten Gefährt da, ein Tipp legt es ab', async ({ page }) => {
  const unassigned = overrides['/vehicles/unassigned'];
  let posted = null;
  await mockUI(page, { role: 'admin', overrides: { ...overrides,
    '/halls/1/spots': route => { posted = bodyOf(route); return json({ id: 50, label: posted.label }, 201)(route); },
    '/spots/50/vehicle': json({ ok: true }) } });
  await open(page, 'hall/1');
  await page.locator('.gp-vehc', { hasText: unassigned[0].label }).locator('.gp-vpick').click();
  // Kein Tipp auf „Platz vorschlagen“ dazwischen.
  await expect(page.locator('.gp-suggest')).toHaveCount(3);
  await page.getByRole('button', { name: /^Vorschlag 1 übernehmen/ }).click();
  await expect.poll(() => posted).not.toBeNull();
  await expect(page.locator('.gp-suggest')).toHaveCount(0);
});

test('Gefährt löschen: die Rückfrage nennt Kennzeichen und Person', async ({ page }) => {
  const fleet = overrides['/vehicles'];
  const v = { ...fleet[0], label: 'Hymer B 580', license_plate: 'W-482 CM', person_name: 'Eva Leitner' };
  const deletes = [];
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/vehicles': [v, ...fleet.slice(1)],
    '/vehicles/1/delete-check': json({ deletable: true }),
    '/vehicles/1': route => { deletes.push(route.request().method()); return json({})(route); } } });
  await open(page, 'vehicles');
  await page.getByRole('button', { name: 'Hymer B 580 löschen' }).click();
  await expect(page.locator('#confirm-title')).toHaveText('Gefährt löschen?');
  await expect(page.locator('#confirm-body')).toHaveText('„Hymer B 580“ (W-482 CM · Eva Leitner) wird gelöscht.');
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
  await mockUI(page, { role: 'editor', overrides: { ...overrides,
    '/persons/1/delete-check': json({ deletable: true, vehicles: [
      { label: 'Hymer B 580', license_plate: 'W-482 CM' }, { label: '', license_plate: 'W-77 AB' }] }) } });
  await open(page, 'persons/1');
  await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
  await page.locator('.person-danger').getByRole('button', { name: 'Person löschen' }).click();
  const body = page.locator('#confirm-body');
  await expect(body).toContainText('alle 2 zugehörigen Gefährte werden gelöscht');
  await expect(body).toContainText('• Hymer B 580 · W-482 CM');
  await expect(body).toContainText('• W-77 AB');
  await page.locator('#confirm-cancel').click();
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
  await dlg.locator('#f_amount').pressSequentially('45'); // echte Tasten: nur die zählen als Eingabe
  await dlg.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(dlg).toBeHidden();
  await expect(confirm).toBeHidden();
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
});

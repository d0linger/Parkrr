const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const path = require('node:path');
const { mockUI, origin, listen } = require('./helpers/ui-fixture');
const { overrides } = require('./helpers/overhaul-fixture');

test.use({ serviceWorkers: 'block' });
const report = overrides['/reports/tax-year'];
const activeOverrides = { ...overrides, '/reports/tax-year': { ...report, write_enabled: true } };

for (const width of [320, 390, 1440]) {
  test(`tax-year workspace is usable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await mockUI(page, { role: 'admin', overrides });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    await page.goto(origin + '/#/taxyear');
    await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('.route-view h2').getByText('Steuerjahr', { exact: true })).toBeVisible();
    await expect(page.getByText('Überschuss 2025')).toBeVisible();
    await expect(page.getByRole('link', { name: /Komplettes Exportpaket/ })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Kleinunternehmer · Umsatzprüfung' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Steuerbereich · Nur lesen' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Jahr abschließen' })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);

    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      const results = await new AxeBuilder({ page }).include('.route-view').withTags(['wcag22a', 'wcag22aa']).analyze();
      expect(results.violations.filter(v => ['serious', 'critical'].includes(v.impact))).toEqual([]);
      if (process.env.PARKRR_CAPTURE_DIR) {
        await page.screenshot({ path: path.join(process.env.PARKRR_CAPTURE_DIR, `tax-readonly-${theme}-${width}.png`), fullPage: true });
      }
    }
    await page.getByText('Später aktivieren', { exact: true }).click();
    await expect(page.locator('.tax-mode code.tax-env')).toHaveText('PARKRR_TAX_WRITES_ENABLED=true');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (width === 390) {
      await page.evaluate(() => document.documentElement.style.fontSize = '32px');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    }
  });
}

test('tax-year entry workflows expose their required controls', async ({ page }) => {
  await mockUI(page, { role: 'admin', overrides: activeOverrides });
  await page.goto(origin + '/#/taxyear');

  await page.getByText('+ Ausgabe erfassen', { exact: true }).click();
  await expect(page.getByPlaceholder('z. B. Wartung Hallentor')).toBeVisible();
  await expect(page.getByLabel('Beleg (PDF/JPEG/PNG)', { exact: true })).toBeVisible();

  await page.getByText(/Wiederkehrende Ausgaben/).click();
  await expect(page.getByRole('button', { name: 'Vorlage anlegen' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Deaktivieren' })).toBeVisible();

  await page.getByText(/Anlageverzeichnis/).click();
  await expect(page.getByLabel('Nutzungsdauer (Jahre)', { exact: true })).toBeVisible();
  await expect(page.getByText('Halbjahresregel anwenden', { exact: true })).toBeVisible();

  await expect(page.getByText('Kennzahl 9460 · Einnahmen').first()).toBeVisible();
  await page.getByText(/Steuerobjekte verwalten/).click();
  await page.getByRole('button', { name: 'Bearbeiten' }).first().click();
  await expect(page.getByRole('button', { name: 'Steuerobjekt speichern' })).toBeVisible();
  await expect(page.getByLabel('Einheitswert-Aktenzeichen')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Jahr abschließen' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Jahr abschließen' })).toBeEnabled();
  await expect(page.getByRole('heading', { name: 'Steuerbereich · Bearbeitung aktiviert' })).toBeVisible();
  await page.getByText('Zurück zum Lesemodus', { exact: true }).click();
  await expect(page.locator('.tax-mode code.tax-env')).toHaveText('PARKRR_TAX_WRITES_ENABLED=false');
});

test('expense and receipt retries reuse the original expense', async ({ page }) => {
  const expenseKeys = [];
  let receiptUploads = 0;
  await mockUI(page, { role: 'admin', overrides: {
    ...activeOverrides,
    '/tax/expenses': async route => {
      expenseKeys.push(route.request().headers()['idempotency-key']);
      await route.fulfill({
        status: expenseKeys.length === 1 ? 503 : 201,
        contentType: 'application/json',
        body: JSON.stringify(expenseKeys.length === 1 ? { error: 'Antwort verloren' } : { id: 99 }),
      });
    },
    '/tax/expenses/99/receipts': async route => {
      receiptUploads++;
      await route.fulfill({
        status: receiptUploads === 1 ? 500 : 201,
        contentType: 'application/json',
        body: JSON.stringify(receiptUploads === 1 ? { error: 'Upload fehlgeschlagen' } : { id: 7 }),
      });
    },
  } });
  await page.goto(origin + '/#/taxyear');

  const entry = page.locator('details').filter({ hasText: '+ Ausgabe erfassen' });
  await entry.locator('summary').click();
  await entry.getByPlaceholder('z. B. Wartung Hallentor').fill('Retry-Test');
  await entry.getByLabel('Betrag brutto', { exact: true }).fill('10');
  await entry.getByLabel('Beleg (PDF/JPEG/PNG)', { exact: true }).setInputFiles({
    name: 'rechnung.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n'),
  });

  await entry.getByRole('button', { name: 'Ausgabe buchen' }).click();
  await expect(entry.getByRole('button', { name: 'Ausgabe buchen' })).toBeEnabled();
  expect(expenseKeys).toHaveLength(1);
  expect(expenseKeys[0]).toBeTruthy();

  await entry.getByRole('button', { name: 'Ausgabe buchen' }).click();
  await expect(entry.getByRole('button', { name: 'Beleg erneut hochladen' })).toBeEnabled();
  expect(expenseKeys).toHaveLength(2);
  expect(expenseKeys[1]).toBe(expenseKeys[0]);
  expect(receiptUploads).toBe(1);

  await entry.getByRole('button', { name: 'Beleg erneut hochladen' }).click();
  await expect.poll(() => receiptUploads).toBe(2);
  expect(expenseKeys).toHaveLength(2);
});

for (const capability of [false, undefined]) {
  test(`read-only ${capability === false ? 'explicit' : 'missing capability'} blocks all writes but permits inspection`, async ({ page }) => {
    const requests = await mockUI(page, { role: 'admin', overrides: {
      ...overrides,
      '/reports/tax-year': { ...report, write_enabled: capability },
      '/tax/expenses/1/receipts': [{ id: 7, filename: 'demo-beleg.pdf' }],
    } });
    await page.goto(origin + '/#/taxyear');
    await expect(page.getByRole('heading', { name: 'Steuerbereich · Nur lesen' })).toBeVisible();
    for (const text of ['+ Ausgabe erfassen', /Wiederkehrende Ausgaben/, /Anlageverzeichnis/, /Steuerobjekte verwalten/, 'Steuereinstellungen', /Zuflussdaten & Objekte prüfen/]) {
      await page.getByText(text, { exact: typeof text === 'string' }).click();
    }
    await expect(page.getByPlaceholder('z. B. Wartung Hallentor')).toBeVisible();
    const controls = page.locator('.tax-form-grid input, .tax-form-grid select, .tax-form-grid button, .tax-form-grid textarea');
    expect(await controls.count()).toBeGreaterThan(20);
    expect(await controls.evaluateAll(nodes => nodes.every(n => n.disabled))).toBe(true);
    for (const name of ['Jahr abschließen', '+ Beleg', 'Stornieren', 'Buchen', 'Deaktivieren', 'Speichern']) {
      await expect(page.getByRole('button', { name, exact: true })).toBeDisabled();
    }
    await page.getByRole('button', { name: 'Details ansehen' }).first().click();
    await expect(page.getByLabel('Lageadresse', { exact: true })).toHaveValue('Musterstraße 12');
    await page.getByRole('button', { name: 'Belege 1' }).click();
    await expect(page.getByRole('link', { name: 'demo-beleg.pdf' })).toHaveAttribute('href', '/api/tax/receipts/7');
    await page.getByText(/15-Tage-Regel/).click();
    await page.getByText('Unbestätigte Jahreswechsel-Zuordnung simulieren', { exact: true }).click();
    await expect(page.getByText('Einnahmen · ungeprüfte Simulation', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: /Komplettes Exportpaket/ })).toHaveAttribute('href', /rule=1/);
    // Even a synthetic submit event must not reach the normal save listener.
    await page.locator('.tax-form-grid').evaluateAll(forms => forms.forEach(form => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))));
    expect(requests.filter(r => !['GET', 'HEAD'].includes(r.method))).toEqual([]);
  });
}

for (const enabled of [false, true]) {
  test(`existing year lock stays distinct from write capability ${enabled}`, async ({ page }) => {
    await mockUI(page, { role: 'admin', overrides: {
      ...overrides, '/reports/tax-year': { ...report, write_enabled: enabled, locked: true },
    } });
    await page.goto(origin + '/#/taxyear');
    await expect(page.getByText('Abgeschlossen', { exact: true })).toBeVisible();
    if (enabled) await expect(page.getByRole('button', { name: 'Jahr entsperren' })).toBeEnabled();
    else await expect(page.getByRole('button', { name: 'Jahr entsperren' })).toBeDisabled();
    await expect(page.getByText('+ Ausgabe erfassen', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: /Komplettes Exportpaket/ })).toBeVisible();
  });
}

// Money paid in advance is booked only when its period is over. Until then the figures lack it, and the year
// cannot be closed.
const prepaid = (person, over = {}) => ({ person: 'Demo Berger ' + person, kind: 'agreement', ref_id: person, period: '2025-12',
  marked_on: '2025-12-03T00:00:00Z', amount: 45, running: true, ...over });
const answer = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** The tax year page over figures that a test can change, with what it sends to close or open the year. */
async function yearPage(page, prepaid_open, over = {}) {
  const at = { now: { ...report, write_enabled: true, prepaid_open, ...over }, next: null, sent: [] };
  await mockUI(page, { role: 'admin', overrides: { ...overrides,
    '/reports/tax-year': route => answer(route, 200, at.now),
    '/tax/years/2025/lock': route => {
      at.sent.push([route.request().method(), route.request().postDataJSON()]);
      Object.assign(at.now, at.next.now);
      return answer(route, at.next.status || 200, at.next.body);
    } } });
  await page.goto(origin + '/#/taxyear');
  return Object.assign(at, { said: await listen(page), dialog: page.locator('#confirm'),
    notice: page.locator('.tax-details').filter({ hasText: 'im Voraus bezahlte' }) });
}

test('a tax year is closed only when everything paid in advance is booked', async ({ page }) => {
  const at = await yearPage(page, [prepaid(1)]), { dialog, notice } = at;
  const close = page.getByRole('button', { name: 'Jahr abschließen' });
  await expect(notice.locator('summary')).toHaveText('Eine im Voraus bezahlte Periode noch nicht gebucht · 45,00 €');
  await expect(notice.locator('li')).toBeHidden();
  await notice.locator('summary').click();
  await expect(notice.locator('.card-meta')).toContainText('Erst danach lässt sich das Jahr abschließen.');
  await expect(notice.locator('li')).toHaveText('45,00 €Demo Berger 1 · Pauschale 2025-12 · bezahlt am 3.12.2025 · läuft noch');

  // There is nothing to decide, so the page does not ask. It says why, and looks again.
  await close.click();
  await expect(dialog).toContainText('Eine im Voraus bezahlte Periode ist noch nicht gebucht. Parkrr bucht jede Zahlung von selbst, sobald ihre Periode vorbei ist, und sieht dafür stündlich nach. Danach lässt sich das Jahr abschließen.');
  await expect(dialog.getByRole('button')).toHaveText(['Verstanden']);
  at.now.prepaid_open = [prepaid(1), prepaid(2, { kind: 'recurring', period: '2025-11', amount: 10, running: false }), prepaid(3)];
  await dialog.getByRole('button').click();
  await expect(notice.locator('summary')).toHaveText('3 im Voraus bezahlte Perioden noch nicht gebucht · 100,00 €');
  await notice.locator('summary').click();
  await expect(notice.locator('li').nth(1)).toHaveText('10,00 €Demo Berger 2 · Nebenkosten 2025-11 · bezahlt am 3.12.2025 · wird in Kürze gebucht');
  await close.click();
  await expect(dialog).toContainText('3 im Voraus bezahlte Perioden sind noch nicht gebucht.');
  at.now.prepaid_open = []; // the hourly run was there
  await dialog.getByRole('button').click();
  await expect(notice).toHaveCount(0);
  expect(at.sent).toEqual([]);

  // One was marked since: the page cannot know, so the server refuses, and the page shows it.
  at.next = { status: 409, body: { error: '2025 lässt sich noch nicht abschließen: So sagt es der Server.' }, now: { prepaid_open: [prepaid(4)] } };
  await close.click();
  await expect(dialog).toContainText('werden gegen Änderungen gesperrt.');
  await dialog.getByRole('button', { name: 'Abschließen' }).click();
  await expect.poll(at.said).toContain('2025 lässt sich noch nicht abschließen: So sagt es der Server.');
  await expect(notice.locator('summary')).toHaveText('Eine im Voraus bezahlte Periode noch nicht gebucht · 45,00 €');

  at.now.prepaid_open = [];
  await close.click();
  await dialog.getByRole('button', { name: 'Verstanden' }).click();
  await expect(notice).toHaveCount(0);
  at.next = { body: { year: 2025, locked: true }, now: { locked: true } };
  await close.click();
  await dialog.getByRole('button', { name: 'Abbrechen' }).click();
  await expect(dialog).toBeHidden();
  expect(at.sent).toHaveLength(1);
  await close.click();
  await dialog.getByRole('button', { name: 'Abschließen' }).click();
  await expect(page.getByText('Abgeschlossen', { exact: true })).toBeVisible();
  await expect.poll(at.said).toContain('Steuerjahr abgeschlossen');
  expect(at.sent).toEqual([['POST', {}], ['POST', {}]]);
});

test('the figures stay when the server cannot tell what is missing', async ({ page }) => {
  const at = await yearPage(page, null);
  await expect(page.locator('.tax-eq-total')).toBeVisible();
  await expect(page.locator('.tax-unchecked')).toHaveText('Ob in diesen Zahlen im Voraus bezahlte Perioden fehlen, ließ sich nicht prüfen. Bitte die Seite neu laden.');
  // The page cannot tell, so it asks, and the server decides.
  at.next = { status: 500, body: { error: 'Steuerjahr konnte nicht gesperrt werden' } };
  await page.getByRole('button', { name: 'Jahr abschließen' }).click();
  await at.dialog.getByRole('button', { name: 'Abschließen' }).click();
  await expect.poll(at.said).toContain('Steuerjahr konnte nicht gesperrt werden');
  await expect(page.getByRole('button', { name: 'Jahr abschließen' })).toBeVisible();
});

test('a year that was closed without a payment says so, also when it is opened', async ({ page }) => {
  const at = await yearPage(page, [prepaid(1, { running: false }), prepaid(3)], { locked: true }), { dialog, notice } = at;
  await expect(notice.locator('summary')).toHaveText('2 im Voraus bezahlte Perioden fehlen in diesem Jahr · 90,00 €');
  await expect(notice).toContainText('Ist das Jahr wieder entsperrt, bucht Parkrr jede Zahlung nach, deren Periode vorbei ist.');
  await expect(notice.locator('li')).toHaveText([/bezahlt am 3\.12\.2025$/, /bezahlt am 3\.12\.2025 · läuft noch$/]);
  await expect(notice.locator('li').first()).toBeVisible();

  at.next = { body: { year: 2025, locked: false }, now: { locked: false } };
  await page.getByRole('button', { name: 'Jahr entsperren' }).click();
  await expect(dialog).toContainText('Danach sind wieder Änderungen an Buchungen und Zuflussdaten möglich.');
  await dialog.getByRole('button', { name: 'Entsperren' }).click();
  await expect(notice.locator('summary')).toHaveText('2 im Voraus bezahlte Perioden noch nicht gebucht · 90,00 €');
  await notice.locator('summary').click();
  await expect(notice.locator('li')).toHaveText([/· wird in Kürze gebucht$/, /· läuft noch$/]);
  await expect.poll(at.said).toContain('Steuerjahr entsperrt');
  expect(at.sent).toEqual([['DELETE', null]]);
});

test.describe('west of UTC', () => {
  test.use({ timezoneId: 'America/New_York' });

  test('the tax year shows every day as it is', async ({ page }) => {
    await mockUI(page, { role: 'admin', overrides: { ...overrides, '/reports/tax-year': { ...report, prepaid_open: [prepaid(1)] } } });
    await page.goto(origin + '/#/taxyear');
    await expect(page.locator('.tax-shift li').filter({ hasText: 'Demo Berger 1 · Pauschale 2025-12' })).toContainText('bezahlt am 3.12.2025');
    await expect(page.locator('.tax-shift li').filter({ hasText: 'Periode 2025-12' })).toContainText('8.1.2026');
    await expect(page.locator('.tax-ledger-row').filter({ hasText: 'Demo Müller 3' })).toContainText('Buchung 4.11.2025');
  });
});

test('without write access the page states what a year lacks and offers nothing', async ({ page }) => {
  let locked = true;
  await mockUI(page, { role: 'admin', overrides: { ...overrides,
    '/reports/tax-year': route => answer(route, 200, { ...report, locked, prepaid_open: [prepaid(1, { running: false })] }) } });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const notice = page.locator('.tax-details').filter({ hasText: 'im Voraus bezahlte' });
  for (const width of [320, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(origin + '/#/taxyear');
    await expect(notice.locator('summary')).toHaveText('Eine im Voraus bezahlte Periode fehlt in diesem Jahr · 45,00 €');
    await expect(notice.locator('.card-meta')).toHaveText('Das Jahr wurde abgeschlossen, bevor das Geld gebucht war.');
    await expect(notice.locator('li')).toHaveText('45,00 €Demo Berger 1 · Pauschale 2025-12 · bezahlt am 3.12.2025');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
      const results = await new AxeBuilder({ page }).include('.route-view').withTags(['wcag2a', 'wcag2aa', 'wcag22aa']).analyze();
      expect(results.violations.filter(v => ['serious', 'critical'].includes(v.impact))).toEqual([]);
    }
  }
  locked = false;
  await page.reload();
  await expect(notice.locator('summary')).toHaveText('Eine im Voraus bezahlte Periode noch nicht gebucht · 45,00 €');
  await notice.locator('summary').click();
  await expect(notice.locator('.card-meta')).toHaveText(/als bezahlt markiert wurde\.$/);
  expect(errors).toEqual([]);
});

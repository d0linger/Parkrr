// Kleine Fehler aus der Prüfung vom Dezember 2026. Synthetische Antworten, kein Backend.
const { test, expect } = require('@playwright/test');
const { mockUI, origin } = require('./helpers/ui-fixture');
const { overrides } = require('./helpers/overhaul-fixture');

test.use({ serviceWorkers: 'block', locale: 'de-DE', timezoneId: 'Europe/Vienna' });
test.beforeEach(async ({ page }) => { await page.emulateMedia({ reducedMotion: 'reduce' }); });
const idle = (page) => expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');

test('a browser that blocks its storage still shows the page, and the theme can be switched', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('blocked', 'SecurityError'); } }); });
  await mockUI(page);
  await page.goto(origin + '/#/persons');
  await idle(page);
  await expect(page.locator('#page')).toContainText('Berger');
  await page.locator('#theme-btn').click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', /dark|light/);
});

// Beträge sieht der Hallendienst nicht; der Server lehnt sie mit 403 ab. Dann fragt die App auch nicht danach.
test('hall staff: no page asks for amounts, and nothing about amounts is offered', async ({ page }) => {
  const refused = [];
  const forbidden = (route) => { refused.push(new URL(route.request().url()).pathname); return route.fulfill({ status: 403, json: { error: 'insufficient permissions' } }); };
  await mockUI(page, { role: 'hallendienst', overrides: Object.fromEntries(['/persons/outstanding', '/invoices/overdue', '/persons/1/deposits', '/vehicles/1/rate-changes',
    '/vehicles/1/months', '/charges', '/persons/1/recurring', '/waitlist'].map((path) => [path, forbidden])) });
  await page.goto(origin + '/#/persons?owed=1');
  await idle(page);
  await expect(page.locator('#page .pcard')).toHaveCount(24);
  await expect(page.getByRole('button', { name: 'Nur offen' })).toHaveCount(0);
  await expect(page.locator('#page select[aria-label="Sortierung"] option')).toHaveText(['Name A–Z', 'Name Z–A', 'Neueste zuerst']);
  await expect(page.locator('#toast')).toBeHidden();
  await page.goto(origin + '/#/vehicles');
  await idle(page);
  await expect(page.locator('#page select[aria-label="Sortierung"] option')).toHaveText(['Neueste zuerst', 'Bezeichnung']);
  await page.goto(origin + '/#/vehicles/1');
  await idle(page);
  await page.getByRole('button', { name: '+ Protokoll' }).click();
  await expect(page.locator('#modal')).toBeVisible();
  await page.locator('#modal-cancel').click();
  await page.keyboard.press('Control+k');
  await page.locator('#cmdk input').fill('warteliste');
  await expect(page.locator('#cmdk')).not.toContainText('Interessenten');
  expect(refused).toEqual([]);
});

const portalSummary = { person_name: 'Demo Berger', operator_name: 'Demo Halle', open_total: 0, invoices: [], vehicles: [{ id: 1, label: 'Demo Wohnmobil', status: 'stored', end_date: '2026-11-30' }] };
async function portal(page, answers) {
  await mockUI(page, { overrides: { '/portal/summary': portalSummary, ...answers } });
  await page.goto(origin + '/#/portal/demo');
  await expect(page.locator('#portal-view')).toHaveAttribute('aria-busy', 'false');
}

test('portal: when every slot is taken it says so instead of asking for a date the server refuses', async ({ page }) => {
  await portal(page, { '/portal/pickup-slots': { active: true, slots: [] } });
  await page.getByText('Abholung anmelden').click();
  await expect(page.locator('.portal-request').nth(1)).toContainText('Zurzeit sind keine Abholtermine frei');
  await expect(page.locator('.portal-request').nth(1).getByRole('button', { name: 'Absenden' })).toHaveCount(0);
});

test('portal: without slots a date can be wished for, and a sent form is empty again', async ({ page }) => {
  const sent = [];
  let release;
  const answer = new Promise((resolve) => { release = resolve; });
  await portal(page, { '/portal/pickup-slots': { active: false, slots: [] },
    '/portal/requests': async (route) => { sent.push(route.request().postDataJSON()); await answer; return route.fulfill({ status: 201, json: { status: 'eingereicht', id: sent.length } }); } });
  await page.getByText('Einlagerung verlängern').click();
  const box = page.locator('.portal-request').nth(2), send = box.getByRole('button', { name: 'Absenden' });
  await page.getByLabel('Verlängern bis').fill('2027-03-31');
  await send.click();
  await expect(page.getByLabel('Verlängern bis')).toBeDisabled(); // a change made now would be lost
  release();
  await expect(page.getByLabel('Verlängern bis')).toHaveValue('');
  await expect(page.getByLabel('Verlängern bis')).toBeEnabled();
  await send.click();
  expect(sent).toHaveLength(1);
  await page.getByText('Abholung anmelden').click();
  await expect(page.getByLabel('Wunschtermin')).toBeVisible();
});

test('portal in English: slots and end dates are written like every other date there', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('parkrr_portal_lang', 'en'));
  await portal(page, { '/portal/pickup-slots': { active: true, slots: [{ date: '2026-10-24', time: '09:00', free: 1 }] } });
  await expect(page.locator('.portal-request').nth(1).locator('option')).toHaveText(['Please choose', 'Sat, 24.10. 09:00']);
  await expect(page.locator('.portal-request').nth(2).locator('option')).toHaveText('Demo Wohnmobil (30.11.2026)');
});

test('renaming a garage or hall and calling it off leaves the page as it is', async ({ page }) => {
  const hall = { id: 7, garage_id: 1, name: 'Halle Nord', spot_count: 0, geometry: { floor: [[0, 0], [10, 0], [10, 8], [0, 8]] } };
  const requests = await mockUI(page, { overrides: { '/garages': [{ id: 1, name: 'Hof', hall_count: 1 }], '/garages/1/halls': [hall] } });
  for (const route of ['garages', 'garage/1']) {
    await page.goto(origin + '/#/' + route);
    await idle(page);
    await page.evaluate(() => { document.querySelector('#page').firstElementChild.dataset.same = '1'; });
    await page.getByRole('button', { name: /umbenennen$/ }).first().click();
    await page.locator('#modal-cancel').click();
    await expect(page.locator('#modal')).toBeHidden();
    await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
    await expect(page.locator('#page > [data-same]')).toHaveCount(1);
  }
  expect(requests.filter((r) => r.path === '/garages')).toHaveLength(2);
});

test('typing in the list search and leaving at once does not search the page left behind', async ({ page }) => {
  await mockUI(page);
  await page.goto(origin + '/#/persons');
  await idle(page);
  await page.locator('#page .search').fill('gruber');
  await page.evaluate(() => { location.hash = '#/vehicles'; });
  await idle(page);
  await page.evaluate(() => new Promise((r) => setTimeout(r, 300)));
  await page.evaluate(() => { location.hash = '#/persons'; });
  await expect(page.locator('#page .pcard')).toHaveCount(24);
  await expect(page.locator('#page .search')).toHaveValue('');
});

test('payment: a charge dated ahead is not counted by itself and starts unticked', async ({ page }) => {
  const sent = [];
  await mockUI(page, { overrides: { ...overrides, '/persons/1/open-items': [
    { kind: 'charge', id: 4, label: 'Strom', owed: 10 }, { kind: 'charge', id: 5, label: 'Folie', owed: 80, due_from: '2027-08-01' }],
  '/persons/1/payments': (route) => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] });
    sent.push(JSON.parse(route.request().postData())); return route.fulfill({ status: 201, json: { id: 1, settled: 1 } });
  } } });
  await page.goto(origin + '/#/person/1');
  await idle(page);
  await page.getByRole('button', { name: /Zahlung erfassen|\+ Zahlung/ }).first().click();
  const modal = page.locator('#modal');
  await modal.locator('#f_amount').fill('100');
  await expect(modal.locator('.alloc-foot')).toContainText('Guthaben 90,00');
  await modal.locator('.alloc-auto').click();
  await expect(modal.locator('.alloc-item')).toContainText(['Strom', 'Folie (ab 1.8.2027)']);
  await expect(modal.locator('.alloc-item input')).toHaveCount(2);
  await expect(modal.locator('.alloc-item input').nth(0)).toBeChecked();
  await expect(modal.locator('.alloc-item input').nth(1)).not.toBeChecked();
  await modal.getByRole('button', { name: 'Speichern' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0].allocations).toEqual([{ kind: 'charge', id: 4 }]);
});

const base = { person_id: 1, person_name: 'Demo Berger 1', category_id: 1, billing_period: 'monthly', rate: 85, effective_rate: 85, accrued_cost: 0, start_date: '2025-11-01' };
test.describe('late in the evening', () => {
  test('„Endet bald“ counts whole days: today and the thirtieth day are in, the next is not', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-16T22:30:00Z')); // in Wien schon der 17.
    const ends = ['2026-10-16', '2026-10-17', '2026-11-16', '2026-11-17'];
    const row = (d, i, status, label = 'Bis ' + d) => ({ ...base, id: i + 1, label, license_plate: 'E-' + i, status, end_date: d + 'T00:00:00Z' });
    await mockUI(page, { overrides: { '/vehicles': [...ends.map((d, i) => row(d, i, 'stored')),
      row('2026-10-30', 8, 'collected', 'Schon abgeholt'), row('2026-10-30', 9, 'cancelled', 'Storniert')] } });
    await page.goto(origin + '/#/vehicles?ending=30');
    await idle(page);
    const text = page.locator('#page');
    await expect(text).toContainText('Bis 2026-10-17');
    await expect(text).toContainText('Bis 2026-11-16');
    await expect(text).not.toContainText('Bis 2026-10-16');
    await expect(text).not.toContainText('Bis 2026-11-17');
    await expect(text).not.toContainText('E-8');
    await expect(text).not.toContainText('E-9');
  });

  test('season change: a vehicle without plate and name is offered although another nameless one is stored', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-16T10:00:00Z'));
    await mockUI(page, { overrides: { '/vehicles': [
      { ...base, id: 1, label: '', license_plate: '', status: 'collected', end_date: '2026-04-15', archived: true },
      { ...base, id: 2, label: '', license_plate: '', status: 'stored', end_date: null, category_id: 2 },
    ] } });
    await page.goto(origin + '/#/vehicles');
    await idle(page);
    await page.getByRole('button', { name: 'Saisonwechsel' }).click();
    await expect(page.locator('#modal .remind-row')).toHaveCount(1);
  });
});

test('search fields find ß by ss and umlauts by their vowel, and mark the right letters', async ({ page }) => {
  await page.setViewportSize({ width: 1400, height: 900 });
  const persons = [{ id: 1, first_name: 'Jörg', last_name: 'Großmann', email: '', phone: '' }, { id: 2, first_name: 'Eva', last_name: 'Weiß', email: '', phone: '' }];
  await mockUI(page, { overrides: { ...overrides, '/persons': persons, '/categories': [{ id: 1, name: 'Großes Boot' }, { id: 2, name: 'Kleinboot' }] } });
  await page.goto(origin + '/#/persons/1');
  await idle(page);
  await page.locator('.reg-filter').fill('grossm');
  await expect(page.locator('.reg-row')).toHaveCount(1);
  await page.locator('.reg-filter').fill('jorg');
  await expect(page.locator('.reg-row')).toHaveText(/Großmann/);
  await page.goto(origin + '/#/vehicles');
  await idle(page);
  await page.getByRole('button', { name: '+ Gefährt' }).click();
  const field = page.locator('#modal [role=combobox]').first();
  await field.click();
  await field.fill('rosses');
  await expect(page.locator('#modal .combo-option')).toHaveCount(1);
  await expect(page.locator('#modal .combo-option mark')).toHaveText('roßes');
});

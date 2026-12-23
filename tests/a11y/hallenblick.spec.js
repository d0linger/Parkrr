// Hallenblick (Dezember 2026): Übersicht, Personen- und Gefährtseite nach dem gewählten
// Entwurf. Synthetische Antworten, kein Backend, keine Betreiberdaten. Die Summen sind von
// Hand gerechnet und müssen in der Oberfläche exakt wieder herauskommen.
const { test, expect } = require('@playwright/test');
const AxeBuilder = require('@axe-core/playwright').default;
const { mockUI, origin } = require('./helpers/ui-fixture');
const { overrides } = require('./helpers/overhaul-fixture');

test.use({ serviceWorkers: 'block' });
test.beforeEach(async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-12-10T12:00:00Z'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => { localStorage.setItem('parkrr-veh', '0'); });
});

const cents = text => Math.round(Number(String(text).replace(/[^\d,-]/g, '').replace(',', '.')) * 100);
const seasonal = [612.4, 598.1, 455.2, 310.54, 0, 0, 0, 0, 0, 456.29, 519.17, 61.45];
const overview = {
  year: 2026, current_year: 2026, as_of: '2026-12-10', available_years: [2025, 2026], has_year_data: true, previous_year_has_data: true,
  total_persons: 8, active_vehicles: 10, total_vehicles: 18, total_categories: 6, outstanding_total: 526.91,
  accrued_this_year: 3013.15, accrued_prev_year: 1154.23, accrued_prev_full: 1501.29, paid_total: 2486.24, paid_flagged_active: 4,
  payments_this_year: 2486.24, payments_total: 3987.53, revenue_by_month: seasonal, charges_by_month: [0, 15, 15, 90, 0, 0, 0, 0, 0, 25, 15, 45],
  status_counts: { reserved: 2, stored: 8, collected: 8 },
  top_outstanding: [{ person_id: 2, name: 'Demo Brandstätter', outstanding: 268.22 }, { person_id: 4, name: 'Demo Egger', outstanding: 150.81 }],
};
const inv = (id, number, issued, due, total, paid, status) => ({ id, person_id: 1, number, issued_on: issued, due_on: due, total,
  paid_amount: paid, open_amount: Math.round((total - paid) * 100) / 100, status, kleinunternehmer: true, positions: [] });
const invoices = [inv(34, '2026-0034', '2026-12-01', '2026-12-15', 130, 0, 'offen'), inv(30, '2026-0030', '2026-11-01', '2026-11-15', 96.29, 0, 'offen'),
  inv(26, '2026-0026', '2026-05-01', '2026-05-15', 153.33, 153.33, 'bezahlt'), inv(7, '2025-0007', '2025-12-01', '2025-12-15', 130, 130, 'bezahlt')];
// 1.072,84 + 70,00 − 874,62 = 268,22 = 96,29 (überfällig) + 130,00 + 41,93 (noch nicht verrechnet)
const stats = { person_name: 'Demo Brandstätter', year: 2026, balance: 268.22, total_accrued: 1072.84, total_charges: 70, total_paid: 874.62,
  payments_year: 673.33, payments_total: 874.62, invoiced_open: 226.29, agreements: [], recurring_charges: [], years: [], monthly_accrued: Array(12).fill(0) };
// 60 €/Monat ab 15. Oktober: 60·17/31 = 32,90 + 60,00 + 60·10/31 = 19,35 = 112,25; Rest 60·21/31 = 40,65
const months = { vehicle_id: 1, as_of: '2026-12-10', flat_rate: false, accrued: 112.25, months: [
  { month: '2026-10', from: '2026-10-15', to: '2026-10-31', days: 17, days_in_month: 31, cost: 32.9, running: false },
  { month: '2026-11', from: '2026-11-01', to: '2026-11-30', days: 30, days_in_month: 30, cost: 60, running: false },
  { month: '2026-12', from: '2026-12-01', to: '2026-12-10', days: 10, days_in_month: 31, cost: 19.35, running: true }],
  rest: { kind: 'forecast', from: '2026-12-11', until: '2026-12-31', total: 40.65, months: [{ month: '2026-12', cost: 40.65 }] } };
const fleet = overrides['/vehicles'].map((v, i) => i ? v : { ...v, accrued_cost: 112.25, end_date: null, reserved_from: null });

async function open(page, route, extra = {}, { role = 'admin', width = 1440, before = async () => {} } = {}) {
  await page.setViewportSize({ width, height: 900 });
  const requests = await mockUI(page, { role, overrides: { ...overrides, '/overview': overview, '/vehicles': fleet,
    '/persons/1/stats': stats, '/persons/1/invoices': invoices, '/vehicles/1/months': months, ...extra } });
  await before();
  await page.goto(origin + '/#/' + route);
  await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
  return requests;
}
const noWrites = requests => expect(requests.filter(r => r.method !== 'GET').map(r => r.path)).toEqual([]);
const seriousAxe = async (page, include) => (await new AxeBuilder({ page }).include(include).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze())
  .violations.filter(v => ['serious', 'critical'].includes(v.impact)).map(v => v.id);

test('overview: one lead figure, marker pips, period brackets with their sums, status as one bar', async ({ page }) => {
  const requests = await open(page, 'dashboard');
  const kpis = page.locator('.dash-kpis');
  await expect(kpis.locator('.kfig-lead .kfig-v')).toHaveText(/3\.013,15/);
  await expect(kpis.locator('.kfig-flag .pips')).toHaveAttribute('aria-label', '4 von 10 aktiven Gefährten als bezahlt markiert');
  await expect(kpis.locator('.kfig-flag .pips i.on')).toHaveCount(4);
  // Jänner bis April 612,40 + 598,10 + 455,20 + 310,54 = 1.976,24; Oktober bis Dezember 456,29 + 519,17 + 61,45 = 1.036,91 (bisher)
  const chart = page.locator('.revenue-chart');
  await expect(chart.locator('.revenue-span-range')).toHaveText(['Jän.–Apr.', 'Okt.–Dez.']);
  await expect(chart.locator('.revenue-span-label')).toHaveText([/^1\.976,24\s*€$/, /^1\.036,91\s*€ bisher$/]);
  await expect(chart.locator('.revenue-gap')).toHaveText('kein Umsatz');
  await expect(chart.locator('.revenue-caption')).toContainText(/davon Zusatzkosten · 205,00\s*€ im Jahr/);
  await expect(chart.locator('.revenue-bar-now')).toHaveCount(2);
  const plot = chart.getByRole('group', { name: /Pfeiltasten wechseln/ });
  await plot.focus();
  await plot.press('End');
  await expect(chart.locator('.revenue-readout')).toContainText('Dezember');
  await expect(chart.locator('.revenue-readout .is-lead')).toContainText(/61,45\s*€ Aufgelaufen/);
  await expect(page.locator('.sbar')).toHaveAttribute('aria-label', '10 aktive Gefährte: 2 reserviert, 8 eingelagert');
  await expect(page.locator('.sbar .sb')).toHaveText(['2', '8']);
  await page.locator('.dash-status .st-row', { hasText: 'abgeholt' }).click();
  await expect(page).toHaveURL(/#\/vehicles\?status=collected&archived=1$/);
  noWrites(requests);
});

test('overview: a year-round business gets no brackets', async ({ page }) => {
  await open(page, 'dashboard', { '/overview': { ...overview, revenue_by_month: [...Array(11).fill(400), 120] } });
  await expect(page.locator('.revenue-chart .revenue-bar-actual')).toHaveCount(12);
  await expect(page.locator('.revenue-span, .revenue-gap')).toHaveCount(0);
});

for (const [width, theme] of [[1440, 'light'], [390, 'dark']]) {
  test(`person balance is one composed whole that adds up to the balance at ${width}px ${theme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    const requests = await open(page, 'persons/1', {}, { width });
    const card = page.locator('.bal-card');
    await expect(card.locator('.bal-hero-num')).toHaveText(/268,22/);
    // Älteste offene Rechnung zuerst, die überfällige schraffiert, dann der unverrechnete Rest.
    const legend = card.locator('.cleg li');
    await expect(legend).toHaveCount(3);
    await expect(legend.nth(0)).toContainText('Rechnung 2026-0030');
    await expect(legend.nth(0)).toContainText('überfällig seit 15.11.2026');
    await expect(legend.nth(1)).toContainText('Rechnung 2026-0034');
    await expect(legend.nth(2)).toContainText('Noch nicht verrechnet');
    const parts = await card.locator('.cleg b').allTextContents();
    expect(parts.map(cents)).toEqual([9629, 13000, 4193]);
    expect(parts.map(cents).reduce((a, b) => a + b)).toBe(26822);
    await expect(card.locator('.cbar .cb')).toHaveCount(3);
    await expect(card.locator('.cbar .cb.is-late')).toHaveCount(1);
    // Die Gleichung: Miete + Zusatzkosten − Eingegangen = Saldo
    const figs = await card.locator('.bal-figs .fig-v').allTextContents();
    expect(figs.map(cents)).toEqual([107284, 7000, 87462, 26822]);
    await expect(card.locator('.fig-op')).toHaveText(['+', '−', '=']);
    await legend.nth(0).getByRole('link').click();
    await expect(page).toHaveURL(/#\/invoices\/30$/);
    await page.goBack();
    await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false');
    // Rechnungen nach Jahr; das abgeschlossene Vorjahr ist eingeklappt.
    await expect(page.locator('.inv-year .inv-year-h').first()).toContainText('2026');
    const fold = page.locator('details.inv-year-fold');
    await expect(fold).toHaveCount(1);
    await expect(fold.locator('summary')).toContainText(/2025.*1 Rechnung · 130,00\s*€ · nichts offen/);
    expect(await seriousAxe(page, '.bal-card')).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    noWrites(requests);
  });
}

test('person balance: open invoices above the balance draw no bar and say why', async ({ page }) => {
  await open(page, 'persons/1', { '/persons/1/stats': { ...stats, balance: 150, total_paid: 992.84, payments_total: 992.84 } });
  const card = page.locator('.bal-card');
  await expect(card.locator('.cbar')).toHaveCount(0);
  await expect(card).toContainText('weil Zahlungen noch keiner Rechnung zugeordnet sind');
});

test('overview chart: the running month is the server\'s business month, not the browser\'s', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-20T12:00:00Z'));
  await open(page, 'dashboard');
  const plot = page.locator('.revenue-chart').getByRole('group', { name: /Pfeiltasten wechseln/ });
  await plot.focus();
  await plot.press('End');
  await expect(page.locator('.revenue-chart .revenue-readout')).toContainText('Dezember');
  await expect(page.locator('.revenue-chart .revenue-readout .is-lead')).toContainText(/61,45\s*€ Aufgelaufen/);
});

test('vehicle: rent per month adds up to the accrued figure, the rest of the year is labelled', async ({ page }) => {
  const requests = await open(page, 'vehicles/1');
  const record = page.locator('.veh-record');
  await expect(record.locator('.dfig-lead .dfig-v')).toHaveText(/112,25/);
  await expect(record.locator('.dfig-lead .dfig-n')).toHaveText(/davon 19,35\s*€ im laufenden Monat/);
  const rows = record.locator('.vm-row');
  await expect(rows).toHaveCount(3);
  const values = (await rows.locator('.vm-v').allTextContents()).map(cents);
  expect(values).toEqual([3290, 6000, 1935]);
  expect(values.reduce((a, b) => a + b)).toBe(cents(await record.locator('.dfig-lead .dfig-v').textContent()));
  await expect(rows.nth(0)).toContainText('17 von 31 Tagen');
  await expect(rows.nth(1)).toContainText('ganzer Monat');
  await expect(rows.nth(2)).toContainText(/läuft, noch nicht abgeschlossen · Prognose bis 31\.12\.: \+40,65\s*€/);
  await expect(rows.nth(2).locator('.vm-now')).toHaveCount(1);
  await expect(rows.nth(2).locator('.vm-fc')).toHaveCount(1);
  await expect(record.locator('.vm-legend')).toContainText('laufender Monat');
  await expect(page.locator('.veh-dims .specs dd')).toHaveText(['6,0 m', '2,4 m', '2,7 m', '3,00 t']);
  expect(await seriousAxe(page, '.veh-record')).toEqual([]);
  noWrites(requests);
});

test('vehicle: the running month and the forecast stay open, only earlier accrued months fold away', async ({ page }) => {
  const full = month => ({ month, from: month + '-01', to: month + '-28', days: 28, days_in_month: 28, cost: 60, running: false });
  const accrued = ['2025-11', '2025-12', '2026-01', '2026-02', '2026-03', '2026-04', '2026-05'].map(full);
  accrued.push({ month: '2026-06', from: '2026-06-01', to: '2026-06-10', days: 10, days_in_month: 30, cost: 20, running: true });
  const ahead = ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].map(month => ({ month, cost: 60 }));
  await open(page, 'vehicles/1', { '/vehicles/1/months': { vehicle_id: 1, as_of: '2026-06-10', flat_rate: false, accrued: 440, months: accrued,
    rest: { kind: 'forecast', from: '2026-06-11', until: '2026-12-31', total: 400, months: [{ month: '2026-06', cost: 40 }, ...ahead] } } });
  const box = page.locator('.veh-record .vmonths');
  await expect(box.locator('.vm-older summary')).toHaveText('Frühere Monate (2)');
  await expect(box.locator('.vm-older .vm-row .vm-m')).toHaveText([/^November/, /^Dezember/]);
  const open_ = box.locator(':scope > .vm-rows > .vm-row');
  await expect(open_).toHaveCount(12);
  await expect(open_.nth(5)).toContainText('läuft, noch nicht abgeschlossen');
  await expect(open_.nth(11).locator('.vm-m')).toHaveText(/^Dezember\s*2026/);
});

test('vehicle: a failed month read is said, never shown as no rent', async ({ page }) => {
  await open(page, 'vehicles/1', { '/vehicles/1/months': route => route.fulfill({ status: 503, json: { error: 'nicht verfügbar' } }) });
  const record = page.locator('.veh-record');
  await expect(record.locator('.dfig-lead .dfig-v')).toHaveText(/112,25/);
  await expect(record.locator('.vm-row')).toHaveCount(0);
  await expect(record).toContainText('Die Monatswerte konnten nicht geladen werden.');
});

test('vehicle: a reservation shows its scenario', async ({ page }) => {
  await open(page, 'vehicles/1', { '/vehicles/1/months': { vehicle_id: 1, as_of: '2026-12-10', flat_rate: false, accrued: 0, months: [],
    rest: { kind: 'reservation', from: '2026-12-18', until: '2026-12-31', total: 20.32, months: [{ month: '2026-12', cost: 20.32 }] } } });
  const row = page.locator('.veh-record .vm-row');
  await expect(row).toHaveCount(1);
  await expect(row.locator('.vm-v')).toContainText('–');
  await expect(row).toContainText(/Szenario ab Ankunft bis 31\.12\.: 20,32\s*€/);
  await expect(row.locator('.vm-res')).toHaveCount(1);
});

test('vehicle: a flat-rate vehicle shows no months of its own', async ({ page }) => {
  await open(page, 'vehicles/1', { '/vehicles': fleet.map((v, i) => i ? v : { ...v, flat_rate_covered: true, flat_rate_active: true, uncovered_cost: 0 }) });
  await expect(page.locator('.veh-record .dfig-lead .dfig-v')).toHaveText('über Pauschale');
  await expect(page.locator('.veh-record .vm-row')).toHaveCount(0);
  await expect(page.locator('.veh-record')).toContainText('Abgerechnet über die Pauschale');
});

test('vehicle: the hall service sees the record without any amount', async ({ page }) => {
  await open(page, 'vehicles/1', {}, { role: 'hallendienst' });
  await expect(page.locator('.veh-record h3')).toHaveText('Stammdaten');
  await expect(page.locator('.veh-record .dfigs, .veh-record .vmonths')).toHaveCount(0);
  await expect(page.locator('.veh-record')).not.toContainText('€');
});

test('register: the list of its kind stays beside the open record from 1200 px, filterable', async ({ page }) => {
  const requests = await open(page, 'vehicles/1');
  const register = page.getByRole('navigation', { name: 'Gefährte · Register' });
  await expect(register).toBeVisible();
  const current = register.locator('[aria-current="page"]');
  await expect(current).toHaveCount(1);
  await expect(current).toContainText('Demo Wohnmobil 1');
  await expect(register.locator('.reg-row')).toHaveCount(12);
  await register.getByRole('searchbox', { name: 'Gefährte filtern' }).fill('wohnmobil 1');
  await expect(register.locator('.reg-row')).toHaveCount(4);
  await expect(register.locator('.reg-count')).toHaveText('4 von 12');
  // Ordered with numbers, not character by character: 10, 11, 12 after 1.
  await expect(register.locator('.reg-row .reg-t')).toHaveText([/^Demo Wohnmobil 1(?!\d)/, /^Demo Wohnmobil 10/, /^Demo Wohnmobil 11/, /^Demo Wohnmobil 12/]);
  await register.locator('.reg-row', { hasText: 'Demo Wohnmobil 10' }).click();
  await expect(page).toHaveURL(/#\/vehicles\/10$/);
  await expect(page.locator('.detail-head h2')).toHaveText('Demo Wohnmobil 10');
  await expect(page.getByRole('navigation', { name: 'Gefährte · Register' }).getByRole('searchbox')).toHaveValue('wohnmobil 1');
  // The record comes first for keyboard and screen readers: head and record card precede the register.
  expect(await page.evaluate(() => {
    const view = document.querySelector('#page > .route-view'), register = view.querySelector('.register');
    return ['.detail-head', '.veh-record'].every(sel => !!(view.querySelector(sel).compareDocumentPosition(register) & Node.DOCUMENT_POSITION_FOLLOWING));
  })).toBe(true);
  expect(await seriousAxe(page, '.register')).toEqual([]);
  noWrites(requests);

  await open(page, 'persons/1');
  const people = page.getByRole('navigation', { name: 'Personen · Register' });
  await expect(people.locator('[aria-current="page"]')).toContainText('Demo Berger 1');
  await expect(people.locator('.reg-row').first().locator('.reg-r')).toBeVisible();
});

test('register: a failed balance read shows no settled label', async ({ page }) => {
  await open(page, 'persons/1', { '/persons/outstanding': route => route.fulfill({ status: 503, json: { error: 'nicht verfügbar' } }) });
  const people = page.getByRole('navigation', { name: 'Personen · Register' });
  await expect(people.locator('.reg-row').first()).toBeVisible();
  await expect(people.locator('.reg-r')).toHaveCount(0);
});

test('register: none on a phone, and no extra list request for it', async ({ page }) => {
  const requests = await open(page, 'persons/1', {}, { width: 390 });
  await expect(page.locator('.register')).toHaveCount(0);
  expect(requests.filter(r => r.path === '/persons/outstanding')).toEqual([]);
});

test('vehicle: the location is a small floor plan with this vehicle highlighted, a way into the planner', async ({ page }) => {
  const requests = await open(page, 'vehicles/1', { '/vehicles': fleet.map((v, i) => i ? v : { ...v, hall_id: 1, hall_name: 'Halle Nord' }) });
  const spot = page.locator('.veh-record a.veh-spot');
  await expect(spot).toHaveAttribute('href', '#/hall/1');
  await expect(spot.locator('.plan-mini-floor')).toHaveCount(1);
  await expect(spot.locator('.plan-mini-veh.is-own')).toHaveCount(1);
  await expect(spot.getByRole('img')).toHaveAttribute('aria-label', 'Grundriss Halle Nord: 1 Gefährt platziert, Demo Wohnmobil 1 hervorgehoben');
  // The plan surface stays dark in both themes.
  for (const theme of ['light', 'dark']) {
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, theme);
    expect(await spot.locator('svg').evaluate(n => getComputedStyle(n).backgroundColor)).toBe('rgb(7, 13, 20)');
  }
  expect(await seriousAxe(page, '.veh-record')).toEqual([]);
  noWrites(requests);
});

test('vehicle: an unplaced vehicle shows no floor plan', async ({ page }) => {
  await open(page, 'vehicles/1');
  await expect(page.locator('.veh-spot')).toHaveCount(0);
});

// Hall miniatures from /occupancy: one read per page, outline plus footprints.
// Halle Nord: 126 m² ohne die 14 m² Fahrstraße, belegt 39,8 m².
const hallGeometry = { Wm: 14, Hm: 9, shape: 'rect', floor: [[0, 0], [14, 0], [14, 9], [0, 9]] };
const occupancyWithPlan = { active: 12, placed: 2, trend: [], halls: [{ hall_id: 1, name: 'Halle Nord', garage_name: 'Standort Nord',
  placed: 2, geometry: hallGeometry, excl: [{ kind: 'lane', x: 0, y: 4, w: 14, h: 1 }, { kind: 'stell', x: 1, y: 1, w: 6, h: 2.4 }], spots: [
    { vehicle_id: 1, geometry: { x: 1, y: 1, w: 6, h: 2.4 } }, { vehicle_id: 2, geometry: { x: 8, y: 1, w: 5, h: 2.2 } },
    { vehicle_id: null, geometry: { x: 1, y: 5, w: 6, h: 2.4 } }] }] };
const placedFleet = fleet.map((v, i) => i < 2 ? { ...v, spot_id: i + 1, hall_id: 1, hall_name: 'Halle Nord' } : v);

test('overview: every hall row carries its floor plan with the placed vehicles', async ({ page }) => {
  const requests = await open(page, 'dashboard', { '/occupancy': occupancyWithPlan });
  const row = page.getByRole('button', { name: /^Halle Nord \(Standort Nord\) im Planer öffnen, 36 % belegt, 40 m² von 112 m², 2 Gefährte$/ });
  const mini = row.locator('svg.occ-mini');
  await expect(mini).toHaveAttribute('aria-hidden', 'true');
  await expect(mini.locator('.plan-mini-floor')).toHaveCount(1);
  await expect(mini.locator('.plan-mini-veh')).toHaveCount(2);
  await expect(mini.locator('.plan-mini-free')).toHaveCount(1);
  await expect(mini.locator('.is-own')).toHaveCount(0);
  await expect(row.locator('.bar-val')).toHaveText('36 %');
  // Alles in der Karte aus einer Antwort: die Zahlen können sich nicht widersprechen.
  expect(requests.filter(r => r.path === '/occupancy')).toHaveLength(1);
  noWrites(requests);
});

test('overview: without the module that works out the areas everything else is there, and it can be asked for again', async ({ page }) => {
  let blocked = true;
  const overviewOf = (route) => route.fulfill({ json: { ...overview, year: Number(new URL(route.request().url()).searchParams.get('year')) || 2026 } });
  await open(page, 'dashboard', { '/occupancy': occupancyWithPlan, '/overview': overviewOf }, { before: () => page.route('**/js/plan-core.js*', route => (blocked ? route.abort() : route.fallback())) });
  const row = page.locator('.dash-occrow'), notice = page.locator('.load-notice', { hasText: 'Flächenauslastung' });
  await expect(row).toHaveAccessibleName(/2 Gefährte, Fläche nicht geladen$/);
  await expect(row.locator('.bar-val')).toHaveText('2');
  await expect(row.locator('.plan-mini-veh')).toHaveCount(2);
  await expect(page.getByRole('heading', { name: 'Export (CSV)' })).toBeVisible();
  await expect(notice).toBeVisible();
  const year = page.getByRole('combobox', { name: 'Dashboard-Jahr' });
  await year.selectOption('2025');
  await expect(year).toHaveValue('2025');
  // Die Seite selbst wird neu geladen: ein fehlgeschlagener Baustein bleibt sonst gemerkt.
  // Das gewählte Jahr bleibt dabei, aber nur dieses eine Mal.
  await page.evaluate(() => { window.sameDocument = true; });
  blocked = false;
  await notice.getByRole('button', { name: 'Erneut versuchen' }).click();
  await expect(row).toHaveAccessibleName(/36 % belegt/);
  await expect(notice).toHaveCount(0);
  expect(await page.evaluate(() => window.sameDocument)).toBeUndefined();
  await expect(year).toHaveValue('2025');
  await page.reload();
  await expect(year).toHaveValue('2026');
});

test('overview: a hall the planner never opened shows no invented floor plan', async ({ page }) => {
  await open(page, 'dashboard', { '/occupancy': { ...occupancyWithPlan, halls: [{ ...occupancyWithPlan.halls[0], geometry: {}, spots: [] }] } });
  await expect(page.locator('.dash-occrow')).toHaveCount(1);
  await expect(page.locator('.dash-occrow svg.occ-mini')).toHaveCount(0);
});

test('overview: a hall without a percentage says why', async ({ page }) => {
  const [hall] = occupancyWithPlan.halls, all = [{ kind: 'maint', x: -1, y: -1, w: 20, h: 20 }];
  const rows = [[{ excl: all }, 'keine nutzbare Fläche'], [{ excl: Array(201).fill(all[0]) }, 'Fläche nicht berechenbar'],
    [{ excl: undefined }, 'Fläche nicht berechenbar'], // ein Server einer älteren Version
    [{ geometry: {}, excl: [] }, 'Grundriss noch nicht gezeichnet']];
  await open(page, 'dashboard', { '/occupancy': { ...occupancyWithPlan, halls: rows.map(([own], i) => ({ ...hall, ...own, hall_id: 90 + i, name: 'Halle ' + i })) } });
  for (const [i, [, why]] of rows.entries()) await expect(page.getByRole('button', { name: new RegExp('^Halle ' + i + ' .*, 2 Gefährte, ' + why + '$') })).toBeVisible();
  await expect(page.locator('.dash-occ .bar-val')).toHaveText(['2', '2', '2', '2']);
});

test('register and vehicle cards: a placed vehicle shows where it stands', async ({ page }) => {
  let requests = await open(page, 'vehicles/1', { '/occupancy': occupancyWithPlan, '/vehicles': placedFleet });
  const register = page.getByRole('navigation', { name: 'Gefährte · Register' });
  const first = register.locator('.reg-row', { hasText: 'Demo Wohnmobil 1' }).first();
  await expect(first.locator('svg.reg-mini .plan-mini-veh.is-own')).toHaveCount(1);
  await expect(register.locator('.reg-row', { hasText: 'Demo Wohnmobil 2' }).locator('svg.reg-mini .is-own')).toHaveCount(1);
  await expect(register.locator('.reg-row', { hasText: 'Demo Wohnmobil 3' }).locator('svg')).toHaveCount(0);
  expect(requests.filter(r => r.path === '/occupancy')).toHaveLength(1);

  requests = await open(page, 'vehicles', { '/occupancy': occupancyWithPlan, '/vehicles': placedFleet });
  const locator = page.getByRole('button', { name: 'Im Plan zeigen: Halle „Halle Nord"' }).first();
  await expect(locator.locator('svg.loc-mini .plan-mini-veh.is-own')).toHaveCount(1);
  expect(await locator.evaluate(n => n.getBoundingClientRect().width)).toBeGreaterThanOrEqual(48);
  expect(requests.filter(r => r.path === '/occupancy').length).toBeLessThanOrEqual(1);
  expect(await seriousAxe(page, '#page')).toEqual([]);
});

// Die übrigen Seiten im Hallenblick-Stil: Tarifzahlen, Statusbalken über Listen,
// Steuerjahr als Rechnung, Backup als Faktenleiste, Hallen als dunkler Grundriss.
test('tariffs: each tariff says how many vehicles stand on it, counted by the server', async ({ page }) => {
  const cats = [
    { id: 1, name: 'Wohnmobil', default_monthly_cost: 85, default_yearly_cost: 1020, default_length_m: 7, default_width_m: 2.4,
      default_height_m: 3.2, default_weight_t: 3.5, active_vehicles: 3 },
    { id: 2, name: 'Motorrad', default_monthly_cost: 25, default_yearly_cost: 300, active_vehicles: 1 },
    { id: 3, name: 'Boot', default_monthly_cost: 60, default_yearly_cost: 720, active_vehicles: 0 }];
  for (const role of ['admin', 'reader']) {
    await page.goto('about:blank');
    const requests = await open(page, 'tariffs', { '/categories': cats }, { role });
    await expect(page.locator('.cfg-sub')).toHaveText(['Standardmaße 7,0 × 2,4 × 3,2 m · 3,50 t · 3 aktive Gefährte',
      'Standardtarif · 1 aktives Gefährt', 'Standardtarif · kein aktives Gefährt']);
    await expect(page.locator('button.cfg-head', { hasText: 'Wohnmobil' })).toHaveCount(role === 'admin' ? 1 : 0);
    noWrites(requests);
  }
});

const listInv = (id, number, due, total, paid, status) => ({ ...inv(id, number, '2026-' + due.slice(5, 7) + '-01', due, total, paid, status),
  person_name: 'Demo Berger 1' });
const invoiceList = [listInv(34, '2026-0034', '2026-12-15', 130, 0, 'offen'), listInv(30, '2026-0030', '2026-11-15', 96.29, 0, 'offen'),
  listInv(31, '2026-0031', '2026-12-20', 200, 50, 'teilbezahlt'), listInv(26, '2026-0026', '2026-05-15', 153.33, 153.33, 'bezahlt'),
  listInv(27, '2026-0027', '2026-06-15', 85, 85, 'bezahlt'), listInv(20, '2026-0020', '2026-04-15', 85, 0, 'storniert')];

test('invoices: one status bar above the list, the open sum from the server’s open amounts', async ({ page }) => {
  const requests = await open(page, 'invoices', { '/invoices': invoiceList });
  const band = page.getByRole('region', { name: 'Rechnungen nach Status' });
  // 130,00 + 96,29 + (200,00 − 50,00) = 376,29 offen in drei Rechnungen; 96,29 ist seit 15. November fällig
  await expect(band.locator('.st-lead')).toHaveText('376,29 € offen · 3 Rechnungen');
  await expect(band.getByRole('img')).toHaveAttribute('aria-label',
    'Rechnungen nach Status: 1 überfällig, 2 offen, nicht überfällig, 2 bezahlt');
  await expect(band.locator('.sbar .sb')).toHaveText(['1', '2', '2']);
  await expect(band.locator('.band-leg li')).toHaveText(['überfällig1', 'offen, nicht überfällig2', 'bezahlt2', 'storniert1']);
  // Der Balken zählt alle Rechnungen, der Filter darunter nur die Liste.
  await page.getByRole('group', { name: 'Rechnungen filtern' }).getByRole('button', { name: 'Überfällig' }).click();
  await expect(page.locator('.list-summary')).toHaveText('1–1 von 1 Einträgen');
  await expect(band.locator('.sbar .sb')).toHaveText(['1', '2', '2']);
  expect(await seriousAxe(page, '.list-band')).toEqual([]);
  noWrites(requests);
});

test('invoices: nothing open says so instead of a zero sum', async ({ page }) => {
  await open(page, 'invoices', { '/invoices': invoiceList.filter(iv => iv.status === 'bezahlt') });
  const band = page.getByRole('region', { name: 'Rechnungen nach Status' });
  await expect(band.locator('.st-lead')).toHaveText('Nichts offen');
  await expect(band.locator('.sbar .sb')).toHaveText(['2']);
});

test('charges: open and paid as one bar, counts only', async ({ page }) => {
  const requests = await open(page, 'finance');
  const band = page.getByRole('region', { name: 'Zusatzkosten nach Zahlstatus' });
  // Innenreinigung und Batterieservice offen, Stromanschluss bezahlt.
  await expect(band.locator('.st-lead')).toHaveText('2 offen · 3 Positionen');
  await expect(band.locator('.sbar .sb')).toHaveText(['2', '1']);
  await expect(band.locator('.band-leg li')).toHaveText(['offen2', 'bezahlt1']);
  await expect(band).not.toContainText('€');
  noWrites(requests);
});

test('tax year: income minus expenses equals the surplus, read as one line from 900 px', async ({ page }) => {
  const requests = await open(page, 'taxyear');
  const eq = page.locator('.screen-taxyear > .stat-grid.tax-eq');
  // 48.310,00 − (9.720,00 + 2.300,00) = 36.290,00 — so geliefert vom Server
  await expect(eq.locator('.stat .value')).toHaveText(['48.310,00 €', '12.020,00 €', '36.290,00 €']);
  await expect(eq.locator('.fig-op')).toHaveText(['−minus', '=ergibt']);
  await expect(eq.locator('.tax-eq-total .label')).toHaveText('Überschuss 2025');
  const tops = await eq.locator(':scope > *').evaluateAll(ns => ns.map(n => Math.round(n.getBoundingClientRect().top + n.getBoundingClientRect().height / 2)));
  expect(Math.max(...tops) - Math.min(...tops)).toBeLessThanOrEqual(2);
  await page.setViewportSize({ width: 390, height: 900 });
  const stacked = await eq.locator('.stat').evaluateAll(ns => ns.map(n => Math.round(n.getBoundingClientRect().top)));
  expect(stacked[0]).toBeLessThan(stacked[1]);
  expect(stacked[1]).toBeLessThan(stacked[2]);
  expect(await seriousAxe(page, '.tax-eq')).toEqual([]);
  noWrites(requests);
});

test('backup: the four facts sit in one strip, the state also in words', async ({ page }) => {
  await open(page, 'backup');
  const facts = page.locator('.backup-facts');
  await expect(facts.locator('dt')).toHaveText(['Letztes Volume-Backup', 'Größe', 'Archiv geprüft', 'Schema-Stand']);
  await expect(facts.locator('.fact-dot.dot-ok')).toHaveCount(1);
  await expect(facts.locator('.fact-dot.dot-check')).toHaveCount(1);
  await expect(page.locator('.screen-backup > .stat-grid')).toHaveCount(0);
  expect(await seriousAxe(page, '.backup-facts')).toEqual([]);
});

test('backup: a failed last run is red and says so', async ({ page }) => {
  const ok = overrides['/backup/status'];
  await open(page, 'backup', { '/backup/status': { ...ok, status: { ...ok.status, last_volume_ok: false } } });
  await expect(page.locator('.backup-facts dd').first()).toContainText('fehlgeschlagen');
  await expect(page.locator('.backup-facts .fact-dot.dot-bad')).toHaveCount(1);
  await expect(page.locator('.backup-facts .fact-dot.dot-ok')).toHaveCount(0);
});

test('garages and the garage page: halls as dark floor plans from the one occupancy read', async ({ page }) => {
  let requests = await open(page, 'garages', { '/occupancy': occupancyWithPlan });
  const mini = page.locator('.hall-mini').first();
  await expect(mini.locator('.hall-plan-frame')).toHaveAttribute('role', 'img');
  await expect(mini.locator('svg .plan-mini-veh')).toHaveCount(2);
  await expect(mini.locator('svg .plan-mini-free')).toHaveCount(1);
  expect(await mini.locator('.hall-plan-frame').evaluate(n => getComputedStyle(n).backgroundColor)).toBe('rgb(7, 13, 20)');
  expect(requests.filter(r => r.path === '/occupancy')).toHaveLength(1);
  expect(requests.filter(r => r.path.startsWith('/halls/'))).toEqual([]);

  requests = await open(page, 'garage/1', { '/occupancy': occupancyWithPlan });
  const cards = page.locator('.hall-list > .card');
  await expect(cards).toHaveCount(2);
  await expect(cards.first().locator('.hall-card-plan')).toHaveAttribute('aria-hidden', 'true');
  await expect(cards.first().locator('.hall-card-plan svg .plan-mini-veh')).toHaveCount(2);
  // Halle Süd fehlt in /occupancy und hat keine Gefährte: nur der Umriss, kein Planabruf.
  await expect(cards.nth(1).locator('.hall-card-plan svg .plan-mini-floor')).toHaveCount(1);
  await expect(cards.nth(1).locator('.hall-card-plan svg .plan-mini-veh')).toHaveCount(0);
  expect(requests.filter(r => r.path.startsWith('/halls/'))).toEqual([]);
  expect(await seriousAxe(page, '.hall-list')).toEqual([]);
  noWrites(requests);
});

test('garages: a hall missing from the occupancy read still gets its vehicles from its own plan', async ({ page }) => {
  const requests = await open(page, 'garages');
  await expect(page.locator('.hall-mini').first().locator('svg .plan-mini-veh')).toHaveCount(1);
  expect(requests.filter(r => r.path === '/halls/1/plan')).toHaveLength(1);
  expect(requests.filter(r => r.path === '/halls/2/plan')).toHaveLength(0);
});

test('garage page: a hall without an outline shows no empty plan', async ({ page }) => {
  await open(page, 'garage/1', { '/garages/1/halls': [{ id: 1, garage_id: 1, name: 'Halle Nord', spot_count: 0, geometry: {} }] });
  await expect(page.locator('.hall-list > .card')).toHaveCount(1);
  await expect(page.locator('.hall-card-plan')).toBeHidden();
});

test('overview: the late backup line sits under the counts, aligned with them, never inside', async ({ page }) => {
  const health = { volume: { configured: true, last_ok: true, age_seconds: 25200, cron: '0 3 * * *', last_at: '2026-12-10T03:00:00Z' } };
  for (const width of [1440, 390]) {
    await open(page, 'dashboard', { '/backup/status': { ...overrides['/backup/status'], health } }, { width });
    const line = page.locator('.dash-kpis > .dash-backup-slot .dash-backup');
    await expect(line).toContainText('Backup aktuell');
    await expect(page.locator('.dash-counts .dash-backup')).toHaveCount(0);
    const [kc, bk] = await Promise.all([page.locator('.dash-counts .kc').first().boundingBox(), line.boundingBox()]);
    expect(Math.abs(kc.x - bk.x)).toBeLessThanOrEqual(1);
    await open(page, 'persons', {}, { width });
  }
});

test('calendar: the wide surface from 1200 px, the narrow one below', async ({ page }) => {
  await open(page, 'calendar');
  await expect(page.locator('#page')).toHaveClass(/page-wide/);
  expect(await page.locator('#page').evaluate(n => n.getBoundingClientRect().width)).toBeGreaterThan(1000);
  await open(page, 'calendar', {}, { width: 1100 });
  expect(await page.locator('#page').evaluate(n => n.getBoundingClientRect().width)).toBeLessThanOrEqual(900);
  await open(page, 'dashboard');
  await expect(page.locator('#page')).not.toHaveClass(/page-wide/);
});

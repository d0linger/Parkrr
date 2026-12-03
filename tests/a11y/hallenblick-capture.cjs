// Captures the Hallenblick screens with synthetic data (no backend, no operator data).
// Usage: node tests/a11y/hallenblick-capture.cjs [outDir] [route ...]
// Writes <outDir>/<route>-<theme>-<width>.png, full page. Default outDir: .impeccable/review/hallenblick
const path = require('node:path');
const { chromium } = require('@playwright/test');
const { mockUI, origin } = require('./helpers/ui-fixture');
const { overrides } = require('./helpers/overhaul-fixture');

const out = path.resolve(process.argv[2] || path.join(__dirname, '../../.impeccable/review/hallenblick'));
const routes = process.argv.slice(3).length ? process.argv.slice(3) : ['dashboard'];
// A storage season: January to April and October onwards, nothing in summer.
const revenue = [612.4, 598.1, 455.2, 310.54, 0, 0, 0, 0, 0, 456.29, 519.17, 61.45, 0, 0];
const overview = {
  year: 2026, current_year: 2026, available_years: [2025, 2026], has_year_data: true, previous_year_has_data: true,
  total_persons: 8, active_vehicles: 10, total_vehicles: 18, total_categories: 6,
  outstanding_total: 526.91, accrued_this_year: 3013.15, accrued_prev_year: 1154.23, accrued_prev_full: 1501.29,
  paid_total: 2486.24, paid_flagged_active: 4, payments_this_year: 2486.24, payments_total: 3987.53,
  revenue_by_month: revenue.slice(0, 12), charges_by_month: [0, 15, 15, 90, 0, 0, 0, 0, 0, 25, 15, 45],
  status_counts: { reserved: 2, stored: 8, collected: 8 },
  top_outstanding: [
    { person_id: 2, name: 'Josef Brandstätter', outstanding: 268.22 }, { person_id: 4, name: 'Tobias Egger', outstanding: 150.81 },
    { person_id: 1, name: 'Marlene Aigner', outstanding: 56.46 }, { person_id: 8, name: 'Seefreunde Musterbucht (Verein)', outstanding: 32.25 },
    { person_id: 6, name: 'Paul Nowak', outstanding: 19.17 }],
};
// A person with two open invoices (one overdue), the running month not yet invoiced and
// a settled previous year: 96,29 + 130,00 + 41,93 = 268,22 € (1.072,84 + 70,00 − 874,62).
const inv = (id, number, issued, due, total, paid, status) => ({ id, person_id: 1, number, issued_on: issued, due_on: due, total,
  paid_amount: paid, open_amount: Math.round((total - paid) * 100) / 100, status, kleinunternehmer: true, person_name: 'Josef Brandstätter',
  positions: [{ label: 'Hobby De Luxe 495', period: issued.slice(0, 7) }] });
const personInvoices = [
  inv(34, '2026-0034', '2026-12-01', '2026-12-15', 130, 0, 'offen'), inv(30, '2026-0030', '2026-11-01', '2026-11-15', 96.29, 0, 'offen'),
  inv(26, '2026-0026', '2026-05-01', '2026-05-15', 153.33, 153.33, 'bezahlt'), inv(20, '2026-0020', '2026-04-01', '2026-04-15', 130, 130, 'bezahlt'),
  inv(14, '2026-0014', '2026-03-01', '2026-03-15', 130, 130, 'bezahlt'), inv(8, '2026-0008', '2026-02-01', '2026-02-15', 130, 130, 'bezahlt'),
  inv(2, '2026-0002', '2026-01-01', '2026-01-15', 130, 130, 'bezahlt'), inv(7, '2025-0007', '2025-12-01', '2025-12-15', 130, 130, 'bezahlt'),
  inv(1, '2025-0002', '2025-11-01', '2025-11-15', 71.29, 71.29, 'bezahlt')];
const personStats = { person_name: 'Josef Brandstätter', year: 2026, balance: 268.22, total_accrued: 1072.84, total_charges: 70, total_paid: 874.62,
  payments_year: 673.33, payments_total: 874.62, invoiced_open: 226.29, agreements: [], recurring_charges: [],
  years: [{ year: 2025, cost: 201.29 }, { year: 2026, cost: 941.55 }], monthly_accrued: [130, 130, 130, 98.33, 0, 0, 0, 0, 0, 71.29, 130, 41.93] };
// One vehicle: 60 €/month from 15 October, as of 10 December; forecast to 31 December.
const vehMonths = { vehicle_id: 1, as_of: '2026-12-10', flat_rate: false, accrued: 112.25, months: [
  { month: '2026-10', from: '2026-10-15', to: '2026-10-31', days: 17, days_in_month: 31, cost: 32.9, running: false },
  { month: '2026-11', from: '2026-11-01', to: '2026-11-30', days: 30, days_in_month: 30, cost: 60, running: false },
  { month: '2026-12', from: '2026-12-01', to: '2026-12-10', days: 10, days_in_month: 31, cost: 19.35, running: true }],
  rest: { kind: 'forecast', from: '2026-12-11', until: '2026-12-31', total: 40.65, months: [{ month: '2026-12', cost: 40.65 }] } };
// Two halls with outlines and footprints: Nord 24 × 14 m with six vehicles and one free spot, Süd 16 × 9 m with two boats.
const box = (x, y, w, h, rot = 0) => ({ x, y, w, h, rot });
const nordSpots = [[1, box(0.5, 0.5, 7, 2.3)], [2, box(0.5, 3.5, 7.2, 2.3)], [3, box(0.5, 6.5, 6.4, 2.2)], [4, box(14.5, 0.5, 4.3, 1.8)],
  [5, box(14.5, 3, 2.1, 0.8)], [6, box(14.5, 6, 4.9, 1.9)], [null, box(0.5, 9.5, 7, 2.3)]];
const occupancy = { active: 10, placed: 8, trend: [], halls: [
  { hall_id: 1, name: 'Halle Nord', garage_name: 'Musterhof', placed: 6, used_m2: 96.4, park_m2: 336, pct: 29,
    geometry: { Wm: 24, Hm: 14, shape: 'rect', floor: [[0, 0], [24, 0], [24, 14], [0, 14]] },
    spots: nordSpots.map(([vehicle_id, geometry]) => ({ vehicle_id, geometry })) },
  { hall_id: 2, name: 'Halle Süd', garage_name: 'Musterhof', placed: 2, used_m2: 21, park_m2: 144, pct: 15,
    geometry: { Wm: 16, Hm: 9, shape: 'rect', floor: [[0, 0], [16, 0], [16, 9], [0, 9]] },
    spots: [{ vehicle_id: 7, geometry: box(0.5, 0.5, 2.5, 6.6) }, { vehicle_id: 8, geometry: box(3.5, 0.5, 1.6, 4.2) }] }] };

// Tariffs with the server's active-vehicle count; the invoice register with every status.
const tariffs = [
  { id: 1, name: 'Wohnmobil', default_monthly_cost: 85, default_yearly_cost: 1020, default_length_m: 7, default_width_m: 2.4, default_height_m: 3.2, default_weight_t: 3.5, active_vehicles: 6 },
  { id: 2, name: 'Wohnwagen', default_monthly_cost: 60, default_yearly_cost: 720, default_length_m: 6.5, default_width_m: 2.3, default_height_m: 2.6, active_vehicles: 2 },
  { id: 3, name: 'Boot', default_monthly_cost: 45, default_yearly_cost: 540, active_vehicles: 1 },
  { id: 4, name: 'Motorrad', default_monthly_cost: 25, default_yearly_cost: 300, active_vehicles: 0 }];
const invoiceList = [...personInvoices, { ...inv(40, '2026-0040', '2026-12-05', '2026-12-19', 210, 60, 'teilbezahlt'), person_name: 'Tobias Egger' },
  { ...inv(18, '2026-0018', '2026-04-01', '2026-04-15', 130, 0, 'storniert'), person_name: 'Paul Nowak' }];

(async () => {
  const browser = await chromium.launch();
  for (const [theme, width] of [['light', 1440], ['dark', 1440], ['dark', 390], ['light', 390]]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
    await page.clock.setFixedTime(new Date('2026-12-10T12:00:00Z'));
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await page.addInitScript(() => { localStorage.setItem('parkrr-veh', '0'); });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await mockUI(page, { role: 'admin', overrides: { ...overrides, '/overview': overview, '/occupancy': occupancy,
      '/backup/status': { ...overrides['/backup/status'], health: { volume: { configured: true, last_ok: true, age_seconds: 25200, cron: '0 3 * * *', last_at: '2026-12-10T03:00:00Z' } } },
      '/categories': tariffs, '/invoices': invoiceList,
      '/garages/1/halls': occupancy.halls.map(h => ({ id: h.hall_id, garage_id: 1, name: h.name, spot_count: h.placed, geometry: h.geometry })),
      '/persons/1/stats': personStats, '/persons/1/invoices': personInvoices,
      '/vehicles/1/months': vehMonths,
      '/vehicles': overrides['/vehicles'].map((v, i) => i < 6 ? { ...v, spot_id: i + 1, hall_id: 1, hall_name: 'Halle Nord' }
        : i < 8 ? { ...v, spot_id: i + 1, hall_id: 2, hall_name: 'Halle Süd' } : v) } });
    for (const route of routes) {
      await page.goto(origin + '/#/' + route);
      await page.locator('#page[aria-busy="false"]').waitFor();
      await page.evaluate(async () => { await document.fonts.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))); });
      await page.waitForTimeout(300);
      const file = path.join(out, `${route.replace(/\//g, '-')}-${theme}-${width}.png`);
      await page.screenshot({ path: file, fullPage: true });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      console.log(file, overflow > 0 ? 'OVERFLOW ' + overflow : 'ok');
    }
    if (errors.length) console.log('page errors:', errors);
    await page.close();
  }
  await browser.close();
})();

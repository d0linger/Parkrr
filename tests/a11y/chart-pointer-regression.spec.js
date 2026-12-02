const { test, expect } = require('@playwright/test');
const { mockUI, origin } = require('./helpers/ui-fixture');

test.use({ serviceWorkers: 'block' });

for (const width of [390, 768, 1440]) {
  test(`chart pointer selects the rendered value with height-constrained SVGs at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    // The fixture's /overview names no business day, so the chart cuts at the browser
    // month: hold the clock in October 2026, where the fixture's data ends.
    await page.clock.setFixedTime(new Date('2026-10-12T12:00:00Z'));
    const actual = [...Array.from({ length: 10 }, (_, index) => (index + 1) * 10), 0, 0];
    await mockUI(page, { overrides: {
      '/overview': { year: 2026, current_year: 2026, available_years: [2025, 2026],
        revenue_by_month: actual, charges_by_month: actual, status_counts: {}, top_outstanding: [] },
      '/overview/forecast': { year: 2026, current_year: 2026, as_of: '2026-10-12',
        actual_by_month: actual, forecast_by_month: Array(12).fill(0), reservations_by_month: Array(12).fill(0),
        previous_by_month: null, assumptions: [], warnings: [],
        years: [{ year: 2025, actual: 400, forecast: 0, reservations: 0 },
          { year: 2026, actual: 550, forecast: 0, reservations: 0 }],
      },
    } });
    await page.goto(origin + '/#/dashboard');
    const chart = page.locator('.revenue-chart');
    const hover = async marker => {
      await marker.evaluate(node => node.scrollIntoView({ behavior: 'instant', block: 'center' }));
      const rect = await marker.boundingBox();
      expect(rect).not.toBeNull();
      await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return rect;
    };
    // The floating readout belongs to the hovered column: above it, or beside it when
    // there is no room above, never over another month.
    const october = await hover(chart.locator('.revenue-bar-actual').nth(9));
    await expect(chart.locator('.revenue-readout strong')).toHaveText('Oktober');
    const tip = await chart.locator('.revenue-readout').boundingBox();
    const centre = october.x + october.width / 2;
    expect(tip.x + tip.width > centre - 1 && tip.x < centre + 1 || tip.x >= october.x + october.width || tip.x + tip.width <= october.x).toBe(true);

    await chart.getByLabel('Prognose', { exact: true }).check();
    await expect(chart.locator('.revenue-totals')).toBeVisible();
    for (const [index, name] of [[0, 'Jänner'], [9, 'Oktober']]) {
      await hover(chart.locator('.revenue-bar-actual').nth(index));
      await expect(chart.locator('.revenue-readout strong')).toHaveText(name);
    }
    // Years are few: horizontal bars with the value written beside each one.
    await chart.getByRole('button', { name: 'Jahre', exact: true }).click();
    await expect(chart.locator('.revenue-years li').first()).toContainText('2025');
    await expect(chart.locator('.revenue-years li').first()).toContainText(/400,00\s*€/);
  });
}

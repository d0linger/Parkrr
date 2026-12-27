// Kleine Fehler aus der Prüfung vom Dezember 2026. Synthetische Antworten, kein Backend.
const { test, expect } = require('@playwright/test');
const { mockUI, origin } = require('./helpers/ui-fixture');

test.use({ serviceWorkers: 'block' });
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

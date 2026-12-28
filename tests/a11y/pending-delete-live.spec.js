// @ts-check
// Gegen den echten Server und einen Tab, der wirklich zugeht: Eine bestätigte Löschung, deren
// Rückgängig-Fenster noch läuft, wird ausgeführt.
const { test, expect } = require('@playwright/test');
const { randomInt } = require('node:crypto');

test.use({ serviceWorkers: 'block' });
test.setTimeout(60000);

for (const [how, leave] of /** @type {[string, (page: import('@playwright/test').Page) => Promise<unknown>][]} */ ([
  ['closed', page => page.close()], ['loaded again', page => page.reload()], ['left for another address', page => page.goto('about:blank')]])) {
  test('a delete that still waits goes out when the tab is ' + how, async ({ page, context }) => {
    await page.goto('/');
    await page.locator('#login-username').fill(process.env.PARKRR_E2E_USER || 'admin');
    await page.locator('#login-password').fill(process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password');
    await page.locator('#login-form button[type="submit"]').click();
    await expect(page.locator('#app-view')).toBeVisible();
    const token = async () => ({ 'X-CSRF-Token': (await context.cookies()).find((c) => c.name === 'parkrr_csrf')?.value || '' });
    const name = 'Zugehen ' + Date.now() + '-' + randomInt(10000, 100000);
    const made = await context.request.post('/api/services', { headers: await token(), data: { name, default_amount: 1 } });
    expect(made.ok()).toBe(true);
    const there = async () => (await (await context.request.get('/api/services')).json()).some((s) => s.name === name);
    await page.goto('/#/tariffs');
    await page.getByRole('button', { name: /^Dienste \(/ }).click();
    const card = page.locator('.cfg-card', { hasText: name });
    await card.locator('button').first().click();
    await card.getByRole('button', { name: 'Dienst löschen' }).click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.toast-undo')).toBeVisible();
    await expect(card).toBeHidden();
    expect(await there()).toBe(true);
    const at = Date.now();
    await leave(page);
    await expect.poll(there, { timeout: 4000 }).toBe(false);
    expect(Date.now() - at).toBeLessThan(4400); // nicht erst, als die Zeit um war
  });
}

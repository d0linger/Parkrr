const { test, expect } = require('@playwright/test');
const { mockUI, origin, persons } = require('./helpers/ui-fixture');
const { overrides } = require('./helpers/overhaul-fixture');

const truncatedPersons = route => route.fulfill({ json: persons, headers: { 'X-Total-Count': '3200' } });

test('login defers route-only modules until a relevant page opens', async ({ page }) => {
  const modules = [];
  page.on('request', request => {
    if (request.resourceType() === 'script') modules.push(new URL(request.url()).pathname);
  });
  await mockUI(page, { loggedIn: false });
  await page.goto(origin);
  await expect(page.locator('#login-form')).toBeVisible();
  for (const name of ['geometry', 'hall-view', 'hall-editor', 'tax-review', 'tax-import', 'revenue-chart']) {
    expect(modules).not.toContain('/js/' + name + '.js');
  }
});

test('retry recovers the hall route after its deferred module fails to load', async ({ page }) => {
  await mockUI(page, { overrides });
  await page.route('**/js/geometry.js*', route => route.abort(), { times: 1 });
  await page.goto(origin + '/#/hall/1');
  await expect(page.getByRole('heading', { name: 'Ansicht nicht geladen', level: 2 })).toBeVisible();
  await page.getByRole('button', { name: 'Erneut versuchen' }).click();
  await expect(page.locator('.hv')).toBeVisible();
});

test('direct vehicle detail and editing retain an owner outside the first lookup page', async ({ page }) => {
  const vehicle = { ...overrides['/vehicles'][0], id: 5010, person_id: 3200, person_name: 'Zora Zimmer', notes: 'Ankunft', rate: 85 };
  const writes = [];
  const requests = await mockUI(page, { overrides: { ...overrides, '/persons': truncatedPersons, '/vehicles': [],
    '/vehicles/5010': route => {
      if (route.request().method() === 'PUT') writes.push(route.request().postDataJSON());
      return route.fulfill({ json: vehicle });
    } } });
  await page.goto(origin + '/#/vehicles/5010');
  await page.getByRole('button', { name: 'Bearbeiten', exact: true }).click();
  await expect(page.locator('#f_person_id')).toHaveValue('3200');
  await expect(page.locator('#f_person_id option:checked')).toHaveText('Zora Zimmer');
  await page.locator('#f_notes').fill('Routineprüfung');
  await page.locator('#modal-submit').click();
  await expect.poll(() => writes[0]?.person_id).toBe(3200);
  expect(requests.some(r => r.method === 'GET' && r.path === '/vehicles/5010')).toBe(true);
});

test('new vehicle from a person detail preserves an off-page customer', async ({ page }) => {
  const writes = [];
  await mockUI(page, { overrides: { ...overrides, '/persons': truncatedPersons,
    '/persons/3200/stats': { ...overrides['/persons/1/stats'], person_name: 'Zora Zimmer' },
    '/vehicles': route => {
      if (route.request().method() === 'POST') writes.push(route.request().postDataJSON());
      return route.fulfill({ json: [] });
    } } });
  await page.goto(origin + '/#/persons/3200');
  await page.getByRole('button', { name: '+ Gefährt', exact: true }).click();
  await expect(page.locator('#f_person_id')).toHaveValue('3200');
  await page.locator('#modal details').filter({ has: page.locator('#f_label') }).locator('summary').first().click();
  await page.locator('#f_label').fill('Wohnmobil');
  await page.locator('#modal-submit').click();
  await expect.poll(() => writes[0]?.person_id).toBe(3200);
});

for (const recurring of [false, true]) {
  test('person detail preserves an off-page debtor on a new unbound ' + (recurring ? 'recurring' : 'one-off') + ' charge', async ({ page }) => {
    const writes = [];
    const endpoint = recurring ? '/persons/3200/recurring' : '/charges';
    await mockUI(page, { overrides: { ...overrides, '/persons': truncatedPersons,
      '/persons/3200/stats': { ...overrides['/persons/1/stats'], person_name: 'Zora Zimmer' },
      [endpoint]: route => {
        if (route.request().method() === 'POST') writes.push(route.request().postDataJSON());
        return route.fulfill({ json: route.request().method() === 'GET' ? [] : { id: 5010 } });
      } } });
    await page.goto(origin + '/#/persons/3200');
    await page.getByRole('button', { name: '+ Position', exact: true }).click();
    await expect(page.locator('#f_person_id')).toHaveValue('3200');
    await page.locator('#f_description').fill('Reinigung');
    await page.locator('#f_amount').fill('22');
    if (recurring) await page.getByRole('button', { name: 'monatlich', exact: true }).click();
    await page.locator('#modal-submit').click();
    await expect.poll(() => writes.length).toBe(1);
    expect(writes[0]).toMatchObject(recurring ? { period: 'monthly', vehicle_id: null } : { person_id: 3200, vehicle_id: null });
  });
}

for (const [route, button] of [['vehicles', '+ Gefährt'], ['finance', '+ Position']]) {
  test(route + ' creation requires deliberate customer selection', async ({ page }) => {
    const requests = await mockUI(page, { overrides });
    await page.goto(origin + '/#/' + route);
    await page.getByRole('button', { name: button, exact: true }).click();
    const customer = page.locator('#f_person_id');
    await expect(customer).toHaveValue('');
    if (route === 'finance') {
      await page.locator('#f_description').fill('Reinigung');
      await page.locator('#f_amount').fill('22');
    }
    await page.locator('#modal-submit').click();
    await expect(customer).toHaveAttribute('aria-invalid', 'true');
    expect(requests.some(r => r.method === 'POST' && ['/vehicles', '/charges'].includes(r.path))).toBe(false);
  });
}

test('planner help contains focus and shields editing shortcuts', async ({ page }) => {
  const requests = await mockUI(page, { overrides });
  await page.goto(origin + '/#/hall/1');
  const planner = page.locator('.hv-tab').first();
  await planner.focus();
  await page.keyboard.press('?');
  const dialog = page.getByRole('dialog', { name: 'Tastaturkürzel' });
  const view = () => page.locator('.hv .pl-world').first().getAttribute('transform');
  const before = await view();
  await expect(dialog.locator('.kbd-help')).toContainText('Position übernehmen');
  await expect(dialog.locator(':focus')).toHaveCount(1);
  for (const shortcut of ['Control+k', 'Meta+k']) {
    await page.keyboard.press(shortcut);
    await expect(page.locator('#cmdk')).toHaveCount(0);
    await expect(dialog.locator(':focus')).toHaveCount(1);
  }
  await page.keyboard.press('+');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(planner).toBeFocused();
  // Hinter der Hilfe hat keine Taste gewirkt, danach wirken sie wieder.
  expect(await view()).toBe(before);
  await page.keyboard.press('+');
  await expect.poll(view).not.toBe(before);
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('dialog', { name: 'Suche' })).toBeVisible();
  await page.keyboard.press('Escape');
  expect(requests.filter(r => ['POST', 'PUT', 'DELETE'].includes(r.method) && r.path.startsWith('/halls/'))).toEqual([]);
});

test('a failed hall lookup prevents a key edit from clearing its assignment', async ({ page }) => {
  const requests = await mockUI(page, { overrides: { ...overrides,
    '/access-media': [{ id: 5, kind: 'handsender', label: '7', hall_id: 1, hall_name: 'Halle Nord' }],
    '/garages/1/halls': route => route.fulfill({ status: 503, json: { error: 'Hallen vorübergehend nicht verfügbar' } }),
  } });
  await page.goto(origin + '/#/keys');
  await page.getByRole('button', { name: 'Handsender 7 bearbeiten' }).click();
  await expect(page.locator('#toast')).toContainText('Hallen vorübergehend nicht verfügbar');
  await expect(page.locator('#modal')).toBeHidden();
  expect(requests.some(r => r.method === 'PUT' && r.path === '/access-media/5')).toBe(false);
});

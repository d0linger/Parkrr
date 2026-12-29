// @ts-check
// Was zu einer Seite gehört, geht mit ihr: Formulare, die noch laden, die Suche, Löschungen, die noch warten.
const { test, expect } = require('@playwright/test');
const { mockUI, origin, vehicles } = require('./helpers/ui-fixture');
const { overrides: person } = require('./helpers/overhaul-fixture');

test.use({ serviceWorkers: 'block' });
const json = (body, status = 200) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
const settled = async page => { await expect(page.locator('#app-view')).toBeVisible(); await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false'); };
const go = async (page, route) => { await page.evaluate(r => { location.hash = '#/' + r; }, route); await settled(page); };
const FORM = '#modal[open]';

// Eine Antwort, die erst kommt, wenn der Test es sagt. asked: ob schon danach gefragt wurde.
function held(body) {
  let release; const gate = new Promise(r => { release = r; });
  const h = { asked: false, on: false, release, route: async route => { if (h.on) { h.asked = true; await gate; } return json(body)(route); } };
  return h;
}
const service = [{ id: 1, name: 'Waschen', default_amount: 20 }];
const medium = { id: 1, kind: 'schluessel', label: 'S1', loan_count: 1 };
const FORMS = [
  ['new vehicle', 'vehicles', '/planner-icons', [], page => page.getByRole('button', { name: '+ Gefährt' }).first().click()],
  ['service task', 'service', '/vehicles', vehicles, page => page.getByRole('button', { name: '+ Aufgabe' }).first().click()],
  ['new access medium', 'keys', '/garages', [], page => page.getByRole('button', { name: '+ Zugangsmittel' }).first().click()],
  ['history of an access medium', 'keys', '/access-media/1/loans', [], page => page.getByRole('button', { name: /Verlauf$/ }).click()],
];
for (const [what, at, path, body, press] of FORMS) {
  for (const back of [false, true]) {
    test(what + ': the form ' + (back ? 'does not open on the page one went back to' : 'opens when its data are there'), async ({ page }) => {
      const wait = held(body);
      await mockUI(page, { role: 'admin', overrides: { '/services': service, '/access-media': [medium], '/service-tasks': [], '/service-tasks/due': { items: [] }, [path]: wait.route } });
      await page.goto(origin + '/#/dashboard'); await settled(page);
      await go(page, at);
      wait.on = true;
      await press(page);
      await expect.poll(() => wait.asked).toBe(true);
      if (back) { await page.goBack(); await settled(page); }
      wait.release();
      if (!back) { await expect(page.locator(FORM)).toBeVisible(); return; }
      await page.waitForTimeout(300);
      await expect(page.locator(FORM)).toHaveCount(0);
    });
  }
}

test('the search closes with the page it was opened on', async ({ page }) => {
  await mockUI(page, { role: 'admin' });
  await page.goto(origin + '/#/dashboard'); await settled(page);
  await go(page, 'persons');
  await page.keyboard.press('Control+k');
  await expect(page.locator('#cmdk')).toBeVisible();
  await page.goBack();
  await expect(page.locator('#cmdk')).toHaveCount(0);
  await settled(page);
  // Sie lässt sich danach wieder öffnen und führt weiter zum Ziel.
  await page.keyboard.press('Control+k');
  await page.locator('.cmdk-input').fill('personen');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/persons$/);
  await expect(page.locator('#cmdk')).toHaveCount(0);
});

// ---------- Löschungen, die noch warten ----------
const card = (page, name) => page.locator('#page .card', { hasText: name });
const ask = async (page, name) => { await page.getByRole('button', { name: name + ' löschen' }).click(); await page.locator('#confirm-ok').click(); };
// Ein Server, der sich merkt, was gelöscht ist. sent: jede Löschung, mit der Angabe, ob sie die Seite überdauert.
async function fleet(page, answer = json({ status: 'ok' })) {
  const w = { list: vehicles.slice(0, 3), sent: [] };
  await page.addInitScript(() => {
    const real = window.fetch; window.lasting = [];
    window.fetch = (url, options) => { if (options?.method === 'DELETE') window.lasting.push([String(url), !!options.keepalive]); return real(url, options); };
  });
  const overrides = { '/vehicles': route => json(w.list)(route), '/services': service };
  for (const v of vehicles.slice(0, 3)) {
    overrides['/vehicles/' + v.id + '/delete-check'] = { deletable: true };
    overrides['/vehicles/' + v.id] = async route => {
      if (route.request().method() !== 'DELETE') return json(v)(route);
      w.sent.push(v.id); if (answer === true) w.list = w.list.filter(x => x.id !== v.id);
      return (answer === true ? json({ status: 'ok' }) : answer)(route);
    };
  }
  await mockUI(page, { role: 'admin', overrides });
  await page.goto(origin + '/#/vehicles'); await settled(page);
  return w;
}
const NAME = 'Demo Wohnmobil 1';
const one = page => page.locator('#page [data-entry="/vehicles/1"]');

test('an entry whose delete still waits stays away when its list is built again, and undo brings it back', async ({ page }) => {
  const w = await fleet(page, true);
  await ask(page, NAME);
  await expect(one(page)).toBeHidden();
  await go(page, 'persons'); await go(page, 'vehicles');
  await expect(one(page)).toHaveCount(1);
  await expect(one(page)).toBeHidden();
  await page.locator('.toast-undo').click();
  await expect(one(page)).toBeVisible();
  await page.waitForTimeout(5000);
  expect(w.sent).toEqual([]);
});
test('an entry stays away once it is deleted, and comes back when the server refuses', async ({ page }) => {
  let refuse = false;
  const w = await fleet(page, route => (refuse ? json({ error: 'nein' }, 409) : json({ status: 'ok' }))(route));
  await ask(page, NAME);
  await expect.poll(() => w.sent, { timeout: 8000 }).toEqual([1]);
  // Der Server zeigt noch den Stand von vorher.
  await go(page, 'persons'); await go(page, 'vehicles');
  await expect(one(page)).toBeHidden();
  refuse = true;
  await ask(page, 'Demo Wohnmobil 2');
  await go(page, 'persons'); await go(page, 'vehicles');
  const two = page.locator('#page [data-entry="/vehicles/2"]');
  await expect(two).toBeHidden();
  await expect.poll(() => w.sent, { timeout: 8000 }).toEqual([1, 2]);
  await expect(two).toBeVisible();
});
test('closing the page sends every delete that still waits, once, and as a request that outlasts it', async ({ page }) => {
  const w = await fleet(page, true);
  await ask(page, NAME); await ask(page, 'Demo Wohnmobil 2');
  await expect(page.locator('.toast-undo')).toBeVisible();
  expect(w.sent).toEqual([]);
  await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })); });
  await expect.poll(() => w.sent.slice().sort()).toEqual([1, 2]);
  expect(await page.evaluate(() => window.lasting)).toEqual([['/api/vehicles/1', true], ['/api/vehicles/2', true]]);
  // Kommt die Seite wieder, ist das Angebot fort, und nichts geht ein zweites Mal hinaus.
  await expect(page.locator('.toast-undo')).toHaveCount(0);
  await page.waitForTimeout(5000);
  expect(w.sent.length).toBe(2);
});
test('closing the page sends nothing that was taken back', async ({ page }) => {
  const w = await fleet(page, true);
  await ask(page, NAME);
  await page.locator('.toast-undo').click();
  await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent('pagehide')); });
  await page.waitForTimeout(400);
  expect(w.sent).toEqual([]);
});
test('an entry that is being deleted takes its box in the multiple selection with it', async ({ page }) => {
  const w = await fleet(page, true);
  await ask(page, NAME);
  await page.getByRole('button', { name: /Mehrfachauswahl/ }).click(); await settled(page);
  await expect(page.locator('.bulk-cb:visible')).toHaveCount(2);
  expect(w.sent).toEqual([]);
});
test('what is being deleted already is not asked for a second time', async ({ page }) => {
  await mockUI(page, { role: 'admin', overrides: { ...person, '/persons/1/delete-check': { deletable: true, vehicles: [] } } });
  await page.goto(origin + '/#/person/1'); await settled(page);
  const press = async () => {
    await page.getByRole('button', { name: 'Bearbeiten', exact: true }).first().click();
    await page.locator('#modal').getByRole('button', { name: 'Person löschen' }).click();
  };
  await press();
  await page.locator('#confirm-ok').click();
  await expect(page.locator('#toast')).toContainText('Person wird gelöscht');
  await press();
  await expect(page.locator('#modal .person-danger')).toBeVisible();
  await page.waitForTimeout(400);
  await expect(page.locator('#confirm[open]')).toHaveCount(0);
});
test('a payment that is reversed stays in the list, marked as such', async ({ page }) => {
  const p = { id: 7, person_id: 1, amount: 50, method: 'bar', paid_on: '2026-12-01', items: [], reversed: false };
  await mockUI(page, { role: 'admin', overrides: { ...person, '/persons/1/payments': route => json([p])(route),
    '/payments/7': route => { p.reversed = true; return json({ status: 'ok' })(route); } } });
  await page.goto(origin + '/#/person/1'); await settled(page);
  const row = page.locator('#page [data-entry="/payments/7"]');
  await expect(row).toHaveCount(1);
  await page.locator('button[aria-label="Zahlung stornieren"]').first().evaluate(b => /** @type {HTMLElement} */ (b).click());
  await page.locator('#confirm-ok').click();
  await expect(row).toHaveAttribute('hidden', '');
  // Bis die neue Liste da ist, steht nicht noch einmal die alte Zeile da.
  await page.evaluate(() => { window.shown = []; new MutationObserver(() => { const n = document.querySelector('[data-entry="/payments/7"]'); if (n && !n.hidden) window.shown.push(n.classList.contains('is-reversed')); }).observe(document.querySelector('#page'), { subtree: true, childList: true, attributes: true, attributeFilter: ['hidden'] }); });
  await expect(row).toContainText('storniert', { timeout: 8000 });
  await expect(row).not.toHaveAttribute('hidden', '');
  expect(await page.evaluate(() => window.shown)).not.toContain(false);
});

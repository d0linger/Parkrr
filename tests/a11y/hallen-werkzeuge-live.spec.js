// @ts-check
// Werkzeuge der Hallenansicht gegen den echten Server: Neu anordnen und zurücknehmen,
// Bauplan hinterlegen, Export, Icons, Strom, Auslastung in der Übersicht.
const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const { randomInt } = require('node:crypto');

test.use({ serviceWorkers: 'block' });
// Jeder Test richtet sich über den Server seine eigene Halle ein und räumt sie wieder ab. Unter Last
// reichen 30 s dafür nicht.
test.setTimeout(60000);
test.beforeEach(async ({ page }) => { await page.setViewportSize({ width: 1440, height: 900 }); await page.emulateMedia({ reducedMotion: 'reduce' }); });

// Halle 20 × 12 m mit Fahrstraße und den Gefährten an den genannten Stellen. fn bekommt
// die Halle; danach wird alles wieder entfernt.
async function withHall(page, context, places, fn) {
  await page.goto('/');
  await page.locator('#login-username').fill(process.env.PARKRR_E2E_USER || 'admin');
  await page.locator('#login-password').fill(process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password');
  await page.locator('#login-form button[type="submit"]').click();
  await expect(page.locator('#app-view')).toBeVisible();
  // Je Anfrage gelesen: wer sich im Test neu anmeldet, hat ein neues.
  const headers = async () => ({ 'X-CSRF-Token': (await context.cookies()).find((c) => c.name === 'parkrr_csrf').value });
  const call = async (method, path, data, ok = [200, 201]) => {
    const res = await page.request.fetch('/api' + path, { method, headers: await headers(), data });
    expect(ok, method + ' ' + path + ': ' + res.status() + ' ' + await res.text()).toContain(res.status());
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  };
  // Nur Ziffern: „w2ki“ hinten träfe auch die Suche nach dem Gefährt „W2 “.
  const tag = Date.now() + '-' + randomInt(10000, 100000), made = [];
  try {
    const person = await call('POST', '/persons', { first_name: 'Werkzeug', last_name: 'Live-' + tag }); made.push('/persons/' + person.id);
    const category = await call('POST', '/categories', { name: 'Werkzeug-' + tag, default_monthly_cost: 20, default_yearly_cost: 200 }); made.unshift('/categories/' + category.id);
    const garage = await call('POST', '/garages', { name: 'Werkzeug-' + tag }); made.unshift('/garages/' + garage.id);
    const hall = await call('POST', '/garages/' + garage.id + '/halls', { name: 'Werkzeug ' + tag, geometry: { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4, load: 10, excl: [{ kind: 'lane', x: 0, y: 5, w: 20, h: 3, rot: 0, label: 'Fahrstraße' }] } });
    const vehicles = [];
    for (const [i, at] of places.entries()) {
      const v = await call('POST', '/vehicles', { person_id: person.id, category_id: category.id, label: 'W' + (i + 1) + ' ' + tag, start_date: '2026-01-01', billing_period: 'monthly', status: 'stored' });
      made.unshift('/vehicles/' + v.id);
      await call('PUT', '/vehicles/' + v.id + '/dimensions', { length_m: 5, width_m: 2, height_m: 2.5, weight_t: 2 });
      if (at) await call('POST', '/halls/' + hall.id + '/placements', { vehicle_id: v.id, geometry: { x: at[0], y: at[1], w: 5, h: 2, rot: at[2] || 0 } });
      vehicles.push(v);
    }
    const plan = () => call('GET', '/halls/' + hall.id + '/plan');
    const where = async () => Object.fromEntries((await plan()).spots.map((s) => [s.vehicle_id, [s.geometry.x, s.geometry.y, s.geometry.rot || 0]]));
    await fn({ call, hall, vehicles, plan, where, tag });
  } finally {
    // Bleibt etwas liegen, sagt es der Test, ohne den eigentlichen Fehler zu verdecken.
    for (const p of made) {
      const status = await (async () => (await page.request.fetch('/api' + p, { method: 'DELETE', headers: await headers() })).status())().catch((e) => String(e));
      expect.soft(status, 'DELETE ' + p).toBe(200);
    }
  }
}
const openHall = async (page, id) => { await page.goto('/#/hall/' + id + '?ansicht=neu'); await expect(page.locator('.hv')).toBeVisible(); await expect(page.locator('#page')).toHaveAttribute('aria-busy', 'false'); };
const SPREAD = [[1.5, 1.2, 12], [8, 1.6, 100], [13, 8.8, 30], [3, 9.1, 170]];

test('rearranging moves everyone in one step and is taken back in one step, also after a reload of the view', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    await openHall(page, hall.id);
    const writes = [];
    page.on('request', (r) => { if (r.method() !== 'GET' && r.url().includes('/api/')) writes.push(r.method() + ' ' + new URL(r.url()).pathname); });
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    await page.locator('.hv-arrange').click();
    await expect(page.locator('#confirm-message, #confirm')).toContainText(['zurücknehmen']);
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    const after = await where();
    expect(Object.keys(after).length).toBe(4);
    expect(after).not.toEqual(before);
    expect(writes).toEqual(['PUT /api/halls/' + hall.id + '/spots/geometry']);
    // Der Knopf bleibt, auch wenn man die Halle verlässt und zurückkommt.
    await page.evaluate(() => { location.hash = '#/dashboard'; });
    await expect(page.locator('.hv')).toHaveCount(0);
    await openHall(page, hall.id);
    await page.locator('.hv-unarrange').click();
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(before);
  });
});

test('taking an arrangement back is refused as a whole once someone moved a vehicle', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ call, hall, plan, where }) => {
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    // Jemand dreht ein umgestelltes Gefährt auf der Stelle um.
    const s = (await plan()).spots.find((x) => x.vehicle_id);
    await call('PUT', '/halls/' + hall.id + '/spots/geometry', { hall_rev: (await plan()).hall.rev, spots: (await plan()).spots.map((x) => ({ id: x.id, geometry: { ...x.geometry, rot: ((x.geometry.rot || 0) + 180) % 360 }, vehicle_id: x.vehicle_id })) });
    expect(s).toBeTruthy();
    const now = await where();
    await page.locator('.hv-unarrange').click();
    await expect(page.locator('#toast')).toContainText('nichts geändert', { timeout: 10000 });
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(now);
  });
});

test('leaving the hall while the arrangement is being saved keeps the way back', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    let release = () => {}; const gate = new Promise((r) => { release = () => r(undefined); });
    await page.route('**/spots/geometry', async (route) => { const res = await route.fetch(); await gate; await route.fulfill({ response: res }); });
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect.poll(where).not.toEqual(before);
    await page.evaluate(() => { location.hash = '#/dashboard'; });
    await expect(page.locator('.hv')).toHaveCount(0);
    await openHall(page, hall.id);
    release();
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
  });
});

// Die Antwort auf das Anordnen geht verloren, gespeichert ist es trotzdem.
const serverError = (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"could not update spots"}' });
const loseAnswers = (page, on = () => true, answer = (route) => route.abort()) => page.route('**/spots/geometry', async (route) => { if (!on()) return route.fallback(); await route.fetch(); await answer(route); });

// Auch ein Fehler des Servers sagt nicht, dass nichts gespeichert ist: er kann nach dem Speichern kommen.
for (const [how, answer] of [['whose answer got lost', undefined], ['answered with an error after it was stored', serverError]]) test('an arrangement ' + how + ' can still be taken back', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    let lose = true;
    await loseAnswers(page, () => lose, answer);
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    expect(await where()).not.toEqual(before);
    // Auch die Antwort auf das Zurücknehmen geht verloren.
    await page.locator('.hv-unarrange').click();
    await expect(page.locator('#toast')).toContainText('Anordnung zurückgenommen');
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(before);
    lose = false;
  });
});

// Was nicht von der Anwendung kommt, ist auch keine Antwort: das 404 eines Proxys beim Neustart,
// eine Wartungsseite (auf POST ein 405).
const proxy404 = (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: '404 page not found' });
const maintenance = (route) => route.fulfill({ status: route.request().method() === 'GET' ? 200 : 405, contentType: 'text/html', body: '<h1>Wartung</h1>' });
for (const [how, none] of [['without any connection', (route) => route.abort()], ['while a proxy answers for the server', proxy404], ['while a maintenance page is shown', maintenance]]) test(how + ' the way back appears with the next plan that loads', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    let offline = true;
    await loseAnswers(page, () => offline);
    await openHall(page, hall.id);
    await page.route('**/spots/batches/**', (route) => (offline ? none(route) : route.fallback()));
    await page.route('**/halls/*/plan', (route) => (offline ? none(route) : route.fallback()));
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#toast')).toContainText('Keine Antwort vom Server');
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    offline = false;
    await page.getByRole('button', { name: 'Erneut laden' }).click();
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
  });
});

test('an undo pressed while a proxy answers for the server is not lost: it works once the server is back', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    let away = false;
    await openHall(page, hall.id);
    await page.route('**/api/halls/**', (route) => (away ? proxy404(route) : route.fallback()));
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    away = true;
    await page.locator('.hv-unarrange').click();
    await expect(page.locator('#toast')).toContainText('Keine Antwort vom Server');
    away = false;
    expect(await where()).not.toEqual(before);
    await page.getByRole('button', { name: 'Erneut laden' }).click();
    await takeBack(page, where, before);
  });
});

// Zurück auf die vorige Version, während die Halle offen ist: der Server von da kennt weder den
// Namen einer Anfrage noch die Frage, was aus ihr wurde. Dann ist das nicht mehr zu erfahren.
// Die Antworten sind die, die der Stand vor den benannten Anfragen gibt (e475fe6).
async function olderServer(page, on) {
  await page.route('**/spots/batches/**', (route) => (on() ? route.fulfill({ status: 405, headers: { Allow: 'GET, HEAD' }, contentType: 'text/plain; charset=utf-8', body: 'Method Not Allowed\n' }) : route.fallback()));
  await page.route('**/spots/geometry', (route) => (on() ? route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"invalid request body"}' }) : route.fallback()));
  await page.route('**/halls/*/plan', async (route) => {
    if (!on()) return route.fallback();
    const res = await route.fetch(), body = await res.json(); delete body.batch_epoch;
    await route.fulfill({ response: res, json: body });
  });
}
// Die Antwort geht verloren, gespeichert ist es, und danach läuft die vorige Version.
async function loseToOlder(page, state) {
  await olderServer(page, () => state.older);
  await page.route('**/spots/geometry', async (route) => { if (!state.lose) return route.fallback(); state.lose = false; await route.fetch(); state.older = true; await route.abort(); });
}
// Verlassen und wieder geöffnet, ohne die Seite neu zu laden: der Plan ist dann sicher neu.
const reopen = async (page, id) => { await page.evaluate(() => { location.hash = '#/dashboard'; }); await expect(page.locator('.hv')).toHaveCount(0); await openHall(page, id); };
const says = (page, text) => expect(page.locator('#toast')).toContainText(text, { timeout: 15000 }); // eine Meldung mit „Rückgängig“ davor steht 7 s

// Der Aufräumer hat alte Ergebnisse entfernt. Die Seite nennt die Nummer aus dem Plan, vor der sie
// ihre Anfrage geschickt hat: ist bis dahin nichts entfernt, kam sie nicht an. Sonst weiß es niemand.
for (const old of [false, true]) {
  test('the server has removed old results: ' + (old ? 'of an old step nobody can tell' : 'a step of today can be taken back again'), async ({ page, context }) => {
    test.slow(); // wartet mehrere Meldungen ab, die je 7 s stehen
    await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, where }) => {
      let lose = false;
      await page.route('**/spots/geometry', async (route) => {
        if (!lose) return route.fallback();
        lose = false;
        if (old) await route.fetch();
        await route.abort();
      });
      await page.route('**/halls/*/plan', async (route) => {
        const res = await route.fetch(), body = await res.json();
        expect(typeof body.batch_seq).toBe('number');
        await route.fulfill({ response: res, json: { ...body, batch_seq: 41 } });
      });
      await page.route('**/spots/batches/**', (route) => {
        // Wie der Server: entfernt sind die Ergebnisse bis zu dieser Nummer.
        const unknown = route.request().postDataJSON().after_seq < (old ? 42 : 41);
        return route.fulfill({ json: { done: false, unknown, batch_epoch: 1 } });
      });
      await openHall(page, hall.id);
      const start = await where(), moved = await nudgeBoth(page, where);
      lose = true;
      await page.locator('.hv-unarrange').click();
      if (!old) {
        await says(page, 'Es wurde nichts geändert');
        expect(await where()).toEqual(moved);
        await takeBack(page, where, start);
        return;
      }
      await says(page, 'Ob das Zurücknehmen gespeichert ist, lässt sich nicht mehr feststellen');
      await expect(page.locator('.hv-unarrange')).toHaveCount(0);
      expect(await where()).toEqual(start);
      // Der Plan zeigt den Stand des Servers: von dort geht es weiter, auch wieder zurück.
      await nudgeBoth(page, where);
      await takeBack(page, where, start);
    });
  });
}

// Nach einer Wiederherstellung ist die Epoche höher, die Nummern beginnen aber wieder niedriger.
// Die nächste Anfrage nennt beides so, wie es zusammen kam, auch ohne neuen Plan dazwischen.
test('a new epoch comes with its own number of results', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, where }) => {
    const asked = []; let lost = false, epoch = 0;
    await page.route('**/spots/geometry', (route) => (lost ? route.abort() : route.fallback()));
    await page.route('**/halls/*/plan', async (route) => {
      if (asked.length) return route.abort();
      const res = await route.fetch(), body = await res.json(); epoch = body.batch_epoch;
      await route.fulfill({ response: res, json: { ...body, batch_seq: 41 } });
    });
    await page.route('**/spots/batches/**', (route) => {
      asked.push([Number(route.request().url().match(/batches\/(\d+)-/)[1]), route.request().postDataJSON().after_seq]);
      return route.fulfill({ json: { done: false, unknown: false, batch_epoch: epoch + 1000, batch_seq: 7 } });
    });
    await openHall(page, hall.id);
    await nudgeBoth(page, where);
    lost = true;
    await page.locator('.hv-unarrange').click();
    await expect.poll(() => asked).toEqual([[epoch, 41]]);
    await page.locator('.hv-unarrange').click();
    await expect.poll(() => asked).toEqual([[epoch, 41], [epoch + 1000, 7]]);
    lost = false;
  });
});

test('the server goes back a version before it says what became of a step: the page says so and goes on', async ({ page, context }) => {
  test.slow(); // wartet mehrere Meldungen ab, die je 7 s stehen
  await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, where }) => {
    const state = { older: false, lose: false }, move = async (key) => {
      if (!await page.locator('.hv-group-move').isVisible()) await chooseBoth(page);
      await page.locator('.hv-group-move').click();
      await page.keyboard.press(key);
      await page.locator('.hv-mode-ok').click();
    };
    await openHall(page, hall.id);
    const before = await nudgeBoth(page, where);
    await loseToOlder(page, state);
    state.lose = true;
    await move('ArrowRight');
    await says(page, 'Ob die letzte Änderung gespeichert ist, lässt sich nicht mehr feststellen');
    // Der Schritt davor stand auf denselben Plätzen: auch er geht nicht mehr zurück.
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    const now = await where(); expect(now).not.toEqual(before);
    // Was dieser Server nicht annimmt, erklärt die Seite, und sie wartet auf nichts mehr.
    await move('ArrowDown');
    await says(page, 'andere Version');
    expect(await where()).toEqual(now);
    // Wieder die neue Version: alles geht wie zuvor.
    state.older = false;
    await reopen(page, hall.id);
    await nudgeBoth(page, where);
    await takeBack(page, where, now);
  });
});

test('the server goes back a version before it says what became of an undo: the page says so and goes on', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const state = { older: false, lose: false }, before = await where();
    const arrange = async () => { await page.locator('.hv-arrange').click(); await page.locator('#confirm-ok').click(); };
    await openHall(page, hall.id);
    await arrange();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    await loseToOlder(page, state);
    state.lose = true;
    await page.locator('.hv-unarrange').click();
    await says(page, 'Ob das Zurücknehmen gespeichert ist, lässt sich nicht mehr feststellen');
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(before);
    await arrange();
    await says(page, 'andere Version');
    expect(await where()).toEqual(before);
    state.older = false;
    await reopen(page, hall.id);
    await arrange();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    await takeBack(page, where, before);
  });
});

test('the hall is deleted before the server says what became of an arrangement: the page says so', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall }) => {
    const gone = (route) => route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"hall not found"}' });
    let deleted = false;
    await openHall(page, hall.id);
    for (const url of ['**/spots/batches/**', '**/halls/*/plan']) await page.route(url, (route) => (deleted ? gone(route) : route.fallback()));
    await page.route('**/spots/geometry', async (route) => { await route.fetch(); deleted = true; await route.abort(); });
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.route-error')).toContainText('Diesen Eintrag gibt es nicht mehr');
    await expect(page.locator('.hv')).toHaveCount(0);
  });
});

test('a plan read before a lost arrangement was carried out is loaded again', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    await openHall(page, hall.id);
    // Der Plan, der nach der verlorenen Antwort kommt, trägt noch den alten Stand; die erste Nachfrage kommt nicht durch.
    const stale = await (await page.request.get('/api/halls/' + hall.id + '/plan')).text();
    let plans = 0, asked = 0;
    await loseAnswers(page);
    await page.route('**/spots/batches/**', (route) => (asked++ ? route.fallback() : route.abort()));
    await page.route('**/halls/*/plan', (route) => (plans++ ? route.fallback() : route.fulfill({ status: 200, contentType: 'application/json', body: stale })));
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    await expect.poll(() => plans).toBe(2);
    expect(await where()).not.toEqual(before);
  });
});

test('the way back belongs to whoever arranged: it outlasts signing out and in again, and is gone with another account', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ call, hall, tag }) => {
    const own = [process.env.PARKRR_E2E_USER || 'admin', process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password'], other = ['halle-' + tag, 'e2e-bearbeiter-' + tag];
    const user = await call('POST', '/users', { username: other[0], email: other[0] + '@example.com', role: 'editor', password: other[1] });
    // Ab- und wieder anmelden, wie man es von Hand macht: niemand lädt dabei die Seite neu.
    const signInAs = async ([name, password]) => {
      await page.evaluate(() => { location.hash = '#/dashboard'; });
      await expect(page.locator('.hv')).toHaveCount(0);
      await page.getByRole('button', { name: 'Menü', exact: true }).click();
      await page.getByRole('button', { name: 'Abmelden', exact: true }).click();
      await page.locator('#login-username').fill(name);
      await page.locator('#login-password').fill(password);
      await page.locator('#login-form button[type="submit"]').click();
      await expect(page.locator('#app-view')).toBeVisible();
      await page.evaluate((id) => { location.hash = '#/hall/' + id; }, hall.id);
      await expect(page.locator('.hv')).toBeVisible();
      await expect(page.locator('.hv-arrange')).toBeVisible();
    };
    const samePage = () => page.evaluate(() => 'kept' in window);
    try {
      await openHall(page, hall.id);
      await page.locator('.hv-arrange').click();
      await page.locator('#confirm-ok').click();
      await expect(page.locator('.hv-unarrange')).toBeVisible();
      await page.evaluate(() => { window['kept'] = true; });
      await signInAs(own);
      expect(await samePage()).toBe(true);
      await expect(page.locator('.hv-unarrange')).toBeVisible();
      // Für ein anderes Konto beginnt eine frische Seite.
      await signInAs(other);
      expect(await samePage()).toBe(false);
      await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    } finally {
      expect((await context.request.post('/api/auth/login', { data: { username: own[0], password: own[1] } })).status()).toBe(200);
      await call('DELETE', '/users/' + user.id);
    }
  });
});

for (const [how, answer, says] of [['never got', (route) => route.abort(), 'Keine Antwort vom Server'], ['failed at', serverError, 'Der Server meldet einen Fehler']]) test('an arrangement the server ' + how + ' leaves no way back and says so', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    await page.route('**/spots/geometry', answer);
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('#toast')).toContainText(says + '. Es wurde nichts geändert');
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(before);
  });
});

test('a late answer to an undo leaves the way back of a newer arrangement alone', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    let release = () => {}, held = true; const gate = new Promise((r) => { release = () => r(undefined); });
    await page.route('**/spots/geometry', async (route) => { if (!held) return route.fallback(); held = false; const res = await route.fetch(); await gate; await route.fulfill({ response: res }); });
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
    await page.evaluate(() => { location.hash = '#/dashboard'; });
    await expect(page.locator('.hv')).toHaveCount(0);
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect.poll(where).not.toEqual(before);
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    const answered = page.waitForResponse((r) => r.url().includes('/spots/geometry'));
    release();
    await answered;
    await page.waitForTimeout(500);
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

test('several at once: moved and removed in one request each, and taken back one after the other', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1], [14, 9]], async ({ hall, vehicles, where }) => {
    const before = await where(), writes = [];
    await openHall(page, hall.id);
    page.on('request', (r) => { if (r.method() !== 'GET' && r.url().includes('/api/')) writes.push(r.method() + ' ' + new URL(r.url()).pathname); });
    const both = async () => { for (const i of [0, 1]) await page.locator('.hv-row', { hasText: 'W' + (i + 1) + ' ' }).click({ modifiers: ['Shift'] }); };
    await both();
    await expect(page.locator('.hv-detail h3')).toHaveText('2 Gefährte ausgewählt');
    await page.locator('.hv-group-move').click();
    await page.keyboard.press('Shift+ArrowRight'); await page.keyboard.press('ArrowDown');
    await page.locator('.hv-mode-ok').click();
    await expect(page.locator('#toast')).toContainText('2 Gefährte verschoben');
    const moved = await where();
    expect(moved[vehicles[0].id].slice(0, 2)).toEqual([1.5, 1.1]); expect(moved[vehicles[1].id].slice(0, 2)).toEqual([7.5, 1.1]);
    expect(moved[vehicles[2].id]).toEqual(before[vehicles[2].id]);
    // Danach das dritte und das erste aus dem Plan nehmen.
    await page.keyboard.press('Escape');
    await page.locator('.hv-row', { hasText: 'W3 ' }).click(); await page.locator('.hv-row', { hasText: 'W2 ' }).click({ modifiers: ['Shift'] });
    await page.locator('.hv-group-remove').click();
    await page.locator('#confirm-ok').click();
    await expect.poll(async () => Object.keys(await where()).length).toBe(1);
    expect(writes).toEqual(Array(2).fill('PUT /api/halls/' + hall.id + '/spots/geometry'));
    await page.getByRole('button', { name: 'Entfernen rückgängig' }).click();
    await expect.poll(where).toEqual(moved);
    // W2 steht jetzt auf einem neuen Platz; das ältere Verschieben kennt ihn und geht auch noch zurück.
    await page.getByRole('button', { name: 'Verschieben rückgängig' }).click();
    await expect.poll(where).toEqual(before);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

// Zwei Gefährte wählen und gemeinsam 10 cm nach rechts stellen.
const chooseBoth = async (page) => { for (const i of [1, 2]) await page.locator('.hv-row', { hasText: 'W' + i + ' ' }).click({ modifiers: ['Shift'] }); };
const nudgeBoth = async (page, where) => {
  const before = await where();
  if (!await page.locator('.hv-group-move').isVisible()) await chooseBoth(page);
  await page.locator('.hv-group-move').click();
  await page.keyboard.press('ArrowRight');
  await page.locator('.hv-mode-ok').click();
  await expect.poll(where).not.toEqual(before);
  await expect(page.locator('.hv-unarrange')).toBeEnabled();
  const after = await where(), by = Object.keys(before).map((id) => Math.round((after[id][0] - before[id][0]) * 100) / 100);
  expect(by[0]).not.toBe(0); expect(by).toEqual(by.map(() => by[0]));
  for (const id of Object.keys(before)) expect(after[id].slice(1)).toEqual(before[id].slice(1));
  return after;
};
const removeBoth = async (page, where) => {
  await page.locator('.hv-group-remove').click();
  await page.locator('#confirm-ok').click();
  await expect.poll(where).toEqual({});
  await expect(page.locator('.hv-unarrange')).toBeEnabled();
};

test('two moves and a removal go back one after the other, on the spots the removal made anew', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, where }) => {
    await openHall(page, hall.id);
    const stands = [await where()];
    stands.push(await nudgeBoth(page, where)); stands.push(await nudgeBoth(page, where));
    await removeBoth(page, where);
    for (const back of [2, 1, 0]) {
      await expect(page.locator('.hv-unarrange')).toBeEnabled();
      await page.locator('.hv-unarrange').click();
      await expect.poll(where).toEqual(stands[back]);
    }
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

// Der Server prüft bei jedem Schritt zurück den Stand der Plätze. Die Uhr steht, damit ein Hinweis
// auch auf einem langsamen Rechner nicht abläuft, bevor er an der Reihe ist.
test('Strg+Z as often as there were steps takes them back: moved together, one alone, that one taken off', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, where }) => {
    await page.clock.setFixedTime(new Date());
    await openHall(page, hall.id);
    const start = await where(), toast = page.locator('#toast');
    const together = await nudgeBoth(page, where);
    await page.locator('.hv-row', { hasText: 'W1 ' }).click();
    await page.locator('.hv-act-move').click();
    await page.keyboard.press('ArrowRight');
    await page.locator('.hv-mode-ok').click();
    await expect(toast).toContainText('umgesetzt');
    expect(await where()).not.toEqual(together);
    await page.locator('.hv-act-remove').click();
    await expect(toast).toContainText('aus dem Plan genommen');
    expect(Object.keys(await where())).toHaveLength(1);
    for (let i = 0; i < 3; i++) await page.keyboard.press('Control+z');
    await expect.poll(where).toEqual(start);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

// „Alle automatisch einstellen“ stellt jedes nicht platzierte Gefährt ein, hier nur die des Tests.
const placeOnly = (page, vehicles) => page.route('**/api/vehicles/unassigned', async (route) => {
  const response = await route.fetch();
  await route.fulfill({ response, json: (await response.json()).filter((v) => vehicles.some((x) => x.id === v.id)) });
});
const placeBoth = async (page) => {
  await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
  await page.locator('.hv-all').click();
  await page.locator('dialog[open]').first().getByRole('button', { name: 'Einstellen' }).click();
  await expect(page.locator('#toast')).toContainText('2 Gefährte eingestellt');
};
test('taken off together, then all placed automatically: Strg+Z takes both back, also the move before', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, vehicles, where }) => {
    await placeOnly(page, vehicles);
    await page.clock.setFixedTime(new Date());
    await openHall(page, hall.id);
    const start = await where();
    await nudgeBoth(page, where);
    await removeBoth(page, where);
    await placeBoth(page);
    expect(Object.keys(await where())).toHaveLength(2);
    for (let i = 0; i < 3; i++) await page.keyboard.press('Control+z');
    await expect.poll(where).toEqual(start);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

// „Kurz weg“ mit freigegebenem Platz lässt den stehen: Das Gefährt kommt darauf zurück und verlässt ihn dann zum
// zweiten Mal. Was nach dem ersten Mal kam, hier alle eingestellt und zurückgenommen, gehört nicht dazu.
test('back from "Kurz weg" on the place it had freed, then taken off by hand: Strg+Z puts it there again', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], null], async ({ call, hall, vehicles, plan, where }) => {
    const [away] = vehicles, start = await where(), spot = async () => ((await plan()).spots.find((s) => s.vehicle_id === away.id) || {}).id;
    const place = await spot(), pause = await call('POST', '/vehicles/' + away.id + '/pause', { hold_spot: false });
    await placeOnly(page, vehicles);
    await page.clock.setFixedTime(new Date());
    await openHall(page, hall.id);
    await placeBoth(page);
    expect(await spot()).not.toBe(place);
    await page.keyboard.press('Control+z');
    await expect.poll(spot).toBeUndefined();
    await call('POST', '/vehicle-pauses/' + pause.id + '/return', {});
    expect(await spot()).toBe(place);
    await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
    await expect(page.locator('.hv-counts')).toContainText('1 Gefährt'); // der Plan, neu gelesen: vorher ist der Platz nur gehalten
    await page.locator('.hv-row', { hasText: 'W1 ' }).click();
    await page.locator('.hv-act-remove').click();
    await expect(page.locator('#toast')).toContainText('aus dem Plan genommen'); // vorher ist nichts zurückzunehmen
    expect(await spot()).toBeUndefined();
    await page.keyboard.press('Control+z');
    await expect.poll(where).toEqual(start);
  });
});

test('taken off together in one hall and placed in another: with that taken back, the first hall puts them back', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, vehicles, where, tag }) => {
    const other = await call('POST', '/garages/' + hall.garage_id + '/halls', { name: 'Zweite ' + tag, geometry: { Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 4, load: 10, excl: [] } });
    const there = async () => (await call('GET', '/halls/' + other.id + '/plan')).spots.length;
    await placeOnly(page, vehicles);
    await page.clock.setFixedTime(new Date());
    await openHall(page, hall.id);
    const start = await where();
    await chooseBoth(page);
    await removeBoth(page, where);
    await openHall(page, other.id);
    await expect(page.locator('.hv-name')).toHaveText('Zweite ' + tag);
    await placeBoth(page);
    expect(await there()).toBe(2);
    await page.keyboard.press('Control+z');
    await expect.poll(there).toBe(0);
    await openHall(page, hall.id);
    await expect(page.locator('.hv-name')).toHaveText('Werkzeug ' + tag);
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(start);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

test('a move of several is taken back from the notice on another page', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, where }) => {
    await openHall(page, hall.id);
    const start = await where(), toast = page.locator('#toast');
    await nudgeBoth(page, where);
    await page.evaluate(() => { location.hash = '#/persons'; });
    await expect(page.locator('.hv')).toHaveCount(0);
    await toast.getByRole('button', { name: 'Rückgängig' }).click();
    await expect(toast).toHaveText('Verschieben zurückgenommen');
    expect(await where()).toEqual(start);
    await openHall(page, hall.id);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

// Eine Anfrage, die nicht ankommt; send() stellt sie später zu und nennt den Status.
const holdBack = async (page, call, hall) => {
  let body = null;
  await page.route('**/spots/geometry', (route) => { if (body) return route.fallback(); body = route.request().postDataJSON(); return route.abort(); });
  return { sent: () => expect.poll(() => body).toBeTruthy(), send: () => call('PUT', '/halls/' + hall.id + '/spots/geometry', body).then(() => 'ausgeführt', (e) => String(e)) };
};
const takeBack = async (page, where, stand, timeout = 15000) => { // eine Frage und eine Änderung: auf einem langsamen Rechner dauert das
  await expect(page.locator('.hv-unarrange')).toBeEnabled();
  await page.locator('.hv-unarrange').click();
  await expect.poll(where, { timeout }).toEqual(stand);
};

test('an undo that never arrived can be repeated, and is refused when it arrives late', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, where }) => {
    await openHall(page, hall.id);
    const stands = [await where()];
    stands.push(await nudgeBoth(page, where));
    await removeBoth(page, where);
    const held = await holdBack(page, call, hall);
    await page.locator('.hv-unarrange').click();
    await held.sent();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    expect(await held.send()).toContain('409');
    expect(await where()).toEqual({});
    await takeBack(page, where, stands[1]);
    await takeBack(page, where, stands[0]);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

test('a step that never arrived does not cut off the ones before it', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, where }) => {
    await openHall(page, hall.id);
    const first = await where(), second = await nudgeBoth(page, where);
    // Der zweite Schritt bleibt hängen, und auch die Nachfrage kommt erst nicht durch.
    let offline = true;
    await page.route('**/spots/batches/**', (route) => (offline ? route.abort() : route.fallback()));
    const held = await holdBack(page, call, hall);
    await page.locator('.hv-group-move').click();
    await page.keyboard.press('ArrowRight');
    await page.locator('.hv-mode-ok').click();
    await held.sent();
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    await expect(page.locator('.hv-arrange')).toBeEnabled();
    const before = await where(); expect(before).toEqual(second);
    await page.keyboard.press('Escape');
    if (!await page.locator('.hv-group-move').isVisible()) await chooseBoth(page);
    await page.locator('.hv-group-move').click();
    await page.keyboard.press('ArrowDown');
    await page.locator('.hv-mode-ok').click();
    await expect.poll(where).not.toEqual(before);
    // Ohne Klärung wird nichts zurückgenommen.
    const third = await where();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    await page.locator('.hv-unarrange').click();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    expect(await where()).toEqual(third);
    offline = false;
    await takeBack(page, where, second);
    expect(await held.send()).toContain('409');
    await takeBack(page, where, first);
  });
});

test('an undo still under way when the hall is opened again keeps the steps around it', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ hall, where }) => {
    await openHall(page, hall.id);
    const stands = [await where()];
    stands.push(await nudgeBoth(page, where));
    await removeBoth(page, where);
    let release = () => {}, held = true; const gate = new Promise((r) => { release = () => r(undefined); });
    await page.route('**/spots/geometry', async (route) => { if (!held) return route.fallback(); held = false; const res = await route.fetch(); await gate; await route.fulfill({ response: res }); });
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(stands[1]);
    await page.evaluate(() => { location.hash = '#/dashboard'; });
    await expect(page.locator('.hv')).toHaveCount(0);
    await openHall(page, hall.id);
    await nudgeBoth(page, where);
    await takeBack(page, where, stands[1], 20000); // wartet zehn Sekunden auf die Antwort zum ersten, nicht länger
    release();
    await takeBack(page, where, stands[0]);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

test('a vehicle someone else moved since ends the way back for the steps on it, not for the others', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1], [1, 9], [7, 9]], async ({ call, hall, vehicles, plan, where }) => {
    await openHall(page, hall.id);
    const start = await where();
    const step = async (rows, key) => {
      const before = await where();
      await page.keyboard.press('Escape');
      await page.locator('.hv-row', { hasText: rows[0] }).click(); await page.locator('.hv-row', { hasText: rows[1] }).click({ modifiers: ['Shift'] });
      await page.locator('.hv-group-move').click(); await page.keyboard.press(key); await page.locator('.hv-mode-ok').click();
      await expect.poll(where).not.toEqual(before);
      await expect(page.locator('.hv-unarrange')).toBeEnabled();
    };
    await step(['W1 ', 'W2 '], 'ArrowRight'); await step(['W3 ', 'W4 '], 'ArrowRight'); await step(['W1 ', 'W2 '], 'ArrowDown');
    const s = (await plan()).spots.find((x) => x.vehicle_id === vehicles[0].id);
    await call('PUT', '/halls/' + hall.id + '/spots/geometry', { spots: [{ id: s.id, geometry: { ...s.geometry, y: 2 } }] });
    const now = await where(), [, , c, d] = vehicles.map((v) => String(v.id));
    // Der letzte Schritt wird abgelehnt und nimmt den ersten mit; der mittlere geht noch zurück.
    const refused = page.waitForResponse((r) => r.url().includes('/spots/geometry') && r.status() === 409);
    await page.locator('.hv-unarrange').click();
    await refused;
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    expect(await where()).toEqual(now);
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual({ ...now, [c]: start[c], [d]: start[d] });
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

test('a single move in between ends the way back for the steps on that vehicle only', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1], [1, 9], [7, 9]], async ({ call, hall, vehicles, plan, where }) => {
    await openHall(page, hall.id);
    const start = await where(), [a, b, c, d] = vehicles.map((v) => String(v.id));
    const step = async (rows, key) => {
      const before = await where();
      await page.keyboard.press('Escape');
      await page.locator('.hv-row', { hasText: rows[0] }).click(); await page.locator('.hv-row', { hasText: rows[1] }).click({ modifiers: ['Shift'] });
      await page.locator('.hv-group-move').click(); await page.keyboard.press(key); await page.locator('.hv-mode-ok').click();
      await expect.poll(where).not.toEqual(before);
      await expect(page.locator('.hv-unarrange')).toBeEnabled();
    };
    await step(['W3 ', 'W4 '], 'ArrowRight'); await step(['W1 ', 'W2 '], 'ArrowRight');
    const s = (await plan()).spots.find((x) => x.vehicle_id === vehicles[0].id);
    const drawn = page.locator('.pl-veh[data-spot="' + s.id + '"]'), was = await drawn.getAttribute('transform');
    await call('PUT', '/halls/' + hall.id + '/spots/geometry', { spots: [{ id: s.id, geometry: { ...s.geometry, y: 2 } }] });
    const between = await where();
    await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
    await expect(drawn).not.toHaveAttribute('transform', was); // der Plan, neu gelesen
    await step(['W1 ', 'W2 '], 'ArrowDown');
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(between);
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual({ [a]: between[a], [b]: between[b], [c]: start[c], [d]: start[d] });
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

// Jemand anderes hat in derselben Halle Anfragen ohne Antwort abgebrochen: was hier vorher
// geladen war, gilt weiter, beim Anordnen wie beim Zurücknehmen.
test('requests another user cancelled in this hall hold nobody else up', async ({ page, context, browser }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, where, tag }) => {
    const before = await where(), name = 'halle-' + tag, password = 'e2e-hallendienst-' + tag;
    const user = await call('POST', '/users', { username: name, email: name + '@example.com', role: 'hallendienst', password });
    const theirs = await browser.newContext({ baseURL: new URL(page.url()).origin });
    try {
      const other = await theirs.newPage();
      await other.goto('/');
      await other.locator('#login-username').fill(name);
      await other.locator('#login-password').fill(password);
      await other.locator('#login-form button[type="submit"]').click();
      await expect(other.locator('#app-view')).toBeVisible();
      const cancel = async (n) => {
        const { batch_epoch: epoch } = await (await other.request.get('/api/halls/' + hall.id + '/plan')).json();
        const csrf = (await theirs.cookies()).find((c) => c.name === 'parkrr_csrf').value;
        const res = await other.request.post('/api/halls/' + hall.id + '/spots/batches/' + epoch + '-' + String(n).repeat(32) + '/settle', { headers: { 'X-CSRF-Token': csrf }, data: { user_id: user.id } });
        expect(res.status()).toBe(200);
        const said = await res.json();
        expect(said.done).toBe(false); expect(said.batch_epoch).toBeGreaterThan(epoch);
      };
      await openHall(page, hall.id);
      for (const n of [1, 2]) await cancel(n);
      await page.locator('.hv-arrange').click();
      await page.locator('#confirm-ok').click();
      await expect(page.locator('.hv-unarrange')).toBeEnabled();
      expect(await where()).not.toEqual(before);
      for (const n of [3, 4]) await cancel(n);
      await page.locator('.hv-unarrange').click();
      await expect.poll(where).toEqual(before);
      await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    } finally {
      await theirs.close();
      await call('DELETE', '/users/' + user.id);
    }
  });
});

// In einem anderen Fenster desselben Browsers hat sich ein anderes Konto angemeldet, während die
// Anfrage dieser Seite noch unterwegs ist. Dann ist nicht zu erfahren, was aus ihr wird, und das
// sagt die Seite; sobald das eigene Konto wieder angemeldet ist, steht es fest.
test('with another account signed in meanwhile, a request on its way is not called undone', async ({ page, context, playwright }) => {
  await withHall(page, context, SPREAD, async ({ call, hall, where, tag }) => {
    const before = await where(), name = 'halle-' + tag, password = 'e2e-hallendienst-' + tag, base = new URL(page.url()).origin;
    const user = await call('POST', '/users', { username: name, email: name + '@example.com', role: 'hallendienst', password });
    const signIn = async (username, pass) => expect((await context.request.post('/api/auth/login', { data: { username, password: pass } })).status()).toBe(200);
    const own = () => signIn(process.env.PARKRR_E2E_USER || 'admin', process.env.PARKRR_E2E_PASS || 'ci-a11y-admin-password');
    const mine = await playwright.request.newContext({ baseURL: base, storageState: await context.storageState() });
    try {
      await openHall(page, hall.id);
      let again = null;
      await page.route('**/spots/geometry', async (route) => {
        if (again) return route.fallback();
        const url = new URL(route.request().url()).pathname, data = route.request().postDataJSON(), headers = { 'X-CSRF-Token': route.request().headers()['x-csrf-token'] };
        again = () => mine.put(url, { data, headers }).then((r) => r.status());
        expect(await again()).toBe(200); // der Server hat sie ausgeführt, die Antwort kommt nicht mehr an
        await signIn(name, password);
        await route.abort();
      });
      const unanswered = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/spots/geometry'));
      await page.locator('.hv-arrange').click();
      await page.locator('#confirm-ok').click();
      await unanswered; // ausführen und neu anmelden dauert auf einem ausgelasteten Rechner Sekunden
      await expect(page.locator('#toast')).toContainText('Ob die Änderung gespeichert ist, zeigt der Plan');
      // Die neue Anmeldung hat die Sitzung, die sie in diesem Browser ablöst, auch auf dem Server beendet.
      expect(await again()).toBe(401);
      await own();
      const after = await where();
      expect(after).not.toEqual(before);
      await page.locator('.tab[data-route="dashboard"]').click();
      await openHall(page, hall.id);
      await expect(page.locator('.hv-unarrange')).toBeEnabled();
      // Auch geschickt wird nichts unter dem anderen Konto; der Schritt bleibt, bis das eigene zurück ist.
      await signIn(name, password);
      await page.locator('.hv-unarrange').click();
      await expect(page.locator('#toast')).toContainText('In diesem Browser ist jetzt „' + name + '“ angemeldet, nicht mehr „' + (process.env.PARKRR_E2E_USER || 'admin') + '“, bitte die Seite neu laden. Es wurde nichts geändert');
      await own();
      expect(await where()).toEqual(after);
      await takeBack(page, where, before);
    } finally {
      await mine.dispose();
      await own();
      await call('DELETE', '/users/' + user.id);
    }
  });
});

// Dasselbe Konto in einem anderen Fenster: was vorher geladen war, gilt nicht mehr. Der neu
// geladene Plan geht, das Zurücknehmen auch.
test('a request the same user cancelled in another window holds up the next step once, not for good', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, plan, where }) => {
    const before = await where(), toast = page.locator('#toast');
    const { id: me } = await call('GET', '/auth/me');
    const cancel = async (n) => call('POST', '/halls/' + hall.id + '/spots/batches/' + (await plan()).batch_epoch + '-' + String(n).repeat(32) + '/settle', { user_id: me });
    await openHall(page, hall.id);
    await cancel(1);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('Der Server hat die Änderung nicht mehr angenommen. Es wurde nichts geändert – Plan neu geladen');
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(before);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    const arranged = await where();
    expect(arranged).not.toEqual(before);
    await cancel(2);
    await page.locator('.hv-unarrange').click();
    await expect(toast).toContainText('Der Server hat die Änderung nicht mehr angenommen. Es wurde nichts geändert');
    expect(await where()).toEqual(arranged);
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

// Der Plan ist noch von vorher: der Server hält den Platz, den die Rückkehr braucht.
test('a vehicle that went away after the plan was loaded keeps its place, alone and in a group', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, vehicles, where }) => {
    const before = await where(), toast = page.locator('#toast');
    await openHall(page, hall.id);
    const pause = await call('POST', '/vehicles/' + vehicles[0].id + '/pause', { hold_spot: true });
    await chooseBoth(page);
    await page.locator('.hv-group-remove').click();
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('Ein Gefährt ist inzwischen kurz weg, sein Platz ist gehalten. Es wurde nichts geändert');
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(before);
    // Der neu geladene Plan weiß es; das andere geht allein aus dem Plan.
    await page.locator('.hv-group-remove').click();
    await expect(page.locator('#confirm')).toContainText('bleibt stehen: der Platz ist gehalten.');
    await page.locator('#confirm-ok').click();
    await expect.poll(async () => Object.keys(await where())).toEqual([String(vehicles[0].id)]);
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
    // Einzeln: zurück, dann wieder weg, ohne dass der Plan es weiß.
    await call('POST', '/vehicle-pauses/' + pause.id + '/return', {});
    await openHall(page, hall.id); await page.reload();
    await page.locator('.hv-row', { hasText: 'W1 ' }).click();
    await expect(page.locator('.hv-detail')).not.toContainText('kurz weg');
    await call('POST', '/vehicles/' + vehicles[0].id + '/pause', { hold_spot: true });
    await page.locator('.hv-act-remove').click();
    await expect(toast).toContainText('Ein Gefährt ist inzwischen kurz weg, sein Platz ist gehalten');
    expect(await where()).toEqual(before);
  });
});

test('a vehicle that went away after the plan was loaded is not moved, neither forth nor back', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, vehicles, where }) => {
    const before = await where(), toast = page.locator('#toast');
    const away = 'Ein Gefährt ist inzwischen kurz weg, sein Platz ist gehalten';
    const leave = () => call('POST', '/vehicles/' + vehicles[0].id + '/pause', { hold_spot: true });
    const back = (pause) => call('POST', '/vehicle-pauses/' + pause.id + '/return', {});
    const arrange = async () => { await page.locator('.hv-arrange').click(); await page.locator('#confirm-ok').click(); };
    await openHall(page, hall.id);
    // Neu anordnen.
    let pause = await leave();
    await arrange();
    await expect(toast).toContainText('Der Plan war nicht mehr aktuell. Es wurde nichts geändert');
    expect(await where()).toEqual(before);
    await back(pause);
    await openHall(page, hall.id); await page.reload();
    await arrange();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    const arranged = await where();
    expect(arranged).not.toEqual(before);
    // Zurücknehmen: erst wieder, wenn es da ist. Der Knopf bleibt so lange.
    pause = await leave();
    await page.locator('.hv-unarrange').click();
    await expect(toast).toContainText(away + '. Es wurde nichts geändert');
    expect(await where()).toEqual(arranged);
    await back(pause);
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
    // Gemeinsam und einzeln verschieben. Neu geöffnet: nach dem Zurücknehmen lädt der Plan noch
    // einmal und wüsste sonst je nach Tempo schon, dass das Gefährt weg ist.
    await page.reload();
    await expect(page.locator('.hv-row', { hasText: 'W1 ' })).toBeVisible();
    pause = await leave();
    await chooseBoth(page);
    await page.locator('.hv-group-move').click();
    await page.keyboard.press('ArrowDown');
    await page.locator('.hv-mode-ok').click();
    await expect(toast).toContainText(away + '. Es wurde nichts geändert');
    expect(await where()).toEqual(before);
    await back(pause);
    await openHall(page, hall.id); await page.reload();
    await page.locator('.hv-row', { hasText: 'W1 ' }).click();
    await expect(page.locator('.hv-detail')).not.toContainText('kurz weg');
    await leave();
    await page.locator('.hv-act-move').click();
    await page.keyboard.press('ArrowDown');
    await page.locator('.hv-mode-ok').click();
    await expect(toast).toContainText(away);
    expect(await where()).toEqual(before);
  });
});

// Was die Frage zusagt, gilt für die ganze Halle: auch ein neu eingestelltes Gefährt, das selbst
// niemandem den Platz nimmt, kann im Weg stehen.
test('rearranging is refused once anything else changed in the hall', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1], null], async ({ call, hall, vehicles, where }) => {
    const toast = page.locator('#toast');
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await expect(page.locator('#confirm')).toContainText('behält jedes einen Weg');
    await call('POST', '/halls/' + hall.id + '/placements', { vehicle_id: vehicles[2].id, geometry: { x: 14, y: 9, w: 5, h: 2, rot: 0 } });
    const before = await where();
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('Der Plan war nicht mehr aktuell. Es wurde nichts geändert – Plan neu geladen');
    expect(await where()).toEqual(before);
    // Auch wer jetzt Strom braucht und deshalb stehen bliebe, wird nicht umgestellt.
    await page.locator('.hv-arrange').click();
    await expect(page.locator('#confirm')).toContainText('behält jedes einen Weg');
    await call('PUT', '/vehicles/' + vehicles[0].id + '/planner', { needs_power: true }, [200, 204]);
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('Der Plan war nicht mehr aktuell. Es wurde nichts geändert – Plan neu geladen');
    expect(await where()).toEqual(before);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeEnabled();
  });
});

test('the previous place does not take a vehicle off the spot someone else gave it', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, plan, vehicles, where }) => {
    const toast = page.locator('#toast'), id = vehicles[0].id;
    const old = (await plan()).spots.find((s) => s.vehicle_id === id);
    // Abgeholt und wieder da: Der Platz bleibt leer zurück.
    for (const status of ['collected', 'stored']) await call('POST', '/vehicles/' + id + '/status', { status });
    await openHall(page, hall.id);
    await page.locator('.hv-tab', { hasText: 'Nicht platziert' }).click();
    await page.locator('.hv-row', { hasText: 'W1 ' }).click();
    await expect(page.locator('.hv-sugg-btn').first()).toHaveAccessibleName('Vorschlag 1, Bisheriger Platz');
    await call('POST', '/halls/' + hall.id + '/placements', { vehicle_id: id, geometry: { x: 14, y: 9, w: 5, h: 2, rot: 0 } });
    const before = await where();
    await page.locator('.hv-mode-ok').click();
    await expect(toast).toContainText('Dieses Gefährt steht inzwischen schon im Plan');
    expect(await where()).toEqual(before);
    expect(before[id].slice(0, 2)).toEqual([14, 9]);
  });
});

test('a place kept for the return is not removed once the vehicle is back', async ({ page, context }) => {
  await withHall(page, context, [[1, 1]], async ({ call, hall, vehicles, where }) => {
    const before = await where(), toast = page.locator('#toast');
    const pause = await call('POST', '/vehicles/' + vehicles[0].id + '/pause', { hold_spot: true });
    await openHall(page, hall.id);
    await page.locator('.hv-row', { hasText: 'W1 ' }).click();
    await page.locator('.hv-act-remove').click();
    await expect(page.locator('#confirm')).toContainText('ist nur kurz weg');
    await call('POST', '/vehicle-pauses/' + pause.id + '/return', {});
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('Das Gefährt ist inzwischen wieder da');
    expect(await where()).toEqual(before);
  });
});

// Die zwei Fälle von „Kurz weg“, wie das Handbuch sie beschreibt.
test('the place kept for a vehicle that is away can be given up on its own, the one freed when it left cannot be removed', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, vehicles, plan, where }) => {
    const [kept, freed] = vehicles.map((v) => v.id), toast = page.locator('#toast'), before = await where();
    const pause = await call('POST', '/vehicles/' + kept + '/pause', { hold_spot: true });
    await call('POST', '/vehicles/' + freed + '/pause', { hold_spot: false });
    // Reserviert: es steht noch im Plan. Freigegeben: der Platz ist da, ohne Gefährt.
    const spots = (await plan()).spots; expect(spots).toHaveLength(2);
    expect(spots.map((s) => [s.vehicle_id || null, !!s.held])).toEqual(expect.arrayContaining([[kept, false], [null, true]]));
    await openHall(page, hall.id);
    await page.locator('.hv-row', { hasText: 'W1 ' }).click();
    await page.locator('.hv-act-remove').click();
    await expect(page.locator('#confirm')).toContainText('bei der Rückkehr braucht das Gefährt einen neuen');
    await page.locator('#confirm-ok').click();
    await expect(toast).toContainText('aus dem Plan genommen');
    await expect.poll(async () => (await plan()).spots.map((s) => [s.vehicle_id || null, !!s.held])).toEqual([[null, true]]);
    await call('POST', '/vehicle-pauses/' + pause.id + '/return', {});
    expect((await call('GET', '/vehicles/unassigned')).map((v) => v.id)).toContain(kept);
    // Der freigegebene Platz bleibt, in der Ansicht und am Server, bis das Gefährt zurück ist.
    const [place] = (await plan()).spots;
    await page.locator('.pl-veh[data-spot="' + place.id + '"]').click();
    await page.locator('.hv-act-remove').click();
    await expect(toast).toContainText('gehalten, das nur kurz weg ist', { timeout: 15000 });
    await call('PUT', '/halls/' + hall.id + '/spots/geometry', { remove: [{ id: place.id, expect_version: place.updated_at, expect_empty: true }] }, [409]);
    expect((await plan()).spots.map((s) => s.id)).toEqual([place.id]);
    expect(before[freed]).toBeTruthy();
  });
});

test('a vehicle measured anew while it was away does not take its freed place again, the notice leads to placing it', async ({ page, context }) => {
  await withHall(page, context, [[1, 1]], async ({ call, hall, vehicles, plan, where }) => {
    const [v] = vehicles, toast = page.locator('#toast'), size = { height_m: 2.5, weight_t: 2, width_m: 2 };
    const away = async (length_m) => { await call('POST', '/vehicles/' + v.id + '/pause', { hold_spot: false }); await call('PUT', '/vehicles/' + v.id + '/dimensions', { ...size, length_m }); };
    const back = async () => {
      await page.goto('/#/dashboard');
      await page.goto('/#/vehicles');
      await page.getByRole('button', { name: v.label + ' ist zurück' }).click();
    };
    const before = await where();
    await away(5); // unverändert: es steht wieder da
    await back();
    await expect.poll(where).toEqual(before);
    await away(6.5);
    await back();
    await expect(toast).toContainText('Die Maße haben sich geändert, bitte neu einstellen');
    expect((await plan()).spots.map((s) => s.vehicle_id || null)).toEqual([null]); // der Platz ist da, ohne Gefährt
    await toast.getByRole('button').click();
    await expect(page.locator('.hv-detail h3')).toContainText('W1 ');
    await expect(page.locator('.hv-mode-ok')).toBeVisible();
    await expect(page.locator('.hv-name')).toHaveText(hall.name);
  });
});

test('a hall is copied from the garage page: the whole layout, no vehicles', async ({ page, context }) => {
  await withHall(page, context, [[1, 1]], async ({ call, hall, tag, plan }) => {
    await page.goto('/#/garage/' + hall.garage_id);
    await page.getByRole('button', { name: hall.name + ' duplizieren' }).click();
    await page.getByLabel('Name der neuen Halle').fill('Zweite ' + tag);
    await page.locator('dialog[open]').getByRole('button', { name: 'Duplizieren', exact: true }).click();
    await expect(page.getByRole('link', { name: 'Zweite ' + tag })).toBeVisible();
    const halls = await call('GET', '/garages/' + hall.garage_id + '/halls'), copy = await call('GET', '/halls/' + halls.find((h) => h.name === 'Zweite ' + tag).id + '/plan');
    expect(copy.hall.geometry).toEqual((await plan()).hall.geometry);
    expect(copy.spots).toEqual([]);
  });
});

test('three moves of the same group are taken back one after the other; a change by someone else ends that', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [7, 1]], async ({ call, hall, plan, where }) => {
    await openHall(page, hall.id);
    const stands = [await where()];
    for (const i of [1, 2]) await page.locator('.hv-row', { hasText: 'W' + i + ' ' }).click({ modifiers: ['Shift'] });
    const right = async () => {
      await page.locator('.hv-group-move').click();
      await page.keyboard.press('ArrowRight');
      await page.locator('.hv-mode-ok').click();
      await expect.poll(where).not.toEqual(stands[stands.length - 1]);
      await expect(page.locator('.hv-unarrange')).toBeEnabled();
      stands.push(await where());
    };
    await right(); await right(); await right();
    for (const back of [2, 1, 0]) {
      await expect(page.locator('.hv-unarrange')).toBeEnabled();
      await page.locator('.hv-unarrange').click();
      await expect.poll(where).toEqual(stands[back]);
    }
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    // Dazwischen stellt jemand ein Gefährt um: danach geht nur noch der letzte Schritt zurück.
    stands.length = 1;
    await right();
    const s = (await plan()).spots[0];
    await call('POST', '/spots/' + s.id + '/move', { geometry: { ...s.geometry, y: 9 }, vehicle_id: s.vehicle_id, hall_rev: (await plan()).hall.rev });
    await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
    await expect.poll(async () => page.locator('[data-spot="' + s.id + '"].pl-veh').getAttribute('transform')).toContain(' 10)');
    stands.push(await where());
    await right();
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(stands[2]);
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
  });
});

test('an older arrangement can still be taken back after a later move was', async ({ page, context }) => {
  await withHall(page, context, SPREAD, async ({ hall, where }) => {
    const before = await where();
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toHaveText('Anordnung rückgängig');
    const arranged = await where();
    // Die beiden Gefährte, die am weitesten rechts stehen, um 10 cm nach rechts ziehen.
    const right = Object.entries(arranged).sort((a, b) => b[1][0] - a[1][0]).slice(0, 1).map(([id]) => id);
    await page.locator('.hv-many').click();
    const spots = (await (await page.request.get('/api/halls/' + hall.id + '/plan')).json()).spots;
    for (const id of right) await page.locator('.hv-row[data-spot="' + spots.find((s) => String(s.vehicle_id) === id).id + '"]').click();
    await page.locator('.hv-group-move').click();
    await page.keyboard.press('ArrowRight');
    await page.locator('.hv-mode-ok').click();
    await expect(page.locator('.hv-unarrange')).toHaveText('Verschieben rückgängig');
    await page.locator('.hv-unarrange').click();
    await expect(page.locator('.hv-unarrange')).toHaveText('Anordnung rückgängig');
    expect(await where()).toEqual(arranged);
    await page.locator('.hv-unarrange').click();
    await expect.poll(where).toEqual(before);
  });
});

test('a vehicle without room leaves the plan and comes back with the undo', async ({ page, context }) => {
  test.slow(); // rund fünfzig Aufrufe nur für den Aufbau
  // Sechzehn Gefährte in Doppelreihen, von denen nicht alle einen Platz mit Weg zur Fahrstraße finden.
  const many = []; for (let i = 0; i < 4; i++) for (const y of [0.05, 2.1, 7.9, 9.95]) many.push([i * 5, y]);
  await withHall(page, context, many, async ({ hall, where }) => {
    const before = await where();
    await openHall(page, hall.id);
    await page.locator('.hv-arrange').click();
    await expect(page.locator('#confirm')).toContainText('Keinen Platz');
    await page.locator('#confirm-ok').click();
    await expect(page.locator('.hv-unarrange')).toBeVisible();
    const left = Object.keys(await where()).length;
    expect(left).toBeLessThan(16); expect(left).toBeGreaterThan(4);
    await expect(page.locator('.hv-tab', { hasText: 'Nicht platziert' })).toContainText(/[1-9]/);
    await page.locator('.hv-unarrange').click();
    await expect(page.locator('.hv-unarrange')).toHaveCount(0);
    expect(await where()).toEqual(before);
  });
});

test('building plan: load a picture, place it, reload the draft, apply, replace it by a DXF and remove it', async ({ page, context }) => {
  await withHall(page, context, [], async ({ hall, plan }) => {
    const loaded = () => expect(page.locator('.he')).toHaveAttribute('aria-busy', 'false');
    const saved = () => expect(page.locator('.he-status')).toHaveText(/Entwurf gespeichert/);
    await page.goto('/#/hall/' + hall.id + '?grundriss=1');
    await loaded();
    await page.keyboard.press('u');
    const picture = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 2400; c.height = 1200; const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 2400, 1200); x.strokeRect(10, 10, 2380, 1180); return c.toDataURL('image/png').split(',')[1]; });
    await page.locator('.he-planfile').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
    await expect(page.locator('.pl-under image')).toHaveCount(1);
    await expect(page.locator('.pl-floor')).toHaveClass(/is-clear/);
    const num = (label) => page.locator('.he-insp .he-field', { hasText: label }).locator('input');
    // 2:1 in 20 × 12 m: so breit wie die Halle, in der Mitte.
    await expect(num('Breite')).toHaveValue('20'); await expect(num('Tiefe')).toHaveValue('10'); await expect(num('Y')).toHaveValue('1');
    // Ziehen verschiebt, die Ecke behält das Seitenverhältnis, Esc-artiges Rückgängig nimmt es zurück.
    const mid = await page.locator('.pl-ubox').boundingBox();
    await page.mouse.move(mid.x + mid.width / 2, mid.y + mid.height / 2); await page.mouse.down(); await page.mouse.move(mid.x + mid.width / 2 - 60, mid.y + mid.height / 2, { steps: 4 }); await page.mouse.up();
    await expect(num('X')).not.toHaveValue('0');
    const h = await page.locator('[data-uh="se"]').boundingBox();
    await page.mouse.move(h.x + 5, h.y + 5); await page.mouse.down(); await page.mouse.move(h.x - 95, h.y + 5, { steps: 4 }); await page.mouse.up();
    await page.mouse.move(h.x - 300, h.y - 100);
    const w = Number(await num('Breite').inputValue()), d = Number(await num('Tiefe').inputValue());
    expect(Math.abs(w / d - 2)).toBeLessThan(0.01);
    // Auch an nur einer Kante entlang gezogen wird er kleiner.
    expect(w).toBeLessThan(19);
    await num('Breite').fill('16'); await num('Breite').press('Tab');
    await expect(num('Tiefe')).toHaveValue('8');
    await saved();
    await page.reload(); await loaded();
    await expect(page.locator('.pl-under image')).toHaveCount(1);
    await page.locator('.he-apply').click();
    await page.locator('.he-apply-ok').click();
    await expect(page.locator('.hv')).toBeVisible();
    // Nur im Editor zu sehen.
    await expect(page.locator('.pl-under image')).toHaveCount(0);
    expect((await plan()).hall.geometry.plan.w).toBe(16);

    await page.goto('/#/hall/' + hall.id + '?grundriss=1'); await loaded();
    await page.keyboard.press('u');
    const line = (a, b, c, e) => ['0', 'LINE', '10', a, '20', b, '11', c, '21', e].join('\n');
    await page.locator('.he-planfile').setInputFiles({ name: 'PLAN.DXF', mimeType: 'application/octet-stream', buffer: Buffer.from('0\nSECTION\n2\nENTITIES\n' + line(0, 0, 40000, 0) + '\n' + line(40000, 0, 40000, 12000) + '\n0\nENDSEC\n0\nEOF\n') });
    await expect(page.locator('.pl-under path.pl-dxf')).toHaveCount(1);
    // Die Zeichnung liegt mit der Unterkante unten: y zählt in DXF nach oben.
    const box = await page.locator('.pl-ubox').boundingBox(), dxf = await page.locator('.pl-dxf').boundingBox();
    expect(Math.abs(dxf.y + dxf.height - box.y - box.height)).toBeLessThan(4); expect(Math.abs(dxf.x - box.x)).toBeLessThan(4);
    await page.locator('.he-planfile').setInputFiles({ name: 'kaputt.png', mimeType: 'image/png', buffer: Buffer.from('nix') });
    await expect(page.locator('#toast')).toContainText('nicht gelesen', { timeout: 10000 });
    await expect(page.locator('.pl-under path.pl-dxf')).toHaveCount(1);
    await page.locator('.he-insp .he-del').click();
    await expect(page.locator('.pl-under *')).toHaveCount(0);
    await page.keyboard.press('v');
    await page.keyboard.press('Control+z');
    await expect(page.locator('.pl-under path.pl-dxf')).toHaveCount(1);
  });
});

test('a building plan still being read: applying waits for it, leaving says it is lost', async ({ page, context }) => {
  await withHall(page, context, [], async ({ hall }) => {
    await page.addInitScript(() => { const read = FileReader.prototype.readAsDataURL; FileReader.prototype.readAsDataURL = function (file) { window.readOn = () => read.call(this, file); }; });
    await page.goto('/#/hall/' + hall.id + '?grundriss=1'); await page.reload();
    await expect(page.locator('.he')).toHaveAttribute('aria-busy', 'false');
    // Eine Änderung, die sich übernehmen lässt.
    await page.keyboard.press('u');
    const picture = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = 40; c.height = 20; return c.toDataURL('image/png').split(',')[1]; });
    const choose = async () => {
      await page.evaluate(() => { window.readOn = null; });
      await page.locator('.he-planfile').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
      await expect.poll(() => page.evaluate(() => !!window.readOn)).toBe(true);
    };
    const apply = page.locator('.he-apply'), image = page.locator('.pl-under image');
    await choose(); await page.evaluate(() => window.readOn());
    await expect(image).toHaveCount(1); await expect(apply).toBeEnabled();
    const first = await image.getAttribute('href');
    await choose();
    await expect(page.locator('.he-status')).toHaveText('Bauplan wird gelesen …');
    await expect(apply).toBeDisabled();
    await page.evaluate(() => window.readOn());
    await expect(apply).toBeEnabled();
    expect(first).toBeTruthy();
    // Offene Prüfung: dahinter kommt kein Bauplan mehr dazu.
    await apply.click();
    await expect(page.locator('.he-apply-ok')).toBeVisible();
    await page.evaluate(() => { window.readOn = null; });
    await page.locator('.he-planfile').setInputFiles({ name: 'plan.png', mimeType: 'image/png', buffer: Buffer.from(picture, 'base64') });
    await expect(page.locator('#toast')).toContainText('Der Bauplan wurde nicht hinterlegt');
    expect(await page.evaluate(() => window.readOn)).toBe(null);
    await page.locator('.he-dialog .btn-ghost').click();
    await choose();
    await page.evaluate(() => { window.goOn = window.readOn; location.hash = '#/garages'; });
    await expect(page.locator('.he')).toHaveCount(0);
    await page.evaluate(() => window.goOn());
    await expect(page.locator('#toast')).toContainText('weil du den Editor vorher verlassen hast');
  });
});

test('export: PNG, SVG and DXF are files named after the hall; print opens a window without blocked styles', async ({ page, context }) => {
  await withHall(page, context, [[1, 1], [8, 9]], async ({ hall, tag }) => {
    const violations = [];
    context.on('page', (p) => p.on('console', (m) => { if (/Content Security Policy/.test(m.text())) violations.push(m.text()); }));
    page.on('console', (m) => { if (/Content Security Policy/.test(m.text())) violations.push(m.text()); });
    await context.addInitScript(() => { window.print = () => { document.title = 'gedruckt'; }; });
    await openHall(page, hall.id);
    for (const [fmt, ext, check] of [
      ['PNG', 'png', (b) => b.subarray(1, 4).toString() === 'PNG' && b.length > 5000],
      ['SVG', 'svg', (b) => b.toString().includes('W1 ' ) && b.toString().startsWith('<svg')],
      ['DXF', 'dxf', (b) => b.toString().includes('VEHICLES')],
    ]) {
      await page.locator('.hv-export').click();
      const [dl] = await Promise.all([page.waitForEvent('download'), page.locator('.hv-export-list .btn', { hasText: fmt }).click()]);
      expect(dl.suggestedFilename()).toBe('Werkzeug-' + tag + '.' + ext);
      expect(check(fs.readFileSync(await dl.path())), fmt).toBe(true);
      await expect(page.locator('.hv-export-dlg')).toHaveCount(0);
    }
    await page.locator('.hv-export').click();
    const [win] = await Promise.all([context.waitForEvent('page'), page.locator('.hv-export-list .btn', { hasText: 'PDF' }).click()]);
    await expect(win.locator('svg text', { hasText: 'Nutzbare Fläche' })).toHaveCount(1);
    await expect.poll(() => win.locator('svg').evaluate((n) => Math.round(n.getBoundingClientRect().width) === document.documentElement.clientWidth)).toBe(true);
    await win.close();
    expect(violations).toEqual([]);
  });
});

test('icons, power and the usable area: the hall view offers and shows what the overview counts', async ({ page, context }) => {
  await withHall(page, context, [[1, 1]], async ({ call, hall, plan }) => {
    await openHall(page, hall.id);
    await page.locator('.hv-icons').click();
    await expect(page.locator('.iconmodal')).toBeVisible();
    await page.locator('.iconmodal .btn', { hasText: 'Schließen' }).click();
    await expect(page.locator('.iconmodal')).toHaveCount(0);
    await page.locator('.hv-row').first().click();
    // Lehnt der Server ab, zeigt der Schalter wieder, was gilt.
    await page.route('**/api/vehicles/*/planner', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"x"}' }), { times: 1 });
    await page.locator('.hv-power input').click();
    await expect(page.locator('.hv-power input')).toBeEnabled(); await expect(page.locator('.hv-power input')).not.toBeChecked();
    await page.locator('.hv-power input').click();
    await expect.poll(async () => (await plan()).spots[0].needs_power).toBe(true);
    await expect(page.locator('.hv-power input')).toBeChecked();
    await expect(page.locator('.hv-counts')).toContainText('6 %');
    // 20 × 12 m ohne die 60 m² Fahrstraße; ein Gefährt mit 10 m².
    await page.goto('/#/dashboard');
    await expect(page.locator('.dash-occrow', { hasText: hall.name })).toHaveAccessibleName(/, 6 % belegt, 10 m² von 180 m², 1 Gefährt$/);
  });
});

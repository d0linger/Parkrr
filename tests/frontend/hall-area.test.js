'use strict';
// Nutzbare Fläche einer Halle: die Hallenansicht (occupancy in plan-core.js) und das
// Dashboard (hallNetArea in internal/handlers/hall_area.go) zeigen dieselbe Zahl. Beide
// lesen dieselbe Tabelle; der Go-Test prüft sie gegen den Server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const core = () => import(pathToFileURL(path.join(__dirname, '../../web/static/js/plan-core.js')).href);
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/hall-area-cases.json'), 'utf8'));

for (const c of cases) {
  // Eine noch nicht gezeichnete Halle zeigt die Ansicht als Standardrechteck; der Server nennt keine Zahl.
  if (c.net === null) continue;
  test('usable area as on the server: ' + c.name, async () => {
    const { parseLayout, occupancy } = await core();
    assert.ok(Math.abs(occupancy({ ...parseLayout(c.geometry), spots: [] }).net - c.net) < 0.005);
  });
}

test('usable area: no stored layout stalls it', async () => {
  const { parseLayout, occupancy } = await core();
  // Schmale Streifen, die sich alle kreuzen: jeder zerfällt an jedem anderen.
  const grid = (n) => Array.from({ length: 2 * n }, (_, i) => (i < n ? { kind: 'lane', x: 0, y: i * 60 / n, w: 60, h: 0.05 } : { kind: 'lane', x: (i - n) * 60 / n, y: 0, w: 0.05, h: 60 }));
  const area = (excl) => { const t = process.hrtime.bigint(), o = occupancy({ ...parseLayout({ floor: [[0, 0], [60, 0], [60, 60], [0, 60]], excl }), spots: [] }); return [o.net, Number(process.hrtime.bigint() - t) / 1e6]; };
  const [net, ms] = area(grid(100));
  assert.ok(Math.abs(net - (3600 - 600 + 25)) < 0.01, String(net));
  assert.ok(ms < 5000, ms + ' ms');
  // Darüber gibt es keine Zahl statt einer falschen, ebenso bei Maßen jenseits jeder Zahl.
  const [none, quick] = area(grid(1000));
  assert.equal(none, null);
  assert.ok(quick < 5000);
  // Ein sehr langer Umriss: jedes Stück wird aus ihm ganz ausgeschnitten.
  const floor = Array.from({ length: 20000 }, (_, i) => { const a = 2 * Math.PI * i / 20000; return [30 + 30 * Math.cos(a), 30 + 30 * Math.sin(a)]; });
  assert.equal(occupancy({ ...parseLayout({ floor, excl: grid(100) }), spots: [] }).net, null);
  assert.equal(occupancy({ ...parseLayout({ Wm: 1e200, Hm: 1e200 }), spots: [] }).net, null);
  // A share is given only where it can be one: the rule of areaPct in hall_area.go.
  const pct = (w, h) => occupancy({ ...parseLayout({ Wm: 10, Hm: 8 }), spots: [{ w, h }] }).pct;
  assert.deepEqual([pct(10, 4), pct(1e200, 1e200), pct(-1e200, 1e200), pct(-5, 8)], [50, null, null, null]);
});

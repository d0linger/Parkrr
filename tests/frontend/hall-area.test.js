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

test('usable area: many overlapping blocks stay quick', async () => {
  const { parseLayout, occupancy } = await core();
  const excl = Array.from({ length: 400 }, (_, i) => ({ kind: 'maint', x: (i % 20) * 0.9, y: Math.floor(i / 20) * 0.9, w: 1, h: 1, rot: i % 7 }));
  const t = Date.now(), o = occupancy({ ...parseLayout({ floor: [[0, 0], [30, 0], [30, 30], [0, 30]], excl }), spots: [] });
  assert.ok(o.net > 500 && o.net < 600, String(o.net));
  assert.ok(Date.now() - t < 1500);
});

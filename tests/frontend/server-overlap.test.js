'use strict';
// Eine Regel für Überlappung: serverOverlap in geometry.js ist der Port von
// footprintsOverlap (internal/handlers/hall_overlap.go). Beide lesen dieselbe Tabelle;
// der Go-Test prüft sie gegen den Server, dieser hier gegen den Browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const PG = require('../../web/static/js/geometry.js');

const cases = JSON.parse(fs.readFileSync(path.join(__dirname, '../fixtures/overlap-cases.json'), 'utf8'));

test('overlap table: not empty, and the review pair is in it', () => {
  assert.ok(cases.length >= 5);
  assert.ok(cases.some((c) => c.a.x === -1.46 && c.b.x === 0.59 && c.overlap === true));
  assert.ok(cases.some((c) => c.a.x === -1.46 && c.b.x === 0.6 && c.overlap === false));
});

for (const c of cases) {
  test('serverOverlap agrees with the server: ' + c.name, () => {
    assert.equal(PG.serverOverlap(c.a, c.b), c.overlap, 'a against b');
    assert.equal(PG.serverOverlap(c.b, c.a), c.overlap, 'b against a');
  });
}

// Die bisherige Regel (rectsCollide, 2 cm) bleibt, wie sie ist: das Packen rechnet weiter
// mit ihr. Genau deshalb prüft der Planer vor dem Senden zusätzlich mit serverOverlap.
test('the packer keeps its own 2 cm rule: it accepts the review pair the server refuses', () => {
  const a = { x: -1.46, y: 1, w: 5, h: 2.07, rot: 90 }, b = { x: 0.59, y: 1, w: 5, h: 2.05, rot: 90 };
  assert.equal(PG.rectsCollide(a, b), false);
  assert.equal(PG.serverOverlap(a, b), true);
});

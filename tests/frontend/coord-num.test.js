'use strict';
// One reading of a stored coordinate for the hall view and editor (num in plan-core.js) and
// the server (jsNum in internal/handlers/hall_area.go, same cases in TestJsNumReadsNumericText).
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const core = () => import(pathToFileURL(path.join(__dirname, '../../web/static/js/plan-core.js')).href);

test('num reads numbers and numeric text with spaces only', async () => {
  const { num } = await core();
  const cases = [[10, 10], ['10', 10], [' 2.5 ', 2.5], ['+.5', 0.5], ['1e1', 10], [null, 0],
    ['x', -1], ['0x10', -1], ['', -1], ['\ufeff10', -1], ['\u008510', -1], ['\t10', -1], [[1], -1], [undefined, -1], [Infinity, -1]];
  for (const [v, want] of cases) assert.strictEqual(num(v, -1), want, JSON.stringify(v));
});

test('the stored distance: 0 stays 0, a missing one is 1 m', async () => {
  const { parseLayout } = await core();
  const buffer = (settings) => parseLayout({ Wm: 10, Hm: 10, settings }).settings.bufferM;
  assert.deepStrictEqual([buffer({ buffer: true, bufferM: 0 }), buffer({ buffer: true }), buffer({ bufferM: 9 })], [0, 1, 5]);
});

'use strict';
// One reading of a stored spot coordinate for the previous planner, the new view and the
// server (jsNum in internal/handlers/hall_area.go, same cases in TestJsNumReadsNumericText).
const test = require('node:test');
const assert = require('node:assert');
const PG = require('../../web/static/js/geometry.js');

test('coordNum reads numbers and numeric text with spaces only', () => {
  const cases = [[10, 10], ['10', 10], [' 2.5 ', 2.5], ['+.5', 0.5], ['1e1', 10], [null, 0],
    ['x', -1], ['0x10', -1], ['', -1], ['﻿10', -1], ['\u008510', -1], ['\t10', -1], [[1], -1], [undefined, -1], [Infinity, -1]];
  for (const [v, want] of cases) assert.strictEqual(PG.coordNum(v, -1), want, JSON.stringify(v));
});

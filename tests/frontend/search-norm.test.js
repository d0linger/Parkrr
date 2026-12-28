'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the real folding of the search fields, without exporting app internals.
const source = fs.readFileSync(path.join(__dirname, '../../web/static/js/app.js'), 'utf8');
const start = source.indexOf('    const norm = (s) =>');
const end = source.indexOf('    // ---------- icons', start);
assert.ok(start >= 0 && end > start, 'norm exists');
const norm = vm.runInNewContext(source.slice(start, end) + '\nnorm;');

test('search folds case, accents and both forms of ß alike', () => {
  for (const s of ['Straße', 'STRASSE', 'STRAẞE', 'strasse']) assert.equal(norm(s), 'strasse');
  assert.equal(norm('Döbler Éva'), 'dobler eva');
  assert.equal(norm(null), '');
});

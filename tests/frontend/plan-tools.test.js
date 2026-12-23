'use strict';
// Was die Hallenansicht vom bisherigen Planer übernommen hat: Export, Bauplan-Unterlage
// und „Neu anordnen“, jeweils der Teil ohne Browser.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const PG = require('../../web/static/js/geometry.js');

const load = (f) => import(pathToFileURL(path.join(__dirname, '../../web/static/js/', f)).href);
const geometry = (extra = {}) => ({
  Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 3, load: 5,
  excl: [{ kind: 'lane', x: 0, y: 5, w: 20, h: 2, rot: 0 }, { kind: 'stell', x: 1, y: 8, w: 7, h: 3, rot: 0, zid: 'za1', name: 'A1' }],
  walls: { nodes: [{ x: 0, y: 0 }, { x: 20, y: 0 }, { x: 20, y: 12 }, { x: 0, y: 12 }], edges: [{ a: 0, b: 1, kind: 'wall_ext', thick: 0.3, ops: [{ kind: 'gate', c: 0.5, w: 3 }, { kind: 'door', c: 0.1, w: 1 }] }, { a: 1, b: 2, kind: 'wall_ext', thick: 0.3 }, { a: 2, b: 3, kind: 'wall_fire', thick: 0.3 }, { a: 3, b: 0, kind: 'wall_ext', thick: 0.3 }] },
  ...extra,
});
const veh = (id, x, y, w = 4, h = 2, extra = {}) => ({ id, vehId: id, label: 'F' + id, x, y, w, h, rot: 0, status: 'busy', ...extra });

// ---------- Export ----------
test('SVG export: well-formed text for any name, no styles, everything in it', async () => {
  const { parseLayout } = await load('plan-core.js'), { planSVG } = await load('plan-export.js');
  const m = { ...parseLayout(geometry()), name: 'Halle <1> & "Süd"\u0001\uD800', spots: [veh(1, 1, 1, 4, 2, { label: '<b>\u0007x' }), veh(2, 8, 1)] };
  const { svg, W, H } = planSVG(m, '22.12.2026');
  assert.doesNotThrow(() => encodeURIComponent(svg));
  assert.ok(!/[\u0000-\u0008\u000b-\u001f]/.test(svg));
  assert.ok(!/style=|<style|<b>/.test(svg));
  assert.ok(svg.includes('Halle &lt;1&gt; &amp; &quot;Süd&quot;') && svg.includes('22.12.2026') && svg.includes('>A1<') && svg.includes('>F2<'));
  assert.ok(!/NaN|undefined|Infinity/.test(svg));
  assert.ok(W >= 20 * 40 && H >= 12 * 40);
});

test('PNG export: the picture stays within what a canvas can hold', async () => {
  const { pngScale } = await load('plan-export.js');
  assert.equal(pngScale(900, 600), 2);
  for (const [w, h] of [[20000, 300], [300, 40000], [9000, 9000]]) { const k = pngScale(w, h); assert.ok(w * k <= 8000.5 && h * k <= 8000.5 && w * h * k * k <= 4.0001e7, w + '×' + h); }
});

test('DXF export: reads back in metres, y upwards, with layers and ASCII only', async () => {
  const { parseLayout } = await load('plan-core.js'), { planDXF } = await load('plan-export.js');
  const m = { ...parseLayout(geometry()), name: 'x', spots: [veh(1, 1, 1, 4, 2, { label: 'Käfer\n0\nEOF' })] };
  const text = planDXF(m), back = PG.parseDXF(text);
  assert.match(text, /^[\n -~]*$/);
  assert.ok(text.includes('K\\U+00E4fer 0 EOF'));
  assert.equal(text.split('\n').filter((l) => l === 'EOF').length, 1);
  assert.ok(['WALLS', 'OPENINGS', 'ZONES', 'VEHICLES', 'FLOOR'].every((l) => text.includes('\n' + l + '\n')));
  // Der Umriss des Bodens und das Gefährt kommen an ihrer Stelle wieder an.
  assert.deepEqual(back.polylines[0], [[0, 0], [20, 0], [20, -12], [0, -12], [0, 0]]);
  assert.ok(back.polylines.some((l) => JSON.stringify(l) === JSON.stringify([[1, -1], [5, -1], [5, -3], [1, -3], [1, -1]])));
  assert.ok(Math.abs(back.bbox.minX + 0.15) < 0.01 && Math.abs(back.bbox.maxY - 0.15) < 0.01);
});

test('export file names: from the hall name, never a path', async () => {
  const { fileName } = await load('plan-export.js');
  assert.equal(fileName('Halle Süd 2', 'png'), 'Halle-Süd-2.png');
  assert.equal(fileName('../../a\\b:c', 'dxf'), 'a-b-c.dxf');
  assert.equal(fileName(' … ', 'svg'), 'Hallenplan.svg');
  assert.ok(fileName('x'.repeat(300), 'svg').length <= 64);
});

// ---------- Bauplan ----------
const dxfOf = (lines) => '0\nSECTION\n2\nENTITIES\n' + lines.map(([a, b, c, d]) => ['0', 'LINE', '10', a, '20', b, '11', c, '21', d].join('\n')).join('\n') + '\n0\nENDSEC\n0\nEOF\n';
const box = { x: 0, y: 0, w: 20, h: 12 };

test('DXF as building plan: millimetres far from the origin keep their shape and fit the floor', async () => {
  const { dxfUnderlay } = await load('plan-underlay.js');
  const u = dxfUnderlay(dxfOf([[5000000, 7000000, 5040000, 7000000], [5040000, 7000000, 5040000, 7012000]]), box, PG);
  assert.deepEqual([u.x, u.y, u.w, u.h], [0, 3, 20, 6]);
  assert.deepEqual(u.dxf, { pl: [[[0, 0], [10000, 0]], [[10000, 0], [10000, 3000]]], minX: 0, minY: 0, dw: 10000, dh: 3000 });
});

test('DXF as building plan: nothing to show and too much detail are refused with a reason', async () => {
  const { dxfUnderlay } = await load('plan-underlay.js');
  assert.throws(() => dxfUnderlay('kein dxf', box, PG), /keine Linien/);
  assert.throws(() => dxfUnderlay(dxfOf([[1, 1, 5, 1]]), box, PG), /keine Ausdehnung/);
  assert.throws(() => dxfUnderlay(dxfOf(Array.from({ length: 7000 }, (_, i) => [i, 0, 0, i])), box, PG), /zu detailliert/);
});

test('a building plan survives the way through the layout', async () => {
  const { parseLayout, layoutOut, hasUnderlay } = await load('plan-core.js'), { dxfUnderlay } = await load('plan-underlay.js');
  const m = parseLayout(geometry()); m.underlay = dxfUnderlay(dxfOf([[0, 0, 4, 0], [4, 0, 4, 2]]), box, PG);
  const back = parseLayout(JSON.parse(JSON.stringify(layoutOut(m))));
  assert.deepEqual(back.underlay, m.underlay);
  assert.equal(hasUnderlay(back), true);
  assert.equal(hasUnderlay(parseLayout(geometry({ plan: { x: 1 } }))), false);
});

// ---------- Neu anordnen ----------
const applied = (m, res) => m.spots.filter((s) => !res.removed.includes(s)).map((s) => { const c = res.moved.find((x) => x.s === s); return c ? { ...s, ...c.g } : s; });

test('rearrange: every vehicle stands validly afterwards and can drive out', async () => {
  const { parseLayout, rearrange, checkPlacement, exitContext, canExit, wallBodies } = await load('plan-core.js');
  const m = { ...parseLayout(geometry()), spots: [veh(1, 1, 1), veh(2, 2, 2), veh(3, 9, 5), veh(4, 18, 1), veh(5, 14, 9, 5, 2.2)] };
  const walls = wallBodies(m), res = rearrange(PG, m, walls), after = applied(m, res);
  assert.deepEqual(res.removed, []);
  assert.equal(res.moved.length + res.kept, 5);
  const cx = exitContext(PG, m, walls);
  for (const s of after) {
    assert.ok(checkPlacement({ ...m, spots: after }, s, s.id, walls).ok, s.label);
    assert.ok(canExit(cx, s, after.filter((o) => o !== s)), s.label + ' kommt hinaus');
    assert.ok(after.every((o) => o === s || !PG.serverOverlap(s, o)), s.label + ' überschneidet sich für den Server');
  }
  // 1 und 2 überschnitten sich vorher: der Server nähme den alten Stand nicht zurück.
  assert.equal(res.undoable, false);
});

test('rearrange: numbered places, absent, held and collected vehicles and empty spots stay', async () => {
  const { parseLayout, rearrange, wallBodies } = await load('plan-core.js');
  const spots = [veh(1, 2, 8.5), veh(2, 12, 0.5, 4, 2, { away: true }), veh(3, 16.5, 0.5, 3, 2, { held: true }), veh(4, 12, 8, 4, 2, { closed: true }), veh(5, 16.5, 8, 3, 2, { vehId: null }), veh(6, 8.5, 3)];
  const m = { ...parseLayout(geometry()), spots }, res = rearrange(PG, m, wallBodies(m));
  assert.ok(res.moved.every((x) => x.s.id === 6) && res.removed.every((s) => s.id === 6));
  assert.equal(res.kept, 5 - res.moved.length - res.removed.length); // fünf Gefährte, ein leerer Platz
  assert.equal(res.undoable, true);
});

test('rearrange: a vehicle that needs power keeps its place in the power area', async () => {
  const { parseLayout, rearrange, wallBodies } = await load('plan-core.js');
  const g = geometry(); g.excl.push({ kind: 'power', x: 12, y: 0.3, w: 7.5, h: 4, rot: 0 });
  const spots = [veh(1, 13, 1.5, 4, 2, { needsPower: true }), veh(2, 2, 2, 4, 2, { needsPower: true }), veh(3, 7, 1.7, 4, 2)];
  const m = { ...parseLayout(g), spots }, res = rearrange(PG, m, wallBodies(m));
  assert.ok(!res.moved.some((x) => x.s.id === 1) && !res.removed.length);
  assert.ok(res.moved.length > 0);
});

test('rearrange: who does not fit is named, nobody is put on top of another', async () => {
  const { parseLayout, rearrange, wallBodies } = await load('plan-core.js');
  const m = { ...parseLayout(geometry({ excl: [], walls: undefined })), spots: Array.from({ length: 9 }, (_, i) => veh(i + 1, 1 + i * 0.5, 1, 9, 5)) };
  const res = rearrange(PG, m, wallBodies(m)), after = applied(m, res);
  assert.ok(res.removed.length > 0 && after.length >= 2);
  after.forEach((s) => after.forEach((o) => assert.ok(o === s || !PG.serverOverlap(s, o))));
});

test('rearrange: running it twice settles instead of losing vehicles', async () => {
  const { parseLayout, rearrange, wallBodies } = await load('plan-core.js');
  let m = { ...parseLayout(geometry()), spots: [veh(1, 1, 1), veh(2, 6, 1), veh(3, 11, 1), veh(4, 1, 9.5)] };
  for (let i = 0; i < 3; i++) { const res = rearrange(PG, m, wallBodies(m)); assert.equal(res.removed.length, 0); m = { ...m, spots: applied(m, res) }; }
});

// ---------- bisheriger Platz ----------
test('previous place: the empty spot of last time, centred and valid, and nothing else', async () => {
  const { parseLayout, previousPlace, checkPlacement, meetsSpot } = await load('plan-core.js');
  const old = { ...veh(7, 8, 1, 6, 2.2), vehId: null };
  const m = { ...parseLayout(geometry()), id: 1, spots: [veh(1, 1, 1), old] };
  const v = { id: 3, prev_spot_id: 7, prev_hall_id: 1 };
  const got = previousPlace(m, v, 4, 1.8);
  assert.equal(got.spot, old);
  assert.deepEqual([got.x, got.y, got.w, got.h, got.rot], [9, 1.2, 4, 1.8, 0]);
  assert.equal(checkPlacement(m, got).ok, false, 'as a fresh placement the old spot is in the way');
  assert.ok(meetsSpot(m, got, old) && !meetsSpot(m, { ...got, x: 1, y: 8.5 }, old));
  assert.equal(previousPlace(m, { id: 3 }, 4, 1.8), null, 'never stood anywhere');
  assert.equal(previousPlace(m, { ...v, prev_hall_id: 2 }, 4, 1.8), null, 'another hall');
  assert.equal(previousPlace(m, { ...v, prev_spot_id: 1 }, 4, 1.8), null, 'occupied');
  assert.equal(previousPlace(m, { ...v, prev_spot_id: 99 }, 4, 1.8), null, 'gone');
  assert.equal(previousPlace({ ...m, spots: [{ ...old, held: true }] }, v, 4, 1.8), null, 'kept for a vehicle that is away');
  assert.equal(previousPlace(m, v, 13, 1.8), null, 'too long by now');
  // Der Mindestabstand gilt gegen die anderen, nicht gegen den eigenen alten Platz.
  const near = { ...m, settings: { ...m.settings, buffer: true, bufferM: 1 }, spots: [veh(1, 4.5, 1, 4, 2.2), old] };
  assert.equal(previousPlace(near, v, 6, 2.2), null);
  assert.ok(previousPlace({ ...near, spots: [near.spots[0], { ...old, noBuf: true, x: 8.6 }] }, v, 6, 2.2));
});

test('SVG export: a layout no area can be given for is drawn all the same', async () => {
  const { parseLayout } = await load('plan-core.js'), { planSVG } = await load('plan-export.js');
  const m = { ...parseLayout(geometry({ excl: Array.from({ length: 201 }, (_, i) => ({ kind: 'lane', x: i % 20, y: 1, w: 0.5, h: 0.5 })) })), name: 'Viele', spots: [] };
  assert.match(planSVG(m, '1.1.2027').svg, /Nutzbare Fläche nicht berechenbar · 0 Gefährte/);
});

test('several at once: each is checked where it ends up, the ones moved along included', async () => {
  const { parseHall, checkGroup, boxAround, spotsInFrame } = await load('plan-core.js');
  const at = (id, x, y, rot = 0) => ({ id, vehicle_id: id, vehicle_label: 'G' + id, geometry: { x, y, w: 4, h: 2, rot } });
  const m = parseHall({ hall: { id: 1, geometry: { floor: [[0, 0], [20, 0], [20, 10], [0, 10]] } }, spots: [at(1, 1, 1), at(2, 5.5, 1), at(3, 14, 1)] });
  const pair = m.spots.slice(0, 2);
  // 1 lands where 2 stood: 2 moves along, so that is free.
  assert.equal(checkGroup(m, pair, 4.4, 0).ok, true);
  const hit = checkGroup(m, pair, 6, 0);
  assert.equal(hit.ok, false); assert.match(hit.text, /^G2 überschneidet G3/);
  assert.match(checkGroup(m, pair, 0, 8).text, /^G1 außerhalb/);
  assert.deepEqual(boxAround(pair), { x: 1, y: 1, w: 8.5, h: 2, rot: 0 });
  assert.deepEqual(spotsInFrame(m, { x: 9, y: 4 }, { x: 4.5, y: 0 }).map((s) => s.id), [1, 2]);
  assert.deepEqual(spotsInFrame(m, { x: 0, y: 5 }, { x: 20, y: 9 }), []);
});

test('the place of a building plan is numbers once the layout is read, as it is drawn', async () => {
  const { parseLayout, layoutOut } = await load('plan-core.js');
  const read = (plan) => { const { href, ...at } = layoutOut(parseLayout({ ...geometry(), Wm: 20, Hm: 12, plan: { href: 'x', ...plan } })).plan; return at; };
  assert.deepEqual(read({ x: '5', y: ' 1.5 ', w: '10', h: '4', opacity: '0.3' }), { x: 5, y: 1.5, w: 10, h: 4, opacity: 0.3 });
  assert.deepEqual(read({ x: 'links', w: 0, h: -3 }), { x: 0, y: 0, w: 20, h: 12, opacity: 0.55 });
  assert.equal(parseLayout({ ...geometry(), plan: 'x' }).underlay, null);
});

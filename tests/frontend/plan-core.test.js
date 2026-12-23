'use strict';
// Hallenansicht: Weg zur Fahrstraße, Vorschläge und Einrasten (plan-core.js), mit der
// echten Geometrie-Bibliothek (geometry.js), wie der Browser sie lädt.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const PG = require('../../web/static/js/geometry.js');

const core = () => import(pathToFileURL(path.join(__dirname, '../../web/static/js/plan-core.js')).href);

// 20 × 12 m, Fahrstraße quer in der Mitte. Zwei Gefährte schließen oben links eine
// Tasche ein (x 0–5, y 0–3): rechts steht A, darunter B.
const geometry = (settings) => ({
  Wm: 20, Hm: 12, floor: [[0, 0], [20, 0], [20, 12], [0, 12]], tor: 3, load: 5, settings,
  excl: [{ kind: 'lane', x: 0, y: 5, w: 20, h: 2, rot: 0 }],
});
const spots = () => [
  { id: 1, label: 'A', x: 5, y: 0, w: 2, h: 5, rot: 0 },
  { id: 2, label: 'B', x: 0, y: 3, w: 5, h: 2, rot: 0 },
];
const inPocket = (c) => c.x + c.w / 2 < 5 && c.y + c.h / 2 < 3;

test('way out: a vehicle in an enclosed pocket cannot leave, one beside the lane can', async () => {
  const { parseLayout, exitContext, canExit } = await core();
  const m = { ...parseLayout(geometry()), spots: spots() };
  const cx = exitContext(PG, m);
  assert.equal(cx.on, true);
  assert.equal(canExit(cx, { x: 0.5, y: 0.5, w: 4, h: 1.8, rot: 0 }, m.spots), false);
  assert.equal(canExit(cx, { x: 10, y: 1, w: 4, h: 1.8, rot: 0 }, m.spots), true);
  // Ohne B ist die Tasche nach unten offen.
  assert.equal(canExit(cx, { x: 0.5, y: 0.5, w: 4, h: 1.8, rot: 0 }, m.spots.slice(0, 1)), true);
});

test('way out: a wall between a vehicle and the nearby lane shuts it in', async () => {
  const { parseLayout, exitContext, canExit } = await core();
  // Das Gefährt endet 0,4 m vor der Fahrstraße (y 5); die Wand steht genau dazwischen.
  const car = { x: 8, y: 2.8, w: 4, h: 1.8, rot: 0 };
  const open = { ...parseLayout(geometry()), spots: [] };
  assert.equal(canExit(exitContext(PG, open), car, []), true);
  const g = geometry(); g.excl.push({ kind: 'wall', x: 0, y: 4.65, w: 20, h: 0.3, rot: 0 });
  const shut = { ...parseLayout(g), spots: [] };
  assert.equal(canExit(exitContext(PG, shut), car, []), false);
  // Mit einem Tor in der Wand (hier: die Wand endet bei x 14) führt ein Weg außen herum.
  const h = geometry(); h.excl.push({ kind: 'wall', x: 0, y: 4.65, w: 14, h: 0.3, rot: 0 });
  assert.equal(canExit(exitContext(PG, { ...parseLayout(h), spots: [] }), car, []), true);
});

test('way out: no lane and no gate means no rule; a gate in a wall is a target', async () => {
  const { parseLayout, exitContext, exitTargets } = await core();
  const bare = { ...parseLayout({ ...geometry(), excl: [] }), spots: [] };
  assert.equal(exitContext(PG, bare).on, false);
  const walled = parseLayout({ ...geometry(), excl: [], walls: { nodes: [{ x: 0, y: 12 }, { x: 20, y: 12 }], edges: [{ a: 0, b: 1, kind: 'wall_ext', thick: 0.3, ops: [{ kind: 'gate', c: 0.5, w: 3.5 }] }] } });
  const t = exitTargets({ ...walled, spots: [] });
  assert.equal(t.length, 1);
  assert.ok(Math.abs(t[0].x + t[0].w / 2 - 10) < 1e-6 && Math.abs(t[0].w - 3.5) < 1e-6);
});

test('suggestions: never the pocket, and nobody who can leave today gets parked in', async () => {
  const { parseLayout, suggest, exitContext, canExit, checkPlacement } = await core();
  const m = { ...parseLayout(geometry()), spots: spots() };
  const got = suggest(m, 4, 1.8, { limit: 4, PG });
  assert.ok(got.length > 0);
  const cx = exitContext(PG, m);
  for (const s of got) {
    assert.equal(inPocket(s), false, 'suggested the enclosed pocket: ' + JSON.stringify(s));
    assert.equal(checkPlacement(m, s).ok, true);
    assert.equal(canExit(cx, s, m.spots), true);
    for (const o of m.spots) assert.equal(canExit(cx, o, m.spots.filter((x) => x !== o).concat([s])), true);
  }
  // Gegenprobe: ist Zuparken erlaubt, ist die Tasche der dichteste Platz und wird angeboten.
  const loose = { ...parseLayout(geometry({ allowBlocking: true })), spots: spots() };
  assert.ok(suggest(loose, 4, 1.8, { limit: 4, PG }).some(inPocket));
});

test('magnet: flush to a neighbour and to the floor edge, with the minimum distance when it is on', async () => {
  const { parseLayout, magnet } = await core();
  const m = { ...parseLayout(geometry()), spots: spots() };
  const d = magnet(m, { x: 7.2, y: 0.1, w: 4, h: 1.8, rot: 0 }, null, null, 0.4);
  assert.ok(Math.abs(d.dx + 0.2) < 1e-9 && Math.abs(d.dy + 0.1) < 1e-9, JSON.stringify(d));
  // Außer Reichweite: keine Verschiebung.
  assert.deepEqual(magnet(m, { x: 12.3, y: 1.2, w: 4, h: 1.8, rot: 0 }, null, null, 0.4), { dx: 0, dy: 0 });
  // Mit Mindestabstand 1 m rastet die Kante einen Meter neben dem Nachbarn ein.
  const buf = { ...parseLayout(geometry({ buffer: true, bufferM: 1 })), spots: spots() };
  const g = magnet(buf, { x: 8.15, y: 1.2, w: 4, h: 1.8, rot: 0 }, null, null, 0.4);
  assert.ok(Math.abs(g.dx + 0.15) < 1e-9, JSON.stringify(g));
});

test('suggestions: a numbered place without a way out is not suggested, a manual check still allows it', async () => {
  const { parseLayout, suggest, checkPlacement } = await core();
  // Ein nummerierter Platz genau in der Tasche: das Gefährt passt hinein, kommt aber nicht heraus.
  const pocket = (settings) => { const g = geometry(settings); g.excl.push({ kind: 'stell', x: 0, y: 0, w: 5, h: 3, rot: 0, zid: 'zp1', name: 'P1' }); return g; };
  const m = { ...parseLayout(pocket()), spots: spots() };
  const got = suggest(m, 4, 1.8, { limit: 4, PG });
  assert.ok(got.length > 0);
  assert.deepEqual(got.filter((s) => s.place === 'P1' || inPocket(s)), []);
  // Von Hand bleibt der Platz wählbar: die Prüfung der Stelle kennt keinen Weg hinaus.
  assert.equal(checkPlacement(m, { x: 0.5, y: 0.6, w: 4, h: 1.8, rot: 0 }).ok, true);
  // Gegenprobe: ist Zuparken erlaubt, steht der Platz an erster Stelle.
  const loose = { ...parseLayout(pocket({ allowBlocking: true })), spots: spots() };
  assert.equal(suggest(loose, 4, 1.8, { limit: 4, PG })[0].place, 'P1');
  // Ein Platz an der Fahrstraße wird weiter vorgeschlagen.
  const g2 = geometry(); g2.excl.push({ kind: 'stell', x: 10, y: 7.5, w: 5, h: 3, rot: 0, zid: 'zp2', name: 'P2' });
  assert.equal(suggest({ ...parseLayout(g2), spots: spots() }, 4, 1.8, { limit: 4, PG })[0].place, 'P2');
});

test('plan: a spot keeps its version exactly as the server sent it', async () => {
  const { parseHall } = await core();
  const at = '2026-12-10T12:00:00.123456Z';
  const m = parseHall({ hall: { id: 1, geometry: geometry(), rev: 4 }, spots: [{ id: 1, label: 'A', geometry: { x: 5, y: 0, w: 2, h: 5 }, updated_at: at }, { id: 2, label: 'B', geometry: {} }] });
  // Mikrosekunden bleiben: der Server vergleicht die Version auf den Zeitpunkt genau.
  assert.equal(m.spots[0].version, at);
  assert.equal(m.spots[1].version, null);
  assert.equal(m.rev, 4);
});

test('layout: wall blocks typed in older layouts keep their type', async () => {
  const { parseLayout, layoutOut, checkPlacement } = await core();
  const g = geometry({ buffer: false, bufferM: 1, extra: 'x' });
  g.excl.push({ kind: 'wall_fire', x: 10, y: 0, w: 5, h: 0.3, rot: 0, label: 'Brandwand', mat: 'stahlbeton', note: 'F90' });
  const m = { ...parseLayout(g), spots: [] };
  // In dieser Ansicht ein gewöhnlicher, sperrender Wandblock …
  assert.equal(m.zones[1].kind, 'wall');
  assert.equal(checkPlacement(m, { x: 10, y: 0, w: 4, h: 1.8, rot: 0 }).why, 'zone');
  // … der beim Speichern seine Art behält, solange er ein Wandblock bleibt.
  const out = layoutOut(m).excl[1];
  assert.equal(out.kind, 'wall_fire');
  assert.equal(out.label, 'Brandwand');
  assert.equal(parseLayout(layoutOut(m)).zones[1].src.kind, 'wall_fire');
  m.zones[1].kind = 'column';
  assert.equal(layoutOut(m).excl[1].kind, 'column');
});

test('place: the identifier is the first 40 characters of the trimmed name, counted in code points', async () => {
  const { parseLayout, placeId } = await core();
  assert.equal(placeId('  A1 '), 'A1');
  assert.equal(placeId('x'.repeat(45)), 'x'.repeat(40));
  // Ein Zeichen außerhalb der Grundebene zählt als eines und wird nicht halbiert.
  const long = 'P' + '\u{1F697}'.repeat(45);
  assert.equal(placeId(long), 'P' + '\u{1F697}'.repeat(39));
  assert.equal(placeId(null), '');
  const m = parseLayout({ ...geometry(), excl: [{ kind: 'stell', x: 1, y: 8, w: 7, h: 3, name: ' ' + long }] });
  assert.equal(m.zones[0].name, placeId(long));
});

test('plan: a stored layout that is neither an object nor empty is marked, an empty one is not', async () => {
  const { parseHall } = await core();
  const of = (g) => parseHall({ hall: { id: 1, geometry: g, rev: 1 }, spots: [] }).foreign;
  assert.equal(of(geometry()), false);
  assert.equal(of({}), false);
  assert.equal(of([]), false);
  assert.equal(of(null), false);
  assert.equal(of(undefined), false);
  assert.equal(of([1]), true);
  assert.equal(of(7), true);
  assert.equal(of('text'), true);
  // Gezeichnet wird trotzdem die Standardhalle.
  assert.equal(parseHall({ hall: { id: 1, geometry: [1], rev: 1 }, spots: [] }).Wm, 14);
});

// Heuboden-artige Halle, Wandmaß Innenkante: oben ein Raum 36,10 × 12,60 m, links darunter
// ein zweiter 9,90 × 8,10 m. Die Wand dazwischen (y 12,60, x 0–9,90) zweigt an beiden Enden
// ab. Der gespeicherte Boden passt nicht zu den Wänden (das alte Rechteck).
const heuboden = (floor) => ({
  Wm: 36.1, Hm: 20.7, wallRef: 'inner',
  floor: floor || [[0, 0], [36.1, 0], [36.1, 20.7], [0, 20.7]],
  walls: {
    nodes: [{ x: 0, y: 0 }, { x: 36.1, y: 0 }, { x: 36.1, y: 12.6 }, { x: 23.35, y: 12.6 }, { x: 9.9, y: 12.6 }, { x: 0, y: 12.6 }, { x: 0, y: 20.7 }, { x: 9.9, y: 20.7 }],
    edges: [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 0], [5, 6], [6, 7], [7, 4]].map(([a, b], i) => ({
      a, b, kind: 'wall_ext', thick: 0.3, ops: i === 4 ? [{ c: 0.85, w: 2.5, kind: 'door' }] : [],
    })),
  },
});
const area = (pts) => Math.abs(pts.reduce((a, p, i) => { const q = pts[(i + 1) % pts.length]; return a + p[0] * q[1] - q[0] * p[1]; }, 0) / 2);

test('floor from walls: an inner wall that branches off leaves the outside outline', async () => {
  const { parseLayout, wallOutline } = await core();
  const m = parseLayout(heuboden());
  const res = wallOutline(m.walls);
  assert.equal(res.error, undefined);
  assert.ok(Math.abs(area(res.pts) - (36.1 * 12.6 + 9.9 * 8.1)) < 0.01, 'area ' + area(res.pts));
  // Die Zwischenwand gehört nicht zum Umriss: kein Punkt kommt doppelt vor.
  assert.equal(new Set(res.pts.map((p) => p.join())).size, res.pts.length);
  // Eine frei endende Wand und eine Box in der Halle ändern den Umriss nicht.
  const w = JSON.parse(JSON.stringify(m.walls));
  w.nodes.push({ x: 20, y: 5 }, { x: 25, y: 5 }, { x: 25, y: 8 }, { x: 20, y: 8 }, { x: 30, y: 6 });
  w.edges.push(...[[8, 9], [9, 10], [10, 11], [11, 8], [10, 12]].map(([a, b]) => ({ a, b, kind: 'wall_int', thick: 0.2, ops: [] })));
  assert.ok(Math.abs(area(wallOutline(w).pts) - area(res.pts)) < 0.01);
});

test('floor from walls: separate outlines, open walls and a pinch are refused', async () => {
  const { wallOutline } = await core();
  const box = (x, y, n) => [[x, y], [x + 4, y], [x + 4, y + 4], [x, y + 4]].map(([a, b]) => ({ x: a, y: b })).map((p, i) => ({ p, e: { a: n + i, b: n + (i + 1) % 4, kind: 'wall_ext', thick: 0.3, ops: [] } }));
  const graph = (...parts) => ({ nodes: parts.flat().map((q) => q.p), edges: parts.flat().map((q) => q.e) });
  assert.match(wallOutline(graph(box(0, 0, 0), box(10, 0, 4))).error, /getrennte/);
  const open = graph(box(0, 0, 0)); open.edges.pop();
  assert.match(wallOutline(open).error, /keine Fläche/);
  // Zwei Räume, die sich nur in einer Ecke berühren.
  const pinch = { nodes: [{ x: 0, y: 0 }, { x: 4, y: 0 }, { x: 4, y: 4 }, { x: 0, y: 4 }, { x: 8, y: 4 }, { x: 8, y: 8 }, { x: 4, y: 8 }],
    edges: [[0, 1], [1, 2], [2, 3], [3, 0], [2, 4], [4, 5], [5, 6], [6, 2]].map(([a, b]) => ({ a, b, kind: 'wall_ext', thick: 0.3, ops: [] })) };
  assert.match(wallOutline(pinch).error, /einfachen/);
});

test('walls on the inner face stay out of the rooms, whatever the stored floor', async () => {
  const { parseLayout, wallOutline, wallBodies, checkPlacement } = await core();
  for (const fitted of [false, true]) {
    const base = parseLayout(heuboden());
    const m = { ...base, spots: [] };
    if (fitted) m.floor = wallOutline(m.walls).pts;
    const walls = wallBodies(m);
    const at = (x, y, w, h) => checkPlacement(m, { id: 'n', x, y, w, h, rot: 0 }, null, walls);
    // Oben, bündig an der Zwischenwand und an der Außenwand rechts davon.
    assert.deepEqual(at(0, 10.1, 5, 2.5), { ok: true }, 'flush to the partition, floor fitted=' + fitted);
    assert.deepEqual(at(8, 10.1, 5, 2.5), { ok: true }, 'across the corner above the lower room');
    assert.deepEqual(at(31.1, 10.1, 5, 2.5), { ok: true }, 'flush to the outer corner');
    // Unten, bündig an Außenwand links, rechts und unten.
    assert.deepEqual(at(0, 18.2, 5, 2.5), { ok: true });
    assert.deepEqual(at(4.9, 18.2, 5, 2.5), { ok: true });
    // In die Wand hinein geht es nicht.
    assert.equal(at(31.2, 10.1, 5, 2.5).ok, false);
  }
});

test('wall ends: an inside corner gets no cap that reaches into the hall', async () => {
  const { parseLayout, wallBodies } = await core();
  const m = { ...parseLayout(heuboden()), spots: [] };
  const byEdge = new Map(wallBodies(m).map((w) => [w.i, w]));
  // Die rechte Wand des unteren Raums (7 → 4) endet oben an der Zwischenwand.
  assert.equal(byEdge.get(8).cb, 0);
  // Die äußeren Ecken bleiben geschlossen.
  assert.equal(byEdge.get(0).ca, 0.15);
  assert.equal(byEdge.get(0).cb, 0.15);
});

test('walls: a wall that ends on another wall line joins it, though that wall has no node there', async () => {
  const { parseLayout, wallOutline, wallBodies, checkPlacement } = await core();
  const g = heuboden();
  // Die linke Außenwand als eine einzige Wand von oben bis unten; die Zwischenwand endet auf ihr.
  g.walls.edges = g.walls.edges.filter((e) => !(e.a === 5 && (e.b === 0 || e.b === 6)));
  g.walls.edges.push({ a: 0, b: 6, kind: 'wall_ext', thick: 0.3, ops: [] });
  const m = { ...parseLayout(g), spots: [] };
  const res = wallOutline(m.walls);
  assert.ok(Math.abs(area(res.pts) - (36.1 * 12.6 + 9.9 * 8.1)) < 0.01);
  m.floor = res.pts;
  const walls = wallBodies(m);
  assert.deepEqual(checkPlacement(m, { id: 'n', x: 0, y: 10.1, w: 5, h: 2.5, rot: 0 }, null, walls), { ok: true });
  assert.deepEqual(checkPlacement(m, { id: 'n', x: 0, y: 18.2, w: 5, h: 2.5, rot: 0 }, null, walls), { ok: true });
});

test('floor from walls: walls that cross the outline join it, and the floor follows the outside of both', async () => {
  const { wallOutline } = await core();
  const ring = (pts, n) => pts.map(([x, y], i) => ({ p: { x, y }, e: { a: n + i, b: n + (i + 1) % pts.length, kind: 'wall_ext', thick: 0.3, ops: [] } }));
  const parts = [...ring([[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]], 0), ...ring([[2, 2], [8, 2], [2, 8]], 6)];
  // Das Dreieck ragt bei (4,4)–(6,4)–(4,6) aus dem L: 64 m² + 2 m², ein einfacher Umriss.
  const r = wallOutline({ nodes: parts.map((q) => q.p), edges: parts.map((q) => q.e) });
  assert.equal(r.error, undefined);
  assert.ok(Math.abs(area(r.pts) - 66) < 0.01, 'area ' + area(r.pts));
});

test('walls: a wall that borders no room takes its side from the floor, though rooms exist elsewhere', async () => {
  const { parseLayout, wallBodies, checkPlacement } = await core();
  const box = [[10, 10], [12, 10], [12, 12], [10, 12]];
  const m = { ...parseLayout({
    wallRef: 'inner', floor: [[0, 0], [20, 0], [20, 20], [0, 20]],
    walls: { nodes: [{ x: 0, y: 0 }, { x: 0, y: 20 }, ...box.map(([x, y]) => ({ x, y }))],
      edges: [{ a: 0, b: 1 }, { a: 2, b: 3 }, { a: 3, b: 4 }, { a: 4, b: 5 }, { a: 5, b: 2 }].map((e) => ({ ...e, kind: 'wall_ext', thick: 0.3, ops: [] })) },
  }), spots: [] };
  assert.deepEqual(checkPlacement(m, { id: 'n', x: 0, y: 2, w: 5, h: 2.5, rot: 0 }, null, wallBodies(m)), { ok: true });
});

test('floor from walls: a centimetre of wall still closes the outline', async () => {
  const { wallOutline } = await core();
  const pts = [[0, 0], [0.01, 0], [10, 0], [10, 8], [0, 8]];
  const r = wallOutline({ nodes: pts.map(([x, y]) => ({ x, y })), edges: pts.map((_, i) => ({ a: i, b: (i + 1) % pts.length, kind: 'wall_ext', thick: 0.3, ops: [] })) });
  assert.equal(r.error, undefined);
  assert.ok(Math.abs(area(r.pts) - 80) < 0.01);
});

test('floor from walls: the outline is checked as it is saved, to the centimetre', async () => {
  const { wallOutline } = await core();
  // 3 mm of wall at a corner: saved to the centimetre, its end falls onto the corner.
  const pts = [[0, 0], [10, 0], [10, 0.003], [10, 8], [0, 8]];
  const r = wallOutline({ nodes: pts.map(([x, y]) => ({ x, y })), edges: pts.map((_, i) => ({ a: i, b: (i + 1) % pts.length, kind: 'wall_ext', thick: 0.3, ops: [] })) });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.pts.map((p) => p.join(',')).sort(), ['0,0', '0,8', '10,0', '10,8']);
});

test('floor from walls: two nodes at the same spot are one corner', async () => {
  const { wallOutline, wallRooms } = await core();
  // The last wall ends on a second node at (0,0), not on the first one.
  const nodes = [[0, 0], [10, 0], [10, 8], [0, 8], [0, 0]].map(([x, y]) => ({ x, y }));
  const edges = [[0, 1], [1, 2], [2, 3], [3, 4]].map(([a, b]) => ({ a, b, kind: 'wall_ext', thick: 0.3, ops: [] }));
  const r = wallOutline({ nodes, edges });
  assert.equal(r.error, undefined);
  assert.ok(Math.abs(area(r.pts) - 80) < 0.01);
  assert.equal(wallRooms({ nodes, edges }).length, 1);
});

test('walls: walls that cross without a node still enclose their rooms', async () => {
  const { wallRooms, parseLayout, wallBodies } = await core();
  // Ein Bogen über Kreuz: (0,0)→(10,10)→(10,0)→(0,10)→(0,0); die Diagonalen kreuzen sich bei (5,5).
  const pts = [[0, 0], [10, 10], [10, 0], [0, 10]];
  const walls = { nodes: pts.map(([x, y]) => ({ x, y })), edges: pts.map((_, i) => ({ a: i, b: (i + 1) % 4, kind: 'wall_ext', thick: 0.3, ops: [] })) };
  const rooms = wallRooms(walls);
  assert.equal(rooms.length, 2);
  assert.ok(rooms.every((r) => Math.abs(area(r) - 25) < 0.01));
  // Die rechte Wand (10,10)→(10,0) liegt am rechten Dreieck: ihr Körper sitzt außen (x > 10).
  const m = { ...parseLayout({ wallRef: 'inner', floor: [[-50, -50], [50, -50], [50, 50], [-50, 50]], walls }), spots: [] };
  const right = wallBodies(m).find((w) => w.i === 1);
  assert.ok(right.ax > 10, 'body x ' + right.ax);
});

test('walls: a wall that borders a room along part of its length takes its side from that room', async () => {
  const { parseLayout, wallBodies } = await core();
  // Raum 0–6 × 0–4; die untere Wand läuft als eine Wand bis x 20 weiter, der Boden ist ein großes Rechteck.
  const m = { ...parseLayout({
    wallRef: 'inner', floor: [[-30, -30], [30, -30], [30, 30], [-30, 30]],
    walls: { nodes: [{ x: 0, y: 0 }, { x: 6, y: 0 }, { x: 6, y: 4 }, { x: 0, y: 4 }, { x: 20, y: 4 }],
      edges: [[0, 1], [1, 2], [3, 0], [3, 4]].map(([a, b]) => ({ a, b, kind: 'wall_ext', thick: 0.3, ops: [] })) },
  }), spots: [] };
  const parts = wallBodies(m).filter((b) => b.i === 3);
  // Zwei Stücke, geteilt an der Raumecke (6,4); beide liegen innenkant unterhalb von y 4,
  // das Stück am Raum außerhalb des Raums, das weiterlaufende in seiner Flucht.
  assert.equal(parts.length, 2);
  assert.ok(parts.every((w) => Math.abs(w.ay - 4.15) < 1e-9 && Math.abs(w.by - 4.15) < 1e-9), 'body y ' + parts.map((w) => w.ay));
  // Das weiterlaufende Stück grenzt an keinen Raum und nimmt seine Seiten vom Boden: sein
  // freies Ende liegt in der Halle und bekommt keinen Abschluss über das gezeichnete Ende
  // hinaus (wie jede Wand ohne Raum); an der Teilung auch nicht.
  assert.equal(parts[1].cb, 0);
  assert.equal(parts[0].cb, 0);
  assert.equal(parts[1].ca, 0);
});

const wallsOf = (nodes, pairs) => ({ nodes: nodes.map(([x, y]) => ({ x, y })), edges: pairs.map(([a, b]) => ({ a, b, kind: 'wall_ext', thick: 0.3, ops: [] })) });

test('walls: one drawn wall that is a partition along one part and an outer wall along another', async () => {
  const { parseLayout, wallBodies, checkPlacement } = await core();
  // Links ein Raum 0–10 × 0–14, rechts einer 10–20 × 0–10. Die Wand x 10 ist eine einzige
  // Wand von y 0 bis 14: bis y 10 trennt sie die Räume, darüber ist sie Außenwand.
  const geo = { wallRef: 'inner', floor: [[-5, -5], [30, -5], [30, 20], [-5, 20]],
    walls: wallsOf([[0, 0], [10, 0], [10, 14], [0, 14], [20, 0], [20, 10], [10, 10]],
      [[0, 1], [1, 2], [2, 3], [3, 0], [1, 4], [4, 5], [5, 6]]) };
  const m = { ...parseLayout(geo), spots: [] };
  const walls = wallBodies(m), parts = walls.filter((w) => w.i === 1);
  assert.equal(parts.length, 2);
  // Das obere Stück liegt außen (rechts von x 10), nicht mittig in die Halle hinein.
  const upper = parts.find((w) => w.t0 > 0);
  assert.ok(Math.min(upper.ax, upper.bx) >= 10 - 1e-9, 'upper body x ' + upper.ax);
  // Ein Fahrzeug links, bündig an der Wand neben dem Außenstück, passt.
  assert.deepEqual(checkPlacement(m, { id: 'n', x: 5, y: 11, w: 5, h: 2.5, rot: 0 }, null, walls), { ok: true });
  // Das Trennstück läuft in der Flucht des Außenstücks weiter.
  const lower = parts.find((w) => w.t0 === 0);
  assert.ok(Math.abs(lower.ax - upper.ax) < 1e-9);
});

test('walls: a thinner wall that continues a shifted wall keeps its face on the drawn line', async () => {
  const { parseLayout, wallBodies } = await core();
  // Raum 0–10 × 0–8, Innenkante; die untere Wand läuft als dünne Wand (10 cm) bis x 20 weiter.
  const geo = { wallRef: 'inner', floor: [[-5, -5], [30, -5], [30, 20], [-5, 20]], walls: wallsOf([[0, 0], [10, 0], [10, 8], [0, 8], [20, 0]], [[0, 1], [1, 2], [2, 3], [3, 0], [1, 4]]) };
  geo.walls.edges[4].thick = 0.1;
  const thin = wallBodies({ ...parseLayout(geo), spots: [] }).find((w) => w.i === 4);
  assert.ok(Math.abs(thin.ay + 0.05) < 1e-9, 'thin body y ' + thin.ay);
});

test('walls: a walled room left out of the floor is no hall; its wall stays out of the hall', async () => {
  const { parseLayout, wallBodies, checkPlacement } = await core();
  // Halle 0–20 × 0–10 als Boden; daneben ein ummauerter Schuppen 20–26, nicht im Boden.
  const shed = [[20, 0], [26, 0], [26, 10], [20, 10]];
  for (const hallWalls of [false, true]) {
    const nodes = hallWalls ? [...shed, [0, 0], [0, 10]] : shed;
    const pairs = hallWalls ? [[0, 1], [1, 2], [2, 3], [3, 0], [0, 4], [4, 5], [5, 3]] : [[0, 1], [1, 2], [2, 3], [3, 0]];
    const m = { ...parseLayout({ wallRef: 'inner', floor: [[0, 0], [20, 0], [20, 10], [0, 10]], walls: wallsOf(nodes, pairs) }), spots: [] };
    const walls = wallBodies(m), shared = walls.find((w) => w.i === 3);
    assert.ok(Math.min(shared.ax, shared.bx) >= 20 - 1e-9, 'hall walls ' + hallWalls + ': shared wall x ' + shared.ax);
    assert.deepEqual(checkPlacement(m, { id: 'n', x: 15, y: 4, w: 5, h: 2.5, rot: 0 }, null, walls), { ok: true });
  }
});

test('walls: a floor with notches still takes in the room it covers', async () => {
  const { parseLayout, wallBodies, checkPlacement } = await core();
  // Raum 30 × 10, Innenkante; der Boden hat oben und unten bei x 14.5–15.5 eine 0.6 m tiefe Kerbe.
  const floor = [[0, 0], [14.5, 0], [14.5, 0.6], [15.5, 0.6], [15.5, 0], [30, 0], [30, 10], [15.5, 10], [15.5, 9.4], [14.5, 9.4], [14.5, 10], [0, 10]];
  const m = { ...parseLayout({ wallRef: 'inner', floor, walls: wallsOf([[0, 0], [30, 0], [30, 10], [0, 10]], [[0, 1], [1, 2], [2, 3], [3, 0]]) }), spots: [] };
  assert.deepEqual(checkPlacement(m, { id: 'n', x: 1, y: 0, w: 5, h: 2.5, rot: 0 }, null, wallBodies(m)), { ok: true });
});

test('placement: shapes of no size overlap only where they meet', async () => {
  const { quadsOverlap } = await core();
  const pt = (x, y) => [[x, y], [x, y], [x, y], [x, y]];
  assert.equal(quadsOverlap(pt(0, 0), pt(5, 5)), false);
  assert.equal(quadsOverlap(pt(1, 1), pt(1, 1)), true);
  assert.equal(quadsOverlap(pt(1, 1), [[0, 0], [2, 0], [2, 2], [0, 2]]), true);
  assert.equal(quadsOverlap(pt(5, 1), [[0, 0], [2, 0], [2, 2], [0, 2]]), false);
  // Eine Linie (Fläche 0) über ihr Ende hinaus trennt sich in ihrer eigenen Richtung.
  const line = [[0, 0], [2, 0], [2, 0], [0, 0]];
  assert.equal(quadsOverlap(line, [[3, -1], [4, -1], [4, 1], [3, 1]]), false);
  assert.equal(quadsOverlap(line, [[1, -1], [1.5, -1], [1.5, 1], [1, 1]]), true);
  // Zwei Linien auf derselben Geraden, die sich überdecken, und ein Punkt auf einer Linie.
  assert.equal(quadsOverlap(line, [[1, 0], [3, 0], [3, 0], [1, 0]]), true);
  assert.equal(quadsOverlap(line, pt(1, 0)), true);
  // Auf derselben Geraden, aber getrennt; und neben der Linie.
  assert.equal(quadsOverlap(line, [[3, 0], [4, 0], [4, 0], [3, 0]]), false);
  assert.equal(quadsOverlap(line, pt(1, 0.5)), false);
});

test('walls: a junction saved finer than a centimetre stays joined when read', async () => {
  const { parseLayout, wallRooms, wallOutline } = await core();
  // Eine schräge obere Wand, gespeichert mit Bruchteilen eines Zentimeters; die Trennwand
  // endet genau auf ihr. Auf den Zentimeter gelesen liegt das Ende gut 1 cm neben der Wand.
  const nodes = [[0, 0], [10, 0], [10.00617, 7.80509], [0.04988, 8.17507], [6.24481, 7.94486], [6.24, 0]];
  const m = parseLayout({ walls: wallsOf(nodes, [[0, 5], [5, 1], [1, 2], [2, 3], [3, 0], [4, 5]]) });
  assert.equal(wallRooms(m.walls).length, 2);
  assert.equal(wallOutline(m.walls).error, undefined);
});

test('walls: a wall joined by a node a little off its line keeps its side', async () => {
  const { parseLayout, wallBodies, checkPlacement } = await core();
  // Die Trennwand endet gut 2 cm neben der schrägen Wand (10,5)–(0,10): sie gehört dazu,
  // und die Räume folgen diesem Knick. Die schräge Wand bleibt trotzdem außen.
  const geo = { wallRef: 'inner', floor: [[-5, -5], [20, -5], [20, 20], [-5, 20]],
    walls: wallsOf([[0, 0], [5, 0], [10, 0], [10, 5], [0, 10], [4.99, 7.48]], [[0, 1], [1, 2], [2, 3], [3, 4], [4, 0], [1, 5]]) };
  const m = { ...parseLayout(geo), spots: [] }, walls = wallBodies(m);
  const nx = -0.4472135955, ny = -0.894427191; // Normale der schrägen Wand, in den Raum
  for (const w of walls.filter((b) => b.i === 3)) {
    const ox = w.ax - (10 - 10 * w.t0), oy = w.ay - (5 + 5 * w.t0);
    assert.ok(Math.abs(ox * nx + oy * ny + 0.15) < 1e-6, 'stretch ' + w.t0 + ': offset ' + (ox * nx + oy * ny));
  }
  assert.deepEqual(checkPlacement(m, { id: 'n', x: 6, y: 5.4, w: 1, h: 1, rot: 0 }, null, walls), { ok: true });
});

test('walls: past the budget the walls are taken as drawn, and quickly', async () => {
  const { parseLayout, wallBodies, WALL_LIMIT } = await core();
  // Ein Gitter, dessen Wände sich tausendfach kreuzen, ohne Knoten an den Kreuzungen.
  const nodes = [], pairs = [];
  for (let i = 0; i < 120; i++) {
    nodes.push([i * 0.5, 0], [i * 0.5, 60]); pairs.push([4 * i, 4 * i + 1]);
    nodes.push([0, i * 0.5 + 0.25], [60, i * 0.5 + 0.25]); pairs.push([4 * i + 2, 4 * i + 3]);
  }
  const m = { ...parseLayout({ floor: [[0, 0], [60, 0], [60, 60], [0, 60]], walls: wallsOf(nodes, pairs) }), spots: [] };
  let t = Date.now();
  const crossed = wallBodies(m);
  // Die Kreuzungen teilen nichts; nur die Wand bei x 0, auf der die Querwände enden, ist geteilt.
  assert.equal(crossed.filter((w) => w.i !== 0).length, pairs.length - 1, 'crossings past the budget are not split');
  // Zu viele Wände: keine Teilung, keine Kreuzungen.
  const many = [], mp = [];
  for (let i = 0; i <= WALL_LIMIT; i++) { many.push([i, 0], [i, 5]); mp.push([2 * i, 2 * i + 1]); }
  const big = { ...parseLayout({ floor: [[0, 0], [2000, 0], [2000, 10], [0, 10]], walls: wallsOf(many, mp) }), spots: [] };
  assert.equal(wallBodies(big).length, mp.length);
  assert.ok(Date.now() - t < 5000, 'took ' + (Date.now() - t) + ' ms');
});

test('walls: a partition between walls shifted to opposite sides stays centred, in any drawing order', async () => {
  const { parseLayout, wallBodies } = await core();
  // A (0–5) hat nur oben einen Raum, B (10–15) nur unten; C (5–10) hat oben und unten einen.
  // Innenkante: A rückt nach unten, B nach oben; C kann keinem folgen und bleibt mittig.
  const nodes = [[0, 0], [5, 0], [10, 0], [15, 0], [0, 5], [5, 5], [10, 5], [5, -5], [10, -5], [15, -5], [7.5, 0]];
  const base = [[0, 1], [1, 5], [5, 4], [4, 0], [5, 6], [6, 2], [1, 7], [7, 8], [8, 2], [2, 3], [3, 9], [9, 8]];
  const floor = [[-5, -10], [20, -10], [20, 10], [-5, 10]];
  const runs = { direct: [[1, 2]], through: [[1, 10], [10, 2]] };
  for (const [name, mid] of Object.entries(runs)) {
    const results = [];
    for (const order of ['forward', 'backward']) {
      const pairs = order === 'forward' ? [...base, ...mid] : [...mid, ...base].reverse();
      const m = { ...parseLayout({ wallRef: 'inner', floor, walls: wallsOf(nodes, pairs) }), spots: [] };
      const walls = wallBodies(m), at = (x) => walls.find((w) => Math.abs(w.uy) < 1e-9 && Math.min(w.ax, w.bx) < x && Math.max(w.ax, w.bx) > x && Math.abs(w.ay) < 0.5);
      assert.ok(Math.abs(at(2.5).ay + 0.15) < 1e-9, name + ' ' + order + ': A below, y ' + at(2.5).ay);
      assert.ok(Math.abs(at(12.5).ay - 0.15) < 1e-9, name + ' ' + order + ': B above, y ' + at(12.5).ay);
      for (const x of [6, 9]) assert.ok(Math.abs(at(x).ay) < 1e-9, name + ' ' + order + ': C centred at ' + x + ', y ' + at(x).ay);
      results.push(walls.map((w) => [w.ax, w.ay, w.bx, w.by].map((v) => v.toFixed(6)).sort().join()).sort().join('|'));
    }
    assert.equal(results[0], results[1], name + ': the same walls in both orders');
  }
});

test('walls: past the budget of split points the walls are taken as drawn', async () => {
  const { parseLayout, wallBodies } = await core();
  // Zehn Wände auf einer Geraden, auf der viele Knoten liegen: jeder teilt alle zehn.
  const hall = (points) => {
    const nodes = [], pairs = [];
    for (let k = 0; k < 10; k++) { nodes.push([-k - 1, 0], [1000 + k, 0]); pairs.push([2 * k, 2 * k + 1]); }
    for (let i = 1; i <= points; i++) nodes.push([i * (1000 / (points + 1)), 0]);
    return wallBodies({ ...parseLayout({ floor: [[-20, -10], [1020, -10], [1020, 10], [-20, 10]], walls: wallsOf(nodes, pairs) }), spots: [] });
  };
  // 300 Knoten × 10 Wände = 3000 Teilungen: im Budget, jede Wand in 301 Stücken.
  assert.equal(hall(300).filter((w) => w.i === 0).length, 301);
  // 1000 Knoten × 10 Wände = 10000 Teilungen: darüber, die Wände bleiben, wie gezeichnet.
  assert.equal(hall(1000).filter((w) => w.i === 0).length, 1);
});

test('walls: many walls in one point stay quick', async () => {
  const { parseLayout, wallBodies } = await core();
  const floor = [[-100, -100], [100, -100], [100, 100], [-100, 100]];
  const time = (nodes, pairs, wallRef) => {
    const m = { ...parseLayout({ wallRef, floor, walls: wallsOf(nodes, pairs) }), spots: [] };
    const t = Date.now(), n = wallBodies(m).length;
    return { n, ms: Date.now() - t };
  };
  // 10000 Wände übereinander zwischen denselben zwei Knoten.
  const dup = time([[0, 0], [10, 0]], Array.from({ length: 10000 }, () => [0, 1]), 'inner');
  assert.equal(dup.n, 10000);
  assert.ok(dup.ms < 2000, 'duplicates took ' + dup.ms + ' ms');
  // 5000 Wände von einem Knoten aus, im Stern.
  const nodes = [[0, 0]], pairs = [];
  for (let i = 0; i < 5000; i++) { const t = 2 * Math.PI * i / 5000; nodes.push([50 * Math.cos(t), 50 * Math.sin(t)]); pairs.push([0, i + 1]); }
  const star = time(nodes, pairs, 'inner');
  assert.equal(star.n, 5000);
  assert.ok(star.ms < 2000, 'star took ' + star.ms + ' ms');
});

test('floor fit: refused when the walls are past the work budget', async () => {
  const { wallOutline } = await core();
  // Eine geschlossene Halle und daneben ein Gitter aus 34 × 34 sich kreuzenden Wänden
  // (1156 Kreuzungen, über dem Budget). Ohne Kreuzungen wären die Gitterwände lose Enden
  // und fielen weg; der Boden darf nicht allein aus der Halle gebildet werden.
  const nodes = [[0, 0], [10, 0], [10, 10], [0, 10]], pairs = [[0, 1], [1, 2], [2, 3], [3, 0]];
  for (let i = 0; i < 34; i++) {
    nodes.push([20 + i, 0], [20 + i, 40], [19, 1 + i], [60, 1 + i]);
    pairs.push([nodes.length - 4, nodes.length - 3], [nodes.length - 2, nodes.length - 1]);
  }
  const r = wallOutline(wallsOf(nodes, pairs));
  assert.ok(r.error && /Zu viele Wände/.test(r.error), JSON.stringify(r).slice(0, 200));
  // Ohne das Gitter: die Halle.
  assert.equal(wallOutline(wallsOf(nodes.slice(0, 4), pairs.slice(0, 4))).pts.length, 4);
});

test('walls: a shifted wall counts only for the walls it is itself in line with', async () => {
  const { parseLayout, wallBodies } = await core();
  // Drei Strahlen von (0,0) bei 0°, 2° und 4°: der bei 0° ist mittig, 2° und 4° liegen
  // auf verschiedenen Seiten. Nur der 2°-Strahl setzt den 0°-Strahl fort; der 4°-Strahl
  // ist zu ihm nicht in Linie und darf ihn nicht mittig halten.
  const m = { ...parseLayout({
    wallRef: 'inner',
    floor: [[-10, -10], [110, -10], [110, 3.84], [0, 0], [110, 7.70], [110, 20], [-10, 20]],
    walls: wallsOf([[0, 0], [100, 0], [99.94, 3.49], [99.76, 6.98]], [[0, 1], [0, 2], [0, 3]]),
  }), spots: [] };
  // Die Verschiebung eines Strahls: wo sein Körper am Mittelpunkt beginnt.
  const w = wallBodies(m), ray = w.find((b) => b.i === 0), two = w.find((b) => b.i === 1);
  assert.ok(Math.hypot(two.ax, two.ay) > 0.1, 'the 2° ray is shifted');
  assert.ok(Math.abs(ray.ay) > 0.1, 'the 0° ray is shifted, y ' + ray.ay);
  assert.ok(ray.ax * two.ax + ray.ay * two.ay > 0, 'to the side of the 2° ray');
});

test('walls: the shifted stretch in line counts on either side of one centred stretch', async () => {
  const { parseLayout, wallBodies } = await core();
  // Der Drei-Strahlen-Fall an der x-Achse gespiegelt: 0°, −2°, −4°.
  const m = { ...parseLayout({
    wallRef: 'inner',
    floor: [[-10, 10], [110, 10], [110, -3.84], [0, 0], [110, -7.70], [110, -20], [-10, -20]],
    walls: wallsOf([[0, 0], [100, 0], [99.94, -3.49], [99.76, -6.98]], [[0, 1], [0, 2], [0, 3]]),
  }), spots: [] };
  const w = wallBodies(m), ray = w.find((b) => b.i === 0), two = w.find((b) => b.i === 1);
  assert.ok(Math.hypot(two.ax, two.ay) > 0.1, 'the −2° ray is shifted');
  assert.ok(Math.abs(ray.ay) > 0.1, 'the 0° ray is shifted, y ' + ray.ay);
  assert.ok(ray.ax * two.ax + ray.ay * two.ay > 0, 'to the side of the −2° ray');
});

test('walls: shifted stretches in line on both sides that disagree leave the stretch centred', async () => {
  const { parseLayout, wallBodies } = await core();
  // Strahlen bei 0°, +2° und −2°; +2° und −2° liegen auf verschiedenen Seiten.
  const m = { ...parseLayout({
    wallRef: 'inner',
    floor: [[-10, -10], [110, -10], [110, -3.84], [0, 0], [110, 3.84], [110, 10], [-10, 10]],
    walls: wallsOf([[0, 0], [100, 0], [99.94, 3.49], [99.94, -3.49]], [[0, 1], [0, 2], [0, 3]]),
  }), spots: [] };
  const w = wallBodies(m), ray = w.find((b) => b.i === 0), up = w.find((b) => b.i === 1), dn = w.find((b) => b.i === 2);
  assert.ok(Math.hypot(up.ax, up.ay) > 0.1 && Math.hypot(dn.ax, dn.ay) > 0.1, 'both side rays shifted');
  assert.ok(up.ax * dn.ax + up.ay * dn.ay < 0, 'to opposite sides');
  assert.ok(Math.abs(ray.ay) < 1e-9, 'the 0° ray stays centred, y ' + ray.ay);
});

test('walls: a stretch that borders no room takes its side from the floor, though its wall borders a room elsewhere', async () => {
  const { parseLayout, wallBodies, checkPlacement } = await core();
  // Zwei Räume 0–10 × 0–5 und 0–10 × 5–10, getrennt durch eine Wand y 5, die als eine Wand
  // bis x 20 weiterläuft. Dort ist sie Bodenkante (Boden darunter) und grenzt an keinen Raum.
  const geo = { wallRef: 'inner', floor: [[0, 0], [20, 0], [20, 5], [10, 5], [10, 10], [0, 10]],
    walls: wallsOf([[0, 0], [10, 0], [10, 10], [0, 10], [0, 5], [20, 5]], [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5]]) };
  const m = { ...parseLayout(geo), spots: [] };
  const w = wallBodies(m), parts = w.filter((b) => b.i === 4).sort((p, q) => p.t0 - q.t0);
  assert.equal(parts.length, 2);
  // Das Stück am Boden steht außerhalb, über y 5 (Innenkante), nicht halb in der Halle.
  const free = parts[1];
  assert.ok(Math.abs(free.ay - 5.15) < 1e-9 && Math.abs(free.by - 5.15) < 1e-9, 'body y ' + free.ay);
  // Ein Gefährt bündig an der Bodenkante darunter passt.
  assert.equal(checkPlacement(m, { x: 13, y: 2.5, w: 4, h: 2.5, rot: 0 }, null, w).ok, true);
});

test('caps: the outside corner of a bend of centred walls in a room is wall', async () => {
  const { parseLayout, wallBodies, checkPlacement } = await core();
  // Ein Raum −1…15 × −1…11, darin frei die Knickwand (0,6) → (8,6) → (8,9), mittig.
  const geo = { wallRef: 'inner', floor: [[-1, -1], [15, -1], [15, 11], [-1, 11]],
    walls: wallsOf([[-1, -1], [15, -1], [15, 11], [-1, 11], [0, 6], [8, 6], [8, 9]], [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6]]) };
  const m = { ...parseLayout(geo), spots: [] };
  const w = wallBodies(m);
  assert.ok(w.some((b) => b.i === 4 && Math.abs(b.ay - 6) < 1e-9) && w.some((b) => b.i === 5 && Math.abs(b.ax - 8) < 1e-9), 'centred');
  // Die Außenecke x 8–8.15, y 5.85–6 gehört zur Wand ...
  const inCap = (x, y) => w.some((b) => b.caps.some((c) => { let inside = false; for (let i = 0, j = c.length - 1; i < c.length; j = i++) { const [xi, yi] = c[i], [xj, yj] = c[j]; if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside; } return inside; }));
  assert.ok(inCap(8.07, 5.92), 'outside corner covered');
  // ... und ein Gefährt, das in sie hineinragt, passt nicht.
  assert.equal(checkPlacement(m, { x: 8.02, y: 3.48, w: 5, h: 2.5, rot: 0 }, null, w).ok, false);
  // Die Innenecke bekommt nichts.
  assert.ok(!inCap(7.93, 6.08), 'inside corner open');
});

test('walls: past the crossing budget no wall is split, not even where another ends on it', async () => {
  const { parseLayout, wallBodies } = await core();
  // Ein T-Stoß (Wand 1 endet auf Wand 0) neben einem Gitter mit 1156 Kreuzungen.
  const nodes = [[0, 0], [10, 0], [5, 0], [5, 5]], pairs = [[0, 1], [2, 3]];
  for (let i = 0; i < 34; i++) {
    nodes.push([20 + i, 0], [20 + i, 40], [19, 1 + i], [60, 1 + i]);
    pairs.push([nodes.length - 4, nodes.length - 3], [nodes.length - 2, nodes.length - 1]);
  }
  const m = { ...parseLayout({ floor: [[-5, -5], [70, -5], [70, 50], [-5, 50]], walls: wallsOf(nodes, pairs) }), spots: [] };
  const w = wallBodies(m);
  assert.equal(w.filter((b) => b.i === 0).length, 1, 'wall 0 taken as drawn');
  assert.equal(w.length, pairs.length);
  // Ohne das Gitter wird Wand 0 am T-Stoß geteilt.
  const m2 = { ...parseLayout({ floor: m.floor, walls: wallsOf(nodes.slice(0, 4), pairs.slice(0, 2)) }), spots: [] };
  assert.equal(wallBodies(m2).filter((b) => b.i === 0).length, 2);
});

test('caps: kept where open at a point where many walls meet', async () => {
  const { parseLayout, wallBodies } = await core();
  // 20 Strahlen von (0,0), der Boden nur rechts (x > 0): die Kappen der Strahlen nach links
  // am Mittelpunkt liegen außerhalb und bleiben.
  const nodes = [[0, 0]], pairs = [];
  for (let i = 0; i < 20; i++) { const t = 2 * Math.PI * (i + 0.5) / 20; nodes.push([10 * Math.cos(t), 10 * Math.sin(t)]); pairs.push([0, i + 1]); }
  const m = { ...parseLayout({ wallRef: 'axis', floor: [[0, -20], [20, -20], [20, 20], [0, 20]], walls: wallsOf(nodes, pairs) }), spots: [] };
  const caps = wallBodies(m).flatMap((b) => b.caps).filter((c) => c.some(([x, y]) => Math.hypot(x, y) < 0.5));
  assert.ok(caps.length > 0, 'caps at the centre');
  for (const c of caps) for (const [x] of c) assert.ok(x <= 1e-9, 'cap corner on the floor: ' + x);
});

test('caps: a point with rooms all round it stays quick and keeps its caps out of the rooms', async () => {
  const { parseLayout, wallBodies } = await core();
  // 140 Strahlen; je zwei sind außen zu einem Dreieck geschlossen: 70 Räume um den Mittelpunkt
  // mit 70 offenen Lücken dazwischen (über CAP_RUNS).
  const nodes = [[0, 0]], pairs = [], rooms = [];
  for (let i = 0; i < 140; i++) { const t = 2 * Math.PI * i / 140; nodes.push([10 * Math.cos(t), 10 * Math.sin(t)]); pairs.push([0, i + 1]); }
  for (let i = 0; i < 140; i += 2) { pairs.push([i + 1, i + 2]); rooms.push([nodes[0], nodes[i + 1], nodes[i + 2]]); }
  const m = { ...parseLayout({ wallRef: 'axis', floor: [[-20, -20], [20, -20], [20, 20], [-20, 20]], walls: wallsOf(nodes, pairs) }), spots: [] };
  const t0 = Date.now(), w = wallBodies(m), ms = Date.now() - t0;
  assert.ok(ms < 2000, 'took ' + ms + ' ms');
  const inTri = (x, y, [a, b, c]) => { const s = (p, q) => (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]); const d1 = s(a, b), d2 = s(b, c), d3 = s(c, a); return d1 > 1e-6 && d2 > 1e-6 && d3 > 1e-6; };
  const caps = w.flatMap((b) => b.caps).filter((c) => c.some(([x, y]) => Math.hypot(x, y) < 0.5));
  assert.ok(caps.length > 0, 'caps at the centre');
  for (const c of caps) {
    const cx = c.reduce((s, p) => s + p[0], 0) / c.length, cy = c.reduce((s, p) => s + p[1], 0) / c.length;
    assert.ok(!rooms.some((r) => inTri(cx, cy, r)), 'cap in a room at ' + cx + ',' + cy);
  }
});

test('placement: a cap cut through its own corner still blocks', async () => {
  const { quadsOverlap } = await core();
  // Ein Abschluss mit doppelt geführter Ecke (Seite der Länge 0) trennt nichts.
  const cap = [[0, 0], [0, 0], [1, 0], [1, 1], [0, 1]];
  assert.equal(quadsOverlap([[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]], cap), true);
});

test('way out: a cap blocks only as far as it is cut', async () => {
  const { parseLayout, routeBlocks } = await core();
  const ring = [[0, 0], [5, 0], [5, 5], [-4.33, 2.5]];
  const m = { ...parseLayout({ floor: [[-10, -10], [10, -10], [10, 10], [-10, 10]], walls: wallsOf(ring, [[0, 1], [1, 2], [2, 3], [3, 0]]) }), spots: [] };
  // Hinter der Ecke (0,0), links von x 0: der Abschluss der unteren Wand reicht nicht über die 150°-Wand in den Raum.
  const behind = routeBlocks(m).filter((b) => b.rot === 0 && b.x < -0.1 && b.x + b.w <= 1e-9 && Math.abs(b.y + 0.15) < 1e-9);
  assert.ok(behind.length > 0);
  assert.ok(behind.every((b) => b.y + b.h < 0.09), 'cap block reaches y ' + behind.map((b) => b.y + b.h));
});

test('wall ends: at a wide room corner the cap keeps only its part outside the room', async () => {
  const { parseLayout, wallBodies, pointInPoly } = await core();
  // Raumecke bei (0,0) mit 150°: Wände nach (5,0) und nach (-4.33,2.5); Achsbezug.
  const ring = [[0, 0], [5, 0], [5, 5], [-4.33, 2.5]];
  const m = { ...parseLayout({ floor: [[-10, -10], [10, -10], [10, 10], [-10, 10]], walls: wallsOf(ring, [[0, 1], [1, 2], [2, 3], [3, 0]]) }), spots: [] };
  const w = wallBodies(m).find((b) => b.i === 0);
  assert.equal(w.ca, 0.15);
  const caps = w.caps.filter((c) => c.some(([x]) => x < -1e-9));
  assert.ok(caps.length > 0);
  // Keine Ecke des Abschlusses liegt im Raum (ein Hauch Abstand von dessen Rand).
  const inset = (x, y) => pointInPoly(x, y, ring) && [[0, 1], [0, 3]].every(([i, j]) => {
    const [ax, ay] = ring[i], [bx, by] = ring[j], l = Math.hypot(bx - ax, by - ay);
    return Math.abs((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / l > 1e-6;
  });
  for (const c of caps) for (const [x, y] of c) assert.ok(!inset(x, y), 'cap corner in the room: ' + x + ',' + y);
  // Die äußere Ecke bleibt bedeckt.
  const covers = (c, x, y) => c.every((p, k) => { const q = c[(k + 1) % c.length]; return (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]) >= -1e-12; })
    || c.every((p, k) => { const q = c[(k + 1) % c.length]; return (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]) <= 1e-12; });
  assert.ok(caps.some((c) => covers(c, -0.1, -0.1)));
});

test('floor from walls: a tiny closed group outside the outline refuses the fit', async () => {
  const { wallOutline } = await core();
  const box = [[0, 0], [10, 0], [10, 8], [0, 8]], tiny = [[20, 20], [20.4, 20], [20.4, 20.02], [20, 20.02]];
  const r = wallOutline(wallsOf([...box, ...tiny], [[0, 1], [1, 2], [2, 3], [3, 0], [4, 5], [5, 6], [6, 7], [7, 4]]));
  assert.match(r.error, /getrennte/);
});

test('layout: walls and floor are read to the centimetre they are saved with', async () => {
  const { parseLayout, layoutOut, wallBodies } = await core();
  const geo = { wallRef: 'outer', floor: [[0, 0], [10.004, 0], [10.004, 8], [0, 8]],
    walls: wallsOf([[0, 0], [10.004, 0], [10.0149, 8], [0, 8]], [[0, 1], [1, 2], [2, 3], [3, 0]]) };
  const m = parseLayout(geo);
  assert.deepEqual(m.walls.nodes.map((n) => [n.x, n.y]), [[0, 0], [10, 0], [10.01, 8], [0, 8]]);
  assert.deepEqual(m.floor[1], [10, 0]);
  // Was geprüft wird, ist, was gespeichert wird.
  const again = parseLayout(layoutOut({ ...m, spots: [] }));
  assert.deepEqual(wallBodies({ ...again, spots: [] }), wallBodies({ ...m, spots: [] }));
});

test('something is gone only when the server itself says so', async () => {
  const { isGone } = await core();
  const own = { error: 'hall not found' };
  assert.equal(isGone({ status: 404, data: own }), true);
  assert.equal(isGone({ status: 403, data: { error: 'forbidden' } }), true);
  // Ein Proxy oder eine Wartungsseite antwortet ohne das JSON des Servers.
  for (const err of [{ status: 404 }, { status: 403, data: null }, { status: 404, data: {} }]) assert.equal(isGone(err), false);
  for (const err of [{ status: 500, data: own }, { status: 409, data: own }, { network: true }, undefined, null]) assert.equal(isGone(err), false);
});

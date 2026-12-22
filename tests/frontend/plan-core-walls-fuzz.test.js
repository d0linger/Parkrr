'use strict';
// Wände der Hallenansicht (plan-core.js) über viele zufällige, aber feste Grundrisse:
// Regeln, die für jede Wandanordnung gelten müssen, nicht nur für die gezeichneten Fälle.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const core = () => import(pathToFileURL(path.join(__dirname, '../../web/static/js/plan-core.js')).href);

// Fester Zufall, damit ein Fehler sich wiederholen lässt.
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const wall = (a, b) => ({ a, b, kind: 'wall_ext', thick: 0.3, ops: [] });
const convexHas = (poly, x, y) => {
  let pos = true, neg = true;
  for (let k = 0; k < poly.length; k++) {
    const p = poly[k], q = poly[(k + 1) % poly.length], c = (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]);
    if (c < -1e-9) pos = false;
    if (c > 1e-9) neg = false;
  }
  return pos || neg;
};

// Eine Halle aus Rasterzellen (verbundene Rechtecke, Zellmaß 1–4 m auf den Zentimeter),
// ihre Außenwände als lange Wände oder in Stücken, Innenkante gezeichnet.
function cellHall(r) {
  const cols = 3 + Math.floor(r() * 4), rows = 3 + Math.floor(r() * 4);
  const xs = [0], ys = [0];
  for (let i = 0; i < cols; i++) xs.push(Math.round((xs[i] + 1 + r() * 3) * 100) / 100);
  for (let j = 0; j < rows; j++) ys.push(Math.round((ys[j] + 1 + r() * 3) * 100) / 100);
  const on = new Set(), key = (i, j) => i + ',' + j;
  const x0 = Math.floor(r() * cols), y0 = Math.floor(r() * rows);
  on.add(key(x0, y0));
  for (let n = 0; n < 2 + Math.floor(r() * 3); n++) {
    const cells = [...on].map((k) => k.split(',').map(Number)), [ci, cj] = cells[Math.floor(r() * cells.length)];
    const w = 1 + Math.floor(r() * 3), h = 1 + Math.floor(r() * 3);
    for (let i = Math.max(0, ci - Math.floor(r() * w)); i < Math.min(cols, ci + w); i++) for (let j = Math.max(0, cj - Math.floor(r() * h)); j < Math.min(rows, cj + h); j++) on.add(key(i, j));
  }
  const has = (i, j) => on.has(key(i, j));
  // A cell enclosed by the hall is a courtyard: its walls enclose a room of their own.
  const outside = new Set(), todo = [[-1, -1]];
  while (todo.length) {
    const [i, j] = todo.pop(), k = key(i, j);
    if (i < -1 || j < -1 || i > cols || j > rows || outside.has(k) || has(i, j)) continue;
    outside.add(k); todo.push([i + 1, j], [i - 1, j], [i, j + 1], [i, j - 1]);
  }
  let courtyard = false;
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) if (!has(i, j) && !outside.has(key(i, j))) courtyard = true;
  // The edge of the hall in unit pieces, one per cell side.
  const unit = [];
  for (let i = 0; i < cols; i++) for (let j = 0; j < rows; j++) {
    if (!has(i, j)) continue;
    if (!has(i, j - 1)) unit.push([[i, j], [i + 1, j]]);
    if (!has(i, j + 1)) unit.push([[i, j + 1], [i + 1, j + 1]]);
    if (!has(i - 1, j)) unit.push([[i, j], [i, j + 1]]);
    if (!has(i + 1, j)) unit.push([[i + 1, j], [i + 1, j + 1]]);
  }
  // Gerade Läufe zusammenfassen, manche bleiben in Stücken.
  const runs = [], used = new Set(), sk = (s) => s[0] + '|' + s[1];
  const byStart = new Map(unit.map((s) => [sk([s[0].join(), s[1][0] === s[0][0] ? 'v' : 'h']), s]));
  for (const s of unit) {
    const dir = s[1][0] === s[0][0] ? 'v' : 'h';
    if (used.has(s)) continue;
    let a = s[0], b = s[1]; used.add(s);
    for (;;) {
      const nx = byStart.get(sk([b.join(), dir]));
      if (!nx || used.has(nx) || r() < 0.3) break;
      used.add(nx); b = nx[1];
    }
    runs.push([a, b]);
  }
  const nodes = [], idx = new Map();
  const node = ([i, j]) => { const k = i + ',' + j; if (!idx.has(k)) { idx.set(k, nodes.length); nodes.push({ x: xs[i], y: ys[j] }); } return idx.get(k); };
  // Ein durchgehender Lauf übergeht Knoten anderer Läufe auf seiner Linie: das soll die Teilung finden.
  const edges = runs.map(([a, b]) => wall(node(a), node(b)));
  const cells = [...on].map((k) => { const [i, j] = k.split(',').map(Number); return [xs[i], ys[j], xs[i + 1], ys[j + 1]]; });
  const corners = [];
  for (const [ix, iy] of [...new Set(unit.flat().map((p) => p.join()))].map((k) => k.split(',').map(Number))) {
    const q = [has(ix - 1, iy - 1), has(ix, iy - 1), has(ix - 1, iy), has(ix, iy)];
    if (q.filter(Boolean).length !== 1) continue;
    // Außenecke: genau eine der vier Zellen gehört zur Halle; schräg weg von ihr liegt die Ecke der Wand.
    const sx = q[1] || q[3] ? -1 : 1, sy = q[2] || q[3] ? -1 : 1;
    corners.push([xs[ix] + sx * 0.1, ys[iy] + sy * 0.1]);
  }
  return { courtyard, geo: { wallRef: 'inner', floor: [[-50, -50], [100, -50], [100, 100], [-50, 100]], walls: { nodes, edges } }, cells, corners };
}

test('walls fuzz: drawn on the inner face, no wall body or cap reaches into the hall, and every outer corner is closed', async () => {
  const { parseLayout, wallBodies, wallOutline, polyArea } = await core();
  let halls = 0, fitted = 0;
  for (let seed = 1; seed <= 300; seed++) {
    const r = rng(seed), { geo, cells, corners, courtyard } = cellHall(r);
    if (courtyard) continue;
    halls++;
    const m = { ...parseLayout(geo), spots: [] };
    const fit = wallOutline(m.walls);
    if (!fit.error) {
      fitted++;
      m.floor = fit.pts;
      assert.equal(new Set(fit.pts.map((p) => p.join())).size, fit.pts.length, 'seed ' + seed + ': repeated corner');
      const cellArea = cells.reduce((s, [a, b, c, d]) => s + (c - a) * (d - b), 0);
      assert.ok(polyArea(fit.pts) >= cellArea - 1e-6, 'seed ' + seed + ': outline smaller than the hall');
    }
    const bodies = wallBodies(m);
    const inHall = (x, y) => cells.some(([a, b, c, d]) => x > a + 1e-6 && x < c - 1e-6 && y > b + 1e-6 && y < d - 1e-6);
    for (const w of bodies) {
      for (const poly of [w.quad, ...w.caps]) {
        const cx = poly.reduce((s, p) => s + p[0], 0) / poly.length, cy = poly.reduce((s, p) => s + p[1], 0) / poly.length;
        for (const [x, y] of poly) {
          const px = x + (cx - x) * 1e-3, py = y + (cy - y) * 1e-3;
          assert.ok(!inHall(px, py), 'seed ' + seed + ': wall ' + w.i + ' reaches into the hall at ' + x + ',' + y);
        }
      }
    }
    for (const [x, y] of corners) assert.ok(bodies.some((w) => [w.quad, ...w.caps].some((p) => convexHas(p, x, y))), 'seed ' + seed + ': open outer corner at ' + x + ',' + y);
  }
  // Enough halls to mean something, and most of them fit a floor.
  assert.ok(halls >= 200 && fitted >= halls / 2, halls + ' halls, ' + fitted + ' fitted');
});

test('walls fuzz: any wall graph, the fitted floor is simple and saved as checked', async () => {
  const { parseLayout, layoutOut, wallBodies, wallOutline, wallRooms, polyArea, r2 } = await core();
  for (let seed = 1; seed <= 400; seed++) {
    const r = rng(1000 + seed);
    const pts = [];
    const n = 3 + Math.floor(r() * 9);
    for (let k = 0; k < n; k++) {
      const p = r() < 0.15 && pts.length ? { ...pts[Math.floor(r() * pts.length)] } : { x: Math.round(r() * 1000) / 100, y: Math.round(r() * 1000) / 100 };
      // Manche Knoten liegen zwischen den Zentimetern, wie eine alte Speicherung sie haben kann.
      if (r() < 0.2) { p.x += r() * 0.009; p.y += r() * 0.009; }
      pts.push(p);
    }
    const edges = [];
    for (let k = 0; k < n; k++) if (r() < 0.8) edges.push(wall(k, (k + 1) % n));
    for (let k = 0; k < Math.floor(r() * 4); k++) edges.push(wall(Math.floor(r() * n), Math.floor(r() * n)));
    const geo = { wallRef: ['inner', 'outer', 'axis'][Math.floor(r() * 3)], floor: [[0, 0], [10, 0], [10, 10], [0, 10]], walls: { nodes: pts, edges } };
    const m = { ...parseLayout(geo), spots: [] };
    const fit = wallOutline(m.walls);
    wallRooms(m.walls);
    if (!fit.error) {
      assert.ok(fit.pts.length >= 3, 'seed ' + seed);
      assert.equal(new Set(fit.pts.map((p) => p.join())).size, fit.pts.length, 'seed ' + seed + ': repeated corner');
      assert.ok(fit.pts.every(([x, y]) => r2(x) === x && r2(y) === y), 'seed ' + seed + ': off the centimetre');
      assert.ok(polyArea(fit.pts) > 0, 'seed ' + seed);
      m.floor = fit.pts;
    }
    // Was gespeichert wird, ergibt dieselben Wände wie das, was geprüft wurde.
    const again = { ...parseLayout(layoutOut(m)), spots: [] };
    assert.deepEqual(wallBodies(again), wallBodies(m), 'seed ' + seed + ': walls change on saving');
  }
});

// Hall plan core: model, geometry rules, camera and SVG renderer.
//
// Shared by the Hallenansicht (hall-view.js) and the layout editor
// (hall-editor.js). Nothing in here knows about the app shell: data comes in
// as plain objects, the DOM surface is one <svg> the caller owns.
//
// Coordinates are metres in a FIXED world: the camera maps world to screen,
// and no view action (fit, zoom, pan) ever writes a coordinate.

const SVGNS = 'http://www.w3.org/2000/svg';

// ---------- small helpers ----------
// A number, or a string that spells a decimal number ("10"), with spaces (U+0020 only)
// around it allowed: the same rule as the server's jsNum and the origin shift's trim();
// null counts as 0; anything else takes the default.
const NUMERIC_TEXT = /^ *([-+]?([0-9]+([.][0-9]*)?|[.][0-9]+)([eE][-+]?[0-9]+)?) *$/;
const numText = (v) => { const m = NUMERIC_TEXT.exec(v); const n = m ? Number(m[1]) : NaN; return Number.isFinite(n) ? n : null; };
export const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v
    : typeof v === 'string' && numText(v) !== null ? numText(v)
        : (v === null ? 0 : d));
export const r2 = (v) => Math.round(v * 100) / 100;
const obj = (v) => { if (v && typeof v === 'object' && !Array.isArray(v)) return v; if (typeof v === 'string') { try { const o = JSON.parse(v); return o && typeof o === 'object' ? o : {}; } catch (e) { return {}; } } return {}; };
export const fmtM = (v, digits = 1) => v.toFixed(digits).replace('.', ',');
// What identifies a numbered place: the first 40 characters of its trimmed name. Counted in
// code points, as the server counts them, so a sign link never ends in half a character.
export const placeId = (name) => (typeof name === 'string' ? Array.from(name.trim()).slice(0, 40).join('').trim() : '');

// ---------- catalogue ----------
// marking: a named area a vehicle may stand in. blocking: no vehicle may overlap it.
export const ZONES = {
    stell: { label: 'Stellplatz', marking: true, w: 5, h: 2.5 },
    power: { label: 'Strom', marking: true, w: 3, h: 2.5 },
    lane: { label: 'Fahrstraße', blocking: true, w: 6, h: 2 },
    maint: { label: 'Wartung', blocking: true, w: 4, h: 3 },
    exit: { label: 'Notausgang', blocking: true, w: 2, h: 1 },
    column: { label: 'Stütze', blocking: true, solid: true, w: 0.4, h: 0.4 },
    wall: { label: 'Säule/Wand', blocking: true, solid: true, legacy: true, w: 1, h: 1 },
    gate: { label: 'Tor', blocking: true, legacy: true, w: 3, h: 0.3 },
    door: { label: 'Tür', blocking: true, legacy: true, w: 1, h: 0.3 },
    window: { label: 'Fenster', blocking: true, legacy: true, w: 1.4, h: 0.3 },
};
export const WALLS = {
    wall_ext: { label: 'Außenwand', thick: 0.3 },
    wall_load: { label: 'Tragende Wand', thick: 0.24 },
    wall_part: { label: 'Trennwand', thick: 0.115 },
    wall_fire: { label: 'Brandwand', thick: 0.3 },
};
export const OPENINGS = { gate: { label: 'Tor', w: 3 }, door: { label: 'Tür', w: 1 }, window: { label: 'Fenster', w: 1.4 } };
export const STATUS = { busy: 'Belegt', resv: 'Reserviert', move: 'Ein/Aus' };
const zoneDef = (k) => ZONES[k] || { label: 'Fläche', blocking: true };

// ---------- geometry ----------
export const centre = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
// Corners of a block rotated about its centre (degrees).
export function quad(b) {
    const c = centre(b), r = (b.rot || 0) * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
    return [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]].map(([px, py]) => {
        const dx = px - c.x, dy = py - c.y;
        return [c.x + dx * cos - dy * sin, c.y + dx * sin + dy * cos];
    });
}
export function pointInPoly(x, y, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
        const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
        if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside;
    }
    return inside;
}
export function pointInBlock(x, y, b) {
    const c = centre(b), r = -(b.rot || 0) * Math.PI / 180, dx = x - c.x, dy = y - c.y;
    const lx = dx * Math.cos(r) - dy * Math.sin(r), ly = dx * Math.sin(r) + dy * Math.cos(r);
    return Math.abs(lx) <= b.w / 2 + 1e-9 && Math.abs(ly) <= b.h / 2 + 1e-9;
}
const segCross = (a, b, c, d) => {
    const o = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
    const d1 = o(c, d, a), d2 = o(c, d, b), d3 = o(a, b, c), d4 = o(a, b, d);
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
};
// A quad lies inside a polygon when all corners are inside and no edge crosses
// the outline. The quad is shrunk by 2 cm first, so standing flush against the
// floor border counts as inside.
export function quadInPoly(q, pts) {
    if (!pts || pts.length < 3) return true;
    const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4, e = 0.02;
    const s = q.map(([x, y]) => { const dx = cx - x, dy = cy - y, l = Math.hypot(dx, dy) || 1; return [x + dx / l * e, y + dy / l * e]; });
    if (!s.every(([x, y]) => pointInPoly(x, y, pts))) return false;
    for (let i = 0; i < 4; i++) {
        const a = s[i], b = s[(i + 1) % 4];
        for (let j = 0, k = pts.length - 1; j < pts.length; k = j++) if (segCross(a, b, pts[k], pts[j])) return false;
    }
    return true;
}
// Separating-axis test for two convex quads; touching edges do not overlap.
export function quadsOverlap(q1, q2, eps = 0.01) {
    // Separating axes: the normal of every side of either shape. A shape of no area (a
    // line, or a point) adds its sides' own directions as well, so a line cannot hide
    // behind its single normal; a side of no length (a corner kept twice) adds nothing.
    const axes = [];
    for (const q of [q1, q2]) {
        const flat = polyArea(q) < 1e-12;
        for (let i = 0; i < q.length; i++) {
            const a = q[i], b = q[(i + 1) % q.length], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy);
            if (l < 1e-12) continue;
            axes.push([-dy / l, dx / l]);
            if (flat) axes.push([dx / l, dy / l]);
        }
    }
    // Two points: they overlap where they coincide.
    if (!axes.length) return Math.hypot(q1[0][0] - q2[0][0], q1[0][1] - q2[0][1]) <= eps;
    for (const [nx, ny] of axes) {
        let min1 = Infinity, max1 = -Infinity, min2 = Infinity, max2 = -Infinity;
        for (const p of q1) { const d = p[0] * nx + p[1] * ny; if (d < min1) min1 = d; if (d > max1) max1 = d; }
        for (const p of q2) { const d = p[0] * nx + p[1] * ny; if (d < min2) min2 = d; if (d > max2) max2 = d; }
        // Both flat across this axis (a point on a line, two lines along each other):
        // they part here only when they lie apart by more than eps.
        if (max1 - min1 < 1e-12 && max2 - min2 < 1e-12) { if (Math.abs(min1 - min2) > eps) return false; continue; }
        if (max1 - min2 <= eps || max2 - min1 <= eps) return false;
    }
    return true;
}
const grow = (b, m) => ({ x: b.x - m, y: b.y - m, w: b.w + 2 * m, h: b.h + 2 * m, rot: b.rot });
export function polyArea(pts) { let a = 0; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) a += pts[j][0] * pts[i][1] - pts[i][0] * pts[j][1]; return Math.abs(a / 2); }

// ---------- model ----------
let uidSeq = 0;
export const newId = (prefix = 'z') => prefix + Date.now().toString(36) + (uidSeq++).toString(36) + Math.random().toString(36).slice(2, 5);

// The building plan under the layout, its place in numbers: what is drawn, dragged and saved
// is the same. One that names no size lies over the whole hall.
function parseUnderlay(p, Wm, Hm) {
    if (!p || typeof p !== 'object') return null;
    const size = (v, d) => { const n = num(v, d); return n > 0 ? n : d; };
    return { ...p, x: num(p.x, 0), y: num(p.y, 0), w: size(p.w, Wm), h: size(p.h, Hm), opacity: num(p.opacity, 0.55) };
}
function parseWalls(w) {
    // To the centimetre, as layoutOut saves them: what is checked is what gets published.
    const nodes = Array.isArray(w && w.nodes) ? w.nodes.map((n) => ({ x: r2(num(n.x, 0)), y: r2(num(n.y, 0)) })) : [];
    const edges = (Array.isArray(w && w.edges) ? w.edges : [])
        .filter((e) => e && Number.isInteger(e.a) && Number.isInteger(e.b) && e.a !== e.b && nodes[e.a] && nodes[e.b])
        .map((e) => {
            const kind = WALLS[e.kind] ? e.kind : 'wall_ext';
            return {
                a: e.a, b: e.b, kind, thick: num(e.thick, WALLS[kind].thick) || WALLS[kind].thick,
                ops: (Array.isArray(e.ops) ? e.ops : []).map((o) => {
                    const op = { c: Math.max(0, Math.min(1, num(o.c, 0.5))), w: Math.max(0.1, num(o.w, 1)), kind: OPENINGS[o.kind] ? o.kind : 'door' };
                    if (o.side === -1) op.side = -1;
                    if (o.hinge === 1) op.hinge = 1;
                    if (num(o.frame, 0) > 0) op.frame = num(o.frame, 0);
                    return op;
                }),
            };
        });
    return { nodes, edges };
}

// geometry (object or JSON text) -> layout part of the model. Unknown keys of the
// source stay in `raw` and are written back unchanged by layoutOut().
export function parseLayout(geometry) {
    const geo = obj(geometry);
    const Wm = num(geo.Wm, 14), Hm = num(geo.Hm, 9);
    const floor = Array.isArray(geo.floor) && geo.floor.length >= 3
        ? geo.floor.map((p) => [r2(num(p[0], 0)), r2(num(p[1], 0))])
        : [[0, 0], [Wm, 0], [Wm, Hm], [0, Hm]];
    const set = obj(geo.settings), seen = new Set();
    return {
        raw: geo, Wm, Hm, floor,
        tor: num(geo.tor, 3), load: num(geo.load, 5),
        wallRef: geo.wallRef === 'inner' || geo.wallRef === 'outer' ? geo.wallRef : 'axis',
        walls: parseWalls(geo.walls),
        zones: (Array.isArray(geo.excl) ? geo.excl : []).filter((e) => e && typeof e === 'object').map((e) => {
            const z = {
                id: typeof e.zid === 'string' && e.zid && !seen.has(e.zid) ? (seen.add(e.zid), e.zid) : newId(),
                kind: ZONES[e.kind] ? e.kind : 'wall',
                x: num(e.x, 0), y: num(e.y, 0), w: Math.max(0.05, num(e.w, 1)), h: Math.max(0.05, num(e.h, 1)), rot: num(e.rot, 0),
                name: placeId(e.name),
                mat: e.mat || undefined,
            };
            // A block the previous planner typed as Brandwand, Außenwand … is a plain wall
            // block here. Its type is kept and written back as long as it stays one.
            if (!ZONES[e.kind] && WALLS[e.kind]) z.src = { kind: e.kind, label: typeof e.label === 'string' && e.label ? e.label : WALLS[e.kind].label };
            return z;
        }),
        underlay: parseUnderlay(geo.plan, Wm, Hm),
        settings: {
            buffer: !!set.buffer, bufferM: Math.max(0, Math.min(5, num(set.bufferM, 1))),
            allowBlocking: !!set.allowBlocking,
        },
    };
}

// Round the floor and the wall nodes in place to the centimetre layoutOut saves, so
// the plan on screen and every check on it see the geometry that gets published.
export function toSaved(m) {
    m.floor.forEach((p) => { p[0] = r2(p[0]); p[1] = r2(p[1]); });
    m.walls.nodes.forEach((n) => { if (n) { n.x = r2(n.x); n.y = r2(n.y); } });
    return m;
}
// Layout part of the model -> geometry JSON. Coordinates are written to the centimetre.
export function layoutOut(m) {
    const out = { ...m.raw };
    const xs = m.floor.map((p) => p[0]), ys = m.floor.map((p) => p[1]);
    // Wm/Hm stay for the old planner and the miniatures: the extent that holds everything.
    const b = layoutBounds(m);
    out.Wm = r2(Math.max(m.Wm, b.x1, ...xs)); out.Hm = r2(Math.max(m.Hm, b.y1, ...ys));
    out.floor = m.floor.map(([x, y]) => [r2(x), r2(y)]);
    out.tor = m.tor; out.load = m.load;
    if (m.wallRef !== 'axis') out.wallRef = m.wallRef; else delete out.wallRef;
    out.excl = m.zones.map((z) => {
        const src = z.kind === 'wall' && z.src ? z.src : null;
        const e = { kind: src ? src.kind : z.kind, x: r2(z.x), y: r2(z.y), w: r2(z.w), h: r2(z.h), rot: Math.round(z.rot || 0), label: src ? src.label : zoneDef(z.kind).label, zid: z.id };
        if (z.mat) e.mat = z.mat;
        if (z.name) e.name = z.name;
        return e;
    });
    if (m.walls.edges.length) {
        out.walls = {
            nodes: m.walls.nodes.map((n) => ({ x: r2(n.x), y: r2(n.y) })),
            edges: m.walls.edges.map((e) => ({ a: e.a, b: e.b, kind: e.kind, thick: e.thick, ops: e.ops.map((o) => ({ ...o, c: Math.round(o.c * 10000) / 10000, w: r2(o.w) })) })),
        };
    } else delete out.walls;
    if (m.underlay) out.plan = m.underlay; else delete out.plan;
    out.settings = { ...obj(m.raw.settings), buffer: m.settings.buffer, bufferM: m.settings.bufferM, allowBlocking: m.settings.allowBlocking };
    out.v = 2;
    return out;
}

// GET /halls/{id}/plan -> full model (layout + placements).
export function parseHall(data, { catFoot } = {}) {
    const hall = data.hall || {};
    const m = parseLayout(hall.geometry);
    // A stored layout that is neither an object nor empty ([] or null) is drawn as the default
    // hall, but the server cannot merge settings into it: it has to be published again first.
    const sg = hall.geometry;
    m.foreign = !(sg == null || (Array.isArray(sg) ? sg.length === 0 : typeof sg === 'object'));
    m.id = hall.id; m.name = hall.name || ''; m.garageId = hall.garage_id; m.garageName = data.garage_name || '';
    m.rev = num(hall.rev, 0);
    m.draft = hall.draft || null;
    const foot = (type) => (catFoot ? catFoot(type) : [4.5, 2]);
    m.spots = (data.spots || []).map((s) => {
        const g = obj(s.geometry), f = foot(s.vehicle_type);
        return {
            id: s.id, spotLabel: s.label || '',
            // The spot's last write as the server names it. Kept as the string it came as: a move
            // sends it back as its precondition, and a Date would drop the microseconds.
            version: typeof s.updated_at === 'string' && s.updated_at ? s.updated_at : null,
            x: num(g.x, 1), y: num(g.y, 1), w: num(g.w, s.length_m || f[0]), h: num(g.h, s.width_m || f[1]), rot: num(g.rot, 0),
            status: STATUS[g.status] ? g.status : 'busy', noBuf: !!g.noBuf,
            vehId: s.vehicle_id || null, label: s.vehicle_label || s.label || 'Gefährt', type: s.vehicle_type || '',
            plate: s.license_plate || '', vehStatus: s.vehicle_status || '', startDate: s.start_date || null, endDate: s.end_date || null,
            personId: s.person_id || null, personName: s.person_name || '',
            L: s.length_m, W: s.width_m, H: s.height_m, t: s.weight_t,
            needsPower: !!s.needs_power, away: !!s.away,
            // A running pause brings its vehicle back to this spot: the server neither removes nor frees it.
            held: !!s.held,
            // Archived, collected or cancelled: taken off the plan it could not be placed again.
            closed: !!s.vehicle_closed, pauseId: s.pause_id || null, symbol: s.planner_symbol || null, photoId: s.photo_id || null,
        };
    });
    return m;
}

// The spots a check or an arrangement rests on, for the server to compare under its lock
// (spots_seen): it refuses once one was placed, moved or removed since. Each with the
// footprint drawn: a spot sized by its vehicle changes when that is collected, which does not
// move its version. Without a known version the entry goes out blank, so the server refuses
// instead of skipping it.
// who: also who stands there and what decides whether rearrange() leaves them (onPlace, loose).
export const seenSpots = (m, who = false) => m.spots.map((s) => ({ id: s.id, version: s.version || '', x: s.x, y: s.y, w: s.w, h: s.h, rot: s.rot || 0,
    ...(who ? { occupant: { vehicle_id: s.vehId || 0, needs_power: !!s.needsPower, away: !!s.away, held: !!s.held, closed: !!s.closed } } : {}) }));

// Extent of everything drawn, in metres.
export function layoutBounds(m) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (x, y) => { if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y; };
    m.floor.forEach(([x, y]) => add(x, y));
    wallBodies(m).forEach((w) => [w.quad, ...w.caps].forEach((poly) => poly.forEach(([x, y]) => add(x, y))));
    m.zones.forEach((z) => quad(z).forEach(([x, y]) => add(x, y)));
    (m.spots || []).forEach((s) => quad(s).forEach(([x, y]) => add(x, y)));
    if (!Number.isFinite(x0)) { x0 = 0; y0 = 0; x1 = m.Wm; y1 = m.Hm; }
    return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 };
}

// The walls as drawn, cut into stretches that meet only at their ends: a wall is split
// where another wall's node lies on it (within JOIN: a wall drawn to end on another
// wall's line) and where two walls cross. P holds the nodes and then the crossings;
// each stretch keeps its wall (ei) and where along it it runs (t0 → t1, from node a).
// How close a wall's end must come to another wall's line to join it. Nodes are read
// to the centimetre (parseWalls), which can move a junction saved finer than that by up
// to about 1.4 cm (the end and both ends of the line each up to 0.7 cm): the reach
// must stay above that, or rounding would part walls that met.
const JOIN = 0.025;
// The work budget of the walls, so that no stored layout can stall the plan: past
// WALL_LIMIT walls (or twice as many nodes), CUTS split points in all or CROSSINGS
// crossings, the walls are taken as drawn, without joining or crossing (`complete`
// false: no floor is fitted to them). Splitting compares every pair of walls; every
// split point adds a stretch to draw and check.
export const WALL_LIMIT = 1000;
const CROSSINGS = 1000, CUTS = 4000;
function splitWalls(walls) {
    const N = walls.nodes, P = N.map((p) => (p ? { x: p.x, y: p.y } : null));
    // One point, one index: a node or crossing at the very spot of an earlier one reuses
    // it, so no stretch of zero length sits between two names for the same point.
    const at = new Map(), keyOf = (x, y) => Math.round(x * 1e6) + ',' + Math.round(y * 1e6);
    const canon = (k) => { const p = P[k]; if (!p) return k; const key = keyOf(p.x, p.y); if (!at.has(key)) at.set(key, k); return at.get(key); };
    const point = (x, y) => { const key = keyOf(x, y); if (!at.has(key)) at.set(key, P.push({ x, y }) - 1); return at.get(key); };
    N.forEach((_, k) => canon(k));
    const E = walls.edges.map((e, ei) => ({ e, ei, a: N[e.a], b: N[e.b], ka: canon(e.a), kb: canon(e.b) }))
        .filter((w) => w.a && w.b && w.ka !== w.kb && (w.b.x - w.a.x) ** 2 + (w.b.y - w.a.y) ** 2 > 1e-12);
    const on = new Map(E.map((w) => [w.ei, []]));
    let join = E.length <= WALL_LIMIT && N.length <= 2 * WALL_LIMIT, cuts = 0;
    if (join) {
        walk: for (const w of E) {
            const dx = w.b.x - w.a.x, dy = w.b.y - w.a.y, len2 = dx * dx + dy * dy;
            for (let k = 0; k < N.length; k++) {
                const p = N[k];
                if (!p || k === w.ka || k === w.kb) continue;
                const t = ((p.x - w.a.x) * dx + (p.y - w.a.y) * dy) / len2;
                if (!(t > 0 && t < 1) || Math.hypot(w.a.x + dx * t - p.x, w.a.y + dy * t - p.y) > JOIN || canon(k) !== k) continue;
                // Past the budget the pass stops at once: nothing of it is kept.
                if (++cuts > CUTS) { join = false; break walk; }
                on.get(w.ei).push({ k, t });
            }
        }
        if (!join) on.forEach((l) => { l.length = 0; });
    }
    const crossings = [];
    if (join) for (let i = 0; i < E.length && crossings.length <= CROSSINGS; i++) {
        for (let j = i + 1; j < E.length; j++) {
            const v = E[i], w = E[j];
            if ([v.ka, v.kb].some((n) => n === w.ka || n === w.kb)) continue;
            const rx = v.b.x - v.a.x, ry = v.b.y - v.a.y, sx = w.b.x - w.a.x, sy = w.b.y - w.a.y, den = rx * sy - ry * sx;
            if (Math.abs(den) < 1e-12) continue;
            const t = ((w.a.x - v.a.x) * sy - (w.a.y - v.a.y) * sx) / den, u = ((w.a.x - v.a.x) * ry - (w.a.y - v.a.y) * rx) / den;
            const lv = Math.hypot(rx, ry), lw = Math.hypot(sx, sy);
            // Within JOIN of an end, the node rule above already joins the two.
            if (t * lv <= JOIN || (1 - t) * lv <= JOIN || u * lw <= JOIN || (1 - u) * lw <= JOIN) continue;
            crossings.push({ v: v.ei, w: w.ei, x: v.a.x + rx * t, y: v.a.y + ry * t, t, u });
        }
    }
    const crossed = join && crossings.length <= CROSSINGS && cuts + 2 * crossings.length <= CUTS;
    if (crossed) {
        for (const c of crossings) { const k = point(c.x, c.y); on.get(c.v).push({ k, t: c.t }); on.get(c.w).push({ k, t: c.u }); }
    } else {
        // All or nothing: joins without the crossings would be neither the drawn walls
        // nor the split ones.
        on.forEach((l) => { l.length = 0; });
    }
    const segs = [], seenPair = new Set();
    for (const w of E) {
        const cut = on.get(w.ei).sort((p, q) => p.t - q.t);
        const chain = [{ k: w.ka, t: 0 }, ...cut, { k: w.kb, t: 1 }];
        for (let i = 0; i + 1 < chain.length; i++) {
            const a = chain[i].k, b = chain[i + 1].k;
            if (a === b) continue;
            const s = { a, b, ei: w.ei, t0: chain[i].t, t1: chain[i + 1].t };
            // The same stretch twice (a wall drawn over another) would count as a room of no area.
            const key = Math.min(a, b) + '-' + Math.max(a, b);
            s.dup = seenPair.has(key); seenPair.add(key);
            segs.push(s);
        }
    }
    return { P, segs, complete: crossed };
}

// The walls as a plane graph, split into its faces. Each bounded face is a room the
// walls enclose; each unbounded face is the outside of one group of connected walls.
// Rings are [[x, y], …] in metres. With dropStubs, walls that end in a free node
// (repeatedly) are left out first: they enclose nothing.
function wallFaces(walls, dropStubs = false, split = splitWalls(walls)) {
    const N = split.P;
    let E = split.segs.filter((s) => !s.dup);
    if (dropStubs) {
        for (;;) {
            const deg = new Map();
            E.forEach((e) => { deg.set(e.a, (deg.get(e.a) || 0) + 1); deg.set(e.b, (deg.get(e.b) || 0) + 1); });
            const kept = E.filter((e) => deg.get(e.a) > 1 && deg.get(e.b) > 1);
            if (kept.length === E.length) break;
            E = kept;
        }
    }
    // Half-edges, sorted by angle around their start node. Walking a face takes, at each
    // node, the next wall clockwise from the one it arrived by: the same walk as the
    // previous planner's room areas (geometry.js roomAreas).
    const half = [];
    E.forEach((e) => { half.push({ u: e.a, v: e.b }); half.push({ u: e.b, v: e.a }); });
    const out = new Map();
    half.forEach((hh, hi) => { const a = N[hh.u], b = N[hh.v]; hh.ang = Math.atan2(b.y - a.y, b.x - a.x); if (!out.has(hh.u)) out.set(hh.u, []); out.get(hh.u).push(hi); });
    out.forEach((l) => l.sort((p, q) => half[p].ang - half[q].ang));
    const pos = new Map(); out.forEach((l) => l.forEach((hi, i) => pos.set(hi, i)));
    const twin = (hi) => (hi % 2 === 0 ? hi + 1 : hi - 1);
    const nextH = (hi) => { const t = twin(hi), l = out.get(half[t].u), i = pos.get(t); return l[(i - 1 + l.length) % l.length]; };
    const seen = new Uint8Array(half.length), faces = [];
    for (let hi = 0; hi < half.length; hi++) {
        if (seen[hi]) continue;
        const ring = []; let c = hi, guard = half.length + 1;
        while (!seen[c] && guard-- > 0) { seen[c] = 1; ring.push([N[half[c].u].x, N[half[c].u].y]); c = nextH(c); }
        faces.push({ ring, signed: ringSigned(ring) });
    }
    return faces;
}
function ringSigned(ring) {
    let a = 0;
    for (let i = 0; i < ring.length; i++) { const p = ring[i], q = ring[(i + 1) % ring.length]; a += p[0] * q[1] - q[0] * p[1]; }
    return a / 2;
}
// The rooms the walls enclose, as rings.
// Any area counts: a face of (numerically) no area is a wall drawn back on itself.
const FACE = 1e-9;
export const wallRooms = (walls, split) => wallFaces(walls, false, split).filter((f) => f.signed > FACE).map((f) => f.ring);

// The floor the walls outline: the outside boundary of the connected walls, inner walls
// and walls that end freely left out. Returns { pts } or { error } (German, for a toast).
export function wallOutline(walls) {
    // Walls taken as drawn (past the work budget) would hide the groups their crossings
    // close: a floor fitted to the rest could leave one out.
    const split = splitWalls(walls);
    if (!split.complete) return { error: 'Zu viele Wände, Abzweigungen oder Kreuzungen, um den Boden daraus zu bilden. Boden bitte von Hand anpassen.' };
    // Every closed group of walls counts, however small: one that lies outside the
    // outline refuses the fit below instead of being left out.
    const outer = wallFaces(walls, true, split).filter((f) => f.signed < -FACE).sort((p, q) => p.signed - q.signed);
    if (!outer.length) return { error: 'Die Wände schließen keine Fläche ein. Boden bitte von Hand anpassen.' };
    // The floor is saved to the centimetre (layoutOut): check the outline as it will be
    // saved. A crossing a few millimetres from a corner rounds onto it; that corner stays once.
    const pts = outer[0].ring.slice().reverse().map(([x, y]) => [r2(x), r2(y)])
        .filter((p, i, a) => { const q = a[(i + 1) % a.length]; return a.length < 2 || p[0] !== q[0] || p[1] !== q[1]; });
    if (pts.length < 3) return { error: 'Die Wände schließen keine Fläche ein. Boden bitte von Hand anpassen.' };
    // A second group of walls counts only when it stands inside the first (a box in the hall).
    // Its corners inside are not enough: one of its walls may still cross the outline.
    const sides = (r) => r.map((p, i) => [p, r[(i + 1) % r.length]]);
    const within = (f) => f.ring.every(([x, y]) => pointInPoly(x, y, pts)) && !sides(f.ring).some(([p, q]) => sides(pts).some(([c, d]) => segCross(p, q, c, d)));
    if (!outer.slice(1).every(within)) return { error: 'Die Wände bilden mehrere getrennte Umrisse. Boden bitte von Hand anpassen.' };
    // Two rooms that meet in one corner only leave an outline that touches itself.
    if (new Set(pts.map(([x, y]) => x + ',' + y)).size !== pts.length) return { error: 'Die Wände bilden keinen einfachen Umriss. Boden bitte von Hand anpassen.' };
    return { pts };
}

// One body per stretch of wall (a drawn wall, split where others meet or cross it): the
// line shifted by the reference (Innen / Achse / Außen), as a quad, its end caps as
// polygons, and its openings as [lo, hi] spans along the stretch. `i` is the drawn wall,
// `t0`–`t1` where along it the stretch runs.
//
// Which side of a wall is inside comes from the walls themselves, as in the previous
// planner: the side that lies in a room the walls enclose.
//
// A room counts as hall when it lies on the drawn floor along most of its edge: a room
// walled in but left out of the floor (a shed beside the hall) is not hall, while a
// floor drawn a little past or short of the walls, or with a notch, still takes in the
// rooms it means.
//
// How much of the line a → b lies in the polygon: cut at every crossing of its sides.
function lengthIn(a, b, poly) {
    const rx = b[0] - a[0], ry = b[1] - a[1], ts = [0, 1];
    for (let j = 0, k = poly.length - 1; j < poly.length; k = j++) {
        const c = poly[k], sx = poly[j][0] - c[0], sy = poly[j][1] - c[1], den = rx * sy - ry * sx;
        if (Math.abs(den) < 1e-15) continue;
        const t = ((c[0] - a[0]) * sy - (c[1] - a[1]) * sx) / den, u = ((c[0] - a[0]) * ry - (c[1] - a[1]) * rx) / den;
        if (t > 0 && t < 1 && u >= 0 && u <= 1) ts.push(t);
    }
    ts.sort((p, q) => p - q);
    let inside = 0;
    for (let i = 0; i + 1 < ts.length; i++) {
        const tm = (ts[i] + ts[i + 1]) / 2;
        if (ts[i + 1] - ts[i] > 1e-12 && pointInPoly(a[0] + rx * tm, a[1] + ry * tm, poly)) inside += ts[i + 1] - ts[i];
    }
    return inside * Math.hypot(rx, ry);
}
function onFloor(ring, floor) {
    let on = 0, all = 0;
    for (let i = 0; i < ring.length; i++) {
        const p = ring[i], q = ring[(i + 1) % ring.length], dx = q[0] - p[0], dy = q[1] - p[1], l = Math.hypot(dx, dy);
        if (l < 1e-9) continue;
        // The edge moved half a metre into the room (a room ring runs counter-clockwise:
        // inside is to the left), or 2 cm where the room is narrower than that; the part
        // of it on the floor counts.
        const d = pointInPoly((p[0] + q[0]) / 2 - dy / l * 0.5, (p[1] + q[1]) / 2 + dx / l * 0.5, ring) ? 0.5 : 0.02;
        const ox = -dy / l * d, oy = dx / l * d;
        all += l;
        on += lengthIn([p[0] + ox, p[1] + oy], [q[0] + ox, q[1] + oy], floor);
    }
    return all > 0 && on > all / 2;
}
export function wallBodies(m) {
    const N = m.walls.nodes;
    const split = splitWalls(m.walls), P = split.P, rooms = wallRooms(m.walls, split).filter((r) => onFloor(r, m.floor));
    const boxes = rooms.map((r) => { const xs = r.map((p) => p[0]), ys = r.map((p) => p[1]); return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]; });
    const inRoom = (x, y) => rooms.some((r, i) => { const b = boxes[i]; return x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3] && pointInPoly(x, y, r); });
    const inFloor = (x, y) => pointInPoly(x, y, m.floor);
    // The directions the walls leave each point in, for the end caps.
    const around = new Map();
    for (const s of split.segs) {
        if (s.dup) continue;
        for (const [k, o] of [[s.a, s.b], [s.b, s.a]]) {
            if (!around.has(k)) around.set(k, []);
            around.get(k).push(Math.atan2(P[o].y - P[k].y, P[o].x - P[k].x));
        }
    }
    around.forEach((l) => l.sort((p, q) => p - q));
    const stretches = new Map();
    for (const s of split.segs) { if (!stretches.has(s.ei)) stretches.set(s.ei, []); stretches.get(s.ei).push(s); }
    const bodies = [];
    m.walls.edges.forEach((e, i) => {
        const a = N[e.a], b = N[e.b], segs = (stretches.get(i) || []).sort((p, q) => p.t0 - q.t0);
        if (!a || !b || !segs.length) return;
        const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy);
        const ux = dx / len, uy = dy / len, nx = -uy, ny = ux, h = e.thick / 2;
        // Which side of a stretch is inside: the rooms, when the stretch borders one, else
        // the drawn floor (a stretch that encloses nothing). The floor is drawn separately
        // and need not match the walls; taking the side from it where there are rooms
        // pushed walls into the hall.
        // Sampled beside the stretch as the rooms are built from it: between its two
        // points, which may lie a little off the drawn line where another wall's end
        // joined it (JOIN).
        const sides = (st, f) => {
            const p = P[st.a], q = P[st.b], l = Math.hypot(q.x - p.x, q.y - p.y) || 1, sx = -(q.y - p.y) / l, sy = (q.x - p.x) / l;
            const mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2, d = f === inRoom ? 0.01 : h + 0.15;
            return [f(mx + sx * d, my + sy * d), f(mx - sx * d, my - sy * d)];
        };
        for (const st of segs) {
            const inside = sides(st, inRoom).some(Boolean) ? inRoom : inFloor;
            // Each stretch on its own: one drawn wall can be an outer wall along one part
            // and a partition along another. A drawn INNER face means the body sits
            // outside of it; a drawn OUTER face, inside. A stretch with the inside on both
            // sides (a partition) or on neither stays centred, unless it continues a
            // shifted stretch in a line (below).
            const [inL, inR] = sides(st, inside);
            let ox = 0, oy = 0;
            if (m.wallRef !== 'axis' && inL !== inR) { const toIn = inL ? 1 : -1, s = m.wallRef === 'inner' ? -toIn : toIn; ox = nx * h * s; oy = ny * h * s; }
            bodies.push({ i, edge: e, st, a, dx, dy, elen: len, ux, uy, nx, ny, h, ox, oy, inside });
        }
    });
    // A centred stretch that continues a shifted one in the same line takes over its shift,
    // so a partition that prolongs an outer wall runs on straight (previous planner alike).
    // Centred stretches in one line, joined end to end, go as one run: it takes the
    // side of the shifted stretches it continues when they all agree, and stays centred
    // when they disagree (one pushes up, one down), whatever order the walls were
    // drawn in. Found through the points the stretches share: there, the stretches are
    // sorted by the direction of their line (in line: within about 2.5°), and the work
    // stays near linear however many walls meet.
    const atPoint = new Map();
    bodies.forEach((w, n) => { w.n = n; for (const k of [w.st.a, w.st.b]) { if (!atPoint.has(k)) atPoint.set(k, []); atPoint.get(k).push(w); } });
    const up = bodies.map((_, n) => n), root = (n) => { while (up[n] !== n) { up[n] = up[up[n]]; n = up[n]; } return n; };
    const isShifted = (w) => w.ox || w.oy, TOL = Math.acos(0.999), meets = [];
    const lineAng = (w) => { const t = Math.atan2(w.uy, w.ux); return t < 0 ? t + Math.PI : t >= Math.PI ? t - Math.PI : t; };
    for (const list of atPoint.values()) {
        if (list.length < 2) continue;
        const s = list.map((w) => ({ t: lineAng(w), w })).sort((p, q) => p.t - q.t), n = s.length;
        const turn = (a, b) => (((s[b].t - s[a].t) % Math.PI) + Math.PI) % Math.PI;
        const cen = s.map((e) => !isShifted(e.w)), ci = [];
        cen.forEach((c, j) => { if (c) ci.push(j); });
        if (!ci.length) continue;
        // Centred stretches in line with the next centred one, around the half turn, are
        // one run: a stretch in line with another is in line with all between them.
        for (let q = 0; ci.length > 1 && q < ci.length; q++) {
            const a = ci[q], b = ci[(q + 1) % ci.length];
            if (turn(a, b) <= TOL) up[root(s[a].w.n)] = root(s[b].w.n);
        }
        // A shifted stretch counts for the runs it is itself in line with: the nearest
        // centred stretch on either side stands for its run (all closer ones are in it).
        let prev = ci[ci.length - 1];
        const before = new Array(n), after = new Array(n);
        for (let j = 0; j < n; j++) { if (cen[j]) prev = j; else before[j] = prev; }
        let next = ci[0];
        for (let j = n - 1; j >= 0; j--) { if (cen[j]) next = j; else after[j] = next; }
        for (let j = 0; j < n; j++) {
            if (cen[j]) continue;
            if (turn(before[j], j) <= TOL) meets.push({ w: s[before[j]].w, o: s[j].w });
            // Both ways round, also when one centred stretch is both the one before and after.
            if (turn(j, after[j]) <= TOL) meets.push({ w: s[after[j]].w, o: s[j].w });
        }
    }
    // The side each run takes: the one all shifted stretches it continues agree on.
    const side = new Map();
    for (const { w, o } of meets) {
        const r = root(w.n), l = Math.hypot(o.ox, o.oy), d = side.get(r);
        if (!d) side.set(r, { dx: o.ox / l, dy: o.oy / l, ok: true });
        else if (o.ox * d.dx + o.oy * d.dy <= 0) d.ok = false;
    }
    // The same side, by each stretch's own half thickness (a thinner wall that continues a
    // thicker one keeps its face on the drawn line).
    for (const w of bodies) {
        const d = !isShifted(w) && side.get(root(w.n));
        if (d && d.ok) { w.ox = d.dx * w.h; w.oy = d.dy * w.h; }
    }
    // A square cap (half a thickness past the node) closes an outside corner. Only the part
    // of it outside every room stays: the cap is cut along the walls that meet at the node,
    // sector by sector, so an inside corner or a junction keeps none of it in the hall.
    const cut = (poly, f) => {
        const out = [];
        for (let j = 0; j < poly.length; j++) {
            const p = poly[j], q = poly[(j + 1) % poly.length], fp = f(p), fq = f(q);
            if (fp >= 0) out.push(p);
            // Only a side that truly crosses the cut adds a point: one that starts on it is in already.
            if ((fp > 0 && fq < 0) || (fp < 0 && fq > 0)) { const t = fp / (fp - fq); out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); }
        }
        return out;
    };
    // The open sectors around a point (outside every room), next ones merged, worked out
    // once per point: [from, to] angles, `to` up to a full turn past `from`.
    const openAt = new Map();
    const openSectors = (k, inside) => {
        const key = k + (inside === inRoom ? 'r' : 'f');
        if (openAt.has(key)) return openAt.get(key);
        const c = P[k], angs = around.get(k) || [], parts = [];
        for (let j = 0; j < angs.length; j++) {
            const t1 = angs[j], t2 = angs.length === 1 ? t1 + 2 * Math.PI : (j + 1 < angs.length ? angs[j + 1] : angs[0] + 2 * Math.PI);
            if (t2 - t1 < 1e-9) continue;
            // A sector wider than a half turn is looked at as two halves.
            for (const [s1, s2] of t2 - t1 > Math.PI ? [[t1, (t1 + t2) / 2], [(t1 + t2) / 2, t2]] : [[t1, t2]]) {
                const mid = (s1 + s2) / 2;
                parts.push({ s1, s2, open: !inside(c.x + Math.cos(mid) * 0.005, c.y + Math.sin(mid) * 0.005) });
            }
        }
        // Where two centred stretches bend, their bodies leave the outside corner open
        // (the square past both ends, in the sector wider than a half turn): it is wall,
        // in a room or not.
        if (angs.length === 2 && atPoint.get(k).every((w) => !w.ox && !w.oy)) {
            for (const p of parts) if (Math.abs(angs[1] - angs[0] - Math.PI) > 1e-9 && ((p.s1 >= angs[0] && p.s2 <= angs[1]) === (angs[1] - angs[0] > Math.PI))) p.open = true;
        }
        const runs = [];
        if (parts.length && parts.every((p) => p.open)) runs.push([parts[0].s1, parts[0].s1 + 2 * Math.PI]);
        else if (parts.length) {
            // Start after a closed part, so that a run across the start stays whole.
            const from = parts.findIndex((p) => !p.open) + 1;
            for (let j = 0; j < parts.length; j++) {
                const p = parts[(from + j) % parts.length], lap = from + j >= parts.length ? 2 * Math.PI : 0;
                if (!p.open) continue;
                const last = runs[runs.length - 1], prev = parts[(from + j - 1) % parts.length];
                if (last && j && prev.open) last[1] = p.s2 + lap; else runs.push([p.s1 + lap, p.s2 + lap]);
            }
        }
        openAt.set(key, runs);
        return runs;
    };
    // The cap, kept where it lies in an open sector. Where more than CAP_RUNS open sectors
    // meet in one point (rooms all round it), only the one straight past the wall's end
    // is taken: cutting every cap there by all of them would grow with their square.
    const CAP_RUNS = 64;
    const capPieces = (k, rect, inside, out_) => {
        const c = P[k], out = [];
        let runs = openSectors(k, inside);
        if (runs.length > CAP_RUNS) {
            const t = Math.atan2(out_[1], out_[0]), T = 2 * Math.PI;
            runs = runs.filter((r) => r[0] + ((((t - r[0]) % T) + T) % T) <= r[1]).slice(0, 1);
        }
        for (const [t1, t2] of runs) {
            // Each part no wider than a half turn, so that two cuts make it.
            const n = Math.ceil((t2 - t1) / Math.PI - 1e-9), w = (t2 - t1) / n;
            for (let j = 0; j < n; j++) {
                const s1 = t1 + w * j, s2 = s1 + w;
                const d1 = [Math.cos(s1), Math.sin(s1)], d2 = [Math.cos(s2), Math.sin(s2)];
                let poly = cut(rect, (p) => d1[0] * (p[1] - c.y) - d1[1] * (p[0] - c.x));
                poly = cut(poly, (p) => (p[0] - c.x) * d2[1] - (p[1] - c.y) * d2[0]);
                if (poly.length >= 3 && polyArea(poly) > 1e-6) out.push(poly);
            }
        }
        return out;
    };
    const exact = (v) => Math.round(v * 1e9) / 1e9;
    return bodies.map((w) => {
        const { a, dx, dy, st, elen, ux, uy, nx, ny, h, ox, oy, inside } = w, ft = st.t1 - st.t0;
        const ax = a.x + dx * st.t0 + ox, ay = a.y + dy * st.t0 + oy, bx = a.x + dx * st.t1 + ox, by = a.y + dy * st.t1 + oy, len = ft * elen;
        // Openings that reach into this stretch, from 0 to 1 along it (an opening across a
        // split point runs on past 0 or 1). `own`: its centre is here; it is drawn here.
        const spans = w.edge.ops.map((o, oi) => {
            const hp = o.w / elen / 2, lo = Math.max(0, o.c - hp), hi = Math.min(1, o.c + hp);
            return { lo: (lo - st.t0) / ft, hi: (hi - st.t0) / ft, oi, op: o, own: o.c >= st.t0 && (o.c < st.t1 || st.t1 >= 1) };
        }).filter((sp) => sp.hi > 0 && sp.lo < 1).sort((p, q) => p.lo - q.lo);
        // Caps only where the drawn wall ends; inside it the next stretch carries on.
        const rect = (x, y, s) => [[x + nx * h, y + ny * h], [x - nx * h, y - ny * h], [x - nx * h + ux * h * s, y - ny * h + uy * h * s], [x + nx * h + ux * h * s, y + ny * h + uy * h * s]];
        const capA = st.t0 <= 0 ? capPieces(st.a, rect(ax, ay, -1), inside, [-ux, -uy]) : [];
        const capB = st.t1 >= 1 ? capPieces(st.b, rect(bx, by, 1), inside, [ux, uy]) : [];
        const reach = (pieces, x, y, s) => exact(Math.max(0, ...pieces.flat().map((p) => ((p[0] - x) * ux + (p[1] - y) * uy) * s)));
        const q = [[ax + nx * h, ay + ny * h], [bx + nx * h, by + ny * h], [bx - nx * h, by - ny * h], [ax - nx * h, ay - ny * h]];
        return { i: w.i, edge: w.edge, t0: st.t0, t1: st.t1, elen, ax, ay, bx, by, ux, uy, nx, ny, len, h, ca: reach(capA, ax, ay, -1), cb: reach(capB, bx, by, 1), caps: capA.concat(capB), spans, quad: q };
    });
}

// ---------- rules ----------
export const heightOK = (m, s) => s.H == null || s.H <= m.tor + 0.001;
export const weightOK = (m, s) => s.t == null || s.t <= m.load + 0.001;
export const inPower = (m, s) => { const c = centre(s); return m.zones.some((z) => z.kind === 'power' && pointInBlock(c.x, c.y, z)); };
export const hasPowerZones = (m) => m.zones.some((z) => z.kind === 'power');

// May a vehicle footprint stand here? selfId = the spot being moved (ignored).
// Returns { ok, why } with why in: outside, vehicle, zone, wall.
export function checkPlacement(m, cand, selfId = null, walls = null) {
    const q = quad(cand);
    if (!quadInPoly(q, m.floor)) return { ok: false, why: 'outside', text: 'außerhalb der Hallenfläche' };
    const buf = m.settings.buffer && !cand.noBuf ? m.settings.bufferM / 2 : 0;
    for (const s of m.spots) {
        if (s.id === selfId) continue;
        const b = buf && !s.noBuf ? buf : 0;
        if (quadsOverlap(b ? quad(grow(cand, b)) : q, b ? quad(grow(s, b)) : quad(s))) return { ok: false, why: 'vehicle', text: (b ? 'zu nah an ' : 'überschneidet ') + s.label, other: s };
    }
    for (const z of m.zones) {
        if (!zoneDef(z.kind).blocking) continue;
        if (quadsOverlap(q, quad(z))) return { ok: false, why: 'zone', text: 'steht in: ' + (z.name || zoneDef(z.kind).label), other: z };
    }
    for (const w of walls || wallBodies(m)) if (quadsOverlap(q, w.quad) || w.caps.some((c) => quadsOverlap(q, c))) return { ok: false, why: 'wall', text: 'steht in einer Wand' };
    return { ok: true };
}

// Whether `cand` runs into the spot `s`, with the minimum distance as checkPlacement keeps it.
export function meetsSpot(m, cand, s) {
    const b = m.settings.buffer && !cand.noBuf && !s.noBuf ? m.settings.bufferM / 2 : 0;
    return quadsOverlap(b ? quad(grow(cand, b)) : quad(cand), b ? quad(grow(s, b)) : quad(s));
}
// The spot an unplaced vehicle stood on last (or, for one stored again for a new season, its
// predecessor), when it is in this hall, still there and empty: { spot, x, y, w, h, rot } with
// the vehicle's footprint centred on it, or null when it does not stand there validly. A spot
// a pause keeps for its vehicle is not offered.
export function previousPlace(m, v, L, W, walls = null) {
    if (!v || !v.prev_spot_id || Number(v.prev_hall_id) !== Number(m.id)) return null;
    const s = m.spots.find((x) => x.id === v.prev_spot_id);
    if (!s || s.vehId || s.held) return null;
    const c = centre(s), g = { x: r2(c.x - L / 2), y: r2(c.y - W / 2), w: L, h: W, rot: s.rot || 0 };
    return checkPlacement(m, { ...g, noBuf: s.noBuf }, s.id, walls).ok ? { spot: s, ...g } : null;
}

// Several vehicles moved together by dx/dy, each checked where it ends up, against the walls,
// the areas and all others (the ones moved along included). Like checkPlacement; the text
// names the vehicle that does not fit.
export function checkGroup(m, items, dx, dy, walls = null) {
    const to = new Map(items.map((s) => [s.id, { ...s, x: r2(s.x + dx), y: r2(s.y + dy) }]));
    const after = { ...m, spots: m.spots.map((s) => to.get(s.id) || s) };
    for (const s of to.values()) { const c = checkPlacement(after, s, s.id, walls); if (!c.ok) return { ...c, text: s.label + ' ' + c.text }; }
    return { ok: true, after, moved: [...to.values()] };
}
// The upright box around several footprints.
export function boxAround(items) {
    const q = items.flatMap((s) => quad(s)), xs = q.map((p) => p[0]), ys = q.map((p) => p[1]), x = Math.min(...xs), y = Math.min(...ys);
    return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y, rot: 0 };
}
// The vehicles a selection frame touches; the frame runs between two corners. A spot nobody
// stands on is no vehicle.
export function spotsInFrame(m, a, b) {
    const f = quad({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y), rot: 0 });
    return m.spots.filter((s) => s.vehId && quadsOverlap(quad(s), f));
}

// ---------- places ----------
// A Stellplatz zone with a name is a place. The vehicle whose centre lies in it
// occupies it; a vehicle outside every place is placed but "ohne Platz".
export const isPlace = (z) => z.kind === 'stell' && !!z.name;
export function places(m) {
    const list = m.zones.filter(isPlace).map((z) => ({ zone: z, name: z.name, spots: [] }));
    const free = [];
    for (const s of m.spots) {
        const c = centre(s), p = list.find((x) => pointInBlock(c.x, c.y, x.zone));
        if (p) p.spots.push(s); else free.push(s);
    }
    list.sort((a, b) => a.name.localeCompare(b.name, 'de', { numeric: true }));
    return { list, without: free, total: list.length, occupied: list.filter((p) => p.spots.length).length };
}
export function placeOf(m, s) { const c = centre(s); const z = m.zones.find((x) => isPlace(x) && pointInBlock(c.x, c.y, x)); return z || null; }
// Footprint of a vehicle of size L×W centred in a zone, turned to its long side.
export function fitInZone(z, L, W) {
    const along = z.w >= z.h, c = centre(z);
    const w = L, h = W, rot = ((z.rot || 0) + (along ? 0 : 90)) % 360;
    const fits = along ? (L <= z.w + 0.01 && W <= z.h + 0.01) : (L <= z.h + 0.01 && W <= z.w + 0.01);
    return { x: r2(c.x - w / 2), y: r2(c.y - h / 2), w, h, rot, fits };
}

// ---------- way out ----------
// A vehicle must be able to reach a Fahrstraße, an emergency exit area, a gate or a
// door. These helpers describe the hall for PG.hasExitPath (geometry.js), the same
// routine the previous planner uses, so both views judge "zugeparkt" alike.
const aabbOf = (b) => { const q = quad(b), xs = q.map((p) => p[0]), ys = q.map((p) => p[1]); const x0 = Math.min(...xs), y0 = Math.min(...ys), x1 = Math.max(...xs), y1 = Math.max(...ys); return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 }; };
export function exitTargets(m, walls = null) {
    const out = m.zones.filter((z) => z.kind === 'lane' || z.kind === 'exit').map((z) => ({ x: z.x, y: z.y, w: z.w, h: z.h, rot: z.rot || 0 }));
    for (const w of walls || wallBodies(m)) {
        const ang = Math.atan2(w.uy, w.ux) * 180 / Math.PI;
        for (const sp of w.spans) {
            if (!sp.own || (sp.op.kind !== 'gate' && sp.op.kind !== 'door')) continue;
            const along = (sp.op.c - w.t0) * w.elen, cx = w.ax + w.ux * along, cy = w.ay + w.uy * along, gh = 2 * w.h + 0.8;
            out.push({ x: cx - sp.op.w / 2, y: cy - gh / 2, w: sp.op.w, h: gh, rot: ang });
        }
    }
    return out;
}
// What a vehicle cannot drive through: wall pieces between gates and doors, and columns.
// Fahrstraße, Wartung and markings are drivable.
export function routeBlocks(m, walls = null) {
    const out = [];
    for (const w of walls || wallBodies(m)) {
        const ang = Math.atan2(w.uy, w.ux) * 180 / Math.PI;
        let from = 0;
        const piece = (a, b) => { if (b - a < 0.02) return; const mid = (a + b) / 2, cx = w.ax + w.ux * mid, cy = w.ay + w.uy * mid; out.push({ x: cx - (b - a) / 2, y: cy - w.h, w: b - a, h: 2 * w.h, rot: ang }); };
        const at = (u) => Math.max(0, Math.min(1, u)) * w.len;
        for (const sp of w.spans) {
            if (sp.op.kind !== 'gate' && sp.op.kind !== 'door') continue;
            piece(from, at(sp.lo)); from = Math.max(from, at(sp.hi));
        }
        piece(from, w.len);
        // Each cap as it is cut, by its extent (the way-out check works on extents).
        for (const c of w.caps) {
            const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]), x0 = Math.min(...xs), y0 = Math.min(...ys);
            out.push({ x: x0, y: y0, w: Math.max(...xs) - x0, h: Math.max(...ys) - y0, rot: 0 });
        }
    }
    for (const z of m.zones) if (zoneDef(z.kind).solid) out.push({ x: z.x, y: z.y, w: z.w, h: z.h, rot: z.rot || 0 });
    return out;
}
// Everything the exit check needs, built once per plan.
export function exitContext(PG, m, walls = null) {
    const wb = walls || wallBodies(m), targets = exitTargets(m, wb), b = layoutBounds({ ...m, spots: [] });
    return { PG, targets, blocks: routeBlocks(m, wb), bounds: { minX: b.x0, minY: b.y0, maxX: b.x1, maxY: b.y1 }, on: !!PG && targets.length > 0 && !m.settings.allowBlocking };
}
const footRect = (s) => ({ x: s.x, y: s.y, w: s.w, h: s.h, rot: s.rot || 0 });
// Can `foot` drive out when `others` stand where they stand?
export function canExit(cx, foot, others) {
    if (!cx.on) return true;
    return cx.PG.hasExitPath(footRect(foot), cx.blocks.concat(others.map(footRect)), cx.targets, cx.bounds, { clearance: Math.min(foot.w, foot.h) / 2 + 0.15, exitTol: 0.5 });
}

// Pull a footprint flush to what is near: floor corners, wall faces, areas and other
// vehicles (with the minimum distance, where it applies). `reach` is in metres.
// Returns the shift { dx, dy }; an axis without a catch stays 0.
export function magnet(m, cand, selfId, walls, reach) {
    const a = aabbOf(cand), xs = [], ys = [];
    m.floor.forEach(([x, y]) => { xs.push(x); ys.push(y); });
    for (const w of walls || wallBodies(m)) {
        const bx = w.quad.map((p) => p[0]), by = w.quad.map((p) => p[1]);
        if (Math.abs(w.uy) < 0.02) ys.push(Math.min(...by), Math.max(...by));
        else if (Math.abs(w.ux) < 0.02) xs.push(Math.min(...bx), Math.max(...bx));
    }
    for (const z of m.zones) { const b = aabbOf(z); xs.push(b.x0, b.x1); ys.push(b.y0, b.y1); }
    for (const s of m.spots) {
        if (s.id === selfId) continue;
        const b = aabbOf(s), gap = m.settings.buffer && !cand.noBuf && !s.noBuf ? m.settings.bufferM : 0;
        xs.push(b.x0, b.x1); ys.push(b.y0, b.y1);
        if (gap) { xs.push(b.x0 - gap, b.x1 + gap); ys.push(b.y0 - gap, b.y1 + gap); }
    }
    const axis = (lo, hi, coords) => {
        let best = 0, bd = reach + 1e-9;
        for (const c of coords) { const dl = Math.abs(lo - c); if (dl < bd) { bd = dl; best = c - lo; } const dh = Math.abs(hi - c); if (dh < bd) { bd = dh; best = c - hi; } }
        return bd <= reach ? best : 0;
    };
    return { dx: axis(a.x0, a.x1, xs), dy: axis(a.y0, a.y1, ys) };
}

// Free positions for a footprint L×W: free places first, then the best free
// positions on the floor. With `PG` (geometry.js) these are scored as in the previous
// planner (close to a wall or neighbour, power, near the gate for an early pick-up)
// and only positions with a way out are offered. Returns at most `limit` entries.
export function suggest(m, L, W, { limit = 4, needsPower = false, selfId = null, PG = null, urgency = 0 } = {}) {
    const walls = wallBodies(m), out = [];
    const pl = places(m);
    const cx = PG ? exitContext(PG, m, walls) : null, others = m.spots.filter((s) => s.id !== selfId);
    // A suggestion needs a way out and must not park anyone in who can drive out today.
    // That holds for a numbered place as for the open floor.
    const without = (s) => others.filter((o) => o !== s);
    let free = null;
    const exitOK = cx && cx.on ? (c) => {
        if (!canExit(cx, c, others)) return false;
        if (!free) free = others.filter((s) => canExit(cx, s, without(s)));
        return free.every((s) => canExit(cx, s, without(s).concat([c])));
    } : null;
    for (const p of pl.list) {
        if (p.spots.some((s) => s.id !== selfId)) continue;
        const f = fitInZone(p.zone, L, W);
        if (!f.fits) continue;
        const cand = { x: f.x, y: f.y, w: f.w, h: f.h, rot: f.rot };
        if (!checkPlacement(m, cand, selfId, walls).ok) continue;
        if (exitOK && !exitOK(cand)) continue;
        out.push({ ...cand, place: p.name, power: inPower(m, cand) });
    }
    if (out.length < limit && PG) {
        const taken = out.map((f) => quad(f));
        const found = PG.suggestPlacements({ w: L, h: W }, {
            bounds: cx.bounds, step: 0.5,
            valid: (c) => checkPlacement(m, c, selfId, walls).ok && !taken.some((t) => quadsOverlap(t, quad(c))),
            exitOK,
            needsPower, powerZones: m.zones.filter((z) => z.kind === 'power'), gates: cx.targets, urgency, limit: limit - out.length,
        });
        out.push(...found.map((f) => ({ x: f.x, y: f.y, w: f.w, h: f.h, rot: f.rot, place: null, power: inPower(m, f), reasons: f.reasons || [] })));
    } else if (out.length < limit) {
        const b = layoutBounds({ ...m, spots: [] }), step = 0.5, found = [];
        const scan = (w, h, rot) => {
            for (let y = b.y0; y + h <= b.y1 + 1e-6 && found.length < 40; y += step) {
                for (let x = b.x0; x + w <= b.x1 + 1e-6 && found.length < 40; x += step) {
                    const cand = { x: r2(x), y: r2(y), w, h, rot };
                    if (found.some((f) => quadsOverlap(quad(f), quad(cand)))) continue;
                    if (out.some((f) => quadsOverlap(quad(f), quad(cand)))) continue;
                    if (checkPlacement(m, cand, selfId, walls).ok) found.push({ ...cand, place: null, power: inPower(m, cand) });
                }
            }
        };
        scan(L, W, 0);
        if (found.length < 6) scan(L, W, 90);
        // Without places, the ones that touch a wall or a neighbour come first: they waste least.
        out.push(...found);
    }
    if (needsPower) out.sort((p, q) => Number(q.power) - Number(p.power));
    return out.slice(0, limit);
}

// ---------- packing several vehicles ----------
// Finds places for `items` ({ key, w, h, noBuf }) in a hall where only the vehicles of
// `m.spots` stand: free numbered places first, then the packer of geometry.js on the open
// floor. Nobody is put where they cannot drive out, and nobody who can leave is shut in;
// a numbered place is taken under the same rule. Returns the items that found one, as
// { it, g } with g the footprint. `pad`: the distance the packer keeps to everything.
export function packVehicles(PG, m, walls, items, pad) {
    const cx = exitContext(PG, m, walls), sim = { ...m, spots: m.spots.slice() }, plan = [];
    const without = (s) => sim.spots.filter((o) => o !== s);
    const free = cx.on ? sim.spots.filter((s) => canExit(cx, s, without(s))) : [];
    const wayOut = (g) => !cx.on || (canExit(cx, g, sim.spots) && free.every((s) => canExit(cx, s, without(s).concat([g]))));
    const take = (it, g) => { const s = { id: 'new' + it.key, label: it.label || '', ...g, noBuf: !!it.noBuf }; plan.push({ it, g }); sim.spots.push(s); if (cx.on) free.push(s); };
    const ok = (it, g) => checkPlacement(sim, { ...g, noBuf: !!it.noBuf }, null, walls).ok;
    let rest = items.slice();
    for (const p of places(m).list) {
        if (p.spots.length) continue;
        const at = (it) => { const f = fitInZone(p.zone, it.w, it.h); return { fits: f.fits, g: { x: f.x, y: f.y, w: r2(f.w), h: r2(f.h), rot: f.rot } }; };
        const i = rest.findIndex((it) => { const a = at(it); return a.fits && ok(it, a.g) && wayOut(a.g); });
        if (i >= 0) { const it = rest.splice(i, 1)[0]; take(it, at(it).g); }
    }
    if (rest.length) {
        const grown = (s) => ({ x: s.x - pad, y: s.y - pad, w: s.w + 2 * pad, h: s.h + 2 * pad, rot: s.rot || 0 });
        const hard = routeBlocks(m, walls).concat(m.zones.filter((z) => zoneDef(z.kind).blocking && !zoneDef(z.kind).solid).map(footRect), sim.spots.map(grown));
        // A vehicle that cannot leave as it stands (behind a wall, parked in by hand) must not
        // veto every new place: it only stays in the way. The others must keep their way out.
        const stuck = cx.on ? sim.spots.filter((s) => !free.includes(s)) : [];
        const res = PG.packRects(rest.map((it) => ({ id: it.key, w: it.w, h: it.h })), hard, cx.bounds, m.floor,
            { margin: pad, gap: pad, gates: cx.targets, routeObstacles: cx.blocks.concat(stuck.map(footRect)), allowBlocking: !cx.on, driveways: m.zones.filter((z) => z.kind === 'lane').map(footRect), preplaced: (cx.on ? free : sim.spots).map(footRect) });
        const by = new Map(res.placements.map((p) => [p.id, p]));
        for (const it of rest) {
            const p = by.get(it.key);
            if (!p || !p.ok) continue;
            const g = { x: r2(p.x), y: r2(p.y), w: r2(it.w), h: r2(it.h), rot: Math.round(p.rot || 0) };
            if (ok(it, g)) take(it, g);
        }
    }
    return { plan, exits: cx.on, wayOut, ok, take };
}

// A new arrangement of the vehicles already in the hall. What stays where it is: a vehicle
// that stands properly on its numbered place or, needing power, in a power area, one that is away or whose spot a pause holds,
// a spot without a vehicle, and one whose vehicle could not be placed again (closed).
// Returns
//   moved [{ s, g }], removed [s] (no place found), kept (vehicles that stay), exits, undoable:
//   whether the old positions could be put back (not when two of them overlap).
export function rearrange(PG, m, walls) {
    const onPlace = (s) => (placeOf(m, s) || (s.needsPower && inPower(m, s))) && checkPlacement(m, s, s.id, walls).ok;
    const loose = m.spots.filter((s) => s.vehId && !s.held && !s.away && !s.closed && !onPlace(s));
    const base = { ...m, spots: m.spots.filter((s) => !loose.includes(s)) };
    const items = loose.map((s) => ({ key: s.id, w: s.w, h: s.h, noBuf: s.noBuf, label: s.label, s }));
    let best = null;
    // Without a set distance: roomy first, tighter only when that leaves someone out.
    for (const pad of m.settings.buffer ? [m.settings.bufferM] : [0.3, 0.15, 0.05]) {
        const res = packVehicles(PG, base, walls, items, pad);
        // Someone the packer found nothing for stays where they stand, if that still works.
        const got = new Set(res.plan.map((p) => p.it));
        for (const it of items) {
            if (got.has(it)) continue;
            const g = { x: it.s.x, y: it.s.y, w: it.s.w, h: it.s.h, rot: it.s.rot || 0 };
            if (res.ok(it, g) && res.wayOut(g)) { res.take(it, g); got.add(it); }
        }
        if (!best || res.plan.length > best.plan.length) best = res;
        if (best.plan.length === items.length) break;
    }
    const by = new Map(best.plan.map((p) => [p.it.s, p.g])), moved = [], removed = [];
    let kept = m.spots.filter((s) => s.vehId).length - loose.length;
    for (const s of loose) {
        const g = by.get(s);
        if (!g) removed.push(s);
        else if (Math.abs(g.x - s.x) < 0.01 && Math.abs(g.y - s.y) < 0.01 && Math.abs(g.rot - (s.rot || 0)) < 0.5) kept++;
        else moved.push({ s, g });
    }
    const changed = moved.map((x) => x.s).concat(removed);
    const undoable = changed.every((s) => m.spots.every((o) => o === s || !PG.serverOverlap(s, o)));
    return { moved, removed, kept, exits: best.exits, undoable };
}

// The part of a polygon on one side of a line (f >= 0). Its area stays right for a
// bent outline too: pieces that fall apart are joined by a side of no area.
function halfPlane(poly, f, work = null) {
    if (work) work.n += poly.length;
    const out = [];
    for (let j = 0; j < poly.length; j++) {
        const p = poly[j], q = poly[(j + 1) % poly.length], fp = f(p), fq = f(q);
        if (fp >= 0) out.push(p);
        if ((fp > 0 && fq < 0) || (fp < 0 && fq > 0)) { const t = fp / (fp - fq); out.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t]); }
    }
    return out;
}
// Per side of a convex outline with the corners in the order of quad(): >= 0 inside.
const inward = (poly) => poly.map((a, i) => { const b = poly[(i + 1) % poly.length]; return (p) => (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]); });
// The floor area the blocks cover: only what lies on the floor, and an area under two
// blocks once. The server works out the same figure for the dashboard (hallNetArea in
// internal/handlers/hall_area.go); tests/fixtures/hall-area-cases.json holds both to it.
// null past BLOCK_LIMIT blocks or WORK_LIMIT pieces and corners looked at (the server alike): every pair
// is compared, blocks lying on each other fall into many pieces, and each piece is cut out of
// the whole outline. No stored layout may stall the plan; a rougher sum would be a wrong figure.
const BLOCK_LIMIT = 200, WORK_LIMIT = 2000000;
function boxed(q) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of q) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    return { q, x0, y0, x1, y1 };
}
const apart = (a, b) => a.x0 >= b.x1 || a.x1 <= b.x0 || a.y0 >= b.y1 || a.y1 <= b.y0;
export function coveredArea(floor, blocks) {
    if (blocks.length > BLOCK_LIMIT) return null;
    const quads = blocks.map((b) => boxed(quad(b)));
    const work = { n: 0 };
    let sum = 0;
    for (const [i, z] of quads.entries()) {
        let parts = [z];
        for (let n = 0; n < i && parts.length; n++) {
            const o = quads[n];
            if (apart(o, z)) continue;
            const next = [];
            for (const piece of parts) {
                work.n++;
                if (apart(o, piece)) { next.push(piece); continue; }
                let part = piece.q;
                // What lies outside `o`, side by side: past its first side, then past the second of the rest …
                for (const f of inward(o.q)) {
                    const past = halfPlane(part, (p) => -f(p), work);
                    if (past.length >= 3 && polyArea(past) > 1e-9) next.push(boxed(past));
                    part = halfPlane(part, f, work);
                    if (part.length < 3) break;
                }
                if (work.n > WORK_LIMIT) return null;
            }
            parts = next;
        }
        for (const { q: part } of parts) {
            sum += polyArea(inward(part).reduce((f, side) => halfPlane(f, side, work), floor));
            if (work.n > WORK_LIMIT) return null;
        }
    }
    return sum;
}

// Below this a hall counts as one without usable floor, and past this (or below 0) no share is
// given (the server draws the same lines: minParkArea, maxAreaPct).
const MIN_NET = 0.3, MAX_PCT = 1e6;
// Occupied share of the usable floor: the floor without the areas nothing may stand in.
// The dashboard shows the same figure. net and pct are null where no figure can be given.
export function occupancy(m) {
    const floorArea = polyArea(m.floor);
    const blocked = coveredArea(m.floor, m.zones.filter((z) => zoneDef(z.kind).blocking));
    const used = m.spots.reduce((a, s) => a + s.w * s.h, 0), free = Math.max(0, floorArea - blocked);
    const net = blocked === null || !Number.isFinite(free) ? null : free;
    const pct = net >= MIN_NET ? Math.round(used / net * 100) : NaN;
    return { floorArea, net, used, pct: pct >= 0 && pct <= MAX_PCT ? pct : null };
}

// ---------- keyboard focus over a redraw ----------
// Redrawing a box takes away the control that has the focus. Who works with the keyboard gets
// it back: on the control that stands for the old one (the same vehicle, else the same name),
// or, where that one is gone, on the nearest of its kind (data-focus). One that is disabled
// just now gets it when it is drawn enabled again. A control used with the pointer does
// not: there the shortcuts of the page are to work again after a change, as they always did.
// Except a text field nothing was typed into yet: whoever just clicked into it wants to type.
let byPointer = false, viaKeys = false, edited = false, owed = null;
if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', () => { byPointer = true; viaKeys = false; owed = null; }, true);
    document.addEventListener('keydown', () => { byPointer = false; }, true);
    document.addEventListener('focusin', () => { viaKeys = !byPointer; edited = false; }, true);
    document.addEventListener('input', () => { edited = true; }, true);
}
const isText = (n) => n.matches('input[type="number"], input[type="text"]');
const controls = (box) => [...box.querySelectorAll('button, input, select, a[href]')];
const controlKey = (n) => (n.dataset.spot ? 'spot ' + n.dataset.spot : n.dataset.veh ? 'veh ' + n.dataset.veh : n.dataset.key ? 'key ' + n.dataset.key
    : n.type + ' ' + (n.getAttribute('aria-label') || (n.closest('label') || n).textContent));
function focusIn(box) {
    const had = document.activeElement, all = controls(box);
    if (!all.includes(had) || !(viaKeys || (isText(had) && !edited))) return null;
    return { box, key: controlKey(had), kind: had.dataset.focus, nth: all.filter((n) => n.dataset.focus === had.dataset.focus).indexOf(had), tabbed: viaKeys && !edited };
}
// Before the focused control of the box is disabled: the next redraw gives the focus back.
export function lendFocus(box) { owed = focusIn(box) || owed; }
export function keepFocus(box, draw) {
    const idle = !document.activeElement || document.activeElement === document.body;
    const old = focusIn(box) || (idle && owed && owed.box === box ? owed : null);
    draw();
    if (!old || box.contains(document.activeElement)) return;
    const now = controls(box), kin = old.kind ? now.filter((n) => n.dataset.focus === old.kind) : [];
    const next = now.find((n) => controlKey(n) === old.key) || kin[Math.min(old.nth, kin.length - 1)];
    owed = next && next.disabled ? old : null;
    if (!next || next.disabled) return;
    next.focus({ preventScroll: true });
    // A number or name just reached with Tab is selected, as the browser does it.
    if (old.tabbed && isText(next)) next.select();
}

// ---------- camera ----------
export class Camera {
    constructor() { this.k = 30; this.tx = 0; this.ty = 0; this.vw = 800; this.vh = 600; this.minK = 2; this.maxK = 240; this.listeners = new Set(); }
    onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    emit() { this.listeners.forEach((fn) => fn(this)); }
    setViewport(w, h) { this.vw = Math.max(1, w); this.vh = Math.max(1, h); }
    toWorld(sx, sy) { return { x: (sx - this.tx) / this.k, y: (sy - this.ty) / this.k }; }
    toScreen(x, y) { return { x: x * this.k + this.tx, y: y * this.k + this.ty }; }
    // Show a world box with a margin (px); pad may be {t,r,b,l} for covered edges (sheet, bars).
    // The scale at which a world box fills the viewport; remembered as 100 %.
    fitScale(b, pad = 24) {
        const p = typeof pad === 'number' ? { t: pad, r: pad, b: pad, l: pad } : pad;
        const aw = Math.max(40, this.vw - p.l - p.r), ah = Math.max(40, this.vh - p.t - p.b);
        this.fitK = Math.max(this.minK, Math.min(this.maxK, Math.min(aw / Math.max(b.w, 0.5), ah / Math.max(b.h, 0.5))));
        return this.fitK;
    }
    fit(b, pad = 24) {
        const p = typeof pad === 'number' ? { t: pad, r: pad, b: pad, l: pad } : pad;
        const aw = Math.max(40, this.vw - p.l - p.r), ah = Math.max(40, this.vh - p.t - p.b);
        const k = this.fitScale(b, pad);
        this.k = k;
        this.tx = p.l + (aw - b.w * k) / 2 - b.x0 * k; this.ty = p.t + (ah - b.h * k) / 2 - b.y0 * k;
        this.emit();
    }
    zoomAt(sx, sy, factor) {
        const k = Math.max(this.minK, Math.min(this.maxK, this.k * factor));
        if (k === this.k) return;
        const w = this.toWorld(sx, sy);
        this.k = k; this.tx = sx - w.x * k; this.ty = sy - w.y * k; this.emit();
    }
    panBy(dx, dy) { this.tx += dx; this.ty += dy; this.emit(); }
    // Bring a world box into view without changing the zoom more than needed.
    reveal(b, pad = 40) {
        const p = typeof pad === 'number' ? { t: pad, r: pad, b: pad, l: pad } : pad;
        const aw = this.vw - p.l - p.r, ah = this.vh - p.t - p.b;
        if (b.w * this.k > aw || b.h * this.k > ah) { this.fit(b, pad); return; }
        const a = this.toScreen(b.x0, b.y0), c = this.toScreen(b.x1, b.y1);
        let dx = 0, dy = 0;
        if (a.x < p.l) dx = p.l - a.x; else if (c.x > this.vw - p.r) dx = this.vw - p.r - c.x;
        if (a.y < p.t) dy = p.t - a.y; else if (c.y > this.vh - p.b) dy = this.vh - p.b - c.y;
        if (dx || dy) this.panBy(dx, dy);
    }
    get percent() { return Math.round(this.k / (this.fitK || this.k) * 100); }
}

// Pointer handling for a plan surface. One finger or the mouse on free floor
// pans; two fingers pinch and pan; the wheel zooms at the cursor. `hooks`:
//   tap(ev, world, on)        a press that did not move; on: the element pressed (aim)
//   dragStart(ev, world, on)  return { move(ev, world), end(ev, world), cancel() } to take the drag,
//                             or nothing to pan the view
//   hover(ev, world)          pointer move without a button (mouse only)
export function bindPointer(svg, cam, hooks = {}) {
    const pts = new Map();
    let drag = null, pinch = null, start = null, moved = false, panning = false;
    const local = (e) => { const r = svg.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
    const world = (e) => { const p = local(e); return cam.toWorld(p.x, p.y); };
    // What was pressed, as it is drawn now. The plan may have been drawn anew since: a field that
    // loses the focus by this press reports its change then, or the plan was loaded again. It is
    // the one with the same names (data-…), wherever it is by now: what lies at the point of the
    // press may be something else. What had no name, or is gone, is the plan itself.
    const named = (n) => JSON.stringify({ ...n.dataset });
    const aim = (e) => {
        let n = e.target;
        if (svg.contains(n)) return n;
        while (n && !Object.keys(n.dataset || {}).length) n = n.parentNode;
        return (n && [...svg.querySelectorAll(n.tagName)].find((o) => named(o) === named(n))) || svg;
    };
    const pinchNow = () => { const [a, b] = [...pts.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; };
    const down = (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 1) return;
        const p = local(e);
        pts.set(e.pointerId, p);
        try { svg.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        if (pts.size === 2) {
            if (drag && drag.cancel) drag.cancel();
            drag = null; panning = false; moved = true; pinch = pinchNow();
            return;
        }
        if (pts.size > 2) return;
        start = { x: p.x, y: p.y, e, w: world(e), t: Date.now() }; moved = false; panning = false; drag = null;
        if (e.pointerType === 'mouse' && e.button === 1) { panning = true; moved = true; e.preventDefault(); }
    };
    const move = (e) => {
        if (!pts.has(e.pointerId)) { if (hooks.hover && e.pointerType === 'mouse') hooks.hover(e, world(e)); return; }
        const p = local(e), prev = pts.get(e.pointerId);
        pts.set(e.pointerId, p);
        if (pinch && pts.size >= 2) {
            const n = pinchNow();
            cam.panBy(n.x - pinch.x, n.y - pinch.y);
            cam.zoomAt(n.x, n.y, n.d / pinch.d);
            pinch = n; return;
        }
        if (!start) return;
        if (!moved) {
            if (Math.hypot(p.x - start.x, p.y - start.y) < (e.pointerType === 'mouse' ? 4 : 8)) return;
            moved = true;
            drag = hooks.dragStart ? hooks.dragStart(start.e, start.w, aim(start.e)) || null : null;
            if (!drag) { panning = true; svg.classList.add('is-panning'); }
        }
        if (drag) drag.move(e, world(e));
        else if (panning) cam.panBy(p.x - prev.x, p.y - prev.y);
    };
    const up = (e) => {
        if (!pts.has(e.pointerId)) return;
        pts.delete(e.pointerId);
        try { svg.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        if (pinch) {
            if (pts.size < 2) {
                pinch = null;
                // The finger that stays goes on moving the view. `moved` stays set, so it
                // can neither tap nor pick up an object.
                if (pts.size === 1 && start) { panning = true; svg.classList.add('is-panning'); }
            }
            if (!pts.size) start = null;
            return;
        }
        if (!start) return;
        const cancelled = e.type === 'pointercancel';
        if (drag) { if (cancelled && drag.cancel) drag.cancel(); else drag.end(e, world(e)); }
        // The press, not the release: with the pointer captured the release always
        // targets the <svg>, and the press is what the user aimed at.
        else if (!moved && !cancelled && hooks.tap) hooks.tap(start.e, start.w, aim(start.e));
        svg.classList.remove('is-panning');
        drag = null; start = null; panning = false;
    };
    const wheel = (e) => {
        e.preventDefault();
        const p = local(e);
        // A mouse wheel and a trackpad pinch (ctrlKey) zoom; a two-finger trackpad scroll pans.
        if (e.ctrlKey || e.metaKey || (e.deltaMode !== 0) || (Math.abs(e.deltaX) < 0.5 && Math.abs(e.deltaY) >= 40)) cam.zoomAt(p.x, p.y, Math.exp(-e.deltaY * (e.ctrlKey ? 0.012 : 0.0016)));
        else cam.panBy(-e.deltaX, -e.deltaY);
    };
    svg.addEventListener('pointerdown', down);
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerup', up);
    svg.addEventListener('pointercancel', up);
    svg.addEventListener('wheel', wheel, { passive: false });
    svg.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    return {
        // Ends whatever a press has begun; the pointer does nothing more until the next one.
        // Whether that was a drag.
        cancelDrag() {
            const held = !!drag;
            if (drag && drag.cancel) drag.cancel();
            drag = null; start = null; panning = false; svg.classList.remove('is-panning');
            return held;
        },
    };
}

// ---------- renderer ----------
export const svgEl = (tag, attrs = {}, ...kids) => {
    const n = document.createElementNS(SVGNS, tag);
    for (const k in attrs) { const v = attrs[k]; if (v == null || v === false) continue; n.setAttribute(k, v); }
    kids.forEach((c) => { if (c != null) n.append(c); });
    return n;
};
const ptsAttr = (q) => q.map(([x, y]) => r2(x) + ',' + r2(y)).join(' ');

// What a stretch of wall (wallBodies) looks like, for the plan on screen and for the
// export: the pieces of wall between its openings, and its joints.
export function wallPieces(w) {
    const P = (u, s) => [w.ax + (w.bx - w.ax) * u + w.nx * w.h * s, w.ay + (w.by - w.ay) * u + w.ny * w.h * s];
    const out = [], clamp = (u) => Math.max(0, Math.min(1, u));
    const piece = (u0, u1) => { if (u1 - u0 >= 1e-4) out.push([P(u0, 1), P(u1, 1), P(u1, -1), P(u0, -1)]); };
    let t = 0;
    for (const sp of w.spans) { piece(t, clamp(sp.lo)); t = Math.max(t, clamp(sp.hi)); }
    piece(t, 1);
    return out.concat(w.caps);
}
// An opening as lines [p, q, role] (role: jamb, leaf, slat or none), the way a door
// swings, and its axis. An opening across a split point is drawn on the stretch each of
// its points lies on: `same` are the stretches of its wall.
export function openingShape(w, sp, same) {
    const P = (u, s) => {
        const t = w.t0 + u * (w.t1 - w.t0), o = same.find((b) => t >= b.t0 - 1e-9 && t <= b.t1 + 1e-9) || w, v = (t - o.t0) / ((o.t1 - o.t0) || 1);
        return [o.ax + (o.bx - o.ax) * v + o.nx * o.h * s, o.ay + (o.by - o.ay) * v + o.ny * o.h * s];
    };
    const o = sp.op, A = P(sp.lo, 0), B = P(sp.hi, 0), wd = Math.hypot(B[0] - A[0], B[1] - A[1]);
    const lines = [[P(sp.lo, 1), P(sp.lo, -1), 'jamb'], [P(sp.hi, 1), P(sp.hi, -1), 'jamb']];
    let swing = null;
    if (o.kind === 'window') lines.push([P(sp.lo, 0.4), P(sp.hi, 0.4), ''], [P(sp.lo, -0.4), P(sp.hi, -0.4), '']);
    else if (o.kind === 'door') {
        const side = o.side || 1, hinge = o.hinge ? B : A, jamb = o.hinge ? A : B;
        const leaf = [hinge[0] + w.nx * side * wd, hinge[1] + w.ny * side * wd];
        lines.push([hinge, leaf, 'leaf']);
        const a0 = Math.atan2(leaf[1] - hinge[1], leaf[0] - hinge[0]); let da = Math.atan2(jamb[1] - hinge[1], jamb[0] - hinge[0]) - a0;
        while (da > Math.PI) da -= 2 * Math.PI; while (da < -Math.PI) da += 2 * Math.PI;
        swing = [leaf];
        for (let s = 1; s <= 10; s++) { const a = a0 + da * s / 10; swing.push([hinge[0] + Math.cos(a) * wd, hinge[1] + Math.sin(a) * wd]); }
    } else {
        lines.push([P(sp.lo, 1), P(sp.hi, 1), ''], [P(sp.lo, -1), P(sp.hi, -1), '']);
        const n = Math.max(2, Math.round(wd / 0.35));
        for (let s = 1; s < n; s++) { const u = sp.lo + (sp.hi - sp.lo) * s / n; lines.push([P(u, 1), P(u, -1), 'slat']); }
    }
    return { axis: [A, B], lines, swing };
}

// A drawing kept as an underlay: { pl: [[[x, y], …], …], minX, minY, dw, dh } in its own
// units, y upwards. Worked out once per drawing; moving or scaling it does not touch it.
const dxfPaths = new WeakMap();
function underlayPath(dxf) {
    let d = dxfPaths.get(dxf);
    if (d == null) {
        const mx = num(dxf.minX, 0), my = num(dxf.minY, 0);
        d = (Array.isArray(dxf.pl) ? dxf.pl : []).filter((l) => Array.isArray(l) && l.length > 1)
            .map((l) => 'M' + l.map((p) => r2(num(p && p[0], 0) - mx) + ' ' + r2(num(p && p[1], 0) - my)).join('L')).join('');
        dxfPaths.set(dxf, d);
    }
    return d;
}
// The hall's building plan, where there is one to show.
export const hasUnderlay = (m) => !!(m.underlay && (m.underlay.href || (m.underlay.dxf && Array.isArray(m.underlay.dxf.pl) && m.underlay.dxf.pl.length)));

// Draws a model into an <svg>. The world group is scaled by the camera; labels sit
// in an unscaled group and keep a constant size. opts:
//   vehIcon(spot) -> image URL or null      vehPhoto(spot) -> photo URL or null, shown instead
//   labelMode() -> 'name' | 'place' | 'none'
//   editor: true  draws wall nodes and dimension labels
let rendererSeq = 0;
export function createRenderer(svg, cam, opts = {}) {
    // Prefix of the pattern ids: unique per page is all they need, so a counter does it.
    const uid = 'pl' + (++rendererSeq) + '-';
    svg.classList.add('pl-svg');
    const defs = svgEl('defs', {},
        svgEl('pattern', { id: uid + 'g', width: 1, height: 1, patternUnits: 'userSpaceOnUse' }, svgEl('path', { d: 'M1 0H0V1', class: 'pl-gridline' })),
        svgEl('pattern', { id: uid + 'h', width: 0.6, height: 0.6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' }, svgEl('rect', { width: 0.3, height: 0.6, class: 'pl-hatch' })));
    const world = svgEl('g', { class: 'pl-world' });
    const gUnder = svgEl('g', { class: 'pl-under' }), gFloor = svgEl('g'), gZones = svgEl('g'), gWalls = svgEl('g'), gVeh = svgEl('g'), gOver = svgEl('g', { class: 'pl-over' });
    world.append(gUnder, gFloor, gZones, gWalls, gVeh, gOver);
    const labels = svgEl('g', { class: 'pl-labels' });
    svg.replaceChildren(defs, world, labels);
    let model = null, labelItems = [], state = { sel: null, group: null, hi: null, dim: null, overlay: 'belegung', dueIds: null };
    const sync = () => {
        world.setAttribute('transform', 'matrix(' + cam.k + ' 0 0 ' + cam.k + ' ' + cam.tx + ' ' + cam.ty + ')');
        svg.style.setProperty('--pl-k', cam.k);
        placeLabels();
    };
    const off = cam.onChange(sync);

    function drawFloor() {
        gFloor.replaceChildren();
        const b = layoutBounds({ ...model, spots: [] }), mg = 60;
        gFloor.append(svgEl('rect', { x: Math.floor(b.x0 - mg), y: Math.floor(b.y0 - mg), width: Math.ceil(b.w + 2 * mg), height: Math.ceil(b.h + 2 * mg), fill: 'url(#' + uid + 'g)', class: 'pl-grid' }));
        gFloor.append(svgEl('polygon', { points: ptsAttr(model.floor), class: 'pl-floor' + (gUnder.firstChild ? ' is-clear' : '') }));
    }
    // The picture or drawing itself is built once and then only placed: it can be some
    // 200 KB, and it is placed again with every step of a drag.
    let underNode = null, underSrc = null;
    function drawUnderlay() {
        const u = model.underlay, src = u && !u.hidden && opts.editor && hasUnderlay(model) ? u.href || u.dxf : null;
        if (!src) { gUnder.replaceChildren(); underNode = underSrc = null; return; }
        if (src !== underSrc) {
            underNode = u.href ? svgEl('image', { href: u.href, preserveAspectRatio: 'none' }) : svgEl('path', { d: underlayPath(u.dxf), class: 'pl-dxf' });
            underSrc = src;
            gUnder.replaceChildren(underNode);
        }
        const { x, y, w, h } = u;
        const at = u.href ? { x, y, width: w, height: h } : { transform: 'translate(' + x + ' ' + (y + h) + ') scale(' + w / (num(u.dxf.dw, 1) || 1) + ' ' + -h / (num(u.dxf.dh, 1) || 1) + ')' };
        Object.entries({ ...at, opacity: u.opacity }).forEach(([k, v]) => underNode.setAttribute(k, v));
    }
    function zoneNode(z) {
        const c = centre(z), def = zoneDef(z.kind);
        const g = svgEl('g', { class: 'pl-zone pl-z-' + z.kind + (isPlace(z) ? ' is-place' : ''), 'data-zone': z.id, transform: 'translate(' + c.x + ' ' + c.y + ') rotate(' + (z.rot || 0) + ')' });
        g.append(svgEl('rect', { x: -z.w / 2, y: -z.h / 2, width: z.w, height: z.h, rx: def.solid ? 0 : 0.08, class: 'pl-zone-body' }));
        if (z.kind === 'lane' || z.kind === 'maint' || z.kind === 'exit') g.append(svgEl('rect', { x: -z.w / 2, y: -z.h / 2, width: z.w, height: z.h, fill: 'url(#' + uid + 'h)', class: 'pl-zone-hatch' }));
        return g;
    }
    function drawZones() { gZones.replaceChildren(...model.zones.map(zoneNode)); }
    function drawWalls() {
        gWalls.replaceChildren();
        const bodies = wallBodies(model), byEdge = new Map();
        for (const b of bodies) { if (!byEdge.has(b.i)) byEdge.set(b.i, []); byEdge.get(b.i).push(b); }
        for (const w of bodies) {
            wallPieces(w).forEach((pts) => gWalls.append(svgEl('polygon', { points: ptsAttr(pts), class: 'pl-wall pl-w-' + w.edge.kind, 'data-edge': w.i })));
            w.spans.forEach((sp) => { if (sp.own) gWalls.append(openingNode(w, sp, openingShape(w, sp, byEdge.get(w.i)))); });
        }
        if (opts.editor) model.walls.nodes.forEach((n, i) => gWalls.append(svgEl('circle', { cx: n.x, cy: n.y, r: 0.14, class: 'pl-node', 'data-node': i })));
    }
    function openingNode(w, sp, shape) {
        const g = svgEl('g', { class: 'pl-open pl-o-' + sp.op.kind, 'data-edge': w.i, 'data-op': sp.oi }), [A, B] = shape.axis;
        // invisible wide line so a thin opening is easy to hit
        g.append(svgEl('line', { x1: A[0], y1: A[1], x2: B[0], y2: B[1], class: 'pl-open-hit', 'stroke-width': Math.max(w.h * 2, 0.5) }));
        shape.lines.forEach(([p, q, role]) => g.append(svgEl('line', { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: role ? 'pl-open-' + role : '' })));
        if (shape.swing) g.append(svgEl('path', { d: 'M' + shape.swing.map((p) => p[0] + ' ' + p[1]).join('L'), class: 'pl-open-swing' }));
        return g;
    }
    const isSel = (s) => s.id === state.sel || !!(state.group && state.group.has(s.id));
    // Photos are not cached by the browser (no-store), and vehicles are drawn anew with every
    // selection: each photo keeps its one element.
    const photos = new Map();
    function photoNode(s, src, failed) {
        let img = photos.get(src);
        if (!img) {
            img = svgEl('image', { href: src, preserveAspectRatio: 'xMidYMid slice', class: 'pl-veh-photo' });
            photos.set(src, img);
            img.addEventListener('error', () => { img.dataset.failed = '1'; if (model) drawVehicles(); });
        }
        if (img.dataset.failed) return failed();
        // Never upside down, whichever way the vehicle faces.
        const turn = (((s.rot || 0) % 360) + 360) % 360, e = 0.07;
        Object.entries({ x: -s.w / 2 + e, y: -s.h / 2 + e, width: Math.max(0.1, s.w - 2 * e), height: Math.max(0.1, s.h - 2 * e), transform: turn > 90 && turn <= 270 ? 'rotate(180)' : '' }).forEach(([k, v]) => img.setAttribute(k, v));
        return img;
    }
    function vehNode(s) {
        const c = centre(s);
        const cls = ['pl-veh', 'st-' + s.status];
        if (s.away) cls.push('is-away');
        if (isSel(s)) cls.push('is-sel');
        if (state.hi && state.hi.has(s.id)) cls.push('is-hit');
        if (state.hi && !state.hi.has(s.id)) cls.push('is-dim');
        if (!heightOK(model, s) || !weightOK(model, s) || (opts.warn && opts.warn(s))) cls.push('is-warn');
        if (state.overlay === 'strom') cls.push(s.needsPower ? (inPower(model, s) || !hasPowerZones(model) ? 'ov-ok' : 'ov-miss') : 'ov-off');
        if (state.overlay === 'abholung') cls.push(state.dueIds && state.dueIds.has(s.vehId) ? 'ov-due' : 'ov-off');
        const g = svgEl('g', { class: cls.join(' '), 'data-spot': s.id, transform: 'translate(' + c.x + ' ' + c.y + ') rotate(' + (s.rot || 0) + ')' });
        g.append(svgEl('rect', { x: -s.w / 2, y: -s.h / 2, width: s.w, height: s.h, rx: Math.min(0.25, s.h / 4), class: 'pl-veh-body' }));
        const symbol = () => {
            const icon = opts.vehIcon ? opts.vehIcon(s) : null;
            if (!icon) return null;
            // The symbols are drawn upright (front at the top); a footprint lies along x.
            const img = svgEl('image', { href: icon, x: -s.h / 2 + 0.06, y: -s.w / 2 + 0.06, width: Math.max(0.1, s.h - 0.12), height: Math.max(0.1, s.w - 0.12), transform: 'rotate(-90)', preserveAspectRatio: 'xMidYMid meet', class: 'pl-veh-icon' });
            img.addEventListener('error', () => img.remove());
            return img;
        };
        const photo = opts.vehPhoto ? opts.vehPhoto(s) : null, picture = photo ? photoNode(s, photo, symbol) : symbol();
        if (picture) g.append(picture);
        if (s.needsPower) g.append(svgEl('circle', { cx: s.w / 2 - 0.3, cy: -s.h / 2 + 0.3, r: 0.17, class: 'pl-veh-power' }));
        return g;
    }
    function drawVehicles() { gVeh.replaceChildren(...model.spots.map(vehNode)); }

    function buildLabels() {
        labels.replaceChildren(); labelItems = [];
        const add = (x, y, text, cls, box) => { const t = svgEl('text', { class: 'pl-lab ' + cls, 'text-anchor': 'middle' }); t.textContent = text; labels.append(t); labelItems.push({ t, x, y, box, text }); return t; };
        for (const z of model.zones) {
            const c = centre(z);
            if (isPlace(z)) {
                // The place name sits in the corner nearest the top left, so a vehicle label has the middle.
                const q = quad(z), tl = q.reduce((a, p) => (p[0] + p[1] < a[0] + a[1] ? p : a));
                const t = add(tl[0] + (c.x - tl[0]) * 0.22, tl[1] + (c.y - tl[1]) * 0.3, z.name, 'pl-lab-place', { w: Math.min(z.w, z.h), min: 16 });
                t.dataset.zone = z.id;
            } else if (z.kind === 'power') {
                // Strom is an area vehicles stand in: its name goes to the top edge, out of their way.
                const q = quad(z), top = q.reduce((a, p) => (p[1] < a[1] ? p : a));
                add(c.x, top[1], (z.name || 'Strom').toUpperCase(), 'pl-lab-zone pl-lz-power', { w: Math.max(z.w, z.h), min: 70, off: { x: 0, y: 10 } });
            } else if (z.kind !== 'column' && z.kind !== 'wall' && z.kind !== 'stell') add(c.x, c.y, (z.name || zoneDef(z.kind).label).toUpperCase(), 'pl-lab-zone pl-lz-' + z.kind, { w: Math.max(z.w, z.h), min: 70 });
        }
        const mode = opts.labelMode ? opts.labelMode() : 'name';
        if (mode !== 'none') for (const s of model.spots) {
            const c = centre(s);
            add(c.x, c.y, s.label, 'pl-lab-veh' + (isSel(s) ? ' is-sel' : '') + (state.hi && !state.hi.has(s.id) ? ' is-dim' : ''), { w: Math.max(s.w, s.h) * (Math.abs(((s.rot || 0) % 180) - 90) < 45 ? s.h / Math.max(s.w, s.h) : s.w / Math.max(s.w, s.h)), min: 46, veh: true }).dataset.spot = s.id;
        }
        // One length per drawn wall, at its middle, on the stretch that holds it.
        if (opts.editor) for (const w of wallBodies(model)) {
            if (w.elen < 0.6 || !(w.t0 <= 0.5 && (0.5 < w.t1 || w.t1 >= 1))) continue;
            const along = (0.5 - w.t0) * w.elen, mx = w.ax + w.ux * along + w.nx * (w.h + 0.001), my = w.ay + w.uy * along + w.ny * (w.h + 0.001);
            const t = add(mx, my, fmtM(w.elen, 2) + ' m', 'pl-lab-dim', { w: w.elen, min: 44, off: { x: w.nx * 12, y: w.ny * 12 } });
            t.dataset.edge = w.i;
        }
        placeLabels();
    }
    function placeLabels() {
        for (const it of labelItems) {
            const p = cam.toScreen(it.x, it.y), px = it.box ? it.box.w * cam.k : 999;
            const show = !it.box || px >= it.box.min;
            it.t.style.display = show ? '' : 'none';
            if (!show) continue;
            it.t.setAttribute('x', r2(p.x + (it.box && it.box.off ? it.box.off.x : 0)));
            it.t.setAttribute('y', r2(p.y + (it.box && it.box.off ? it.box.off.y : 0) + 4));
            if (it.box && it.box.veh) {
                // Shorten the name to what fits the vehicle on screen (about 6.2 px per letter).
                const max = Math.max(3, Math.floor(px / 6.2));
                it.t.textContent = it.text.length > max ? it.text.slice(0, max - 1) + '…' : it.text;
            }
        }
    }
    function draw(m) {
        if (m) model = m;
        if (!model) return;
        drawUnderlay(); drawFloor(); drawZones(); drawWalls(); drawVehicles(); gOver.replaceChildren(); buildLabels(); sync();
    }
    return {
        draw, sync, overlay: gOver, labels, world, defsId: uid,
        setState(patch) { Object.assign(state, patch); if (model) { drawVehicles(); buildLabels(); } },
        get state() { return state; },
        redrawVehicles() { drawVehicles(); buildLabels(); },
        // What lies under a pointer event: { spot } | { zone } | { edge, op } | { node } | {}
        hit(target) {
            const n = target && target.closest ? target.closest('[data-spot],[data-zone],[data-node],[data-edge]') : null;
            if (!n || !svg.contains(n)) return {};
            if (n.dataset.spot) return { spot: model.spots.find((s) => String(s.id) === n.dataset.spot) };
            if (n.dataset.zone) return { zone: model.zones.find((z) => z.id === n.dataset.zone) };
            if (n.dataset.node) return { node: Number(n.dataset.node) };
            if (n.dataset.op != null) return { edge: Number(n.dataset.edge), op: Number(n.dataset.op) };
            return { edge: Number(n.dataset.edge) };
        },
        destroy() { off(); svg.replaceChildren(); },
    };
}

/* Parkrr planner geometry — pure, dependency-free functions shared by the SPA
   (window.PG) and the node test suite (module.exports). Keeping the maths here
   means it is unit-tested directly instead of buried in the app
   closure. No DOM, no app state: everything is passed in. */
(function (root) {
    'use strict';

    // Sample an arc/circle (degrees, CCW, DXF y-up convention) into a polyline of ~6° steps.
    function arcPts(cx, cy, r, a0, a1) {
        // Within one turn: a stored angle may be any number, and past 2^53 adding 6 to it
        // changes nothing, so the loop would never end.
        let s = a0 % 360, e = a1 % 360; if (e <= s) e += 360; const pts = [];
        for (let a = s; a < e - 1e-6; a += 6) { const t = a * Math.PI / 180; pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]); }
        const te = e * Math.PI / 180; pts.push([cx + r * Math.cos(te), cy + r * Math.sin(te)]);
        return pts;
    }

    // Minimal ASCII-DXF reader (FE3): extract LINE, LWPOLYLINE, legacy POLYLINE/VERTEX,
    // CIRCLE and ARC entities as polylines ([[x,y],…]). Returns { polylines, bbox } in the
    // DXF's own units and y-up orientation; the caller rasterises + calibrates it as a
    // Bauplan underlay. Other entity types (TEXT, INSERT, HATCH, splines…) are ignored.
    function parseDXF(text) {
        const L = String(text).replace(/^﻿/, '').split(/\r\n|\r|\n/);
        const polys = [];
        let type = null, sx = null, sy = null, ex = null, ey = null, cx = null, cy = null, r = null, a0 = null, a1 = null;
        let verts = [], pendX = null, closed = false, vx = null, vy = null;
        let poly = null, polyClosed = false; // legacy POLYLINE/VERTEX accumulator
        const flush = () => {
            if (type === 'LINE') { if (sx != null && sy != null && ex != null && ey != null) polys.push([[sx, sy], [ex, ey]]); }
            else if (type === 'LWPOLYLINE') { if (verts.length > 1) { const p = verts.slice(); if (closed) p.push(p[0].slice()); polys.push(p); } }
            else if (type === 'CIRCLE') { if (cx != null && cy != null && r > 0) polys.push(arcPts(cx, cy, r, 0, 360)); }
            else if (type === 'ARC') { if (cx != null && cy != null && r > 0) polys.push(arcPts(cx, cy, r, a0 == null ? 0 : a0, a1 == null ? 360 : a1)); }
            else if (type === 'VERTEX') { if (poly && vx != null && vy != null) poly.push([vx, vy]); }
            type = null; sx = sy = ex = ey = cx = cy = r = a0 = a1 = vx = vy = null; verts = []; pendX = null; closed = false;
        };
        for (let i = 0; i + 1 < L.length; i += 2) {
            const code = parseInt(L[i].trim(), 10); if (Number.isNaN(code)) continue;
            const val = (L[i + 1] == null ? '' : L[i + 1].trim());
            if (code === 0) {
                flush();
                if (val === 'POLYLINE') { poly = []; polyClosed = false; type = 'POLYLINE'; }
                else if (val === 'SEQEND') { if (poly && poly.length > 1) { const p = poly.slice(); if (polyClosed) p.push(p[0].slice()); polys.push(p); } poly = null; type = null; }
                else if (val === 'VERTEX') { type = 'VERTEX'; }
                else if (val === 'LINE' || val === 'LWPOLYLINE' || val === 'CIRCLE' || val === 'ARC') { type = val; }
                else { type = null; }
                continue;
            }
            const n = parseFloat(val);
            if (!Number.isFinite(n)) continue; // skip a malformed group value → never emit NaN/Infinity coords
            switch (code) {
                case 10: if (type === 'LINE') sx = n; else if (type === 'LWPOLYLINE') pendX = n; else if (type === 'VERTEX') vx = n; else if (type === 'CIRCLE' || type === 'ARC') cx = n; break;
                case 20: if (type === 'LINE') sy = n; else if (type === 'LWPOLYLINE') { if (pendX != null) { verts.push([pendX, n]); pendX = null; } } else if (type === 'VERTEX') vy = n; else if (type === 'CIRCLE' || type === 'ARC') cy = n; break;
                case 11: if (type === 'LINE') ex = n; break;
                case 21: if (type === 'LINE') ey = n; break;
                case 40: if (type === 'CIRCLE' || type === 'ARC') r = n; break;
                case 50: if (type === 'ARC') a0 = n; break;
                case 51: if (type === 'ARC') a1 = n; break;
                case 70: if (type === 'LWPOLYLINE') closed = (n & 1) === 1; else if (type === 'POLYLINE') polyClosed = (n & 1) === 1; break;
            }
        }
        flush();
        let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity;
        for (const pl of polys) for (const p of pl) { if (p[0] < mnx) mnx = p[0]; if (p[0] > mxx) mxx = p[0]; if (p[1] < mny) mny = p[1]; if (p[1] > mxy) mxy = p[1]; }
        return { polylines: polys, bbox: polys.length ? { minX: mnx, minY: mny, maxX: mxx, maxY: mxy } : { minX: 0, minY: 0, maxX: 0, maxY: 0 } };
    }

    // ---- 2D bin-packing for Auto-Arrange (FE1) ----
    // Pure best-fit-decreasing rectangle packer with 90° rotation and SAT collision. All
    // rectangles use the SAME convention/epsilons as the SPA renderer ({x,y}=top-left, w×h,
    // rot° about the centre; SAT treats a ≤2 cm touch as separated; inside = 4 corners in the
    // floor polygon AND no edge crossing) so a packed placement is valid exactly like a drag.
    const _quad = (b) => { const cx = b.x + b.w / 2, cy = b.y + b.h / 2, r = (b.rot || 0) * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
        return [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]].map(([px, py]) => { const dx = px - cx, dy = py - cy; return [cx + dx * c - dy * s, cy + dx * s + dy * c]; }); };
    const _sat = (A, B) => { const EPS = 0.02; for (const poly of [A, B]) { for (let i = 0; i < poly.length; i++) { const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length];
        let ax = -(y2 - y1), ay = x2 - x1; const L = Math.hypot(ax, ay) || 1; ax /= L; ay /= L; let mnA = Infinity, mxA = -Infinity, mnB = Infinity, mxB = -Infinity;
        for (const [px, py] of A) { const d = px * ax + py * ay; if (d < mnA) mnA = d; if (d > mxA) mxA = d; }
        for (const [px, py] of B) { const d = px * ax + py * ay; if (d < mnB) mnB = d; if (d > mxB) mxB = d; }
        if (Math.min(mxA, mxB) - Math.max(mnA, mnB) < EPS) return false; } } return true; };
    const _pip = (x, y, pts) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1]; if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) c = !c; } return c; };
    const _segX = (p1, p2, p3, p4) => { const d = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]); const d1 = d(p3, p4, p1), d2 = d(p3, p4, p2), d3 = d(p1, p2, p3), d4 = d(p1, p2, p4); return ((d1 > 0) !== (d2 > 0)) && ((d3 > 0) !== (d4 > 0)); };
    const _quadInPoly = (q, floor) => { const cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4, e = 0.02;
        const qs = q.map(([x, y]) => [x + (cx > x ? e : -e), y + (cy > y ? e : -e)]);
        for (const [x, y] of qs) if (!_pip(x, y, floor)) return false;
        for (let i = 0; i < floor.length; i++) { const p1 = floor[i], p2 = floor[(i + 1) % floor.length]; for (let c = 0; c < 4; c++) if (_segX(p1, p2, qs[c], qs[(c + 1) % 4])) return false; }
        return true; };

    // True if two blocks {x,y,w,h,rot} overlap (SAT, ≤2 cm touch = separate). Public for tests/reuse.
    const rectsCollide = (a, b) => _sat(_quad(a), _quad(b));

    // The server's overlap rule for a spot write (footprintsOverlap in
    // internal/handlers/hall_overlap.go): two footprints overlap only when they reach
    // more than 1 cm into each other. A placement the planner sends must pass it, or the
    // server refuses it (409 occupied). Ported operation for operation, unnormalized axes
    // included: a pair exactly 1 cm deep sits on the boundary, and other float steps
    // would decide it differently (tests/fixtures/overlap-cases.json, shared with Go).
    const SERVER_OVERLAP_TOL = 0.01;
    const _srvProject = (q, nx, ny) => { let lo = Infinity, hi = -Infinity; for (const p of q) { const d = p[0] * nx + p[1] * ny; lo = Math.min(lo, d); hi = Math.max(hi, d); } return [lo, hi]; };
    const serverOverlap = (a, b) => {
        const qa = _quad(a), qb = _quad(b);
        for (const q of [qa, qb]) {
            for (let i = 0; i < q.length; i++) {
                const p = q[i], n = q[(i + 1) % 4];
                const nx = -(n[1] - p[1]), ny = n[0] - p[0];
                const [minA, maxA] = _srvProject(qa, nx, ny), [minB, maxB] = _srvProject(qb, nx, ny);
                let l = Math.hypot(nx, ny); if (l === 0) l = 1;
                if (maxA - minB <= SERVER_OVERLAP_TOL * l || maxB - minA <= SERVER_OVERLAP_TOL * l) return false;
            }
        }
        return true;
    };

    // ---- MaxRects free-rectangle helpers (Jylänki 2010) ----
    const _EPS = 1e-4;
    // AABB of a (possibly rotated) block → {x,y,w,h}.
    function _aabb(b) { const q = _quad(b); let mnx = Infinity, mny = Infinity, mxx = -Infinity, mxy = -Infinity; for (const [x, y] of q) { if (x < mnx) mnx = x; if (x > mxx) mxx = x; if (y < mny) mny = y; if (y > mxy) mxy = y; } return { x: mnx, y: mny, w: mxx - mnx, h: mxy - mny }; }
    const _rIntersect = (a, b) => a.x < b.x + b.w - _EPS && a.x + a.w > b.x + _EPS && a.y < b.y + b.h - _EPS && a.y + a.h > b.y + _EPS;
    const _rContains = (a, b) => a.x <= b.x + _EPS && a.y <= b.y + _EPS && a.x + a.w >= b.x + b.w - _EPS && a.y + a.h >= b.y + b.h - _EPS; // a ⊇ b
    // Drop free rects that are degenerate or fully contained in another (non-maximal).
    function _prune(list) {
        const out = [];
        for (let i = 0; i < list.length; i++) {
            if (list[i].w < _EPS || list[i].h < _EPS) continue;
            let dead = false;
            for (let j = 0; j < list.length && !dead; j++) if (i !== j && _rContains(list[j], list[i]) && !(_rContains(list[i], list[j]) && j > i)) dead = true;
            if (!dead) out.push(list[i]);
        }
        return out;
    }
    // Carve `used` out of every free rect it overlaps → up to 4 border slabs; then prune to maximal set.
    function _carve(list, used) {
        const out = [];
        for (const F of list) {
            if (!_rIntersect(F, used)) { out.push(F); continue; }
            if (used.x > F.x + _EPS) out.push({ x: F.x, y: F.y, w: used.x - F.x, h: F.h });
            if (used.x + used.w < F.x + F.w - _EPS) out.push({ x: used.x + used.w, y: F.y, w: F.x + F.w - (used.x + used.w), h: F.h });
            if (used.y > F.y + _EPS) out.push({ x: F.x, y: F.y, w: F.w, h: used.y - F.y });
            if (used.y + used.h < F.y + F.h - _EPS) out.push({ x: F.x, y: used.y + used.h, w: F.w, h: F.y + F.h - (used.y + used.h) });
        }
        return _prune(out);
    }

    // packRects(items, obstacles, bounds, floor?, opts?) → { placements:[{id,x,y,rot,ok}], placed, failed }.
    //   items     [{ id, w, h }]           vehicle footprints (metres)
    //   obstacles [{ x,y,w,h,rot }]        HARD no-go blocks: walls, columns, lanes, maintenance
    //   bounds    { minX,minY,maxX,maxY }  outer window (usually the floor bbox)
    //   floor     [[x,y],…] | null         polygon a placement must lie fully inside (handles concave/L floors)
    //   opts      { margin, gap }          wall margin, vehicle↔vehicle clearance
    // MaxRects-BSSF: free space is an explicit set of maximal rectangles, initialised to the margin-shrunk
    // bounds with every obstacle AABB carved out — so a placement can NEVER land on a wall/column/lane, and
    // never on another object's coordinates. Vehicles are sorted LONGEST EDGE first (then by area), and
    // each is offered to the BAY pass first — a row along a wall, laid out by cursor arithmetic, which is
    // the primary placement path when walls are usable. Whatever no bay accepts falls through to the
    // MaxRects pass: it tries 0°/90° and anchors to a free-rect CORNER (Best-Short-Side-Fit) so it hugs a
    // wall or a neighbour instead of floating mid-room. Every candidate from EITHER path passes the same
    // exact gate: inside the floor polygon, SAT-clear of obstacles and of the already-placed vehicles, and
    // (unless allowBlocking) leaving every vehicle an exit path. After a placement the used rect (inflated
    // by `gap`) is carved out of the free set and it is re-maximalised.
    function packRects(items, obstacles, bounds, floor, opts) {
        const o = opts || {}, m = o.margin != null ? o.margin : 0.2, gap = o.gap > 0 ? o.gap : 0;
        const useFloor = floor && floor.length >= 3;
        const obsQ = (obstacles || []).map(_quad);
        const feasible = (cand) => (!useFloor || _quadInPoly(_quad(cand), floor)) && !obsQ.some((ob) => _sat(_quad(cand), ob));
        // Routing constraint: when a driveway/gate exists and blocking isn't allowed, accept a candidate
        // only if EVERY vehicle (the candidate + all already placed) still reaches a target (no verparken).
        const routeOn = !o.allowBlocking && o.gates && o.gates.length;
        const routeObs = o.routeObstacles || obstacles || [], routeTol = (o.route && o.route.tol > 0) ? o.route.tol : 0.15, routeCell = o.route && o.route.cell;
        const placedBlocks = [], pre = o.preplaced || []; // pre = vehicles already on the floor (other phases) that must keep exits + act as route obstacles
        // A car within (gap + 0.5 m) of a driveway exits directly — comb stays valid.
        const watch = routeOn ? _exitWatch(routeObs.map(_aabb), o.gates.map(_aabb), bounds,
            (v) => ({ cell: routeCell, clearance: Math.min(v.w, v.h) / 2 + routeTol, exitTol: gap + 0.5 })) : null;
        if (watch) watch.start(pre);
        const canAllExit = (cand) => !watch || watch.ok(cand);
        // Free set = shrunk bounds minus every obstacle's AABB (conservative: never offers occupied space).
        const B = { x: bounds.minX + m, y: bounds.minY + m, w: (bounds.maxX - m) - (bounds.minX + m), h: (bounds.maxY - m) - (bounds.minY + m) };
        let free = (B.w > _EPS && B.h > _EPS) ? [B] : [];
        for (const ob of obstacles || []) free = _carve(free, _aabb(ob));

        // Longest edge first, then area: the long vehicles (Camper, Boote) claim the walls before the
        // shorter PKWs fill in, which keeps long uninterrupted perimeter runs available for them.
        const order = items.map((it, i) => ({ it, i })).sort((a, b) =>
            Math.max(b.it.w, b.it.h) - Math.max(a.it.w, a.it.h) || (b.it.w * b.it.h) - (a.it.w * a.it.h) || a.i - b.i);
        // scorePlacement — higher is better. Density (BSSF: small leftover short side) + a gentle
        // top-left bias, PLUS a perpendicular-parking (Kamm) bonus when the candidate sits near a
        // driveway: reward the orientation whose NARROW side faces the driveway and hugging it, both
        // decaying with distance — so vehicles line up perpendicular to the Fahrstraße (Bild 2) instead
        // of the first-fit mix. No driveways ⇒ pure density/hug (unchanged behaviour).
        const driveways = o.driveways || [];
        const scoreOf = (cand, F) => {
            const fa = _aabb(cand), ww = fa.w, hh = fa.h;
            let s = -0.3 * Math.min(F.w - ww, F.h - hh) - 0.002 * (fa.x + fa.y);
            // PERIMETER-FIRST (wall hugging): reward docking onto an outer wall, decaying inward, so the
            // room fills from its edges instead of growing islands mid-floor that fragment the free
            // rectangles and cut exit corridors. Weaker than the comb bonus, so a driveway row still
            // forms — but among equally good comb slots the wall-hugging one wins.
            const dEdge = Math.max(0, Math.min(fa.x - (bounds.minX + m), fa.y - (bounds.minY + m),
                (bounds.maxX - m) - (fa.x + ww), (bounds.maxY - m) - (fa.y + hh)));
            s += 2.5 / (1 + dEdge);
            if (driveways.length) {
                let bd = Infinity, ax = 'h';
                for (const d of driveways) { const a = _aabb(d);
                    const dx = Math.max(a.x - (fa.x + ww), fa.x - (a.x + a.w), 0), dy = Math.max(a.y - (fa.y + hh), fa.y - (a.y + a.h), 0), dist = Math.hypot(dx, dy);
                    if (dist < bd) { bd = dist; ax = a.w >= a.h ? 'h' : 'v'; } // driveway axis: wider ⇒ horizontal
                }
                if (bd < 3) { const perp = ax === 'h' ? (hh >= ww) : (ww >= hh); s += ((perp ? 4 : 0) + 1.2) / (1 + bd); }
            }
            return s;
        };
        // ---- BAY (parking-row) pass ----------------------------------------------------------------
        // A bay is one row along a wall. Its orientation is decided ONCE (perpendicular to that wall =
        // the dense comb/Kamm pattern) and every vehicle in it is laid out by explicit cursor
        // arithmetic — nextCursor = cursor + footprint + gap — so a row is flush and uniform BY
        // CONSTRUCTION instead of emerging from competing score terms (which produced mixed rotations
        // and scattered rows). An obstacle in the row is skipped by advancing the cursor, so a bay
        // survives a column or a driveway crossing the wall. Anything a bay can't take falls through to
        // the MaxRects free-rect placement below, so odd shapes and inner space still get filled.
        const r2 = (v) => Math.round(v * 100) / 100;
        const preQ = pre.map(_quad); // preplaced vehicles are obstacles for the bay pass too
        const clearOfPlaced = (cand) => {
            const probe = gap > 0 ? _quad({ x: cand.x - gap, y: cand.y - gap, w: cand.w + 2 * gap, h: cand.h + 2 * gap, rot: cand.rot }) : _quad(cand);
            return !placedBlocks.some((pb) => _sat(probe, pb.q || _quad(pb))) && !preQ.some((q) => _sat(probe, q));
        };
        // Only build bays along walls PARALLEL to the aisle: a row against such a wall automatically
        // stands perpendicular to the aisle (the comb). A wall running ACROSS the aisle would give the
        // opposite orientation, so those are left to the score-based MaxRects pass, which reads
        // `driveways` and orients towards the aisle itself.
        const dwAxis = (o.driveways && o.driveways.length)
            ? (() => { let best = null, ba = -1; for (const d of o.driveways) { const a = _aabb(d); if (a.w * a.h > ba) { ba = a.w * a.h; best = a; } } return best.w >= best.h ? 'h' : 'v'; })()
            : null;
        const bayEdges = dwAxis === 'h' ? ['top', 'bottom'] : dwAxis === 'v' ? ['left', 'right'] : ['top', 'bottom', 'left', 'right'];
        const bays = bayEdges.map((edge) => ({
            edge, cursor: (edge === 'top' || edge === 'bottom') ? bounds.minX + m : bounds.minY + m, depth: null, dead: false,
        }));
        const bayPlace = (bay, it) => {
            const horiz = bay.edge === 'top' || bay.edge === 'bottom';
            // Perpendicular to the wall: the vehicle's LONG side runs across the row, the narrow side
            // sits on the wall, which is what fits the most vehicles per metre of wall.
            const rot = horiz ? (it.w >= it.h ? 90 : 0) : (it.w >= it.h ? 0 : 90);
            const fw = rot === 90 ? it.h : it.w, fh = rot === 90 ? it.w : it.h;
            const loX = bounds.minX + m, hiX = bounds.maxX - m, loY = bounds.minY + m, hiY = bounds.maxY - m;
            // "Does not fit the hall at all" is a property of the ITEM, not of the bay —
            // report it separately so one oversized vehicle cannot close every row.
            if (fw > hiX - loX + _EPS || fh > hiY - loY + _EPS) return { tooBig: true };
            const limit = horiz ? hiX : hiY, span = horiz ? fw : fh;
            // `bounds` is the floor bounding box, which INCLUDES the wall footprint, so the row line is
            // not at the bounding box edge. Probe inward from the wall until the first free depth — that
            // is the inner wall face — and then FIX that depth for the whole bay, so the row stays
            // straight and every vehicle is pushed fully back against the wall. The space that stays
            // free in front of the row is the manoeuvring corridor to the Fahrstraße.
            // Probe only a short way in: the inner wall face is within a wall thickness or two. Searching
            // deeper would stop being "wall hugging" (and costs a lot, since each step runs the checks).
            const depthMax = Math.min(1.5, horiz ? (hiY - loY - fh) : (hiX - loX - fw));
            const at = (c, d) => {
                const ax = horiz ? c : (bay.edge === 'left' ? loX + d : hiX - fw - d);
                const ay = horiz ? (bay.edge === 'top' ? loY + d : hiY - fh - d) : c;
                if (ax < loX - _EPS || ay < loY - _EPS || ax + fw > hiX + _EPS || ay + fh > hiY + _EPS) return null;
                // anchor→block offset, same convention as the MaxRects path: the FOOTPRINT's top-left
                // must land on (ax, ay), so the block origin shifts by (footprint − item)/2.
                const cand = { x: r2(ax + (fw - it.w) / 2), y: r2(ay + (fh - it.h) / 2), w: it.w, h: it.h, rot };
                // feasible() only covers floor + obstacles; the free-rect carving that normally keeps
                // vehicles apart is bypassed here, so check the placed vehicles explicitly (plus gap).
                return (feasible(cand) && clearOfPlaced(cand) && canAllExit(cand)) ? cand : null;
            };
            for (let c = bay.cursor; c + span <= limit + _EPS; c += 0.25) {
                if (bay.depth == null) { // establish the row line once: first free depth off the wall
                    for (let d = 0; d <= depthMax + _EPS; d += 0.1) {
                        const cand = at(c, d);
                        if (cand) return { cand, next: c + span + gap, depth: d };
                    }
                } else {
                    const cand = at(c, bay.depth);
                    if (cand) return { cand, next: c + span + gap, depth: bay.depth };
                }
            }
            return null;
        };
        const placements = []; let placed = 0, failed = 0;
        for (const { it } of order) {
            let bayHit = null;
            // A bay that cannot take this item is CLOSED: items are sorted longest-edge-first, and the
            // cursor/depth only advance on success, so retrying it for every remaining item would re-run
            // the whole wall scan each time (the dominant cost — it made big halls take minutes).
            for (const bay of bays) {
                if (bay.dead) continue;
                const r = bayPlace(bay, it);
                if (r && r.cand) { bay.cursor = r.next; bay.depth = r.depth; bayHit = r.cand; break; }
                // Close the bay only when NO row could be started here at all (depth was
                // never established). A bay that already carries a row stays open: items
                // are longest-first, so a shorter one may still fit after this rejection.
                // Closing on any first rejection let a single oversized vehicle revert the
                // whole hall to the scattered MaxRects layout.
                if (!(r && r.tooBig) && bay.depth == null) bay.dead = true;
            }
            if (bayHit) {
                placements.push({ id: it.id, x: bayHit.x, y: bayHit.y, rot: bayHit.rot, ok: true });
                placedBlocks.push({ id: it.id, x: bayHit.x, y: bayHit.y, w: it.w, h: it.h, rot: bayHit.rot, q: _quad(bayHit) }); if (watch) watch.add(bayHit);
                const fpb = _aabb(bayHit); free = _carve(free, { x: fpb.x - gap, y: fpb.y - gap, w: fpb.w + 2 * gap, h: fpb.h + 2 * gap });
                placed++; continue;
            }
            const oris = Math.abs(it.w - it.h) < 1e-3 ? [0] : [0, 90]; // 180°/270° share a rectangle's footprint
            const cands = [];
            for (const rot of oris) {
                const ww = rot === 90 ? it.h : it.w, hh = rot === 90 ? it.w : it.h;      // footprint (AABB) dims
                const off = { x: (ww - it.w) / 2, y: (hh - it.h) / 2 };                   // anchor→block: keep the footprint's top-left on the anchor
                for (const F of free) {
                    if (F.w + _EPS < ww || F.h + _EPS < hh) continue;
                    // Four corner anchors of F → hug whichever wall/neighbour bounds this rect (never floats).
                    for (const [ax, ay] of [[F.x, F.y], [F.x + F.w - ww, F.y], [F.x, F.y + F.h - hh], [F.x + F.w - ww, F.y + F.h - hh]]) {
                        const cand = { x: Math.round((ax + off.x) * 100) / 100, y: Math.round((ay + off.y) * 100) / 100, w: it.w, h: it.h, rot };
                        // feasible() covers the floor polygon and `obstacles` only. Vehicles placed in
                        // THIS run are kept apart by the free-rect carving below, but `preplaced` ones
                        // are neither carved out of `free` nor part of obsQ — so without this a MaxRects
                        // candidate could be stacked straight on top of a vehicle the caller declared as
                        // already standing there. The bay pass has always tested this; this path had not.
                        if (!feasible(cand) || !clearOfPlaced(cand)) continue;
                        cands.push({ cand, s: scoreOf(cand, F) });
                    }
                }
            }
            cands.sort((a, b) => b.s - a.s);
            let best = null;
            for (const c of cands) if (canAllExit(c.cand)) { best = c.cand; break; } // best-scoring that keeps every exit path
            if (best) { placements.push({ id: it.id, x: best.x, y: best.y, rot: best.rot, ok: true }); placedBlocks.push({ id: it.id, x: best.x, y: best.y, w: it.w, h: it.h, rot: best.rot, q: _quad(best) }); if (watch) watch.add(best);
                const fp = _aabb(best); free = _carve(free, { x: fp.x - gap, y: fp.y - gap, w: fp.w + 2 * gap, h: fp.h + 2 * gap }); placed++; }
            else { placements.push({ id: it.id, ok: false }); failed++; }
        }
        return { placements, placed, failed };
    }

    // hasExitPath(foot, obstacles, targets, bounds, opts?) → can a vehicle at `foot` reach a driveway/
    // gate (`targets`)? Two-stage check, then a BFS fallback:
    //   1) DIRECT (1-step): the footprint already touches a target (within exitTol) → drives straight out.
    //      A gap to the target counts only while nothing stands in it: a wall between the two is no exit.
    //   2) CORRIDOR (multi-step): sweep the footprint's own box along an axis toward a target. If that
    //      corridor is clear of PLACED OBJECTS (other vehicles, walls, columns), the vehicle can drive
    //      over the free parking area onto the driveway. Empty parking space is drivable — it is not an
    //      obstacle — which is what lets a car parked at an outer wall still reach the aisle.
    //   3) Fallback: configuration-space grid BFS (obstacles dilated by `clearance`) for paths that need
    //      to go around a corner. Only ever ADDS reachability, never removes it.
    // No targets ⇒ true (no routing constraint defined). Cost: stages 1–2 are O(targets × obstacles);
    // the BFS grid holds ~10000 cells at the DEFAULT cell size (derived from the bounds area), but an
    // explicit opts.cell overrides that and sets the grid size itself — a small cell on a large floor
    // is unbounded, so callers passing route.cell own that cost.
    function hasExitPath(foot, obstacles, targets, bounds, opts) {
        if (!targets || !targets.length) return true;
        return !!_wayOut(_aabb(foot), (obstacles || []).map(_aabb), targets.map(_aabb), bounds, opts || {});
    }
    const _hit = (a, c) => a.x < c.x + c.w - _EPS && a.x + a.w > c.x + _EPS && a.y < c.y + c.h - _EPS && a.y + a.h > c.y + _EPS;
    // hasExitPath on upright boxes. Returns the way it found: `boxes`, the strips that must stay
    // clear, and `pts`, the cell centres that must stay `clr` away from everything. null: no way.
    function _wayOut(fa, obsA, targets, bounds, o) {
        const boxes = _straightOut(fa, obsA, targets, o);
        if (boxes) return { boxes, pts: [], clr: 0 };
        // BFS fallback clearance defaults to the vehicle's half short side, so the fallback models the
        // real body (a point-robot BFS would let a 2 m car through a 1.5 m gap).
        const clr = o.clearance != null ? o.clearance : Math.min(fa.w, fa.h) / 2;
        const pts = _gridOut(fa, obsA, targets, bounds, o.cell, clr);
        return pts && { boxes: [], pts, clr };
    }
    // Does a way out stay open when a vehicle comes to stand on box `a`?
    const _staysOpen = (way, a) => !way.boxes.some((c) => _hit(a, c)) &&
        !way.pts.some(([x, y]) => x >= a.x - way.clr && x <= a.x + a.w + way.clr && y >= a.y - way.clr && y <= a.y + a.h + way.clr);
    function _straightOut(fa, obsA, targets, o) {
        const hits = (c) => obsA.some((a) => _hit(a, c));
        // Stage 1 — DIRECT contact with a driveway/gate.
        const exitTol = o.exitTol != null ? o.exitTol : 0.4;
        for (const a of targets) {
            const dx = Math.max(a.x - (fa.x + fa.w), fa.x - (a.x + a.w), 0), dy = Math.max(a.y - (fa.y + fa.h), fa.y - (a.y + a.h), 0);
            if (Math.hypot(dx, dy) > exitTol) continue;
            // Touching or standing on the target: out. Across a gap, only if the whole vehicle can cross
            // it: the target spans the vehicle's full width across the gap, and the vehicle-wide strip
            // between the two is free. A narrow clear fragment (an opening in a wall smaller than the
            // vehicle) is no exit, and a corner-to-corner gap is never a straight crossing: those cases
            // go to the stages below, which model the whole body.
            if (dx <= _EPS && dy <= _EPS) return [];
            if (dx > _EPS && dy > _EPS) continue;
            let gap;
            if (dy > _EPS) {
                if (a.x > fa.x + _EPS || a.x + a.w < fa.x + fa.w - _EPS) continue;
                const gy0 = Math.min(fa.y + fa.h, a.y + a.h), gy1 = Math.max(fa.y, a.y);
                gap = { x: fa.x, y: gy0, w: fa.w, h: gy1 - gy0 };
            } else {
                if (a.y > fa.y + _EPS || a.y + a.h < fa.y + fa.h - _EPS) continue;
                const gx0 = Math.min(fa.x + fa.w, a.x + a.w), gx1 = Math.max(fa.x, a.x);
                gap = { x: gx0, y: fa.y, w: gx1 - gx0, h: fa.h };
            }
            if (!hits(gap)) return [gap];
        }
        // The strip from a box at (x, y) to the target `a` beyond it, sideways or up and down.
        const across = (a, y) => a.x >= fa.x + fa.w ? { x: fa.x + fa.w, y, w: a.x - (fa.x + fa.w), h: fa.h }
            : a.x + a.w <= fa.x ? { x: a.x + a.w, y, w: fa.x - (a.x + a.w), h: fa.h } : null;
        const along = (a, x) => a.y >= fa.y + fa.h ? { x, y: fa.y + fa.h, w: fa.w, h: a.y - (fa.y + fa.h) }
            : a.y + a.h <= fa.y ? { x, y: a.y + a.h, w: fa.w, h: fa.y - (a.y + a.h) } : null;
        // Stage 2 — straight manoeuvring CORRIDOR to a target, across free (unoccupied) parking area.
        for (const a of targets) {
            // Moving right/left: the corridor keeps the vehicle's y-span, so the target must cover it.
            if (a.y <= fa.y + _EPS && a.y + a.h >= fa.y + fa.h - _EPS) {
                const c = across(a, fa.y);
                if (c && !hits(c)) return [c];
            }
            // Moving down/up: the corridor keeps the vehicle's x-span, so the target must cover it.
            if (a.x <= fa.x + _EPS && a.x + a.w >= fa.x + fa.w - _EPS) {
                const c = along(a, fa.x);
                if (c && !hits(c)) return [c];
            }
        }
        // Stage 2b — L-SHAPED corridor: drive along one axis to an elbow, then turn 90° onto the target.
        // This is what a vehicle in a room CORNER does: first run parallel to the wall, then turn onto
        // the Fahrstraße. Elbow candidates are sampled across the target's span (bounded), and both legs
        // must be clear of placed objects; free parking area stays drivable.
        const sample = (lo, hi, n) => { const out = []; if (hi < lo) return out; const step = (hi - lo) / Math.max(1, n - 1);
            for (let i = 0; i < n; i++) out.push(lo + step * i); return out; };
        for (const a of targets) {
            // Final approach VERTICAL: slide horizontally to x', then drive up/down onto the target.
            if (a.w + _EPS >= fa.w) {
                for (const x2 of sample(a.x, a.x + a.w - fa.w, 24)) {
                    const legH = { x: Math.min(fa.x, x2), y: fa.y, w: Math.abs(x2 - fa.x) + fa.w, h: fa.h }, c = along(a, x2);
                    if (c && !hits(legH) && !hits(c)) return [legH, c];
                }
            }
            // Final approach HORIZONTAL: slide vertically to y', then drive left/right onto the target.
            if (a.h + _EPS >= fa.h) {
                for (const y2 of sample(a.y, a.y + a.h - fa.h, 24)) {
                    const legV = { x: fa.x, y: Math.min(fa.y, y2), w: fa.w, h: Math.abs(y2 - fa.y) + fa.h }, c = across(a, y2);
                    if (c && !hits(legV) && !hits(c)) return [legV, c];
                }
            }
        }
        return null;
    }
    // Stage 3 — the grid for ways that need more than one turn. Every cell that is not a wall,
    // restricted zone or placed vehicle is drivable.
    // Degenerate or non-finite bounds (zero/negative extent, NaN from a corrupt floor, Infinity)
    // mean the grid cannot be built, so reachability is UNPROVEN: null, and the honest answer is
    // "no exit path". Failing open here would silently drop the guarantee that `guaranteeExitPath`
    // exists to provide and let a vehicle be parked in.
    function _grid(obsA, targets, bounds, cellOpt, clr) {
        const W = bounds.maxX - bounds.minX, H = bounds.maxY - bounds.minY;
        if (!(isFinite(W) && isFinite(H) && W > 0 && H > 0)) return null;
        const cell = cellOpt > 0 ? cellOpt : Math.max(0.2, Math.sqrt((W * H) / 10000));
        const nx = Math.max(1, Math.ceil(W / cell)), ny = Math.max(1, Math.ceil(H / cell));
        const xAt = (i) => bounds.minX + (i + 0.5) * cell, yAt = (j) => bounds.minY + (j + 0.5) * cell;
        // First and last cell whose centre lies between lo and hi. The division only finds the
        // neighbourhood; the comparison decides, so a centre exactly on an edge counts as inside.
        const span = (at, min, n, lo, hi) => {
            let a = Math.min(n, Math.max(0, Math.floor((lo - min) / cell) - 1)), b = Math.max(-1, Math.min(n - 1, Math.ceil((hi - min) / cell) + 1));
            while (a < n && at(a) < lo) a++;
            while (b >= 0 && at(b) > hi) b--;
            return [a, b];
        };
        const cells = (x0, y0, x1, y1) => {
            const [i0, i1] = span(xAt, bounds.minX, nx, x0, x1), [j0, j1] = span(yAt, bounds.minY, ny, y0, y1), out = [];
            for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) out.push(j * nx + i);
            return out;
        };
        const mark = (map, x0, y0, x1, y1) => {
            const [i0, i1] = span(xAt, bounds.minX, nx, x0, x1), [j0, j1] = span(yAt, bounds.minY, ny, y0, y1);
            if (i0 <= i1) for (let j = j0; j <= j1; j++) map.fill(1, j * nx + i0, j * nx + i1 + 1);
        };
        const blocked = new Uint8Array(nx * ny), isT = new Uint8Array(nx * ny);
        for (const a of obsA) mark(blocked, a.x - clr, a.y - clr, a.x + a.w + clr, a.y + a.h + clr);
        for (const a of targets) mark(isT, a.x, a.y, a.x + a.w, a.y + a.h);
        return { nx, ny, cell, xAt, yAt, cells, blocked, isT };
    }
    // Spreads from the cells `starts` over the free ones. from[k]: the cell before k plus 1, or -1
    // for a start. Stops at a cell marked in `done` and returns it, else -1.
    function _spread(g, starts, from, done) {
        const { nx, ny, blocked } = g, q = new Int32Array(nx * ny);
        let n = 0;
        for (const k of starts) { from[k] = -1; q[n++] = k; }
        for (let h = 0; h < n; h++) {
            const k = q[h], i = k % nx;
            if (done && done[k]) return k;
            if (i > 0 && !from[k - 1] && !blocked[k - 1]) { from[k - 1] = k + 1; q[n++] = k - 1; }
            if (i < nx - 1 && !from[k + 1] && !blocked[k + 1]) { from[k + 1] = k + 1; q[n++] = k + 1; }
            if (k >= nx && !from[k - nx] && !blocked[k - nx]) { from[k - nx] = k + 1; q[n++] = k - nx; }
            if (k + nx < nx * ny && !from[k + nx] && !blocked[k + nx]) { from[k + nx] = k + 1; q[n++] = k + nx; }
        }
        return -1;
    }
    function _gridOut(fa, obsA, targets, bounds, cell, clr) {
        const g = _grid(obsA, targets, bounds, cell, clr);
        if (!g) return null;
        // The vehicle's OWN footprint is always a valid start — it legitimately occupies that space — so
        // the neighbours' dilation must not erase its seed cells (that produced "no path" for dense rows).
        const own = g.cells(fa.x, fa.y, fa.x + fa.w, fa.y + fa.h);
        for (const k of own) g.blocked[k] = 0;
        const q = own.slice();
        if (!q.length) { // degenerate footprint (smaller than a cell) → seed its centre cell
            const ci = Math.min(g.nx - 1, Math.max(0, Math.floor((fa.x + fa.w / 2 - bounds.minX) / g.cell)));
            const cj = Math.min(g.ny - 1, Math.max(0, Math.floor((fa.y + fa.h / 2 - bounds.minY) / g.cell)));
            if (g.blocked[cj * g.nx + ci]) return null; // sitting inside an obstacle ⇒ no exit
            q.push(cj * g.nx + ci);
        }
        const from = new Int32Array(g.nx * g.ny), end = _spread(g, q, from, g.isT);
        if (end < 0) return null;
        const pts = [], mine = new Set(own); // the own cells need no clearance
        for (let k = end; k >= 0; k = from[k] - 1) if (!mine.has(k)) pts.push([g.xAt(k % g.nx), g.yAt(Math.floor(k / g.nx))]);
        return pts;
    }

    // "Can everyone still drive out?" for the thousands of candidates of one packing run. Asking
    // hasExitPath for every vehicle each time took many seconds in a full hall. Instead:
    //   - each vehicle's way out is kept, and searched again only when a candidate stands in it;
    //   - for the candidate itself the grid is flooded once from the exits, and is good for every
    //     candidate of the same width until another vehicle is placed.
    // The answers are the same: vehicles are only ever added, which never opens a way.
    function _exitWatch(routeA, gateA, bounds, optsOf) {
        const cars = []; let stuck = false, floods = new Map(), blocker = null;
        const others = (v) => routeA.concat(cars.filter((x) => x !== v).map((x) => x.a));
        const search = (v, extra) => _wayOut(v.a, others(v).concat(extra), gateA, bounds, v.o);
        const flood = (o) => {
            if (!floods.has(o.clearance)) {
                const g = _grid(others(null), gateA, bounds, o.cell, o.clearance);
                if (g) { g.from = new Int32Array(g.nx * g.ny); _spread(g, g.isT.reduce((q, t, k) => { if (t && !g.blocked[k]) q.push(k); return q; }, []), g.from); }
                floods.set(o.clearance, g);
            }
            return floods.get(o.clearance);
        };
        const candidateOut = (a, o) => {
            const g = flood(o), own = g ? g.cells(a.x, a.y, a.x + a.w, a.y + a.h) : [];
            if (!own.length) return !!_wayOut(a, others(null), gateA, bounds, o);
            const near = (k) => { const i = k % g.nx; return g.isT[k] || g.from[k] || (i > 0 && g.from[k - 1]) || (i < g.nx - 1 && g.from[k + 1]) || (k >= g.nx && g.from[k - g.nx]) || (k + g.nx < g.from.length && g.from[k + g.nx]); };
            return own.some(near) || !!_straightOut(a, others(null), gateA, o);
        };
        const keepsOut = (v, a) => _staysOpen(v.way, a) || !!search(v, [a]);
        return {
            ok(cand) {
                if (stuck) return false;
                const a = _aabb(cand);
                if (!candidateOut(a, optsOf(cand))) return false;
                // The vehicle that was shut in last is the likeliest to be shut in again.
                if (blocker && !keepsOut(blocker, a)) return false;
                blocker = cars.find((v) => v !== blocker && !keepsOut(v, a)) || null;
                return !blocker;
            },
            // The vehicles that stand there from the start, all at once: they are in each other's way.
            start(list) { for (const c of list) cars.push({ a: _aabb(c), o: optsOf(c) }); for (const v of cars) { v.way = search(v, []); if (!v.way) stuck = true; } },
            add(cand) {
                const v = { a: _aabb(cand), o: optsOf(cand) };
                floods = new Map(); blocker = null;
                for (const x of cars) if (!_staysOpen(x.way, v.a)) x.way = search(x, [v.a]);
                cars.push(v);
                v.way = search(v, []);
            },
        };
    }

    // Liegt der Punkt (px, py) im Block {x,y,w,h,rot}? x/y ist die linke obere Ecke des
    // ungedrehten Rechtecks, gedreht wird um die Mitte (wie _quad). Die Stromzone fragt so,
    // ob die Mitte eines Gefährts in ihr steht (Ausbau 8); internal/handlers nutzt dieselbe Rechnung.
    const pointInBlock = (px, py, b) => {
        const cx = b.x + b.w / 2, cy = b.y + b.h / 2, r = (b.rot || 0) * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
        const dx = px - cx, dy = py - cy, lx = dx * c + dy * s, ly = -dx * s + dy * c, e = 1e-9;
        return Math.abs(lx) <= b.w / 2 + e && Math.abs(ly) <= b.h / 2 + e;
    };
    const blockCenter = (b) => [b.x + b.w / 2, b.y + b.h / 2];

    // Platzvorschlag (Ausbau 33): bewertet für EIN Gefährt die möglichen Lagen und
    // liefert die besten `limit` Plätze, die sich nicht überlappen. Gültig ist eine Lage
    // genau dann, wenn o.valid(cand) zustimmt — der Planer reicht dort dieselbe Prüfung
    // durch wie beim Ziehen (Fläche + Kollision), damit ein Vorschlag nie ungültig ist.
    //   item  { w, h }                        Länge × Breite in Metern
    //   o     { bounds, step, valid, exitOK?, needsPower, powerZones[], gates[], urgency 0..1, limit }
    // Bewertung (höher = besser), jede Stufe nennt ihren Grund für die Anzeige:
    //   an Wand/Nachbar  je anliegender Seite (Lage 0,3 m weiter wäre ungültig): dicht packen
    //   Strom            Ladebedarf und Mitte in einer Stromzone (fehlt sie: Abzug)
    //   nah am Tor       frühe Abholung ans Tor/an die Fahrstraße, lange Standzeit eher nach hinten
    function suggestPlacements(item, o) {
        const b = o.bounds, limit = o.limit > 0 ? o.limit : 3;
        if (!b || !(item.w > 0 && item.h > 0)) return [];
        const W = b.maxX - b.minX, H = b.maxY - b.minY;
        // Raster: ½ m, in großen Hallen gröber, damit höchstens ~20 000 Lagen geprüft werden.
        const step = Math.max(o.step > 0 ? o.step : 0.5, Math.sqrt(Math.max(0, W * H) * 2 / 20000));
        const r2 = (v) => Math.round(v * 100) / 100;
        const urgency = Math.min(1, Math.max(0, o.urgency || 0));
        const zones = o.powerZones || [], gates = o.gates || [];
        const gateA = gates.map(_aabb);
        const oris = Math.abs(item.w - item.h) < 1e-3 ? [0] : [0, 90];
        const scored = [];
        for (const rot of oris) {
            const fw = rot === 90 ? item.h : item.w, fh = rot === 90 ? item.w : item.h;
            const offX = (fw - item.w) / 2, offY = (fh - item.h) / 2;
            for (let ay = b.minY; ay + fh <= b.maxY + 1e-6; ay += step) {
                for (let ax = b.minX; ax + fw <= b.maxX + 1e-6; ax += step) {
                    const cand = { x: r2(ax + offX), y: r2(ay + offY), w: item.w, h: item.h, rot };
                    if (!o.valid(cand)) continue;
                    const reasons = [];
                    let s = -0.001 * (ax + ay); // stabile Reihenfolge bei Gleichstand
                    let hug = 0;
                    for (const [dx, dy] of [[-0.3, 0], [0.3, 0], [0, -0.3], [0, 0.3]]) if (!o.valid({ ...cand, x: cand.x + dx, y: cand.y + dy })) hug++;
                    s += 1.2 * hug;
                    if (hug >= 2) reasons.push('an Wand/Nachbar');
                    if (o.needsPower && zones.length) {
                        const [cx, cy] = blockCenter(cand);
                        if (zones.some((z) => pointInBlock(cx, cy, z))) { s += 6; reasons.push('Strom'); } else s -= 2;
                    }
                    if (gateA.length) {
                        const fa = _aabb(cand);
                        let d = Infinity;
                        for (const a of gateA) {
                            const ddx = Math.max(a.x - (fa.x + fa.w), fa.x - (a.x + a.w), 0), ddy = Math.max(a.y - (fa.y + fa.h), fa.y - (a.y + a.h), 0);
                            d = Math.min(d, Math.hypot(ddx, ddy));
                        }
                        s += (urgency * 5 - 1) / (1 + d / 3);
                        if (urgency >= 0.5 && d < 3) reasons.push('nah am Tor');
                    }
                    scored.push({ cand, s, reasons });
                }
            }
        }
        scored.sort((a, c) => c.s - a.s);
        const out = [];
        for (const c of scored) {
            if (out.length >= limit) break;
            if (out.some((p) => rectsCollide(p, c.cand))) continue; // drei verschiedene Plätze, nicht dreimal derselbe
            if (o.exitOK && !o.exitOK(c.cand)) continue;
            out.push({ ...c.cand, score: Math.round(c.s * 100) / 100, reasons: c.reasons });
        }
        return out;
    }

    const PG = { arcPts, parseDXF, rectsCollide, serverOverlap, packRects, hasExitPath, pointInBlock, blockCenter, suggestPlacements };
    if (typeof module !== 'undefined' && module.exports) module.exports = PG;
    if (root) root.PG = PG;
})(typeof window !== 'undefined' ? window : null);

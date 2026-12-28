// Layout editor of a hall: walls, openings, areas, numbered places, floor.
//
// The editor never writes the live layout while you work. Every change goes to a
// draft on the server (so it survives a reload and a change of device) and
// becomes the live layout only through "Übernehmen", after a check list.
// Vehicles are shown for orientation and cannot be moved here.

import {
    parseHall, parseLayout, layoutOut, toSaved, layoutBounds, checkPlacement, wallBodies, wallOutline, places, centre, quad, polyArea,
    Camera, bindPointer, createRenderer, svgEl, r2, fmtM, newId, hasUnderlay, keepFocus, ZONES, WALLS, OPENINGS, seenSpots, isGone,
} from './plan-core.js';
import { readUnderlay, MAX_LAYOUT } from './plan-underlay.js';

const TOOLS = [
    ['select', 'V', 'Auswählen', 'Anklicken wählt, Ziehen verschiebt. Umschalt + Ziehen auf freier Fläche wählt mehrere Flächen.'],
    ['hand', 'H', 'Ansicht', 'Ziehen verschiebt die Ansicht, das Mausrad zoomt.'],
    ['wall', 'W', 'Wand', 'Klick setzt einen Wandpunkt. Enter, Esc oder ein Klick auf einen vorhandenen Punkt beendet die Wand.'],
    ['open', 'T', 'Öffnung', 'Auf eine Wand klicken, um Tor, Tür oder Fenster einzusetzen.'],
    ['zone', 'Z', 'Fläche', 'Ein Rechteck aufziehen.'],
    ['places', 'P', 'Plätze', 'Ein Rechteck aufziehen; danach Anzahl und Nummern wählen.'],
    ['measure', 'M', 'Messen', 'Zwei Punkte anklicken.'],
    ['floor', 'B', 'Boden', 'Eckpunkte ziehen. Ein Klick auf eine Kante fügt einen Eckpunkt ein.'],
    ['plan', 'U', 'Bauplan', 'Bild oder DXF hinterlegen und passend schieben. Eine Ecke ziehen ändert die Größe, mit Alt auch das Seitenverhältnis.'],
];
const ZONE_KINDS = ['stell', 'power', 'lane', 'maint', 'exit', 'column'];
const MIN_WIDTH = 1024;
const MAX_HIST = 12e6; // characters kept for undo
// What an editor that was just left is still doing, per hall: its last save, or an
// Apply or Discard under way. An editor opened right after it waits for that
// before it reads the draft.
const leaving = new Map();
// The last state of an editor that was left and could not save it, per hall. The
// router cannot hold a navigation back, so the state waits here (for this page
// session) and the next editor of the hall offers it again.
const unsaved = new Map();

export function mountHallEditor(page, ctx) {
    const { app, hallId } = ctx;
    const { el, api, toast } = app;
    page.innerHTML = '';
    if (window.innerWidth < MIN_WIDTH) {
        page.append(el('div', { class: 'empty he-narrow' },
            el('h2', {}, 'Grundriss bearbeiten'),
            el('p', {}, 'Der Editor braucht einen Bildschirm ab 1024 Pixel Breite (Tablet quer, Laptop, PC). Gefährte einstellen und umsetzen geht in der Hallenansicht auf jedem Gerät.'),
            el('button', { type: 'button', class: 'btn btn-primary', onclick: () => app.openView(hallId) }, 'Zur Hallenansicht')));
        return;
    }

    const m = parseHall(ctx.data, { catFoot: app.catFoot });
    const liveGeom = JSON.stringify(layoutOut(m));
    const liveRev = m.rev;
    let tool = 'select', sel = null, alive = true, ready = false;
    let onTheWay = false; // a text field is reporting its change
    const opt = { wall: 'wall_ext', open: 'gate', zone: 'stell' };
    let hist = [], hpos = -1, dirty = false, saveTimer = null, savedAt = null, hasDraft = false, locked = false;
    // writing: the draft write in flight. busy: Apply or Discard is running, nothing
    // can be edited; op settles when it has its answer. discarding: no new draft
    // write may start. seenAt: the "at" of the stored draft as this window last saw
    // it (loaded, or answered to its own save), null without one; it goes with
    // every write, so the server refuses a window that is behind. take: the next
    // write takes over a foreign draft. lockErr: the refusal that locked the
    // editor. stale: locked because the draft was changed elsewhere; frozen until
    // it is loaded again. loadErr: why the editor could not start (the status
    // text), '' when it did. opClash: openings that overlap in the last accepted
    // state (an old layout may bring some along).
    let writing = null, busy = false, take = false, seenAt = null, lockErr = null, opClash = 0;
    // checking: the read of the vehicle positions before the Apply review is under way.
    let op = null, opEnd = null, discarding = false, stale = false, loadErr = '', loading = false, checking = false, reading = false;
    let chain = null, hoverPt = null, preview = null, measure = null, guides = [];
    // How often this editor was already started over because the hall's revision
    // moved between the plan read and the draft read (see load).
    let revTries = ctx.revTries || 0;

    // ---------- skeleton ----------
    const status = el('span', { class: 'he-status', role: 'status', 'aria-live': 'polite' });
    const undoBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', title: 'Rückgängig (Strg+Z)', onclick: () => undo() }, 'Rückgängig');
    const redoBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', title: 'Wiederholen (Strg+Y)', onclick: () => redo() }, 'Wiederholen');
    const applyBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm he-apply', onclick: () => applyDraft() }, 'Übernehmen …');
    const discardBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm he-discard', onclick: () => discardDraft() }, 'Entwurf verwerfen');
    // Shown when the draft could not be read or was changed elsewhere.
    const reloadBtn = el('button', { type: 'button', class: 'btn btn-sm he-reload', onclick: () => reload() }, 'Entwurf neu laden');
    reloadBtn.hidden = true;
    const top = el('header', { class: 'he-top' },
        el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => app.openView(hallId) }, '‹ Zur Halle'),
        el('div', { class: 'he-titles' }, el('span', { class: 'hv-eyebrow' }, 'Grundriss · Entwurf'), el('h2', { class: 'hv-name' }, m.name)),
        status, reloadBtn, el('span', { class: 'he-spacer' }), undoBtn, redoBtn, discardBtn, applyBtn);
    const rail = el('div', { class: 'he-rail', role: 'toolbar', 'aria-label': 'Werkzeuge', 'aria-orientation': 'vertical' });
    const svg = svgEl('svg', { class: 'hv-svg he-svg', role: 'img', 'aria-label': 'Grundriss' });
    const optBar = el('div', { class: 'he-opts' });
    const hint = el('p', { class: 'he-hint' });
    const zoomLabel = el('span', { class: 'hv-zoom-pct' }, '100 %');
    const zoomBox = el('div', { class: 'hv-zoom', role: 'group', 'aria-label': 'Zoom' },
        el('button', { type: 'button', class: 'hv-ibtn', 'aria-label': 'Verkleinern', onclick: () => cam.zoomAt(cam.vw / 2, cam.vh / 2, 1 / 1.3) }, '−'), zoomLabel,
        el('button', { type: 'button', class: 'hv-ibtn', 'aria-label': 'Vergrößern', onclick: () => cam.zoomAt(cam.vw / 2, cam.vh / 2, 1.3) }, '+'),
        el('button', { type: 'button', class: 'hv-ibtn hv-fit', 'aria-label': 'Alles zeigen', title: 'Alles zeigen (0)', onclick: () => fit() }, '⤢'));
    const stage = el('div', { class: 'hv-stage he-stage' }, svg, el('div', { class: 'hv-tools' }, optBar, zoomBox), hint);
    const insp = el('aside', { class: 'he-insp', 'aria-label': 'Eigenschaften' });
    const body = el('div', { class: 'he-body' }, rail, stage, insp);
    const root = el('div', { class: 'he' }, top, body);
    page.append(root);
    // Tools, plan and inspector stay inert until the draft is loaded and any
    // question about it is answered: loading replaces whatever was changed before.
    // The same while Apply or Discard run (what was reviewed is what is published,
    // and nothing is edited into a draft that is about to go) and while the draft
    // is stale.
    const freeze = () => { body.inert = !ready || busy || stale; };
    const setReady = (on) => { ready = on; root.setAttribute('aria-busy', String(!on)); freeze(); };
    setReady(false);
    function setBusy(on) {
        busy = on;
        if (on) { clearTimeout(saveTimer); saveTimer = null; pointer.cancelDrag(); if (!op) op = new Promise((r) => { opEnd = r; }); } else settle();
        freeze(); paintStatus();
    }
    function settle() { if (opEnd) opEnd(); op = null; opEnd = null; }

    // ---------- plan surface ----------
    const cam = new Camera();
    const R = createRenderer(svg, cam, { vehIcon: (s) => app.vehIcon(s), labelMode: () => 'name', editor: true });
    const px = (n) => n / cam.k;
    const fit = () => cam.fit(layoutBounds(m), { t: 64, r: 32, b: 56, l: 32 });
    cam.onChange(() => { zoomLabel.textContent = cam.percent + ' %'; drawOverlay(); });
    let sized = false;
    const ro = new ResizeObserver(() => {
        const r = svg.getBoundingClientRect();
        if (r.width < 2) return;
        cam.setViewport(r.width, r.height);
        if (!sized) { sized = true; fit(); } else R.sync();
    });
    ro.observe(svg);

    // ---------- model helpers ----------
    const N = () => m.walls.nodes, E = () => m.walls.edges;
    const snapV = (v, ev) => (ev && ev.altKey ? r2(v) : Math.round(v * 10) / 10);
    const snapP = (w, ev) => ({ x: snapV(w.x, ev), y: snapV(w.y, ev) });
    const zoneById = (id) => m.zones.find((z) => z.id === id);
    const selZones = () => (sel && sel.type === 'zones' ? [...sel.ids].map(zoneById).filter(Boolean) : []);
    const bbox = (b) => { const q = quad(b), xs = q.map((p) => p[0]), ys = q.map((p) => p[1]); const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys); return { x0, x1, y0, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 }; };
    function nodeNear(w, tolPx = 10, skip = -1) {
        let best = -1, bd = px(tolPx);
        N().forEach((n, i) => { if (i === skip) return; const d = Math.hypot(n.x - w.x, n.y - w.y); if (d < bd) { bd = d; best = i; } });
        return best;
    }
    // A floor corner that sits on the node belongs to it and moves along. A drag asks once,
    // when it starts: it would otherwise pick up every corner it passes.
    const cornersOn = (i) => { const n = N()[i]; return m.floor.flatMap((p, k) => (Math.hypot(p[0] - n.x, p[1] - n.y) < 0.02 ? [k] : [])); };
    function moveNode(i, x, y, corners = cornersOn(i)) {
        const n = N()[i];
        corners.forEach((k) => { const p = m.floor[k]; if (p) { p[0] = x; p[1] = y; } });
        n.x = x; n.y = y;
    }
    function removeNode(i) {
        m.walls.edges = E().filter((e) => e.a !== i && e.b !== i).map((e) => ({ ...e, a: e.a > i ? e.a - 1 : e.a, b: e.b > i ? e.b - 1 : e.b }));
        N().splice(i, 1);
    }
    function pruneNodes() { for (let i = N().length - 1; i >= 0; i--) if (!E().some((e) => e.a === i || e.b === i)) removeNode(i); }
    const edgeLen = (e) => Math.hypot(N()[e.b].x - N()[e.a].x, N()[e.b].y - N()[e.a].y);
    // Openings of one wall must not overlap: the wall is drawn and routed from one
    // opening to the next, so an opening inside another puts wall back into it.
    const opSpan = (o, len, c = o.c) => [c * len - o.w / 2, c * len + o.w / 2];
    function opClashes() {
        let n = 0;
        E().forEach((e) => {
            if (e.ops.length < 2) return;
            const len = edgeLen(e), spans = e.ops.map((o) => opSpan(o, len)).sort((p, q) => p[0] - q[0]);
            let hi = spans[0][1];
            for (let i = 1; i < spans.length; i++) { if (spans[i][0] < hi - 1e-4) n++; hi = Math.max(hi, spans[i][1]); }
        });
        return n;
    }
    // Whether opening o (a new one, or one of e's own) is clear of the others at c.
    function opFree(e, o, c) {
        const len = edgeLen(e), [lo, hi] = opSpan(o, len, c);
        return e.ops.every((p) => { if (p === o) return true; const [a, b] = opSpan(p, len); return hi <= a + 1e-4 || lo >= b - 1e-4; });
    }

    // ---------- history and draft ----------
    const snapshot = () => JSON.stringify(layoutOut(m));
    function restore(s) { const lay = parseLayout(JSON.parse(s)); Object.assign(m, lay); chain = null; preview = null; if (sel && sel.type === 'zones') { sel.ids = new Set([...sel.ids].filter(zoneById)); if (!sel.ids.size) sel = null; } else sel = null; }
    // What a drag may move, as it is now: returns what puts it back. Into the same objects, unlike
    // restore: the selection and the controls of the panel go on with them, and one of those may
    // be what calls the drag off.
    function keep() {
        const all = [...m.zones, ...N(), ...E().flatMap((e) => e.ops), ...m.floor, ...(m.underlay ? [m.underlay] : [])].map((own) => [own, Array.isArray(own) ? [...own] : { ...own }]);
        return () => { for (const [own, was] of all) Object.assign(own, was); };
    }
    function commit() {
        // Inert covers pointer and focus; a change that still arrives (a field that
        // loses focus as the editor freezes) is taken back.
        if (!ready || busy || stale) { if (hist.length) restore(hist[hpos]); redraw(); paintInsp(true); return; }
        toSaved(m);
        const s = snapshot();
        if (s === hist[hpos]) { redraw(); return; }
        // An edit that makes openings overlap (set in, moved, widened, or the wall
        // shortened under them) is taken back as a whole.
        const clash = opClashes();
        if (clash > opClash) {
            restore(hist[hpos]); redraw(); paintInsp(true);
            toast('Öffnungen in einer Wand dürfen sich nicht überschneiden. Die Änderung wurde nicht übernommen.', 'error');
            return;
        }
        opClash = clash;
        hist = hist.slice(0, hpos + 1); hist.push(s);
        // A layout with a building plan takes some 200 KB per step.
        let size = hist.reduce((n, h) => n + h.length, 0);
        while (hist.length > 120 || (hist.length > 10 && size > MAX_HIST)) size -= hist.shift().length;
        hpos = hist.length - 1;
        touch(); redraw(); paintInsp();
    }
    // A drag still running is called off first: it would bring back the layout it began with.
    function undo() { if (busy || stale || hpos <= 0) return; pointer.cancelDrag(); hpos--; restore(hist[hpos]); opClash = opClashes(); touch(); redraw(); paintInsp(); }
    function redo() { if (busy || stale || hpos >= hist.length - 1) return; pointer.cancelDrag(); hpos++; restore(hist[hpos]); opClash = opClashes(); touch(); redraw(); paintInsp(); }
    function touch() { dirty = true; paintStatus(); schedule(1200); }
    // Autosave waits for a pause. While Apply or Discard run (busy) nothing is
    // scheduled: they decide themselves what is written and when.
    function schedule(ms) {
        clearTimeout(saveTimer); saveTimer = null;
        if (alive && !locked && !busy) saveTimer = setTimeout(autosave, ms);
    }
    // The one way a draft is written. The promise settles when the latest snapshot
    // is on the server: behind a write in flight it waits and then writes what is
    // newer, so two writes never race and none is skipped. It rejects when the
    // server refuses; a 409 means the stored draft is someone else's or no longer
    // the one this window knows (locked).
    function flush() {
        clearTimeout(saveTimer); saveTimer = null;
        if (writing) return writing.then(flush, flush);
        if (locked) return Promise.reject(lockErr || new Error('Entwurf gesperrt'));
        if (discarding) return Promise.reject(new Error('Entwurf wird verworfen'));
        if (!dirty) return Promise.resolve();
        const snap = hist[hpos], body = { geometry: JSON.parse(snap), base_rev: liveRev, take, seen_at: seenAt };
        writing = api.put('/halls/' + hallId + '/draft', body).then((res) => {
            take = false; seenAt = (res && res.at) || null; hasDraft = true; savedAt = new Date();
            if (hist[hpos] === snap) dirty = false;
        }, (err) => {
            if (err && err.status === 409) lock(err);
            throw err;
        }).finally(() => { writing = null; paintStatus(); });
        paintStatus();
        return writing.then(flush);
    }
    function autosave() {
        saveTimer = null;
        if (busy || locked || !dirty) return;
        flush().catch((err) => {
            // Apply and Discard wait on the same write and report it themselves.
            if (busy || !alive) return;
            // Over an open dialog (places are being entered) only the notice; the
            // button next to the status loads the draft again.
            if (stale) { if (document.querySelector('dialog[open]')) toast(changedText((err && err.data) || {}) + ' Aus diesem Fenster wird nichts mehr gespeichert.', 'error'); else changedElsewhere(err && err.data); }
            else if (locked) toast('Ein anderer Benutzer hat den Entwurf übernommen. Deine Änderungen werden nicht mehr gespeichert; öffne den Editor neu.', 'error');
            else schedule(5000);
        });
    }
    const errCode = (err) => (err && err.data && err.data.code) || '';
    // The draft belongs to someone else now, or is no longer the one this window
    // knows (stale; a takeover asks again instead): nothing more is written from here.
    function lock(err, isStale = errCode(err) === 'draft_changed' && !take) {
        locked = true; lockErr = err; stale = isStale; clearTimeout(saveTimer); saveTimer = null;
        if (stale) pointer.cancelDrag();
        freeze(); paintStatus();
    }
    const draftPath = () => '/halls/' + hallId + '/draft';
    const delPath = () => draftPath() + (seenAt ? '?seen_at=' + encodeURIComponent(seenAt) : '');
    const changed = () => hist.length && hist[hpos] !== liveGeom;
    function paintStatus() {
        status.textContent = loadErr ? loadErr
            : stale ? 'Entwurf gesperrt: an anderer Stelle geändert'
                : locked ? 'Entwurf gesperrt: von jemand anderem übernommen'
                    : reading ? 'Bauplan wird gelesen …'
                    : writing ? 'Entwurf wird gespeichert …'
                        : dirty ? 'Entwurf nicht gespeichert'
                            : savedAt ? 'Entwurf gespeichert ' + savedAt.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) + ' Uhr'
                                : hasDraft ? 'Entwurf geladen' : 'Noch keine Änderung';
        status.classList.toggle('bad', !!loadErr || locked || (dirty && !writing));
        reloadBtn.hidden = !(loadErr || stale); reloadBtn.disabled = loading || busy;
        reloadBtn.textContent = stale && !loadErr ? 'Entwurf neu laden' : 'Erneut versuchen';
        const frozen = busy || stale;
        undoBtn.disabled = frozen || hpos <= 0; redoBtn.disabled = frozen || hpos >= hist.length - 1;
        // Not while a building plan is read: it would be missing in what is applied.
        applyBtn.disabled = !ready || busy || locked || reading || !changed();
        // A stale draft is not written to at all, so it is not discarded from here either.
        discardBtn.disabled = !ready || frozen || (!hasDraft && !changed());
    }

    // ---------- drawing ----------
    function redraw() { R.draw(m); markSel(); drawOverlay(); }
    function markSel() {
        if (!sel) return;
        const mark = (q) => svg.querySelectorAll(q).forEach((n) => n.classList.add('is-sel'));
        if (sel.type === 'zones') sel.ids.forEach((id) => mark('.pl-zone[data-zone="' + id + '"]'));
        else if (sel.type === 'edge') mark('.pl-wall[data-edge="' + sel.i + '"]');
        else if (sel.type === 'op') mark('.pl-open[data-edge="' + sel.edge + '"][data-op="' + sel.op + '"]');
    }
    const otext = (x, y, text) => { const t = svgEl('text', { x, y, class: 'pl-otext', 'text-anchor': 'middle', 'font-size': px(12) }); t.textContent = text; return t; };
    function drawOverlay() {
        const g = R.overlay;
        g.replaceChildren();
        const hs = px(5);
        // wall nodes as grab points (on top of the renderer's small ones)
        N().forEach((n, i) => g.append(svgEl('circle', { cx: n.x, cy: n.y, r: px(6), class: 'pl-nodeh' + (sel && sel.type === 'node' && sel.i === i ? ' is-sel' : '') + (chain === i ? ' is-chain' : ''), 'data-node': i })));
        if (tool === 'floor') {
            const F = m.floor;
            F.forEach((p, i) => { const q = F[(i + 1) % F.length]; g.append(svgEl('line', { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: 'pl-fe', 'data-fe': i })); });
            F.forEach((p, i) => g.append(svgEl('rect', { x: p[0] - hs, y: p[1] - hs, width: 2 * hs, height: 2 * hs, class: 'pl-fv' + (sel && sel.type === 'fv' && sel.i === i ? ' is-sel' : ''), 'data-fv': i })));
        }
        const zs = selZones();
        if (zs.length === 1 && tool === 'select') {
            const z = zs[0], c = centre(z);
            const hg = svgEl('g', { transform: 'translate(' + c.x + ' ' + c.y + ') rotate(' + (z.rot || 0) + ')' });
            hg.append(svgEl('line', { x1: 0, y1: -z.h / 2, x2: 0, y2: -z.h / 2 - px(22), class: 'pl-rotline' }));
            hg.append(svgEl('circle', { cx: 0, cy: -z.h / 2 - px(22), r: px(6), class: 'pl-handle pl-rot', 'data-h': 'rot' }));
            [['nw', -1, -1], ['ne', 1, -1], ['se', 1, 1], ['sw', -1, 1]].forEach(([k, sx, sy]) => hg.append(svgEl('rect', { x: sx * z.w / 2 - hs, y: sy * z.h / 2 - hs, width: 2 * hs, height: 2 * hs, class: 'pl-handle', 'data-h': k })));
            g.append(hg);
        }
        if (tool === 'plan' && planShown()) {
            const u = m.underlay;
            g.append(svgEl('rect', { x: u.x, y: u.y, width: u.w, height: u.h, class: 'pl-prev pl-ubox' }));
            [['nw', 0, 0], ['ne', 1, 0], ['se', 1, 1], ['sw', 0, 1]].forEach(([k, fx, fy]) => g.append(svgEl('rect', { x: u.x + fx * u.w - hs, y: u.y + fy * u.h - hs, width: 2 * hs, height: 2 * hs, class: 'pl-handle', 'data-uh': k })));
        }
        guides.forEach((gl) => g.append(svgEl('line', { x1: gl[0], y1: gl[1], x2: gl[2], y2: gl[3], class: 'pl-guide' })));
        if (tool === 'wall' && chain != null && hoverPt && N()[chain]) {
            const a = N()[chain], b = wallTarget(hoverPt, null);
            g.append(svgEl('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: 'pl-prev' }));
            g.append(otext((a.x + b.x) / 2, (a.y + b.y) / 2 - px(8), fmtM(Math.hypot(b.x - a.x, b.y - a.y), 2) + ' m'));
        }
        if (preview && preview.rect) { const r = preview.rect; g.append(svgEl('rect', { x: r.x, y: r.y, width: r.w, height: r.h, class: preview.marquee ? 'pl-marq' : 'pl-prev pl-prevrect' })); if (!preview.marquee) g.append(otext(r.x + r.w / 2, r.y - px(8), fmtM(r.w, 1) + ' × ' + fmtM(r.h, 1) + ' m')); }
        if (measure) {
            const a = measure.a, b = measure.b || (hoverPt ? snapP(hoverPt) : null);
            g.append(svgEl('circle', { cx: a.x, cy: a.y, r: px(4), class: 'pl-measp' }));
            if (b) { g.append(svgEl('line', { x1: a.x, y1: a.y, x2: b.x, y2: b.y, class: 'pl-meas' }), svgEl('circle', { cx: b.x, cy: b.y, r: px(4), class: 'pl-measp' }), otext((a.x + b.x) / 2, (a.y + b.y) / 2 - px(8), fmtM(Math.hypot(b.x - a.x, b.y - a.y), 2) + ' m')); }
        }
    }

    // ---------- tools ----------
    function setTool(t) {
        if (tool === 'wall' && t !== 'wall') endChain();
        tool = t; preview = null; guides = [];
        if (t !== 'measure') measure = null;
        if (t !== 'select' && t !== 'floor') sel = null;
        if (t !== 'floor' && sel && sel.type === 'fv') sel = null;
        root.dataset.tool = t;
        paintRail(); paintOpts(); paintInsp(); redraw();
    }
    function paintRail() {
        rail.replaceChildren(...TOOLS.map(([k, key, lab, tip]) => el('button', { type: 'button', class: 'he-tool' + (tool === k ? ' on' : ''), 'aria-pressed': String(tool === k), title: lab + ' (' + key + ') – ' + tip, 'data-tool': k, onclick: () => setTool(k) },
            el('kbd', {}, key), el('span', {}, lab))));
        hint.textContent = TOOLS.find((t) => t[0] === tool)[3];
    }
    const seg = (items, cur, pick) => el('div', { class: 'hv-overlay', role: 'group' }, ...items.map(([k, lab]) => el('button', { type: 'button', class: 'hv-seg-btn' + (cur === k ? ' on' : ''), 'aria-pressed': String(cur === k), onclick: () => pick(k) }, lab)));
    function paintOpts() {
        optBar.replaceChildren();
        if (tool === 'wall') optBar.append(seg(Object.entries(WALLS).map(([k, d]) => [k, d.label]), opt.wall, (k) => { opt.wall = k; paintOpts(); }));
        else if (tool === 'open') optBar.append(seg(Object.entries(OPENINGS).map(([k, d]) => [k, d.label]), opt.open, (k) => { opt.open = k; paintOpts(); }));
        else if (tool === 'zone') optBar.append(seg(ZONE_KINDS.map((k) => [k, ZONES[k].label]), opt.zone, (k) => { opt.zone = k; paintOpts(); }));
        else if (tool === 'floor') optBar.append(el('div', { class: 'hv-overlay' },
            el('button', { type: 'button', class: 'hv-seg-btn he-rect', onclick: rectHall }, 'Rechteck-Halle …'),
            el('button', { type: 'button', class: 'hv-seg-btn', onclick: floorFromWalls }, 'An Wände anpassen')));
    }
    // Where the next wall point goes: an existing node nearby, else the grid, held
    // straight when the line is nearly horizontal or vertical (Alt: free).
    function wallTarget(w, ev) {
        const near = nodeNear(w, 10, -1);
        if (near >= 0 && near !== chain) return { x: N()[near].x, y: N()[near].y, node: near };
        const p = snapP(w, ev);
        if (chain != null && N()[chain] && !(ev && ev.altKey)) {
            const a = N()[chain], dx = Math.abs(p.x - a.x), dy = Math.abs(p.y - a.y);
            if (dy < dx * 0.12) p.y = a.y; else if (dx < dy * 0.12) p.x = a.x;
        }
        return p;
    }
    function addWallPoint(w, ev) {
        const t = wallTarget(w, ev);
        if (chain != null && N()[chain] && Math.hypot(t.x - N()[chain].x, t.y - N()[chain].y) < 0.05) { endChain(); return; }
        let idx = t.node;
        if (idx == null) { N().push({ x: t.x, y: t.y }); idx = N().length - 1; }
        if (chain != null && chain !== idx && !E().some((e) => (e.a === chain && e.b === idx) || (e.a === idx && e.b === chain))) {
            E().push({ a: chain, b: idx, kind: opt.wall, thick: WALLS[opt.wall].thick, ops: [] });
        }
        const closing = t.node != null && chain != null;
        chain = closing ? null : idx;
        if (E().length || closing) commit(); else redraw();
    }
    function endChain() { if (chain == null) return; chain = null; pruneNodes(); redraw(); }
    function addOpening(ei, w) {
        const e = E()[ei], a = N()[e.a], b = N()[e.b], len = edgeLen(e);
        if (len < 0.4) return;
        const t = ((w.x - a.x) * (b.x - a.x) + (w.y - a.y) * (b.y - a.y)) / (len * len);
        const width = Math.min(OPENINGS[opt.open].w, r2(len * 0.9)), hp = width / len / 2;
        const o = { c: Math.max(hp, Math.min(1 - hp, t)), w: width, kind: opt.open };
        if (!opFree(e, o, o.c)) { toast('Hier ist kein Platz: Die Öffnung würde eine andere überschneiden.', 'error'); return; }
        e.ops.push(o);
        sel = { type: 'op', edge: ei, op: e.ops.length - 1 };
        commit();
    }
    async function generatePlaces(r) {
        const used = new Set(m.zones.filter((z) => z.kind === 'stell' && z.name).map((z) => z.name));
        const prefix = 'ABCDEFGHJKLMNPQRSTUVWXYZ'.split('').find((ch) => ![...used].some((n) => n.startsWith(ch))) || 'P';
        let made = null;
        await app.formModal({
            title: 'Plätze erzeugen · ' + fmtM(r.w) + ' × ' + fmtM(r.h) + ' m', submitLabel: 'Erzeugen',
            fields: [
                { name: 'cols', label: 'Plätze nebeneinander', type: 'number', step: '1', min: 1, max: 80, value: Math.max(1, Math.round(r.w / 3)) },
                { name: 'rows', label: 'Reihen', type: 'number', step: '1', min: 1, max: 20, value: Math.max(1, Math.round(r.h / 6.5)) },
                { name: 'prefix', label: 'Buchstabe vor der Nummer', type: 'text', value: prefix, help: 'Ergibt zum Beispiel ' + prefix + '1, ' + prefix + '2 …' },
                { name: 'start', label: 'Erste Nummer', type: 'number', step: '1', min: 0, value: 1 },
            ],
            save: async (d) => {
                const cols = Math.round(Number(d.cols)), rows = Math.round(Number(d.rows)), start = Math.round(Number(d.start)), pre = String(d.prefix || '').trim().slice(0, 8);
                if (!(cols >= 1 && cols <= 80 && rows >= 1 && rows <= 20) || !(start >= 0)) throw new Error('Anzahl und Nummer prüfen');
                const names = []; for (let i = 0; i < cols * rows; i++) names.push(pre + (start + i));
                const clash = names.find((n) => used.has(n));
                if (clash) throw new Error('Platz ' + clash + ' gibt es schon. Anderen Buchstaben oder andere Startnummer wählen.');
                const w = r.w / cols, h = r.h / rows;
                if (Math.min(w, h) < 0.5) throw new Error('Die Plätze würden schmaler als 0,5 m.');
                made = [];
                for (let ry = 0; ry < rows; ry++) for (let cx = 0; cx < cols; cx++) made.push({ id: newId(), kind: 'stell', x: r2(r.x + cx * w), y: r2(r.y + ry * h), w: r2(w), h: r2(h), rot: 0, name: names[ry * cols + cx] });
            },
        });
        if (!made) return;
        m.zones.push(...made);
        sel = { type: 'zones', ids: new Set(made.map((z) => z.id)) };
        setTool('select');
        commit();
        toast(made.length + (made.length === 1 ? ' Platz erzeugt' : ' Plätze erzeugt'), 'success');
    }
    async function rectHall() {
        const b = layoutBounds({ ...m, spots: [], zones: [] });
        let made = false;
        await app.formModal({
            title: 'Rechteck-Halle', submitLabel: 'Anlegen',
            fields: [
                { name: 'w', label: 'Breite (m)', type: 'number', step: '0.1', min: 2, max: 500, value: r2(b.w) || 20 },
                { name: 'h', label: 'Tiefe (m)', type: 'number', step: '0.1', min: 2, max: 500, value: r2(b.h) || 12 },
                { name: 'walls', label: 'Außenwände neu setzen (vorhandene Wände werden ersetzt)', type: 'checkbox', value: E().length <= 4 },
            ],
            save: async (d) => {
                const w = Number(d.w), h = Number(d.h);
                if (!(w >= 2 && h >= 2)) throw new Error('Breite und Tiefe ab 2 m');
                m.floor = [[0, 0], [w, 0], [w, h], [0, h]];
                if (d.walls) {
                    m.walls = { nodes: m.floor.map(([x, y]) => ({ x, y })), edges: [0, 1, 2, 3].map((i) => ({ a: i, b: (i + 1) % 4, kind: 'wall_ext', thick: WALLS.wall_ext.thick, ops: i === 2 ? [{ c: 0.5, w: Math.min(3, r2(w * 0.5)), kind: 'gate' }] : [] })) };
                }
                sel = null; made = true;
            },
        });
        if (made) { commit(); fit(); }
    }
    // The floor follows the outside outline of the walls. Inner walls (a partition, a
    // wall that branches off) and walls that end freely do not change it.
    function floorFromWalls() {
        if (E().length < 3) { toast('Dafür braucht es mindestens drei Wände.', 'error'); return; }
        const res = wallOutline(m.walls);
        if (res.error) { toast(res.error, 'error'); return; }
        const pts = res.pts;
        // A closed walk whose walls cross is no outline: the floor would fall into
        // lobes, with an area that still passes the check before applying.
        if (crossing(pts)) { toast('Die Wände kreuzen sich. Der Boden bleibt, wie er ist.', 'error'); return; }
        m.floor = pts;
        commit();
        toast('Boden an die Wände angepasst', 'success');
    }
    // Whether two sides of a closed outline that share no corner cross or touch.
    function crossing(pts) {
        const n = pts.length;
        const turn = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
        const within = (a, b, c) => Math.min(a[0], b[0]) <= c[0] && c[0] <= Math.max(a[0], b[0]) && Math.min(a[1], b[1]) <= c[1] && c[1] <= Math.max(a[1], b[1]);
        for (let i = 0; i < n; i++) {
            for (let j = i + 2; j < n; j++) {
                if (i === 0 && j === n - 1) continue;
                const a = pts[i], b = pts[i + 1], c = pts[j], d = pts[(j + 1) % n];
                const t1 = turn(a, b, c), t2 = turn(a, b, d), t3 = turn(c, d, a), t4 = turn(c, d, b);
                if (t1 !== t2 && t3 !== t4) return true;
                if ((!t1 && within(a, b, c)) || (!t2 && within(a, b, d)) || (!t3 && within(c, d, a)) || (!t4 && within(c, d, b))) return true;
            }
        }
        return false;
    }

    // Snap a box (or a point with x0 = x1) against the edges and centres of everything else.
    function smart(b, skipIds, skipNode = -1) {
        const xs = [], ys = [], tol = px(7);
        m.zones.forEach((z) => { if (skipIds && skipIds.has(z.id)) return; const o = bbox(z); xs.push(o.x0, o.cx, o.x1); ys.push(o.y0, o.cy, o.y1); });
        N().forEach((n, i) => { if (i !== skipNode) { xs.push(n.x); ys.push(n.y); } });
        m.floor.forEach((p) => { xs.push(p[0]); ys.push(p[1]); });
        const best = (cands, mine) => { let out = null; for (const c of cands) for (const v of mine) { const d = c - v; if (Math.abs(d) < tol && (!out || Math.abs(d) < Math.abs(out.d))) out = { d, at: c }; } return out; };
        const bx = best(xs, b.x0 === b.x1 ? [b.x0] : [b.x0, b.cx, b.x1]), by = best(ys, b.y0 === b.y1 ? [b.y0] : [b.y0, b.cy, b.y1]);
        const ext = layoutBounds({ ...m, spots: [] });
        guides = [];
        if (bx) guides.push([bx.at, ext.y0 - 2, bx.at, ext.y1 + 2]);
        if (by) guides.push([ext.x0 - 2, by.at, ext.x1 + 2, by.at]);
        return { dx: bx ? bx.d : 0, dy: by ? by.d : 0 };
    }

    // ---------- building plan ----------
    const planShown = () => hasUnderlay(m) && !m.underlay.hidden;
    const planInput = el('input', { type: 'file', class: 'he-planfile', accept: 'image/png,image/jpeg,image/webp,.dxf', 'aria-label': 'Bauplan-Datei' });
    planInput.hidden = true;
    root.append(planInput);
    planInput.addEventListener('change', async () => {
        const file = planInput.files && planInput.files[0];
        if (!file || reading) return;
        const refused = () => toast(locked && !stale ? 'Der Bauplan wurde nicht hinterlegt: ein anderer Benutzer hat den Entwurf übernommen.' : 'Der Bauplan wurde nicht hinterlegt. Bitte versuche es noch einmal.', 'error');
        // The review shows what is about to be published: nothing is added behind it.
        if (checking || busy || locked || document.querySelector('dialog[open]')) { planInput.value = ''; refused(); return; }
        reading = true; paintInsp(); paintStatus();
        try {
            const b = layoutBounds({ ...m, spots: [], zones: [], walls: { nodes: [], edges: [] } });
            const u = await readUnderlay(file, { x: b.x0, y: b.y0, w: b.w, h: b.h });
            if (!alive) { toast('Der Bauplan wurde nicht hinterlegt, weil du den Editor vorher verlassen hast.', 'error'); return; }
            if (!ready || busy || locked) { refused(); return; }
            if (new TextEncoder().encode(JSON.stringify(layoutOut({ ...m, underlay: u }))).length > MAX_LAYOUT) throw new Error('Der Grundriss wird mit diesem Bauplan zu groß zum Speichern. Bitte einen kleineren verwenden.');
            // A drag still running holds the plan as it was: called off later, it would bring that back.
            pointer.cancelDrag();
            m.underlay = u;
            commit();
            toast('Bauplan hinterlegt. Jetzt so ziehen, dass er zu den Wänden passt.', 'success');
        } catch (err) { if (alive) toast((err && err.message) || 'Der Bauplan konnte nicht gelesen werden.', 'error'); }
        // Emptied only now (some browsers drop the file with it), so that the same file can be chosen again.
        finally { reading = false; planInput.value = ''; if (alive) { paintInsp(); paintStatus(); } }
    });
    function dragPlan(w, corner) {
        const back = keep(), u = m.underlay, o = { x: u.x, y: u.y, w: u.w, h: u.h };
        const place = !corner ? (e2, w2) => { u.x = r2(o.x + w2.x - w.x); u.y = r2(o.y + w2.y - w.y); }
            : (e2, w2) => {
                const sx = corner.includes('e') ? 1 : -1, sy = corner.includes('s') ? 1 : -1;
                let nw = o.w + sx * (w2.x - w.x), nh = o.h + sy * (w2.y - w.y);
                if (e2.altKey) { nw = Math.max(0.5, nw); nh = Math.max(0.5, nh); }
                // In proportion: the corner stays on the diagonal, at the point nearest to the
                // pointer. So a drag along one edge alone makes the plan larger and smaller too.
                else { const k = Math.max((nw * o.w + nh * o.h) / (o.w * o.w + o.h * o.h), 0.5 / Math.min(o.w, o.h)); nw = o.w * k; nh = o.h * k; }
                u.w = r2(nw); u.h = r2(nh);
                // The corner across stays where it is.
                u.x = r2(sx > 0 ? o.x : o.x + o.w - u.w); u.y = r2(sy > 0 ? o.y : o.y + o.h - u.h);
            };
        return { move(e2, w2) { place(e2, w2); redraw(); paintInsp(); }, end() { commit(); }, cancel() { back(); redraw(); paintInsp(); } };
    }

    const pointer = bindPointer(svg, cam, {
        hover(ev, w) { if (tool === 'wall' || tool === 'measure') { hoverPt = w; drawOverlay(); } },
        tap(ev, w, t) {
            if (!ready) return;
            const ds = t.dataset || {};
            if (tool === 'wall') { addWallPoint(w, ev); return; }
            if (tool === 'measure') { const p = snapP(w, ev); measure = !measure || measure.b ? { a: p } : { ...measure, b: p }; drawOverlay(); return; }
            if (tool === 'open') { const h = R.hit(t); if (h.edge != null && h.op == null) addOpening(h.edge, w); else toast('Zum Einsetzen auf eine Wand klicken.', ''); return; }
            if (tool === 'floor') {
                if (ds.fv != null) sel = { type: 'fv', i: Number(ds.fv) };
                else if (ds.fe != null) { const i = Number(ds.fe), p = snapP(w, ev); m.floor.splice(i + 1, 0, [p.x, p.y]); sel = { type: 'fv', i: i + 1 }; commit(); return; }
                else sel = null;
                redraw(); paintInsp(); return;
            }
            if (tool !== 'select') return;
            const h = ds.node != null ? { node: Number(ds.node) } : R.hit(t);
            if (h.zone) {
                if (ev.shiftKey && sel && sel.type === 'zones') { if (sel.ids.has(h.zone.id)) sel.ids.delete(h.zone.id); else sel.ids.add(h.zone.id); if (!sel.ids.size) sel = null; }
                else sel = { type: 'zones', ids: new Set([h.zone.id]) };
            } else if (h.node != null) sel = { type: 'node', i: h.node };
            else if (h.op != null) sel = { type: 'op', edge: h.edge, op: h.op };
            else if (h.edge != null) sel = { type: 'edge', i: h.edge };
            else sel = null;
            redraw(); paintInsp();
        },
        // The panel shows at once what the drag has picked up: its controls act on the selection.
        dragStart(ev, w, t) { const was = sel, drag = this.pick(ev, w, t); if (sel !== was) paintInsp(); return drag; },
        pick(ev, w, t) {
            if (!ready) return null;
            const ds = t.dataset || {};
            const done = () => { guides = []; preview = null; commit(); };
            const undoDrag = () => { const back = keep(); return () => { back(); guides = []; preview = null; redraw(); paintInsp(); }; };
            if (tool === 'zone' || tool === 'places') {
                const a = snapP(w, ev);
                return {
                    move(e2, w2) { const b = snapP(w2, e2); preview = { rect: { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) } }; drawOverlay(); },
                    end() {
                        const r = preview && preview.rect; preview = null;
                        if (!r || r.w < 0.3 || r.h < 0.3) { drawOverlay(); return; }
                        if (tool === 'places') { drawOverlay(); generatePlaces(r); return; }
                        const z = { id: newId(), kind: opt.zone, x: r2(r.x), y: r2(r.y), w: r2(r.w), h: r2(r.h), rot: 0, name: '' };
                        m.zones.push(z); sel = { type: 'zones', ids: new Set([z.id]) }; commit();
                    },
                    cancel() { preview = null; drawOverlay(); },
                };
            }
            if (tool === 'floor') {
                if (ds.fv == null) return null;
                const i = Number(ds.fv), own = m.floor[i], cancel = undoDrag(); sel = { type: 'fv', i };
                return { move(e2, w2) { const p = snapP(w2, e2), s = e2.altKey ? { dx: 0, dy: 0 } : smart({ x0: p.x, x1: p.x, cx: p.x, y0: p.y, y1: p.y, cy: p.y }, null); own[0] = r2(p.x + s.dx); own[1] = r2(p.y + s.dy); redraw(); }, end: done, cancel };
            }
            if (tool === 'plan') return planShown() ? dragPlan(w, ds.uh) : null;
            if (tool !== 'select') return null;
            const cancel = undoDrag();
            if (ds.h) {
                const z = selZones()[0];
                if (!z) return null;
                if (ds.h === 'rot') {
                    return { move(e2, w2) { const c = centre(z); let a = Math.atan2(w2.y - c.y, w2.x - c.x) * 180 / Math.PI + 90; const st = e2.shiftKey ? 45 : (e2.altKey ? 1 : 5); a = Math.round(a / st) * st; z.rot = ((a % 360) + 360) % 360; redraw(); paintInsp(); }, end: done, cancel };
                }
                const sx = ds.h.includes('e') ? 1 : -1, sy = ds.h.includes('s') ? 1 : -1, c0 = centre(z), rot = (z.rot || 0) * Math.PI / 180;
                const fixed = { x: -sx * z.w / 2, y: -sy * z.h / 2 };
                return {
                    move(e2, w2) {
                        const p = snapP(w2, e2), dx = p.x - c0.x, dy = p.y - c0.y;
                        const lx = dx * Math.cos(-rot) - dy * Math.sin(-rot), ly = dx * Math.sin(-rot) + dy * Math.cos(-rot);
                        const nw = Math.max(0.1, Math.abs(lx - fixed.x)), nh = Math.max(0.1, Math.abs(ly - fixed.y));
                        const mx = (lx + fixed.x) / 2, my = (ly + fixed.y) / 2;
                        const cx = c0.x + mx * Math.cos(rot) - my * Math.sin(rot), cy = c0.y + mx * Math.sin(rot) + my * Math.cos(rot);
                        z.w = r2(nw); z.h = r2(nh); z.x = r2(cx - nw / 2); z.y = r2(cy - nh / 2);
                        redraw(); paintInsp();
                    },
                    end: done, cancel,
                };
            }
            const h = ds.node != null ? { node: Number(ds.node) } : R.hit(t);
            if (h.zone) {
                if (!(sel && sel.type === 'zones' && sel.ids.has(h.zone.id))) sel = { type: 'zones', ids: new Set([h.zone.id]) };
                const zs = selZones(), start = zs.map((z) => ({ z, x: z.x, y: z.y })), lead = start.find((s) => s.z === h.zone);
                return {
                    move(e2, w2) {
                        let dx = snapV(lead.x + (w2.x - w.x), e2) - lead.x, dy = snapV(lead.y + (w2.y - w.y), e2) - lead.y;
                        guides = [];
                        if (!e2.altKey) { const s = smart(bbox({ ...lead.z, x: lead.x + dx, y: lead.y + dy }), sel.ids); dx += s.dx; dy += s.dy; }
                        start.forEach((s) => { s.z.x = r2(s.x + dx); s.z.y = r2(s.y + dy); });
                        redraw();
                    },
                    end: done, cancel,
                };
            }
            if (h.node != null) {
                sel = { type: 'node', i: h.node };
                const own = cornersOn(h.node);
                return { move(e2, w2) { const p = snapP(w2, e2), s = e2.altKey ? { dx: 0, dy: 0 } : smart({ x0: p.x, x1: p.x, cx: p.x, y0: p.y, y1: p.y, cy: p.y }, null, h.node); moveNode(h.node, r2(p.x + s.dx), r2(p.y + s.dy), own); redraw(); }, end() { mergeNode(h.node); done(); }, cancel };
            }
            if (h.op != null) {
                sel = { type: 'op', edge: h.edge, op: h.op };
                const e = E()[h.edge], o = e.ops[h.op];
                return { move(e2, w2) { const a = N()[e.a], b = N()[e.b], len = edgeLen(e), hp = o.w / len / 2; const tt = ((w2.x - a.x) * (b.x - a.x) + (w2.y - a.y) * (b.y - a.y)) / (len * len); const c = Math.max(hp, Math.min(1 - hp, Math.round(tt * len * 20) / 20 / len)); if (opFree(e, o, c)) o.c = c; redraw(); }, end: done, cancel };
            }
            if (h.edge != null) {
                sel = { type: 'edge', i: h.edge };
                const e = E()[h.edge], a0 = { ...N()[e.a] }, b0 = { ...N()[e.b] }, ca = cornersOn(e.a), cb = cornersOn(e.b);
                return { move(e2, w2) { const dx = snapV(w2.x - w.x, e2), dy = snapV(w2.y - w.y, e2); moveNode(e.a, r2(a0.x + dx), r2(a0.y + dy), ca); moveNode(e.b, r2(b0.x + dx), r2(b0.y + dy), cb); redraw(); }, end: done, cancel };
            }
            if (ev.shiftKey) {
                return {
                    move(e2, w2) { preview = { marquee: true, rect: { x: Math.min(w.x, w2.x), y: Math.min(w.y, w2.y), w: Math.abs(w2.x - w.x), h: Math.abs(w2.y - w.y) } }; drawOverlay(); },
                    end() { const r = preview && preview.rect; preview = null; if (r) { const ids = m.zones.filter((z) => { const c = centre(z); return c.x >= r.x && c.x <= r.x + r.w && c.y >= r.y && c.y <= r.y + r.h; }).map((z) => z.id); sel = ids.length ? { type: 'zones', ids: new Set(ids) } : null; } redraw(); paintInsp(); },
                    cancel() { preview = null; drawOverlay(); },
                };
            }
            return null;
        },
    });
    // A node dropped onto another becomes that node: walls join there.
    function mergeNode(i) {
        const n = N()[i], j = N().findIndex((o, k) => k !== i && Math.hypot(o.x - n.x, o.y - n.y) < 0.03);
        if (j < 0) return;
        m.walls.edges = E().map((e) => ({ ...e, a: e.a === i ? j : e.a, b: e.b === i ? j : e.b })).filter((e, k, all) => e.a !== e.b && all.findIndex((o) => (o.a === e.a && o.b === e.b) || (o.a === e.b && o.b === e.a)) === k);
        removeNode(i);
        sel = null;
    }

    // ---------- inspector ----------
    const field = (label, control, unit) => el('label', { class: 'he-field' }, el('span', { class: 'he-flab' }, label), control, unit ? el('span', { class: 'he-unit' }, unit) : null);
    // A text field reports its change while the focus is on its way to the next field. Drawn
    // anew right then, the panel would lose that field; so it is drawn once the focus is there.
    const inField = (fn) => { onTheWay = true; try { fn(); } finally { onTheWay = false; } };
    function numIn(value, onChange, { step = 0.1, min = null, max = null, digits = 2 } = {}) {
        const i = el('input', { type: 'number', class: 'he-num', step: String(step), inputmode: 'decimal' });
        const show = () => { i.value = String(Math.round(value * 10 ** digits) / 10 ** digits); };
        show();
        i.addEventListener('change', () => {
            const v = Number(String(i.value).replace(',', '.'));
            if (i.value === '' || !Number.isFinite(v) || (min != null && v < min) || (max != null && v > max)) { show(); return; }
            inField(() => onChange(v));
        });
        return i;
    }
    function selIn(options, value, onChange) {
        const s = el('select', { class: 'he-sel' }, ...options.map(([k, lab]) => { const o = el('option', { value: k }, lab); if (k === value) o.selected = true; return o; }));
        s.addEventListener('change', () => onChange(s.value));
        return s;
    }
    const ibtn = (label, fn, cls = '') => el('button', { type: 'button', class: 'btn btn-sm ' + cls, onclick: fn }, label);
    const head = (title, sub) => el('div', { class: 'he-ihead' }, el('h3', {}, title), sub ? el('p', {}, sub) : null);
    // With the pointer on its way to a control of the panel, the draw waits for its release too:
    // a button replaced between press and release gets no click. A select that has got the focus
    // by then has its list open, so there it waits until the select is left; a choice made in it
    // draws at once. due: a draw is waited for. Whatever draws the panel first settles that.
    let pressed = null, due = false;
    const drawLater = () => setTimeout(() => { if (alive && due) paintInsp(); });
    const onPress = (e) => {
        pressed = insp.contains(e.target) ? { id: e.pointerId, box: e.target.closest('select') } : null;
        if (!svg.contains(e.target)) inField(() => pointer.cancelDrag());
        // A finger does not take the focus from a field, so what was typed there would be lost
        // with the panel. It counts from now on, before anything on the plan is picked up.
        else if (insp.contains(document.activeElement)) document.activeElement.blur();
        if (due && !pressed) drawLater(); // it was waiting for another finger
    };
    const onRelease = (e) => {
        if (!pressed || pressed.id !== e.pointerId) return;
        const open = pressed.box && document.activeElement === pressed.box;
        pressed = null;
        if (due && !open) drawLater();
    };
    insp.addEventListener('focusout', (e) => {
        // The release of a press that opens a list does not always arrive.
        if (pressed && pressed.box === e.target) pressed = null;
        if (due && !pressed) drawLater();
    });
    document.addEventListener('pointerdown', onPress, true);
    for (const t of ['pointerup', 'pointercancel']) document.addEventListener(t, onRelease, true);
    function paintInsp(now = false) {
        due = !now && onTheWay;
        if (!due) { pressed = null; keepFocus(insp, drawInsp); } else if (!pressed) drawLater();
    }
    function drawInsp() {
        insp.replaceChildren();
        const add = (...k) => insp.append(...k.filter(Boolean));
        const zs = selZones();
        if (tool === 'plan') {
            const has = hasUnderlay(m), u = has ? m.underlay : null;
            const load = ibtn(reading ? 'Wird gelesen …' : has ? 'Anderen Bauplan laden …' : 'Bild oder DXF laden …', () => planInput.click(), 'he-planload' + (has ? '' : ' btn-primary'));
            load.disabled = reading;
            add(head('Bauplan', has ? (u.href ? 'Bild' : 'DXF-Zeichnung') + ' unter dem Grundriss' : 'Noch keiner hinterlegt'));
            if (has) {
                const show = el('input', { type: 'checkbox' }); show.checked = !u.hidden;
                show.addEventListener('change', () => { if (show.checked) delete u.hidden; else u.hidden = true; commit(); });
                const op = el('input', { type: 'range', class: 'he-range', min: '10', max: '100', step: '5' }); op.value = String(Math.round(u.opacity * 100));
                op.addEventListener('input', () => { u.opacity = Number(op.value) / 100; redraw(); });
                op.addEventListener('change', () => commit());
                const size = (key, other) => (v) => { const k = v / u[key]; u[key] = r2(v); u[other] = Math.max(0.1, r2(u[other] * k)); commit(); };
                add(el('label', { class: 'hv-check' }, show, ' Im Editor zeigen'), field('Deckkraft', op),
                    el('div', { class: 'he-grid2' },
                        field('X', numIn(u.x, (v) => { u.x = r2(v); commit(); }), 'm'), field('Y', numIn(u.y, (v) => { u.y = r2(v); commit(); }), 'm'),
                        field('Breite', numIn(u.w, size('w', 'h'), { min: 0.5, max: 2000 }), 'm'), field('Tiefe', numIn(u.h, size('h', 'w'), { min: 0.5, max: 2000 }), 'm')));
            }
            add(el('div', { class: 'he-acts' }, load, has ? ibtn('Entfernen', () => { m.underlay = null; commit(); }, 'he-del') : null),
                el('p', { class: 'he-note' }, 'Der Bauplan hilft beim Nachzeichnen der Wände und ist nur hier im Editor zu sehen. Mit dem Werkzeug Messen (M) prüfst du eine bekannte Länge.'));
        } else if (zs.length === 1) {
            const z = zs[0], isStell = z.kind === 'stell';
            const kinds = ZONE_KINDS.concat(ZONE_KINDS.includes(z.kind) ? [] : [z.kind]).map((k) => [k, ZONES[k].label]);
            const name = el('input', { type: 'text', class: 'he-text', maxlength: '40', value: z.name || '', placeholder: isStell ? 'z. B. A12' : 'optional' });
            const warn = el('p', { class: 'he-warn' });
            warn.hidden = true;
            name.addEventListener('change', () => inField(() => {
                const v = name.value.trim();
                if (isStell && v && m.zones.some((o) => o !== z && o.kind === 'stell' && o.name === v)) { warn.textContent = 'Platz ' + v + ' gibt es schon.'; warn.hidden = false; name.value = z.name || ''; return; }
                z.name = v; commit();
            }));
            add(head(ZONES[z.kind].label, isStell ? (z.name ? 'Nummerierter Platz' : 'Stellfläche ohne Nummer') : (ZONES[z.kind].blocking ? 'Hier darf kein Gefährt stehen' : 'Markierung')),
                field('Art', selIn(kinds, z.kind, (k) => { z.kind = k; commit(); })),
                field(isStell ? 'Platznummer' : 'Name', name), warn,
                el('div', { class: 'he-grid2' },
                    field('X', numIn(z.x, (v) => { z.x = v; commit(); }), 'm'), field('Y', numIn(z.y, (v) => { z.y = v; commit(); }), 'm'),
                    field('Breite', numIn(z.w, (v) => { z.w = v; commit(); }, { min: 0.05 }), 'm'), field('Tiefe', numIn(z.h, (v) => { z.h = v; commit(); }, { min: 0.05 }), 'm')),
                field('Drehung', numIn(z.rot || 0, (v) => { z.rot = ((v % 360) + 360) % 360; commit(); }, { step: 5, digits: 0 }), '°'),
                el('div', { class: 'he-acts' }, ibtn('Duplizieren', duplicate), ibtn('Löschen', removeSel, 'he-del')));
        } else if (zs.length > 1) {
            const al = (fn) => () => { fn(); commit(); };
            const bs = () => zs.map((z) => ({ z, b: bbox(z) }));
            const mv = (key, target) => bs().forEach(({ z, b }) => { if (key === 'x') z.x = r2(z.x + target(b)); else z.y = r2(z.y + target(b)); });
            const ext = () => { const all = bs().map((o) => o.b); return { x0: Math.min(...all.map((b) => b.x0)), x1: Math.max(...all.map((b) => b.x1)), y0: Math.min(...all.map((b) => b.y0)), y1: Math.max(...all.map((b) => b.y1)) }; };
            const spread = (axis) => { const list = bs().sort((p, q) => (axis === 'x' ? p.b.cx - q.b.cx : p.b.cy - q.b.cy)); if (list.length < 3) return; const a = axis === 'x' ? list[0].b.cx : list[0].b.cy, b = axis === 'x' ? list[list.length - 1].b.cx : list[list.length - 1].b.cy; list.forEach((o, i) => { const want = a + (b - a) * i / (list.length - 1); if (axis === 'x') o.z.x = r2(o.z.x + want - o.b.cx); else o.z.y = r2(o.z.y + want - o.b.cy); }); };
            add(head(zs.length + ' Flächen', 'Ausrichten und verteilen'),
                el('div', { class: 'he-acts' },
                    ibtn('Links', al(() => { const e = ext(); mv('x', (b) => e.x0 - b.x0); })), ibtn('Mitte', al(() => { const e = ext(); mv('x', (b) => (e.x0 + e.x1) / 2 - b.cx); })), ibtn('Rechts', al(() => { const e = ext(); mv('x', (b) => e.x1 - b.x1); }))),
                el('div', { class: 'he-acts' },
                    ibtn('Oben', al(() => { const e = ext(); mv('y', (b) => e.y0 - b.y0); })), ibtn('Mittig', al(() => { const e = ext(); mv('y', (b) => (e.y0 + e.y1) / 2 - b.cy); })), ibtn('Unten', al(() => { const e = ext(); mv('y', (b) => e.y1 - b.y1); }))),
                el('div', { class: 'he-acts' }, ibtn('Waagrecht verteilen', al(() => spread('x'))), ibtn('Senkrecht verteilen', al(() => spread('y')))),
                el('div', { class: 'he-acts' }, ibtn('Löschen', removeSel, 'he-del')));
        } else if (sel && sel.type === 'edge' && E()[sel.i]) {
            const e = E()[sel.i], len = edgeLen(e);
            add(head(WALLS[e.kind].label, fmtM(len, 2) + ' m lang'),
                field('Art', selIn(Object.entries(WALLS).map(([k, d]) => [k, d.label]), e.kind, (k) => { e.kind = k; e.thick = WALLS[k].thick; commit(); })),
                field('Länge', numIn(len, (v) => { const a = N()[e.a], b = N()[e.b], f = v / edgeLen(e); moveNode(e.b, r2(a.x + (b.x - a.x) * f), r2(a.y + (b.y - a.y) * f)); commit(); }, { min: 0.1 }), 'm'),
                field('Stärke', numIn(e.thick, (v) => { e.thick = v; commit(); }, { step: 0.01, min: 0.03, max: 1.5, digits: 3 }), 'm'),
                el('p', { class: 'he-note' }, e.ops.length ? e.ops.length + (e.ops.length === 1 ? ' Öffnung' : ' Öffnungen') + ' in dieser Wand.' : 'Mit dem Werkzeug Öffnung (T) Tor, Tür oder Fenster einsetzen.'),
                el('div', { class: 'he-acts' }, ibtn('Löschen', removeSel, 'he-del')));
        } else if (sel && sel.type === 'op' && E()[sel.edge] && E()[sel.edge].ops[sel.op]) {
            const e = E()[sel.edge], o = e.ops[sel.op], len = edgeLen(e);
            add(head(OPENINGS[o.kind].label, 'in ' + WALLS[e.kind].label),
                field('Art', selIn(Object.entries(OPENINGS).map(([k, d]) => [k, d.label]), o.kind, (k) => { o.kind = k; commit(); })),
                field('Breite', numIn(o.w, (v) => { o.w = Math.min(v, r2(len * 0.98)); const hp = o.w / len / 2; o.c = Math.max(hp, Math.min(1 - hp, o.c)); commit(); }, { min: 0.3 }), 'm'),
                field('Abstand vom Wandanfang', numIn(o.c * len - o.w / 2, (v) => { const hp = o.w / len / 2; o.c = Math.max(hp, Math.min(1 - hp, (v + o.w / 2) / len)); commit(); }, { min: 0 }), 'm'),
                o.kind === 'door' ? el('div', { class: 'he-acts' }, ibtn('Anschlag wechseln', () => { if (o.hinge) delete o.hinge; else o.hinge = 1; commit(); }), ibtn('Andere Seite', () => { if (o.side === -1) delete o.side; else o.side = -1; commit(); })) : null,
                el('div', { class: 'he-acts' }, ibtn('Löschen', removeSel, 'he-del')));
        } else if (sel && sel.type === 'node' && N()[sel.i]) {
            const n = N()[sel.i];
            add(head('Wandpunkt', E().filter((e) => e.a === sel.i || e.b === sel.i).length + ' Wände treffen sich hier'),
                el('div', { class: 'he-grid2' }, field('X', numIn(n.x, (v) => { moveNode(sel.i, v, n.y); commit(); }), 'm'), field('Y', numIn(n.y, (v) => { moveNode(sel.i, n.x, v); commit(); }), 'm')),
                el('div', { class: 'he-acts' }, ibtn('Löschen', removeSel, 'he-del')));
        } else if (sel && sel.type === 'fv' && m.floor[sel.i]) {
            const p = m.floor[sel.i];
            add(head('Eckpunkt des Bodens', m.floor.length + ' Eckpunkte'),
                el('div', { class: 'he-grid2' }, field('X', numIn(p[0], (v) => { p[0] = v; commit(); }), 'm'), field('Y', numIn(p[1], (v) => { p[1] = v; commit(); }), 'm')),
                el('div', { class: 'he-acts' }, ibtn('Löschen', removeSel, 'he-del')));
        } else {
            const pl = places(m), area = polyArea(m.floor);
            add(head('Halle', fmtM(area, 0) + ' m² Boden · ' + pl.total + (pl.total === 1 ? ' Platz' : ' Plätze') + ' · ' + m.spots.length + (m.spots.length === 1 ? ' Gefährt' : ' Gefährte')),
                field('Torhöhe', numIn(m.tor, (v) => { m.tor = v; commit(); }, { min: 0.5, max: 20 }), 'm'),
                field('Bodenlast', numIn(m.load, (v) => { m.load = v; commit(); }, { min: 0.1, max: 100 }), 't'),
                field('Wandmaß bezieht sich auf', selIn([['axis', 'Wandachse'], ['inner', 'Innenkante'], ['outer', 'Außenkante']], m.wallRef, (k) => { m.wallRef = k; commit(); })),
                el('div', { class: 'he-acts' }, ibtn('Rechteck-Halle …', rectHall), ibtn('Boden an Wände anpassen', floorFromWalls)),
                el('p', { class: 'he-note' }, 'Gefährte sind hier nur zur Orientierung zu sehen. Was du änderst, gilt erst nach „Übernehmen“.'),
                el('p', { class: 'he-note' }, 'Einen Bauplan (Bild oder DXF) zum Nachzeichnen hinterlegst du mit dem Werkzeug Bauplan (U).'));
        }
    }
    function duplicate() {
        const zs = selZones();
        if (!zs.length) return;
        const copies = zs.map((z) => ({ ...z, id: newId(), x: r2(z.x + 0.5), y: r2(z.y + 0.5), name: '' }));
        m.zones.push(...copies);
        sel = { type: 'zones', ids: new Set(copies.map((z) => z.id)) };
        commit();
    }
    function removeSel() {
        if (!sel) return;
        if (sel.type === 'zones') m.zones = m.zones.filter((z) => !sel.ids.has(z.id));
        else if (sel.type === 'edge') { E().splice(sel.i, 1); pruneNodes(); }
        else if (sel.type === 'op') E()[sel.edge].ops.splice(sel.op, 1);
        else if (sel.type === 'node') removeNode(sel.i);
        else if (sel.type === 'fv') { if (m.floor.length <= 3) { toast('Der Boden braucht mindestens drei Eckpunkte.', 'error'); return; } m.floor.splice(sel.i, 1); }
        sel = null;
        commit();
    }

    // ---------- apply and discard ----------
    function review() {
        const errors = [], warns = [], notes = [];
        if (m.floor.length < 3 || polyArea(m.floor) < 1) errors.push('Die Hallenfläche fehlt oder ist kleiner als 1 m².');
        const names = m.zones.filter((z) => z.kind === 'stell' && z.name).map((z) => z.name);
        const dup = [...new Set(names.filter((n, i) => names.indexOf(n) !== i))];
        if (dup.length) errors.push('Platznummern doppelt vergeben: ' + dup.join(', ') + '.');
        const before = parseLayout(JSON.parse(liveGeom));
        // Judged on the geometry as it is published (to the centimetre), not as edited.
        const pub = { ...parseLayout(layoutOut(m)), spots: m.spots }, walls = wallBodies(pub);
        const bad = m.spots.filter((s) => !checkPlacement(pub, s, s.id, walls).ok);
        if (bad.length) warns.push(bad.length + (bad.length === 1 ? ' Gefährt steht' : ' Gefährte stehen') + ' danach ungültig (in einer Wand, in einer gesperrten Fläche oder außerhalb): ' + bad.slice(0, 8).map((s) => s.label).join(', ') + (bad.length > 8 ? ' …' : '') + '. Sie bleiben stehen und sind in der Hallenansicht als Konflikt markiert.');
        const pb = before.zones.filter((z) => z.kind === 'stell' && z.name).length, pa = names.length;
        const gone = before.zones.filter((z) => z.kind === 'stell' && z.name && !names.includes(z.name)).map((z) => z.name);
        if (gone.length) warns.push((gone.length === 1 ? 'Platz ' : 'Plätze ') + gone.slice(0, 12).join(', ') + (gone.length > 12 ? ' …' : '') + (gone.length === 1 ? ' entfällt.' : ' entfallen.') + ' Gedruckte Platzschilder dazu führen dann ins Leere.');
        notes.push('Plätze: ' + pb + ' → ' + pa + ' · Wände: ' + before.walls.edges.length + ' → ' + E().length + ' · Flächen: ' + before.zones.length + ' → ' + m.zones.length);
        notes.push('Boden: ' + fmtM(polyArea(before.floor), 0) + ' → ' + fmtM(polyArea(m.floor), 0) + ' m²');
        // The positions this review was made from; Apply names them, and the server
        // refuses when a vehicle was placed or moved since.
        return { errors, warns, notes, seen: seenSpots(m) };
    }
    // Where the vehicles stand now. Placing or moving one does not advance the
    // layout revision, so the review before Apply reads them itself.
    async function readSpots() {
        const now = await api.get('/halls/' + hallId + '/plan');
        if (!now || !now.hall) throw new Error('Grundriss konnte nicht geladen werden');
        return parseHall(now, { catFoot: app.catFoot }).spots;
    }
    async function applyDraft() {
        if (checking || busy || reading || !alive) return;
        checking = true;
        let spots = null;
        try { spots = await readSpots(); } catch (err) { /* said below */ }
        checking = false;
        if (!alive) return;
        // No review from positions that may be outdated.
        if (!spots) { toast('Die Positionen der Gefährte konnten nicht gelesen werden. Bitte erneut versuchen.', 'error'); return; }
        // Something else came up meanwhile (Discard, a draft changed elsewhere): not on top of it.
        if (busy || locked || !ready || document.querySelector('dialog[open]')) return;
        m.spots = spots; redraw();
        showReview();
    }
    function showReview() {
        const rv = review();
        const title = 'Entwurf übernehmen?', holds = app.askedNow(title); // counts in the session it was asked in
        const dlg = el('dialog', { class: 'he-dialog', 'aria-labelledby': 'he-dlg-title' });
        const close = () => { dlg.close(); dlg.remove(); };
        const ok = el('button', { type: 'button', class: 'btn btn-primary he-apply-ok' }, 'Jetzt übernehmen');
        const back = el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => { if (!busy) close(); } }, 'Zurück zum Entwurf');
        const again = () => { ok.disabled = false; back.disabled = false; };
        ok.disabled = rv.errors.length > 0;
        ok.addEventListener('click', async () => {
            if (busy) return;
            ok.disabled = true; back.disabled = true; msg.hidden = true;
            // Before anything is stopped: the draft goes on being saved if the answer no longer counts.
            if (!await holds()) { close(); return; }
            setBusy(true);
            let stored = false;
            try {
                // First the draft, then the live layout: no write is left in flight that
                // could bring the draft back after it was applied, and if the server
                // refuses to publish, what was reviewed here is not only in this window.
                await flush();
                stored = true;
                await api.post(draftPath() + '/apply', { geometry: layoutOut(m), rev: liveRev, seen_at: seenAt, spots_seen: rv.seen });
                dirty = false; locked = true; settle();
                if (dlg.isConnected) close();
                toast('Grundriss übernommen', 'success');
                // Only from the editor that asked: whoever went elsewhere meanwhile stays there.
                if (alive) app.openView(hallId);
            } catch (err) {
                const conflict = err && err.status === 409, code = errCode(err);
                // Left meanwhile: nobody to ask. What is not on the server is kept.
                if (!alive) { settle(); toast('Der Grundriss wurde nicht übernommen. ' + (strand(err) ? LOST : reasonOf(err)), 'error'); return; }
                if (conflict && code === 'draft_changed') {
                    lock(err, true); setBusy(false); close();
                    await changedElsewhere(err.data);
                    return;
                }
                if (conflict && (!stored || code === 'draft_foreign')) {
                    lock(err); setBusy(false);
                    await retake(err.data, 'Es wurde nichts übernommen.');
                    // Locked means the draft stayed with the other person: back to the editor.
                    if (locked) { if (dlg.isConnected) close(); } else again();
                    return;
                }
                if (conflict && code === 'spots_changed') {
                    // Nothing was applied: a vehicle was placed or moved since the review.
                    // It is shown again from where they stand now; applying is asked anew.
                    let spots = null, failed = null;
                    try { spots = await readSpots(); } catch (e) { failed = e; }
                    if (!alive) { settle(); toast('Der Grundriss wurde nicht übernommen. ' + (strand(failed) ? LOST : ''), 'error'); return; }
                    setBusy(false); close();
                    if (dirty) schedule(1200);
                    if (!spots) { toast('Inzwischen wurden Gefährte umgestellt, deshalb wurde nichts übernommen. Ihre Positionen konnten nicht gelesen werden.', 'error'); return; }
                    m.spots = spots; redraw();
                    toast('Inzwischen wurden Gefährte umgestellt. Bitte die Prüfung erneut ansehen.', 'error');
                    showReview();
                    return;
                }
                let text = reasonOf(err) || 'Übernehmen hat nicht geklappt.';
                if (!stored) text = 'Der Entwurf ließ sich nicht speichern, deshalb wurde nichts übernommen. ' + reasonOf(err);
                else if (conflict) {
                    // The live layout moved on. Whether the draft is still stored is asked,
                    // not assumed: applying it in another window removes it.
                    let kept = null;
                    try { const d = await api.get(draftPath()); kept = !!(d && d.geometry && d.draft && seenAt && Date.parse(d.draft.at) === Date.parse(seenAt)); } catch (e) { /* unknown; say nothing about it */ }
                    if (!alive) { settle(); return; }
                    text = 'Der gültige Grundriss wurde inzwischen geändert, deshalb wurde nichts übernommen.'
                        + (kept ? ' Dein Entwurf ist gespeichert. Öffne den Editor neu, um den aktuellen Stand zu sehen und zu entscheiden.'
                            : kept === false ? ' Dein Entwurf ist auf dem Server nicht mehr so vorhanden, wie er hier steht.' : '');
                }
                setBusy(false);
                msg.textContent = text; msg.hidden = false;
                if (dirty) schedule(1200);
                again();
            }
        });
        const msg = el('p', { class: 'he-warn', role: 'alert' });
        msg.hidden = true;
        const lst = (cls, title, items) => (items.length ? el('div', { class: 'he-rv ' + cls }, el('h4', {}, title), el('ul', {}, ...items.map((t) => el('li', {}, t)))) : null);
        dlg.append(...[
            el('h3', { id: 'he-dlg-title' }, title),
            el('p', {}, 'Der Entwurf ersetzt den gültigen Grundriss von „' + m.name + '“. Alle Benutzer sehen ihn danach sofort.'),
            lst('bad', 'Das muss vorher behoben werden', rv.errors), lst('warn', 'Bitte beachten', rv.warns), lst('', 'Was sich ändert', rv.notes), msg,
            el('div', { class: 'he-dlg-acts' }, back, ok),
        ].filter(Boolean));
        // While the request runs the dialog stays: what it shows is what is being
        // published. A second Esc closes a dialog without asking; then it opens again.
        dlg.addEventListener('cancel', (e) => { if (busy) e.preventDefault(); else dlg.remove(); });
        dlg.addEventListener('close', () => { if (busy && alive && dlg.isConnected) dlg.showModal(); });
        root.append(dlg);
        dlg.showModal();
    }
    async function discardDraft() {
        if (busy) return;
        if (!await app.confirmDialog('Entwurf verwerfen?', 'Alle Änderungen dieses Entwurfs gehen verloren. Der gültige Grundriss bleibt, wie er ist.', 'Verwerfen')) return;
        if (!alive || busy || stale) return;
        setBusy(true); discarding = true;
        try {
            // Only the write already in flight is waited for: it would bring the draft
            // back after the delete. Nothing new is saved first; a draft that is about
            // to go needs no last state, and one the server cannot store (too large)
            // could otherwise never be discarded.
            while (writing) await writing.catch(() => { /* its answer does not matter here */ });
            if (locked) throw lockErr || new Error('Entwurf gesperrt');
            if (hasDraft) await api.del(delPath());
            // Only now: the edits stay unsaved in this window until the draft is gone.
            dirty = false; locked = true; settle();
        } catch (err) {
            discarding = false;
            if (!alive) { settle(); toast('Der Entwurf wurde nicht verworfen. ' + (strand(err) ? LOST : reasonOf(err)), 'error'); return; }
            setBusy(false);
            if (err && err.status === 409 && errCode(err) === 'draft_changed') { lock(err, true); await changedElsewhere(err.data); }
            else if (err && err.status === 409) { lock(err); await retake(err.data, 'Es wurde nichts verworfen.'); }
            else { toast(reasonOf(err) || 'Verwerfen hat nicht geklappt', 'error'); if (dirty) schedule(1200); }
            return;
        }
        toast('Entwurf verworfen', 'success');
        if (alive) app.openView(hallId);
    }
    const LOST = 'Die letzte Änderung am Entwurf ist nicht gespeichert. Öffne den Editor dieser Halle wieder, dann kannst du sie wiederherstellen.';
    // Why a request of this editor failed. What the server does not find there is always the hall.
    const reasonOf = (err) => (isGone(err) ? 'Diese Halle gibt es nicht mehr.' : (err && err.message) || '');
    // The editor is gone and its last state is not on the server: keep it for the
    // next editor of this hall, with the stored draft it was based on (at). True
    // when there was something to keep. err: why it is not there; a hall that was
    // deleted has no next editor.
    function strand(err) {
        if (!dirty || !hist.length || isGone(err)) return false;
        unsaved.set(hallId, { snap: hist[hpos], user: ctx.user && ctx.user.id, rev: liveRev, at: seenAt });
        return true;
    }
    // Someone else holds the draft now, so nothing was written. The user decides:
    // take it back with what is on screen, leave, or (Esc) stay and look. True when
    // the draft is theirs again and holds the latest snapshot.
    async function retake(info, nothing) {
        for (;;) {
            if (!info || !info.at) { try { info = (await api.get(draftPath())).draft || info; } catch (err) { /* asked without the time */ } }
            if (!alive) return false;
            const pick = await askForeign(info || {}, nothing);
            if (!alive) return false;
            if (pick === 'leave') { app.openView(hallId); return false; }
            if (pick !== 'take') return false;
            take = true; seenAt = (info && info.at) || null; locked = false; lockErr = null; stale = false; dirty = true; freeze();
            try { await flush(); return true; } catch (err) {
                if (!alive) return false;
                if (err && err.status === 409) {
                    // No draft is stored any more (discarded or applied meanwhile): the
                    // takeover would bring it back, so the current state is loaded instead.
                    if (errCode(err) === 'draft_changed' && !(err.data && err.data.at)) { lock(err, true); await changedElsewhere(err.data); return false; }
                    // Changed again since the question: ask again with the current holder.
                    info = err.data; nothing = 'Der Entwurf wurde inzwischen noch einmal geändert.'; continue;
                }
                toast(reasonOf(err) || 'Der Entwurf konnte nicht übernommen werden', 'error'); schedule(5000);
                return false;
            }
        }
    }
    function askForeign(info, nothing) {
        return new Promise((resolve) => {
            const who = info.by_name || 'Jemand anderes';
            const since = info.at ? new Date(info.at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '';
            const dlg = el('dialog', { class: 'he-dialog he-foreign', 'aria-labelledby': 'he-fg-title' });
            const done = (v) => { if (dlg.open) dlg.close(); dlg.remove(); resolve(v); };
            dlg.append(
                el('h3', { id: 'he-fg-title' }, who + ' hat den Entwurf übernommen'),
                el('p', {}, who + ' arbeitet jetzt an diesem Entwurf' + (since ? ' (zuletzt ' + since + ')' : '') + '. ' + nothing),
                el('p', {}, 'Übernimmst du ihn, ersetzt dein Stand aus diesem Fenster den Entwurf, und ' + who + ' kann ihn nicht mehr speichern. Verlässt du den Editor, geht dein Stand aus diesem Fenster verloren.'),
                el('div', { class: 'he-dlg-acts' },
                    el('button', { type: 'button', class: 'btn btn-ghost he-fg-leave', onclick: () => done('leave') }, 'Editor verlassen'),
                    el('button', { type: 'button', class: 'btn btn-primary he-fg-take', onclick: () => done('take') }, 'Entwurf übernehmen')));
            dlg.addEventListener('cancel', () => { dlg.remove(); resolve(null); });
            root.append(dlg);
            dlg.showModal();
        });
    }
    // What happened to the stored draft, from the refusal: by whom, or that it is gone.
    function changedText(info) {
        if (!info.at) return 'Den gespeicherten Entwurf gibt es nicht mehr: Er wurde an anderer Stelle verworfen oder als Grundriss übernommen.';
        if (ctx.user && info.by_name && info.by_name === ctx.user.username) return 'Der Entwurf wurde in einem anderen Fenster geändert.';
        return info.by_name ? info.by_name + ' hat den Entwurf inzwischen geändert.' : 'Der Entwurf wurde an anderer Stelle geändert.';
    }
    // The stored draft is not the one this window knows any more (saved, applied or
    // discarded in another window or by someone else). Writing over it would lose
    // that work, so nothing is written: load it again, leave, or (Esc) stay and look.
    async function changedElsewhere(info) {
        if (!alive) return;
        const pick = await new Promise((resolve) => {
            const dlg = el('dialog', { class: 'he-dialog he-changed', 'aria-labelledby': 'he-ch-title' });
            const done = (v) => { if (dlg.open) dlg.close(); dlg.remove(); resolve(v); };
            dlg.append(
                el('h3', { id: 'he-ch-title' }, 'Entwurf an anderer Stelle geändert'),
                el('p', {}, changedText(info || {}) + ' Aus diesem Fenster wird nichts mehr gespeichert.'),
                el('p', {}, 'Lädst du den Entwurf neu, siehst du den aktuellen Stand. Was in diesem Fenster noch nicht gespeichert war, geht dabei verloren.'),
                el('div', { class: 'he-dlg-acts' },
                    el('button', { type: 'button', class: 'btn btn-ghost he-ch-leave', onclick: () => done('leave') }, 'Editor verlassen'),
                    el('button', { type: 'button', class: 'btn btn-primary he-ch-reload', onclick: () => done('reload') }, 'Entwurf neu laden')));
            dlg.addEventListener('cancel', () => { dlg.remove(); resolve(null); });
            root.append(dlg);
            dlg.showModal();
        });
        if (!alive) return;
        if (pick === 'leave') app.openView(hallId);
        else if (pick === 'reload') reload();
    }
    // The state kept from the last visit (strand) was based on another stored draft
    // than the one there is now. Restoring it replaces that one as a whole, so it
    // is asked by name: 'mine', 'stored', or (Esc) null to decide another time.
    // moved: the live layout is also not the one that state was made on.
    function askNewer(info, moved) {
        return new Promise((resolve) => {
            const who = ctx.user && info.by_id === ctx.user.id ? '' : info.by_name || '';
            const since = info.at ? new Date(info.at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '';
            const dlg = el('dialog', { class: 'he-dialog he-newer', 'aria-labelledby': 'he-nw-title' });
            const done = (v) => { if (dlg.open) dlg.close(); dlg.remove(); resolve(v); };
            dlg.append(...[
                el('h3', { id: 'he-nw-title' }, 'Es gibt einen neueren Entwurf'),
                el('p', {}, 'Als du den Editor zuletzt verlassen hast, ließ sich dein Stand nicht speichern. Inzwischen wurde ein anderer Entwurf gespeichert' + (who ? ' (von ' + who + (since ? ', ' + since : '') + ')' : since ? ' (' + since + ')' : '') + '.'),
                el('p', {}, 'Stellst du deinen Stand wieder her, ersetzt er den neueren Entwurf vollständig. Behältst du den neueren Entwurf, geht dein nicht gespeicherter Stand verloren.'),
                moved ? el('p', { class: 'he-nw-live' }, 'Auch der gültige Grundriss wurde seither geändert. Stellst du deinen Stand wieder her, ersetzt er beim Übernehmen auch diese Änderung.') : null,
                el('div', { class: 'he-dlg-acts' },
                    el('button', { type: 'button', class: 'btn btn-ghost he-nw-mine', onclick: () => done('mine') }, 'Meinen Stand wiederherstellen'),
                    el('button', { type: 'button', class: 'btn btn-primary he-nw-stored', onclick: () => done('stored') }, 'Neueren Entwurf behalten')),
            ].filter(Boolean));
            dlg.addEventListener('cancel', () => { dlg.remove(); resolve(null); });
            root.append(dlg);
            dlg.showModal();
        });
    }
    const sameAt = (a, b) => (a || null) === (b || null) || (!!a && !!b && Date.parse(a) === Date.parse(b));

    // ---------- keyboard ----------
    const onKey = (e) => {
        // Not before the draft is loaded: it would replace whatever was changed until then.
        // Not while Apply or Discard run or the draft is stale: the plan is frozen then.
        if (!ready || busy || stale || !root.isConnected || document.querySelector('dialog[open]')) return;
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
        const mod = e.ctrlKey || e.metaKey;
        if (!typing && !mod) {
            if (e.key === '0') { fit(); return; }
            if (e.key === '+' || e.key === '=') { cam.zoomAt(cam.vw / 2, cam.vh / 2, 1.3); return; }
            if (e.key === '-') { cam.zoomAt(cam.vw / 2, cam.vh / 2, 1 / 1.3); return; }
        }
        // A drag knows the layout as it was when it began. So any other key calls it off before it
        // does its part (a second finger beside the plan as well: onPress);
        // the keys that steer a drag do not. Escape does no more than that. Nor does a key kept
        // down, be it from before (Space or H, as in drawing programs): it did its part already,
        // only the arrows, undo and redo go on.
        if (/^(Shift|Alt|AltGraph|Control|Meta|CapsLock)$/.test(e.key) || (e.repeat && !mod && !e.key.startsWith('Arrow'))) return;
        if (pointer.cancelDrag() && e.key === 'Escape') return;
        if (mod && !typing && (e.key === 'z' || e.key === 'Z')) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
        if (mod && !typing && (e.key === 'y' || e.key === 'Y')) { e.preventDefault(); redo(); return; }
        if (mod && !typing && (e.key === 'd' || e.key === 'D')) { e.preventDefault(); duplicate(); return; }
        if (typing || mod) return;
        const t = TOOLS.find((x) => x[1].toLowerCase() === e.key.toLowerCase());
        if (t) { setTool(t[0]); return; }
        if (e.key === 'Escape') { if (chain != null) endChain(); else if (measure) { measure = null; drawOverlay(); } else if (sel) { sel = null; redraw(); paintInsp(); } else if (tool !== 'select') setTool('select'); return; }
        if (e.key === 'Enter' && chain != null) { endChain(); return; }
        if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); removeSel(); return; }
        if (e.key.startsWith('Arrow') && sel) {
            const st = e.shiftKey ? 0.5 : 0.1, d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st] }[e.key];
            if (sel.type === 'zones') selZones().forEach((z) => { z.x = r2(z.x + d[0]); z.y = r2(z.y + d[1]); });
            else if (sel.type === 'node') { const n = N()[sel.i]; moveNode(sel.i, r2(n.x + d[0]), r2(n.y + d[1])); }
            else if (sel.type === 'fv') { const p = m.floor[sel.i]; p[0] = r2(p[0] + d[0]); p[1] = r2(p[1] + d[1]); }
            else return;
            e.preventDefault(); commit();
        }
    };
    document.addEventListener('keydown', onKey);
    const onUnload = (e) => { if ((dirty && !locked) || reading) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', onUnload);
    function teardown() {
        if (!alive) return;
        alive = false; ro.disconnect(); pointer.cancelDrag();
        document.removeEventListener('keydown', onKey); window.removeEventListener('beforeunload', onUnload);
        document.removeEventListener('pointerdown', onPress, true);
        for (const t of ['pointerup', 'pointercancel']) document.removeEventListener(t, onRelease, true);
        clearTimeout(saveTimer); saveTimer = null;
        // Leaving with an unsaved change: one last save, so the draft is whole. It
        // queues behind a write in flight. Not during Apply or Discard, which end the
        // draft and are waited for instead. If the save fails the state is kept
        // (strand): leaving cannot be held back. Reopening the editor waits (leaving).
        let tail = op;
        if (!tail && dirty && !locked) tail = flush().catch((err) => { if (strand(err)) toast(LOST, 'error'); });
        if (!tail) return;
        const last = tail.then(() => { if (leaving.get(hallId) === last) leaving.delete(hallId); });
        leaving.set(hallId, last);
    }
    app.setCleanup(teardown);
    // Something saved elsewhere does not touch the draft: nothing to load again. Only the hall
    // itself may have been deleted by it: the page says so then.
    app.onReload(async () => {
        try { await api.get(draftPath()); } catch (err) { if (alive && isGone(err)) app.rebuild(); }
    });

    // ---------- start ----------
    root.dataset.tool = tool;
    paintRail(); paintOpts(); paintInsp(); redraw(); paintStatus();
    function start(mode) { loading = true; paintStatus(); return load(mode).finally(() => { loading = false; if (alive) paintStatus(); }); }
    // From the button next to the status: after a failed load, or to replace a stale draft.
    function reload() { if (!loading && !busy && alive) { revTries = 0; start(stale ? 'changed' : 'retry'); } }
    // mode '': the first load. 'retry': again after a failed one. 'changed': the
    // stored draft is not the one shown (between the takeover question and its
    // answer, or changed elsewhere), so what is on screen is replaced by it, and a
    // takeover question says so.
    async function load(mode) {
        if (mode) setReady(false);
        // An editor of this hall that was just left may still be saving its last
        // change, or its Apply or Discard has no answer yet.
        const before = leaving.get(hallId);
        if (before) { await before; if (!alive) return; }
        if (before || mode) {
            // An Apply that went through (from the editor just left, or in another
            // window: that is one way a draft changes elsewhere) has replaced the
            // layout this editor was opened with: start over on the current one
            // instead of on a stale revision, which could never be applied.
            try {
                const now = await api.get('/halls/' + hallId + '/plan');
                if (!alive) return;
                if (now && now.hall && now.hall.rev !== liveRev) {
                    teardown();
                    if (mode) toast('Der gültige Grundriss wurde inzwischen geändert. Der Editor zeigt jetzt den aktuellen Stand.', '');
                    mountHallEditor(page, { ...ctx, data: now, revTries });
                    return;
                }
                // Same layout, but a vehicle moved meanwhile does not advance the
                // revision: the check before Apply needs where they stand now.
                if (now && now.hall) m.spots = parseHall(now, { catFoot: app.catFoot }).spots;
            } catch (err) {
                if (!alive) return;
                // Loading again must not end on a layout that may be outdated, and
                // neither may an editor that waited for an Apply of the one before
                // it: the plan it was opened with can be from before that Apply. On
                // a plain first load the plan was read a moment ago; there the
                // draft load below reports a server that does not answer.
                if (mode || before) { loadErr = 'Grundriss konnte nicht geladen werden'; paintStatus(); toast(reasonOf(err) || loadErr, 'error'); return; }
            }
        }
        if (!alive) return;
        let draft = null, stored = null;
        try { draft = await api.get(draftPath()); } catch (err) {
            if (!alive) return;
            // Without the stored draft nothing may be edited: the first save would
            // replace it with the live layout. That includes 404: a hall without a
            // draft answers 200 with no geometry, 404 means the hall is gone.
            loadErr = 'Entwurf konnte nicht geladen werden'; setReady(false); paintStatus();
            toast(reasonOf(err) || loadErr, 'error');
            return;
        }
        if (!alive) return;
        // The draft answer names the hall's revision at that read, also without a
        // draft. If it is not the one this editor stands on, a layout was applied
        // between the two reads (another window), and editing would start on an
        // outdated one: read the plan again and start over on it. A hall that keeps
        // changing ends that after two rounds, and so does a plan that cannot be
        // read: the editor stays closed and the button next to the status tries again.
        if (draft && Number.isFinite(draft.rev) && draft.rev !== liveRev) {
            let now = null, why = 'Der Grundriss wird gerade an anderer Stelle geändert. Bitte versuche es erneut.';
            if (revTries < 2) {
                try { now = await api.get('/halls/' + hallId + '/plan'); } catch (err) { why = reasonOf(err); }
                if (!alive) return;
            }
            if (!now || !now.hall) { loadErr = 'Grundriss konnte nicht geladen werden'; setReady(false); paintStatus(); toast(why || loadErr, 'error'); return; }
            teardown();
            if (mode) toast('Der gültige Grundriss wurde inzwischen geändert. Der Editor zeigt jetzt den aktuellen Stand.', '');
            mountHallEditor(page, { ...ctx, data: now, revTries: revTries + 1 });
            return;
        }
        loadErr = '';
        // The questions below may have to wait for one still open. Leaving the page declines them
        // anyway; when the page was only rebuilt, the new editor asks for itself.
        const here = () => alive;
        if (mode) { Object.assign(m, parseLayout(JSON.parse(liveGeom))); sel = null; chain = null; preview = null; take = false; seenAt = null; dirty = false; hasDraft = false; savedAt = null; locked = false; lockErr = null; stale = false; }
        if (draft && draft.geometry) {
            const info = draft.draft || {}, mine = ctx.user && info.by_id === ctx.user.id;
            seenAt = info.at || null;
            if (!mine) {
                const since = info.at ? new Date(info.at).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '';
                const yes = await app.confirmDialog('Entwurf von ' + (info.by_name || 'jemand anderem') + ' übernehmen?', (mode === 'changed' ? 'Der Entwurf wurde inzwischen geändert. ' : '') + (info.by_name || 'Jemand') + ' arbeitet an einem Entwurf dieses Grundrisses' + (since ? ' (zuletzt ' + since + ')' : '') + '. Wenn du ihn übernimmst, kann die andere Person ihn nicht mehr speichern.', 'Entwurf übernehmen', { valid: here });
                if (!alive) return;
                if (!yes) { app.openView(hallId); return; }
                // The takeover names the draft that was shown; the server refuses it if
                // another one is stored by then.
                take = true;
            }
            let use = true;
            if (info.base_rev !== liveRev) {
                use = await app.confirmDialog('Grundriss inzwischen geändert', 'Der gültige Grundriss wurde geändert, nachdem dieser Entwurf begonnen wurde. Arbeitest du am Entwurf weiter, ersetzt er beim Übernehmen auch diese Änderung. Sonst wird der Entwurf verworfen und du beginnst mit dem gültigen Stand.', 'Am Entwurf weiterarbeiten', { valid: here, anySession: true });
                if (!alive) return;
                // A foreign draft cannot be deleted; the first save takes it over instead.
                if (!use && mine) {
                    try { await api.del(delPath()); seenAt = null; } catch (err) {
                        if (!alive) return;
                        // Changed or taken over since it was read: show what is stored now.
                        if (err && err.status === 409) return load('changed');
                        // Still stored. Opening on the live layout would hide it (and it
                        // would be back on the next visit), so the editor stays closed
                        // and the button next to the status loads and asks again.
                        loadErr = 'Entwurf konnte nicht verworfen werden'; paintStatus();
                        toast('Der Entwurf wurde nicht verworfen. ' + reasonOf(err), 'error');
                        return;
                    }
                }
            }
            if (use) { Object.assign(m, parseLayout(draft.geometry)); hasDraft = true; if (take || info.base_rev !== liveRev) dirty = true; }
            if (seenAt) stored = info;
        }
        hist = [snapshot()]; hpos = 0; opClash = opClashes();
        redraw(); paintStatus();
        if (take && dirty) {
            // Take over before editing starts: a refusal then costs no work.
            try { await flush(); } catch (err) {
                if (!alive) return;
                if (errCode(err) === 'draft_changed') return load('changed');
                // Anything else (no connection): autosave tries again; a refusal then locks.
                if (locked) toast('Ein anderer Benutzer hat den Entwurf übernommen. Deine Änderungen werden nicht mehr gespeichert; öffne den Editor neu.', 'error');
            }
            if (!alive) return;
        }
        // What an editor of this hall could not save when it was left (strand). It
        // comes back as an unsaved change on top of the stored draft: autosave stores
        // it, undo returns to the draft. Only for the user who made it. It is a whole
        // layout, so over a stored draft it was not based on (saved since, here or
        // by someone else) it would replace that work: then the choice is spelled out.
        const kept = unsaved.get(hallId);
        if (kept && !locked) {
            let drop = true;
            if (kept.user === (ctx.user && ctx.user.id) && kept.snap !== hist[0]) {
                let yes;
                if (stored && !sameAt(kept.at, seenAt)) {
                    const pick = await askNewer(stored, kept.rev !== liveRev);
                    if (!alive) return;
                    yes = pick === 'mine'; drop = pick !== null;
                } else yes = await app.confirmDialog('Nicht gespeicherte Änderung wiederherstellen?', 'Als du den Editor zuletzt verlassen hast, ließ sich die letzte Änderung nicht speichern. Sie ist in diesem Fenster noch vorhanden und wird jetzt erneut gespeichert. Sonst geht sie verloren.' + (kept.rev !== liveRev ? ' Der gültige Grundriss wurde seither geändert; beim Übernehmen ersetzt der Entwurf auch diese Änderung.' : ''), 'Wiederherstellen', { tone: 'neutral', valid: here, anySession: true });
                if (!alive) return;
                if (yes) { restore(kept.snap); hist.push(snapshot()); hpos = 1; opClash = opClashes(); dirty = true; }
            }
            if (drop) unsaved.delete(hallId);
        }
        setReady(true);
        if (dirty) schedule(1200);
        fit(); redraw(); paintInsp(); paintStatus();
    }
    start('');
}

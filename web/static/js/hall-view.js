// Hallenansicht: where does which Gefährt stand, and the everyday actions on it
// (einstellen, umsetzen, aus dem Plan nehmen, Übergabe, Kurz weg).
//
// The layout itself is never changed here; that is the editor (hall-editor.js).
// Every action is one request and is followed by a reload of the plan, so the
// screen always shows what the server holds.

import {
    parseHall, layoutBounds, checkPlacement, wallBodies, places, placeOf, fitInZone, suggest, meetsSpot, previousPlace, occupancy,
    inPower, hasPowerZones, heightOK, weightOK, centre, pointInBlock, quad, Camera, bindPointer, createRenderer, svgEl, r2, fmtM, STATUS,
    exitContext, canExit, magnet, placeId, packVehicles, rearrange, checkGroup, boxAround, spotsInFrame, keepFocus, lendFocus, seenSpots, isGone,
} from './plan-core.js';
import { openExport } from './plan-export.js';
// Sets window.PG: packing, way-out check and scored suggestions.
import './geometry.js';

// What survives a rebuild of the route (the app re-renders after its own dialogs), per
// user and hall: signing out keeps the page, and the next user starts with nothing of it.
const memo = new Map();
// And per user, whichever the hall: what they did with each vehicle (trail), which can be taken off in
// one hall and placed in another, and what their hall views are writing and taking back (line).
const deeds = new Map();
// How vehicles are drawn on the plan, kept per browser. The previous planner's key is read on.
const SHOW = { symbol: 'Symbol', foto: 'Foto', rect: 'Rechteck' };
const storedShow = () => { try { const v = localStorage.getItem('parkrr-plan-show') || localStorage.getItem('gp.render'); return SHOW[v] ? v : 'symbol'; } catch (e) { return 'symbol'; } };
// A placement on its way into another hall: set here, consumed by the next mount.
let incoming = null;

const NARROW = 900;
const isNarrow = () => window.innerWidth < NARROW;
const DAY = 86400000;
// What the server answers when the plan changed under a write (409 with a code).
const CONFLICT = {
    occupied: 'Dort steht inzwischen ein anderes Gefährt',
    not_eligible: 'Dieses Gefährt kann nicht mehr eingestellt werden',
    changed: 'Der Stellplatz wurde inzwischen geändert',
    layout_changed: 'Der Grundriss wurde inzwischen geändert',
    already_placed: 'Dieses Gefährt steht inzwischen schon im Plan',
    away: 'Ein Gefährt ist inzwischen kurz weg, sein Platz ist gehalten',
    back: 'Das Gefährt ist inzwischen wieder da',
    resized: 'Das Gefährt wurde inzwischen neu vermessen',
    spots_changed: 'Der Plan war nicht mehr aktuell',
    cancelled: 'Der Server hat die Änderung nicht mehr angenommen', // called off, or one before it was, unheard here
    other_user: 'In diesem Browser ist inzwischen ein anderes Konto angemeldet',
};
const HALL_GONE = 'Diese Halle gibt es nicht mehr';
const OLDER = 'Auf dem Server läuft inzwischen eine andere Version, bitte die Seite neu laden';
// A server of an older version refuses what it does not know (400). The plan just loaded tells.
// So does its answer when it cannot read the request at all: what this page sends is well-formed.
// The English texts are those of a server from before it spoke German.
const NO_SYMBOL = 'Dieses Symbol gibt es nicht mehr';
const UNREAD = ['Der Server konnte die Anfrage nicht lesen. Bitte die Seite neu laden.', 'invalid request body'];
const refusedText = (err, older) => {
    if (err && [NO_SYMBOL, 'invalid planner_symbol'].includes(err.message)) return NO_SYMBOL;
    if (err && err.status === 400 && (older || UNREAD.includes(err.message))) return OLDER;
    return (err && err.message) || 'Das hat nicht geklappt';
};
const conflictText = (err) => (err && err.status === 409 && err.data && CONFLICT[err.data.code]) || null;

// What an error says about the write: no answer at all (a gateway's 404, 405 or 502 to 504 is none
// either; the server gives its own as JSON), or one of the server itself, which can come after
// everything was stored. Either way only the server knows what became of it.
const noAnswer = (err) => !err || !err.status || ([404, 405, 502, 503, 504].includes(err.status) && !(err.data && err.data.error));
const unclear = (err) => noAnswer(err) || err.status >= 500;
// Without a connection (api.js) the request has most likely not even left. That is for the words only, which
// then name the connection and do not call the outcome open: the browser can be wrong, so the server is asked
// all the same, and nothing is dropped before it has answered.
const cutOff = (err) => !!(err && err.offline);
const silence = (err) => (cutOff(err) ? 'Keine Verbindung zum Server' : noAnswer(err) ? 'Keine Antwort vom Server' : 'Der Server meldet einen Fehler');
// Whether the same request may go well the next time: the server could not be reached, had a failure of its
// own or could not confirm the sign-in (412), unless that is another account's by now.
const passing = (err) => unclear(err) || (err.status === 412 && !err.otherAccount);

// How long something may be without an answer (ms) until nothing waits for it any more.
const HANGS = 10000;

export function mountHallView(page, ctx) {
    const { app, hallId } = ctx;
    const { el, api, toast } = app;
    const canAct = app.canHall(), canEdit = app.canManage();
    const memKey = app.userId + ':' + hallId, mem = memo.get(memKey) || {};
    const slim = (list) => list.map((h) => ({ id: h.id, name: h.name }));
    let m = null, unplaced = [], halls = slim(ctx.halls || []);
    let sel = mem.sel || null, mode = null, q = '', tab = mem.tab || 'plan', overlay = mem.overlay || 'belegung';
    let conflicts = new Map(), placeHi = null, stale = null, alive = true, firstFit = true, wallsC = null, busyAll = 0;
    // failed: why the plan could not be read the last time. gone: the page was built anew because
    // the hall is, and says so.
    let loadSeq = 0, latest = null, failed = null, gone = false, readAt = null;
    // epoch: the batch_epoch of this user in the hall as last heard. A request of an older one is
    // refused, because one of theirs was cancelled since (settle, also in another window) or old
    // results were cleared away. A plan asked for before the newest answer with one (at) may have an
    // older one, so that does not lower it; one asked for after it is the truth.
    // seq: the highest number of a result there, as heard with this epoch. The two belong
    // together: after a restore the epoch is a higher one, but the numbers begin lower again.
    // Kept with the hall: a view that was left may still ask, and the next one has to know what it heard.
    const batch = mem.batch = mem.batch || { epoch: 0, seq: 0, at: 0 };
    let older = false; // without an epoch the server is of an older version, which takes no named requests
    const hear = (e = 0, n = 0) => {
        if (e >= batch.epoch) { batch.seq = e > batch.epoch ? n : Math.max(batch.seq, n); batch.epoch = e; }
        batch.at = performance.now();
    };
    let unheard = null; // why askBatch had no answer the last time
    const heard = (res) => { if (res && res.batch_epoch != null) hear(res.batch_epoch, res.batch_seq); return res; };
    // line: what is being written, { hallId, of: whose, last: when it began or last got on }, and what was
    // pressed to be taken back (undo), from then on until it is done. idle: who waits for a change of that. See
    // takeBack. trail: see there. open: has the hall view that is open now read its plan again. written: when
    // a write last ended whose view was left by then.
    if (!deeds.has(app.userId)) deeds.set(app.userId, { line: new Set(), idle: [], trail: new Map(), open: null, written: 0 });
    const mine = deeds.get(app.userId), { line, idle, trail } = mine;
    const wake = () => idle.splice(0).forEach((go) => go());
    const goesOn = (work) => { work.last = performance.now(); wake(); };
    const began = (of) => { const work = { hallId, of }; line.add(work); goesOn(work); return work; };
    // Ended after this view was left, a write concerns the one that is open by now, of this hall or of the one
    // its vehicle came from. One that is only being built may have asked for its plan before that (ctx.asked).
    const ended = (work) => {
        line.delete(work); wake();
        if (alive || work.undo) return;
        mine.written = performance.now();
        if (mine.open) mine.open();
    };
    // Several vehicles selected together (spot ids). While it is filled, sel is empty.
    // picking: a plain press adds and takes out, as with Shift.
    let group = [], picking = false, show = storedShow();

    // ---------- skeleton ----------
    page.innerHTML = '';
    const root = el('div', { class: 'hv', 'data-pane': mem.pane || 'list' });
    const title = el('h2', { class: 'hv-name' });
    const eyebrow = el('span', { class: 'hv-eyebrow' });
    const counts = el('p', { class: 'hv-counts', role: 'status' });
    const headActions = el('div', { class: 'hv-head-actions' });
    const hallPick = el('select', { class: 'hv-hallpick', 'aria-label': 'Halle wechseln' });
    hallPick.addEventListener('change', () => app.navigate('hall/' + hallPick.value));
    const head = el('header', { class: 'hv-head' },
        el('button', { class: 'btn btn-ghost btn-sm hv-back', type: 'button', onclick: () => app.navigate(m ? 'garage/' + m.garageId : 'garages') }, '‹ Garage'),
        el('div', { class: 'hv-titles' }, eyebrow, title), hallPick, counts, headActions);
    const paneSwitch = el('div', { class: 'hv-panes', role: 'group', 'aria-label': 'Ansicht' });
    const search = el('input', { type: 'search', class: 'hv-search', placeholder: 'Gefährt, Kennzeichen, Person, Platz', 'aria-label': 'In der Halle suchen', autocomplete: 'off', enterkeyhint: 'search' });
    const tabs = el('div', { class: 'hv-tabs', role: 'tablist' });
    const list = el('div', { class: 'hv-list' });
    const side = el('aside', { class: 'hv-side', 'aria-label': 'Gefährte dieser Halle' }, search, tabs, list);
    const svg = svgEl('svg', { class: 'hv-svg', role: 'img', 'aria-label': 'Hallenplan' });
    const banner = el('div', { class: 'hv-banner', role: 'status', 'aria-live': 'polite' });
    banner.hidden = true;
    const offline = el('div', { class: 'hv-offline', role: 'alert' });
    offline.hidden = true;
    const overlaySeg = el('div', { class: 'hv-overlay', role: 'group', 'aria-label': 'Einfärbung' });
    const showPick = el('select', { class: 'hv-show', 'aria-label': 'Darstellung der Gefährte', title: 'Darstellung der Gefährte' },
        ...Object.entries(SHOW).map(([k, lab]) => { const o = el('option', { value: k }, lab); o.selected = k === show; return o; }));
    showPick.addEventListener('change', () => { show = showPick.value; try { localStorage.setItem('parkrr-plan-show', show); } catch (e) { /* storage blocked */ } R.redrawVehicles(); });
    const zoomLabel = el('span', { class: 'hv-zoom-pct', 'aria-live': 'off' }, '100 %');
    const zoomBox = el('div', { class: 'hv-zoom', role: 'group', 'aria-label': 'Zoom' },
        el('button', { type: 'button', class: 'hv-ibtn', 'aria-label': 'Verkleinern', onclick: () => cam.zoomAt(cam.vw / 2, cam.vh / 2, 1 / 1.3) }, '−'),
        zoomLabel,
        el('button', { type: 'button', class: 'hv-ibtn', 'aria-label': 'Vergrößern', onclick: () => cam.zoomAt(cam.vw / 2, cam.vh / 2, 1.3) }, '+'),
        el('button', { type: 'button', class: 'hv-ibtn hv-fit', 'aria-label': 'Ganze Halle zeigen', title: 'Ganze Halle zeigen', onclick: () => fit() }, '⤢'));
    const legend = el('div', { class: 'hv-legend' });
    const stats = el('div', { class: 'hv-stats', 'aria-label': 'Flächen dieser Halle' });
    const stage = el('div', { class: 'hv-stage' }, svg, el('div', { class: 'hv-tools' }, overlaySeg, showPick, zoomBox), el('div', { class: 'hv-foot' }, legend, stats), banner, offline);
    const detail = el('aside', { class: 'hv-detail', 'aria-label': 'Auswahl' });
    detail.hidden = true;
    root.append(head, paneSwitch, el('div', { class: 'hv-body' }, side, stage, detail));
    page.append(root);

    // ---------- plan surface ----------
    const cam = new Camera();
    const R = createRenderer(svg, cam, {
        vehIcon: (s) => (show === 'rect' ? null : app.vehIcon(s)),
        vehPhoto: (s) => (show === 'foto' && s.photoId ? '/api/photos/' + s.photoId : null),
        labelMode: () => 'name',
        warn: (s) => conflicts.has(s.id),
    });
    // Only a zoom the user chose is remembered; otherwise the plan fills the stage again.
    cam.onChange(() => { zoomLabel.textContent = cam.percent + ' %'; mem.cam = { k: cam.k, tx: cam.tx, ty: cam.ty, zoomed: Math.abs(cam.percent - 100) >= 1 }; if (m) renderMode(); });
    // The banner lies over the top of the plan while a vehicle is being placed: nothing
    // that has to be reached (the vehicle, its rotation handle) may end up beneath it.
    const padTop = (base) => (mode && !banner.hidden ? Math.max(base, banner.offsetTop + banner.offsetHeight + 10) : base);
    const pad = () => (isNarrow() ? { t: padTop(56), r: 16, b: detail.hidden ? 56 : Math.min(window.innerHeight * 0.5, detail.offsetHeight + 16), l: 16 } : { t: padTop(60), r: 28, b: 60, l: 28 });
    const fit = () => { if (m) cam.fit(layoutBounds(m), pad()); };
    const spotBox = (b) => { const qd = quad(b), xs = qd.map((p) => p[0]), ys = qd.map((p) => p[1]); const g = canAct ? 46 / cam.k : 0, x0 = Math.min(...xs) - g, y0 = Math.min(...ys) - g, x1 = Math.max(...xs) + g, y1 = Math.max(...ys) + g; return { x0, y0, x1, y1, w: x1 - x0, h: y1 - y0 }; };
    const ro = new ResizeObserver(() => {
        const r = svg.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        const wasFit = firstFit || Math.abs(cam.percent - 100) < 1;
        cam.setViewport(r.width, r.height);
        if (firstFit && mem.cam && mem.cam.zoomed && m) { cam.k = mem.cam.k; cam.tx = mem.cam.tx; cam.ty = mem.cam.ty; cam.fitScale(layoutBounds(m), pad()); cam.emit(); firstFit = false; }
        else if (wasFit) { fit(); firstFit = false; }
        else { if (m) cam.fitScale(layoutBounds(m), pad()); cam.emit(); }
        const focus = mode ? mode.cand : (sel && vehOf(sel));
        if (focus) cam.reveal(spotBox(focus), pad());
    });
    ro.observe(svg);

    const pointer = bindPointer(svg, cam, {
        tap(ev, w, on) {
            if (mode) {
                const sg = on.closest('[data-sugg]');
                if (sg) { setCand(mode.sugg.find((s) => suggName(s) === sg.dataset.sugg)); return; }
                if (on.closest('[data-ghost],[data-rot]')) return;
                setCand(snapCand({ ...mode.cand, x: w.x - mode.cand.w / 2, y: w.y - mode.cand.h / 2 }));
                return;
            }
            if (on.closest('[data-rot]')) return;
            const hit = R.hit(on), adds = canAct && (picking || ev.shiftKey || ev.ctrlKey || ev.metaKey);
            if (adds) { if (hit.spot) toggleGroup(hit.spot.id); return; }
            if (hit.spot) select(hit.spot.id);
            else if (hit.zone && hit.zone.kind === 'stell' && hit.zone.name) showPlace(hit.zone.name);
            else { placeHi = null; select(null); }
        },
        dragStart(ev, w, on) {
            if (!canAct) return null;
            if (ev.shiftKey && !mode) return frame(w);
            if (on.closest('[data-rot]')) {
                // The handle turns the vehicle about its centre: 15° steps, free with Alt.
                if (!mode) { const s = vehOf(sel); if (!s) return null; startMove(s, true); }
                const c = centre(mode.cand);
                const done = () => { if (mode) { mode.light = false; mode.chk = null; renderMode(); cam.reveal(spotBox(mode.cand), pad()); } };
                return {
                    move(e2, w2) {
                        let a = Math.atan2(w2.y - c.y, w2.x - c.x) * 180 / Math.PI + 90;
                        if (!e2.altKey) a = Math.round(a / 15) * 15;
                        setCand({ ...mode.cand, rot: ((Math.round(a) % 360) + 360) % 360 }, true);
                    },
                    end: done, cancel: done,
                };
            }
            const onGhost = mode && on.closest('[data-ghost]');
            if (!mode) {
                const hit = R.hit(on);
                if (hit.spot && group.includes(hit.spot.id)) startGroupMove();
                else if (!hit.spot || hit.spot.id !== sel) return null;
                else startMove(hit.spot, true);
                if (!mode) return null; // a group while another change is being saved
            } else if (!onGhost) return null;
            // Held from the centre: that is what stays when the plan loaded again meanwhile brings
            // the vehicle a new size (startPlace).
            const c0 = centre(mode.cand), off = { x: w.x - c0.x, y: w.y - c0.y };
            return {
                move(e2, w2) { const c = mode.cand; setCand(snapCand({ ...c, x: w2.x - off.x - c.w / 2, y: w2.y - off.y - c.h / 2 }), true); },
                end() { if (mode) { mode.light = false; mode.chk = null; renderMode(); cam.reveal(spotBox(mode.cand), pad()); } },
                cancel() { if (mode) { mode.light = false; mode.chk = null; renderMode(); } },
            };
        },
    });

    // ---------- data ----------
    const put = (parent, ...kids) => parent.append(...kids.filter((k) => k != null && k !== false));
    const vehOf = (id) => (m ? m.spots.find((s) => s.id === id) : null);
    const isVeh = (id) => { const s = vehOf(id); return !!(s && s.vehId); };
    const dueDays = (d) => (d ? Math.round((new Date(d + 'T00:00:00') - new Date(app.today() + 'T00:00:00')) / DAY) : null);
    const isDue = (s) => { const d = dueDays(s.endDate); return d != null && d <= 14 && s.vehStatus !== 'collected'; };

    // What the server says now. asked: when it was asked for this plan.
    function take(data, free, asked) {
        m = parseHall(data, { catFoot: app.catFoot });
        older = data.batch_epoch == null;
        if (asked > batch.at) batch.epoch = -1;
        hear(data.batch_epoch, data.batch_seq);
        unplaced = free || [];
        readAt = new Date();
    }
    function apply(data, free, asked) {
        take(data, free, asked);
        const walls = wallBodies(m);
        wallsC = walls;
        // The vehicle being placed, as the list names it now.
        const was = mode && mode.type === 'place' ? mode.veh : null, now = was && unplaced.find((v) => v.id === was.id);
        const measured = now && (now.length_m !== was.length_m || now.width_m !== was.width_m);
        if (now && !measured) Object.assign(mode, placing(now));
        if (mode) { mode.chk = null; mode.free = null; mode.cx = exitContext(window.PG, m, walls); mode.sugg = suggestFor(mode); }
        conflicts = new Map();
        for (const s of m.spots) { const c = checkPlacement(m, s, s.id, walls); if (!c.ok) conflicts.set(s.id, c.text); }
        if (sel && !vehOf(sel)) sel = null;
        group = group.filter(isVeh);
        stale = null;
        R.draw(m);
        paint();
        if (measured) startPlace(now, mode.numbered, mode.touched ? mode.cand : null);
        else if (was && !now) placedElsewhere(was);
    }
    // Somebody else placed it meanwhile, or it was collected: there is nothing left to place.
    // Standing in this hall, it is shown where it stands.
    const spotWith = (v) => m.spots.find((s) => s.vehId === v.id);
    const notToPlace = (v) => v.label + (spotWith(v) ? ' steht inzwischen schon im Plan' : ' kann nicht mehr eingestellt werden');
    function placedElsewhere(v) {
        leave();
        const s = spotWith(v);
        if (s) { tab = 'plan'; paintTabs(); paintList(); select(s.id); }
        toast(notToPlace(v), '');
    }
    // Only the newest reload counts: an older one that answers late (started before a
    // write, say) must neither put the old plan back nor report a failure. Its caller
    // gets the outcome of the newest instead.
    // What waits for it has to go on some time, the notice with the way back of a step above all. Without an
    // answer for so long (HANGS), the plan counts as not loaded. On a slow network it may still come, and is
    // shown then. So long from the caller's own question: overtaken, it does not wait for the newest any longer.
    function refresh(opts) { const seq = ++loadSeq, p = load(seq, opts); latest = p; return p; }
    function load(seq, { quiet = false } = {}) {
        const asked = performance.now();
        const use = ([data, free]) => {
            if (seq !== loadSeq) return latest;
            // Left by now there is nothing to draw, but an undo may still be pressed (mem.undo).
            if (!alive) { take(data, free, asked); return true; }
            apply(data, free, asked);
            settle();
            if (symbolsDue) loadSymbols();
            return true;
        };
        const fail = (err) => {
            if (seq !== loadSeq) return err && err.late ? Promise.race([latest, null]).then((r) => { if (r !== null) return r; failed = err; return false; }) : latest;
            failed = err;
            if (!alive) return false;
            // Signed out, or another account is signed in by now: the app itself says so.
            if (err && (err.status === 401 || err.otherAccount)) return false;
            // There is no plan left to keep on screen. The page is built anew and says why.
            if (isGone(err)) { gone = true; app.rebuild(); return false; }
            stale = err && err.late ? 'Noch keine Antwort vom Server.' : err && err.status === 412 ? err.message + '.' : noAnswer(err) ? 'Keine Verbindung.' : 'Der Server meldet einen Fehler.';
            paintOffline();
            if (!quiet) toast('Der Plan konnte nicht neu geladen werden', 'error');
            quiet = true; // once
            return false;
        };
        let timer;
        const late = new Promise((go) => { timer = setTimeout(() => go(fail({ late: true })), HANGS); });
        const read = Promise.all([api.get('/halls/' + hallId + '/plan'), api.get('/vehicles/unassigned')]).then(use).catch(fail);
        return Promise.race([read.finally(() => clearTimeout(timer)), late]);
    }
    // A list that is read beside the plan, not with every write. The newest answer counts, and
    // when the request fails, the list shown so far stays. use: called when it is another one.
    function beside(list, read, use) {
        let asked = 0, taken = 0, last = JSON.stringify(list);
        return async () => {
            const mine = ++asked;
            let next;
            try { next = await read(); } catch (e) { return; }
            if (!alive || mine < taken) return;
            taken = mine;
            const now = JSON.stringify(next);
            if (now === last) return;
            last = now;
            use(next);
        };
    }
    // The halls to change to or to move a vehicle into.
    const loadHalls = beside(halls, async () => slim(await api.get('/garages/' + ctx.data.hall.garage_id + '/halls')), (list) => { halls = list; paintHalls(); if (!mode) paintDetail(); });
    // The symbols to choose from, the same list as in the vehicle form. Due until the server's own
    // ones were read once; until then only the built-in ones can be chosen.
    let symbols = app.symbols, symbolsDue = canAct;
    const loadSymbols = beside(symbols, async () => { const list = await app.symbolOptions(); symbolsDue = false; return list; }, (list) => { symbols = list; if (detail.querySelector('.hv-symbol')) paintDetail(); });
    // Everything on screen, as when the view was opened: after an outage, and when something was
    // changed on another page or in the icons. A write of this view needs only the plan again.
    function reload(opts = { quiet: true }) {
        loadHalls();
        if (canAct) loadSymbols();
        return refresh(opts);
    }
    function paintOffline() {
        offline.hidden = !stale;
        if (!stale) return;
        offline.replaceChildren(
            el('span', {}, stale + ' Der Plan zeigt den Stand von ' + readAt.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' }) + ' Uhr.'),
            el('button', { type: 'button', class: 'btn btn-sm', onclick: () => reload({}) }, 'Erneut laden'));
    }
    // What a message adds about the plan on screen: once the view was left, there is none.
    const reloaded = (fresh) => (!alive ? '' : fresh ? ' – Plan neu geladen' : ' – der Plan konnte nicht neu geladen werden');
    // Why something was not done. what: what it is about, named once the view was left and another page is open.
    // undo: the press that it was, if it may go well the next time: its notice is back then, with the reason.
    const refused = (what, text, undo) => { if (undo) undo.again = what + ': ' + text; else toast((alive ? '' : what + ': ') + text, 'error'); };
    // A gateway has no words for its failures, and what the server says of its own leaves open what was stored.
    const failText = (err) => (err && err.status && unclear(err) ? silence(err) : app.failText(err, 'Das hat nicht geklappt'));
    // One write, then the truth from the server. `fn` returns a promise. what, undo: as in refused(). of: on whom.
    async function act(what, of, fn, okText, undo) {
        const work = began(of);
        try { const res = await fn(); if (okText) toast(okText, 'success'); if (alive) await refresh({ quiet: true }); return res === undefined ? true : res; }
        catch (err) {
            if (err && err.said) return false; // the app told that the session ended
            if (err && err.status === 409) {
                // Said after the reload, so the sentence is true: a failed reload leaves the old plan up.
                const fresh = await refresh({ quiet: true });
                refused(what, (conflictText(err) || err.message || 'Inzwischen geändert') + reloaded(fresh), mayGo(undo, err) ? undo : null);
            }
            else if (err && err.status === 400) {
                await refresh({ quiet: true });
                refused(what, refusedText(err, older));
            }
            else {
                refused(what, (isGone(err) && 'Das gibt es inzwischen nicht mehr') || failText(err), mayGo(undo, err) ? undo : null);
                // Maybe carried out, or what it was about is gone: the spot or the whole hall.
                if (unclear(err) || isGone(err)) refresh({ quiet: true });
            }
            return false;
        } finally { ended(work); }
    }

    // ---------- painting ----------
    function paint() {
        if (!m) return;
        eyebrow.textContent = m.garageName || 'Garage';
        title.textContent = m.name;
        const occ = occupancy(m), pl = places(m);
        const parts = [count(m.spots.filter((s) => s.vehId).length)];
        if (pl.total) parts.push((pl.total - pl.occupied) + ' von ' + pl.total + ' Plätzen frei');
        else if (occ.pct != null) parts.push(occ.pct + ' % der Fläche belegt');
        if (conflicts.size) parts.push(conflicts.size + (conflicts.size === 1 ? ' Konflikt' : ' Konflikte'));
        counts.textContent = parts.join(' · ');
        const fx = m.floor.map((p) => p[0]), fy = m.floor.map((p) => p[1]);
        const stat = (k, val) => el('span', { class: 'hv-stat' }, el('b', {}, val), ' ' + k);
        stats.replaceChildren(
            stat('frei', occ.net == null ? '–' : Math.round(Math.max(0, occ.net - occ.used)) + ' m²'),
            stat('belegt' + (occ.pct != null ? ' · ' + occ.pct + ' %' : ''), Math.round(occ.used) + ' m²'),
            stat('ausgenommen', occ.net == null ? '–' : Math.round(occ.floorArea - occ.net) + ' m²'),
            stat('Halle', fmtM(Math.max(...fx) - Math.min(...fx)) + ' × ' + fmtM(Math.max(...fy) - Math.min(...fy)) + ' m'),
            stat('Torhöhe', fmtM(m.tor) + ' m'));
        paintHalls(); paintHead(); paintPanes(); paintOverlay(); paintTabs(); paintList(); paintDetail(); paintPlanState(); paintOffline();
    }
    function paintHalls() {
        hallPick.hidden = halls.length < 2;
        hallPick.replaceChildren(...halls.map((h) => { const o = el('option', { value: String(h.id) }, h.name); if (h.id === hallId) o.selected = true; return o; }));
    }
    function paintHead() {
        headActions.replaceChildren();
        if (canEdit && m.draft) headActions.append(el('span', { class: 'hv-chip hv-chip-warn', title: 'Ein Grundriss-Entwurf ist noch nicht übernommen' }, 'Entwurf: ' + (m.draft.by_name || 'offen')));
        headActions.append(el('button', { type: 'button', class: 'btn btn-sm hv-scan-btn', title: 'QR-Code eines Etiketts oder Platzschilds scannen', onclick: scan }, 'Scannen'));
        if (canEdit) headActions.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm hv-edit', onclick: () => app.openEditor(hallId) }, 'Grundriss bearbeiten'));
        if (canEdit) {
            // A stored layout the server cannot merge settings into: saving would be refused every
            // time, so the button says what has to happen first.
            const b = el('button', { type: 'button', class: 'btn btn-ghost btn-sm hv-buffer', onclick: hallSettings }, 'Abstand');
            if (m.foreign) { b.disabled = true; b.title = 'Der Grundriss muss zuerst im Editor übernommen werden'; }
            headActions.append(b);
        }
        headActions.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm hv-export', title: 'Hallenplan als Bild, PDF oder CAD-Datei speichern', onclick: () => openExport({ m, app, root, date: app.fmtDate(app.today()) }) }, 'Exportieren'));
        if (canEdit) headActions.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm hv-icons', title: 'Eigene Draufsicht-Symbole für Gefährte verwalten', onclick: async () => { await app.iconsDialog(); if (alive) reload(); } }, 'Icons'));
    }
    function paintPanes() {
        const pane = root.dataset.pane;
        paneSwitch.replaceChildren(...[['list', 'Liste'], ['plan', 'Plan']].map(([k, lab]) =>
            el('button', { type: 'button', class: 'hv-pane-btn' + (pane === k ? ' on' : ''), 'aria-pressed': String(pane === k), onclick: () => setPane(k) }, lab)));
    }
    function setPane(k) { root.dataset.pane = k; mem.pane = k; paintPanes(); if (k === 'plan') requestAnimationFrame(() => { const r = svg.getBoundingClientRect(); cam.setViewport(r.width, r.height); if (sel && vehOf(sel)) cam.reveal(spotBox(vehOf(sel)), pad()); else if (firstFit || Math.abs(cam.percent - 100) < 1) fit(); else R.sync(); }); }
    function paintOverlay() {
        const due = m.spots.filter(isDue).length, miss = m.spots.filter((s) => s.needsPower && hasPowerZones(m) && !inPower(m, s)).length;
        const opts = [['belegung', 'Belegung', 0], ['strom', 'Strom', miss], ['abholung', 'Abholung', due]];
        overlaySeg.replaceChildren(...opts.map(([k, lab, n]) => el('button', { type: 'button', class: 'hv-seg-btn' + (overlay === k ? ' on' : ''), 'aria-pressed': String(overlay === k), onclick: () => { overlay = k; mem.overlay = k; paintOverlay(); paintPlanState(); paintList(); } },
            lab, n ? el('span', { class: 'hv-seg-n' }, String(n)) : null)));
        const L = {
            belegung: [['st-busy', 'Belegt'], ['st-resv', 'Reserviert'], ['st-move', 'Ein/Aus'], ['is-away', 'Kurz weg']],
            strom: [['ov-ok', 'braucht Strom, steht richtig'], ['ov-miss', 'braucht Strom, steht ohne'], ['ov-off', 'kein Strom nötig']],
            abholung: [['ov-due', 'Mietende in 14 Tagen oder überfällig'], ['ov-off', 'später oder offen']],
        }[overlay];
        legend.replaceChildren(...L.map(([cls, lab]) => el('span', { class: 'hv-leg' }, el('i', { class: 'hv-leg-sw ' + cls }), lab)));
    }
    function hits() {
        const t = app.norm(q.trim());
        if (!t) return null;
        const set = new Set();
        for (const s of m.spots) {
            const pz = placeOf(m, s);
            if ([s.label, s.plate, s.personName, s.type, pz ? pz.name : ''].some((x) => app.norm(x).includes(t))) set.add(s.id);
        }
        return set;
    }
    function paintPlanState() {
        const h = hits();
        const hi = placeHi ? new Set(places(m).list.filter((p) => p.name === placeHi).flatMap((p) => p.spots.map((s) => s.id))) : h;
        R.setState({ sel, group: new Set(group), hi: mode ? null : (placeHi ? null : hi), overlay, dueIds: new Set(m.spots.filter(isDue).map((s) => s.vehId)) });
        svg.querySelectorAll('.pl-zone.is-hit').forEach((n) => n.classList.remove('is-hit'));
        if (placeHi) { const z = m.zones.find((x) => x.name === placeHi && x.kind === 'stell'); if (z) { const n = svg.querySelector('[data-zone="' + z.id + '"]'); if (n) n.classList.add('is-hit'); } }
        renderMode();
    }
    function paintTabs() { keepFocus(tabs, drawTabs); }
    function drawTabs() {
        const pl = places(m);
        const T = [['plan', 'Im Plan', m.spots.length], ['frei', 'Nicht platziert', unplaced.length]];
        if (pl.total) T.push(['plaetze', 'Plätze', pl.total - pl.occupied + ' frei']);
        if (!T.some((x) => x[0] === tab)) tab = 'plan';
        tabs.replaceChildren(...T.map(([k, lab, n]) => el('button', { type: 'button', role: 'tab', 'data-key': k, class: 'hv-tab' + (tab === k ? ' on' : ''), 'aria-selected': String(tab === k), onclick: () => { tab = k; mem.tab = k; paintTabs(); paintList(); } },
            lab, el('span', { class: 'hv-tab-n' }, String(n)))));
    }
    const vehThumb = (v) => { const src = app.vehIcon(v); const i = el('span', { class: 'hv-thumb', 'aria-hidden': 'true' }); if (src) { const img = el('img', { src, alt: '', loading: 'lazy' }); img.addEventListener('error', () => img.remove()); i.append(img); } return i; };
    function paintList() { keepFocus(list, drawList); }
    function drawList() {
        const t = app.norm(q.trim());
        list.replaceChildren();
        const empty = (text) => list.append(el('p', { class: 'hv-empty' }, text));
        if (tab === 'plan') {
            const h = hits();
            if (canAct && !t && (lastArranged() || m.spots.filter((s) => s.vehId).length > 1)) {
                const arr = el('button', { type: 'button', class: 'btn btn-sm hv-arrange', 'data-focus': 'tools', title: 'Sucht für die Gefährte im Plan eine neue, platzsparende Anordnung. Wer auf einem nummerierten Platz oder bei Bedarf im Strombereich steht oder kurz weg ist, bleibt.', onclick: rearrangeAll }, 'Neu anordnen');
                const last = lastArranged(), back = last ? el('button', { type: 'button', class: 'btn btn-sm btn-ghost hv-unarrange', 'data-focus': 'tools', title: 'Zurück an den vorigen Platz: ' + last.names, onclick: () => pressArranged(last) }, backLabel(last)) : null;
                const many = el('button', { type: 'button', class: 'btn btn-sm hv-many' + (picking ? ' on' : ''), 'data-focus': 'tools', 'aria-pressed': String(picking), title: 'Mehrere Gefährte gemeinsam verschieben oder aus dem Plan nehmen. Am PC geht auch Umschalt + Klick oder ein Rahmen mit Umschalt + Ziehen.', onclick: () => { if (picking) select(null); else { picking = true; if (isVeh(sel)) group = [sel]; sel = null; placeHi = null; } paintDetail(); paintPlanState(); paintList(); } }, picking ? 'Auswahl beenden' : 'Mehrere wählen');
                arr.disabled = many.disabled = busyAll; if (back) back.disabled = busyAll;
                put(list, el('div', { class: 'hv-acts hv-arr' }, arr, many, back));
            }
            let rows = m.spots.filter((s) => !h || h.has(s.id));
            if (overlay === 'abholung') rows = rows.slice().sort((a, b) => (a.endDate || '9999').localeCompare(b.endDate || '9999'));
            else rows = rows.slice().sort((a, b) => a.label.localeCompare(b.label, 'de', { numeric: true }));
            if (!rows.length) { empty(t ? 'Kein Gefährt in dieser Halle passt zu „' + q.trim() + '“.' : 'In dieser Halle steht noch kein Gefährt.'); }
            for (const s of rows) {
                const pz = placeOf(m, s), d = dueDays(s.endDate);
                const badges = [];
                if (pz) badges.push(el('span', { class: 'hv-chip hv-chip-place' }, pz.name));
                if (s.away) badges.push(el('span', { class: 'hv-chip' }, 'Kurz weg'));
                if (conflicts.has(s.id)) badges.push(el('span', { class: 'hv-chip hv-chip-bad' }, 'Konflikt'));
                if (overlay === 'strom' && s.needsPower) badges.push(el('span', { class: 'hv-chip ' + (inPower(m, s) || !hasPowerZones(m) ? 'hv-chip-ok' : 'hv-chip-bad') }, 'Strom'));
                if (overlay === 'abholung' && s.endDate) badges.push(el('span', { class: 'hv-chip ' + (d != null && d <= 14 ? 'hv-chip-warn' : '') }, d != null && d < 0 ? 'überfällig' : app.fmtDate(s.endDate)));
                const chosen = group.includes(s.id);
                list.append(el('button', { type: 'button', class: 'hv-row' + (s.id === sel || chosen ? ' on' : ''), 'data-spot': String(s.id), 'aria-pressed': picking || group.length ? String(chosen) : null,
                    onclick: (e) => (canAct && (picking || e.shiftKey || e.ctrlKey || e.metaKey) ? toggleGroup(s.id) : select(s.id, true)) },
                    vehThumb(s), el('span', { class: 'hv-row-main' }, el('strong', {}, s.label), el('span', { class: 'hv-row-sub' }, [s.personName, s.plate && s.plate !== s.label ? s.plate : ''].filter(Boolean).join(' · ') || s.type || ' ')),
                    el('span', { class: 'hv-row-badges' }, ...badges)));
            }
        } else if (tab === 'frei') {
            const rows = unplaced.filter((v) => !t || [v.label, v.plate, v.person_name, v.type].some((x) => app.norm(x).includes(t)));
            if (!rows.length) empty(t ? 'Kein nicht platziertes Gefährt passt zu „' + q.trim() + '“.' : 'Alle Gefährte haben einen Stellplatz.');
            if (canAct && !t && unplaced.length > 1) list.append(el('button', { type: 'button', class: 'btn btn-sm hv-all', title: 'Stellt alle nicht platzierten Gefährte so ein, dass jedes einen Weg zur Fahrstraße behält. Bereits platzierte bleiben stehen.', onclick: placeAll }, 'Alle automatisch einstellen'));
            for (const v of rows) {
                const dim = v.length_m && v.width_m ? fmtM(v.length_m) + ' × ' + fmtM(v.width_m) + ' m' : 'Maße offen';
                const row = el(canAct ? 'button' : 'div', { class: 'hv-row', 'data-veh': String(v.id) },
                    vehThumb({ type: v.type, symbol: v.planner_symbol }), el('span', { class: 'hv-row-main' }, el('strong', {}, v.label), el('span', { class: 'hv-row-sub' }, [v.person_name, dim].filter(Boolean).join(' · '))),
                    el('span', { class: 'hv-row-badges' }, v.needs_power ? el('span', { class: 'hv-chip' }, 'Strom') : null, canAct ? el('span', { class: 'hv-row-go' }, 'Einstellen') : null));
                if (canAct) { row.type = 'button'; row.addEventListener('click', () => startPlace(v)); }
                list.append(row);
            }
        } else {
            const pl = places(m);
            const rows = pl.list.filter((p) => !t || app.norm(p.name).includes(t) || p.spots.some((s) => app.norm(s.label).includes(t)));
            if (!rows.length) empty('Kein Platz passt zu „' + q.trim() + '“.');
            for (const p of rows) {
                const s = p.spots[0];
                list.append(el('button', { type: 'button', class: 'hv-row hv-row-place' + (placeHi === p.name ? ' on' : ''), onclick: () => (s ? select(s.id, true) : showPlace(p.name, true)) },
                    el('span', { class: 'hv-placeno' }, p.name),
                    el('span', { class: 'hv-row-main' }, el('strong', {}, s ? s.label : 'frei'), el('span', { class: 'hv-row-sub' }, s ? (s.personName || ' ') : fmtM(Math.max(p.zone.w, p.zone.h)) + ' × ' + fmtM(Math.min(p.zone.w, p.zone.h)) + ' m')),
                    el('span', { class: 'hv-row-badges' }, el('span', { class: 'hv-chip ' + (s ? '' : 'hv-chip-ok') }, s ? 'belegt' : 'frei'))));
            }
            if (pl.without.length) list.append(el('p', { class: 'hv-note' }, pl.without.length + (pl.without.length === 1 ? ' Gefährt steht' : ' Gefährte stehen') + ' außerhalb der nummerierten Plätze.'));
        }
    }

    // ---------- selection and detail ----------
    function select(id, fromList = false) {
        if (mode) return;
        const many = dropGroup();
        sel = id; mem.sel = id; placeHi = null;
        paintDetail(); paintPlanState();
        if (many) paintList();
        list.querySelectorAll('.hv-row.on').forEach((n) => n.classList.remove('on'));
        const row = id && list.querySelector('[data-spot="' + id + '"]');
        if (row) { row.classList.add('on'); if (!fromList) row.scrollIntoView({ block: 'nearest' }); }
        const s = id && vehOf(id);
        if (s && fromList && isNarrow()) setPane('plan');
        else if (s) requestAnimationFrame(() => cam.reveal(spotBox(s), pad()));
    }
    function showPlace(name, fromList = false) {
        if (mode) return;
        // A link or sign may carry the full name; a place is known by its identifier.
        name = placeId(name);
        const z = name && m.zones.find((x) => x.kind === 'stell' && x.name === name);
        if (!z) return false;
        dropGroup(); sel = null; mem.sel = null; placeHi = name;
        paintDetail(); paintPlanState(); paintList();
        if (fromList && isNarrow()) setPane('plan');
        requestAnimationFrame(() => cam.reveal(spotBox(z), pad()));
        return true;
    }
    function dropGroup() { const had = picking || group.length > 0; group = []; picking = false; return had; }
    // One more or one less; with Shift the vehicle selected so far is the first of them.
    function toggleGroup(id) {
        if (mode || busyAll) return;
        if (!isVeh(id)) { toast('Auf diesem Platz steht kein Gefährt. Er lässt sich nur einzeln wählen.', ''); return; }
        if (!group.length && sel && sel !== id && isVeh(sel)) group = [sel];
        group = group.includes(id) ? group.filter((x) => x !== id) : group.concat(id);
        chose();
    }
    function chose() {
        if (!picking && group.length < 2) { select(group[0] || null); return; }
        sel = null; mem.sel = null; placeHi = null;
        paintDetail(); paintPlanState(); paintList();
    }
    // The selection frame drawn with Shift; what it touches joins the selection.
    function frame(from) {
        const box = svgEl('rect', { class: 'pl-frame' });
        const drawTo = (to) => { Object.entries({ x: Math.min(from.x, to.x), y: Math.min(from.y, to.y), width: Math.abs(to.x - from.x), height: Math.abs(to.y - from.y) }).forEach(([k, v]) => box.setAttribute(k, v)); if (!box.isConnected) R.overlay.append(box); };
        return {
            move(e2, w2) { drawTo(w2); },
            end(e2, w2) {
                box.remove();
                if (mode || busyAll) return;
                const hit = spotsInFrame(m, from, w2).map((s) => s.id);
                if (!hit.length) return;
                group = [...new Set((group.length ? group : isVeh(sel) ? [sel] : []).concat(hit))];
                chose();
            },
            cancel() { box.remove(); },
        };
    }
    const btn = (label, fn, cls = '') => el('button', { type: 'button', class: 'btn btn-sm ' + cls, onclick: fn }, label);
    const fact = (k, v, cls = '') => el('div', { class: 'hv-fact ' + cls }, el('dt', {}, k), el('dd', {}, v));
    function paintDetail() { keepFocus(detail, drawDetail); }
    function drawDetail() {
        detail.replaceChildren();
        if (mode) { detail.hidden = false; paintModePanel(); }
        else if (placeHi) paintPlaceDetail();
        else if (picking || group.length) paintGroupDetail();
        else paintVehDetail();
        root.classList.toggle('has-detail', !detail.hidden);
        root.classList.toggle('has-group', !mode && !placeHi && (picking || group.length > 0));
    }
    function paintVehDetail() {
        const s = sel && vehOf(sel);
        detail.hidden = !s;
        if (!s) return;
        const pz = placeOf(m, s), d = dueDays(s.endDate);
        const warns = [];
        if (conflicts.has(s.id)) warns.push('Steht ungültig: ' + conflicts.get(s.id) + '.');
        if (!heightOK(m, s)) warns.push('Höher als das Tor (' + fmtM(s.H) + ' m, Tor ' + fmtM(m.tor) + ' m).');
        if (!weightOK(m, s)) warns.push('Schwerer als die Bodenlast (' + fmtM(s.t) + ' t, erlaubt ' + fmtM(m.load) + ' t).');
        if (s.needsPower && hasPowerZones(m) && !inPower(m, s)) warns.push('Braucht Strom, steht aber außerhalb des Strombereichs.');
        const dims = s.L && s.W ? fmtM(s.L) + ' × ' + fmtM(s.W) + (s.H ? ' × ' + fmtM(s.H) : '') + ' m' : 'offen';
        put(detail,
            el('div', { class: 'hv-d-head' },
                vehThumb(s),
                el('div', { class: 'hv-d-title' }, el('h3', {}, s.label), el('p', {}, [s.type, s.plate && s.plate !== s.label ? s.plate : ''].filter(Boolean).join(' · ') || ' ')),
                el('button', { type: 'button', class: 'hv-ibtn hv-d-close', 'data-focus': 'pick', 'aria-label': 'Auswahl schließen', onclick: () => select(null) }, '×')),
            warns.length ? el('ul', { class: 'hv-warns' }, ...warns.map((w) => el('li', {}, w))) : null,
            el('dl', { class: 'hv-facts' },
                fact('Platz', pz ? pz.name : (places(m).total ? 'ohne Platznummer' : 'frei gestellt')),
                fact('Person', s.personName ? el('a', { href: '#/persons/' + s.personId }, s.personName) : '–'),
                fact('Maße', dims),
                s.t ? fact('Gewicht', fmtM(s.t) + ' t') : null,
                fact('Zeitraum', s.endDate ? (s.startDate ? app.fmtDate(s.startDate) + ' bis ' : 'bis ') + app.fmtDate(s.endDate) : (s.startDate ? (s.startDate > app.today() ? 'ab ' : 'seit ') + app.fmtDate(s.startDate) : 'offen'), d != null && d <= 14 ? 'is-due' : ''),
                s.away ? fact('Zurzeit', 'kurz weg – der Platz ist gehalten') : null,
                s.needsPower ? fact('Strom', 'wird gebraucht') : null));
        const acts = el('div', { class: 'hv-acts' });
        if (canAct) {
            acts.append(btn('Umsetzen', () => startMove(s), 'btn-primary hv-act-move'));
            if (s.vehId) acts.append(btn('Übergabe', (e) => handover(s, e.currentTarget)));
            if (s.vehId && s.pauseId) acts.append(btn('Wieder da', () => comeBack(s)));
            else if (s.vehId && app.mayPause({ status: s.vehStatus, archived: s.closed })) acts.append(btn('Kurz weg', () => app.pauseSheet({ id: s.vehId, label: s.label, license_plate: s.plate })));
            if (s.vehId) acts.append(btn('Maße', () => dimForm(s)));
        }
        if (s.vehId) acts.append(el('a', { class: 'btn btn-sm', href: '/api/vehicles/' + s.vehId + '/label', target: '_blank', rel: 'noopener' }, 'Etikett'));
        if (s.vehId) acts.append(btn('Gefährt öffnen', () => app.navigate('vehicles/' + s.vehId)));
        detail.append(acts);
        if (canAct) {
            const seg = el('div', { class: 'hv-statseg', role: 'group', 'aria-label': 'Status des Stellplatzes' });
            Object.entries(STATUS).forEach(([k, lab]) => seg.append(el('button', { type: 'button', class: 'hv-seg-btn' + (s.status === k ? ' on' : ''), 'aria-pressed': String(s.status === k), onclick: () => (s.status === k ? null : saveSpot(s, { status: k })) }, lab)));
            detail.append(el('div', { class: 'hv-d-sec' }, el('span', { class: 'hv-d-lab' }, 'Stellplatz'), seg));
            if (m.settings.buffer) detail.append(el('label', { class: 'hv-check' }, (() => { const c = el('input', { type: 'checkbox' }); c.checked = !!s.noBuf; c.addEventListener('change', () => saveSpot(s, { noBuf: c.checked })); return c; })(), ' ohne Abstand zu den Nachbarn'));
            if (s.vehId) {
                const power = el('input', { type: 'checkbox' }), symbol = symbolSelect(s);
                power.checked = s.needsPower;
                const save = (change, shown) => { lendFocus(detail); power.disabled = symbol.disabled = true; saveAttrs(s, change, shown); };
                power.addEventListener('change', () => save({ needs_power: power.checked }, { needsPower: power.checked }));
                symbol.addEventListener('change', () => save({ planner_symbol: symbol.value || null }, { symbol: symbol.value || null }));
                detail.append(el('label', { class: 'hv-check hv-power' }, power, ' braucht Strom'), el('label', { class: 'hv-check hv-symbol' }, 'Symbol', symbol));
            }
            const more = el('div', { class: 'hv-acts hv-acts-quiet' });
            if (halls.length > 1) more.append(btn('In andere Halle', () => toOtherHall(s), 'btn-ghost'));
            more.append(btn('Aus dem Plan nehmen', () => removeSpot(s), 'btn-ghost hv-act-remove'));
            detail.append(more);
        }
    }
    function symbolSelect(s) {
        const own = s.symbol || '';
        return el('select', {}, ...app.withSymbol(symbols, own).map((o) => { const n = el('option', { value: o.value }, o.label); n.selected = o.value === own; return n; }));
    }
    // Need for power or symbol. Only what was changed goes out: the server keeps the other as
    // it stands, whoever set it last.
    async function saveAttrs(s, change, shown) {
        const saved = await act(s.label, [whom(s)], async () => {
            const res = await api.put('/vehicles/' + s.vehId + '/planner', { ...change, partial: true });
            // The saved value goes into the plan at once: the reload after it may fail.
            for (const x of m.spots) if (x.vehId === s.vehId) Object.assign(x, shown);
            return res;
        });
        if (!alive) return;
        // A symbol refused may be gone by now: read again what there is to choose from.
        if (saved === false && 'planner_symbol' in change) loadSymbols();
        R.redrawVehicles(); paint();
    }
    function paintGroupDetail() {
        const items = group.map(vehOf);
        detail.hidden = false;
        const acts = el('div', { class: 'hv-acts' },
            btn('Gemeinsam verschieben', startGroupMove, 'btn-primary hv-group-move'), btn('Aus dem Plan nehmen', removeGroup, 'hv-group-remove'));
        acts.querySelectorAll('button').forEach((b) => { b.disabled = busyAll || !items.length; });
        put(detail,
            el('div', { class: 'hv-d-head' },
                el('div', { class: 'hv-d-title' }, el('h3', { role: 'status' }, items.length ? count(items.length) + ' ausgewählt' : 'Mehrere auswählen'), el('p', {}, 'Antippen nimmt ein Gefährt dazu oder heraus.')),
                el('button', { type: 'button', class: 'hv-ibtn hv-d-close', 'data-focus': 'pick', 'aria-label': 'Auswahl aufheben', onclick: () => select(null) }, '×')),
            items.length ? el('ul', { class: 'hv-group' }, ...items.map((s) => el('li', {}, el('span', {}, s.label), el('button', { type: 'button', class: 'hv-ibtn', 'data-focus': 'pick', 'aria-label': s.label + ' aus der Auswahl nehmen', onclick: () => toggleGroup(s.id) }, '×')))) : null,
            acts);
    }
    function paintPlaceDetail() {
        const p = places(m).list.find((x) => x.name === placeHi);
        detail.hidden = !p;
        if (!p) return;
        const z = p.zone, free = !p.spots.length;
        detail.append(
            el('div', { class: 'hv-d-head' }, el('span', { class: 'hv-placeno hv-placeno-lg' }, p.name),
                el('div', { class: 'hv-d-title' }, el('h3', {}, 'Platz ' + p.name), el('p', {}, free ? 'frei' : 'belegt: ' + p.spots.map((s) => s.label).join(', '))),
                el('button', { type: 'button', class: 'hv-ibtn hv-d-close', 'aria-label': 'Auswahl schließen', onclick: () => { placeHi = null; paintDetail(); paintPlanState(); paintList(); } }, '×')),
            el('dl', { class: 'hv-facts' }, fact('Größe', fmtM(Math.max(z.w, z.h)) + ' × ' + fmtM(Math.min(z.w, z.h)) + ' m'),
                fact('Strom', m.zones.some((x) => x.kind === 'power' && pointInBlock(centre(z).x, centre(z).y, x)) ? 'ja' : 'nein')));
        const acts = el('div', { class: 'hv-acts' });
        if (free && canAct && unplaced.length) acts.append(btn('Gefährt hier einstellen', () => pickForPlace(p), 'btn-primary'));
        if (!free) acts.append(btn('Gefährt zeigen', () => select(p.spots[0].id)));
        acts.append(el('a', { class: 'btn btn-sm', href: '/api/halls/' + hallId + '/place-labels?platz=' + encodeURIComponent(p.name), target: '_blank', rel: 'noopener' }, 'Platzschild'));
        detail.append(acts);
    }
    async function pickForPlace(p) {
        const fitting = unplaced.filter((v) => { const f = app.catFoot(v.type); return fitInZone(p.zone, v.length_m || f[0], v.width_m || f[1]).fits; });
        const pool = fitting.length ? fitting : unplaced;
        let go = null;
        await app.formModal({
            title: 'Platz ' + p.name + ' belegen', submitLabel: 'Weiter',
            fields: [{ name: 'veh', label: fitting.length ? 'Gefährt (passt auf den Platz)' : 'Gefährt (keines passt genau)', type: 'select', value: String(pool[0].id), options: pool.map((v) => ({ value: String(v.id), label: v.label + (v.person_name ? ' · ' + v.person_name : '') })) }],
            // The plan may have been loaded again while the form was open: vehicle and place count
            // as they are now. If it cannot be done any more, the form stays and says so.
            save: async (d) => {
                const is = (v) => String(v.id) === d.veh, v = unplaced.find(is), now = places(m).list.find((x) => x.name === p.name);
                if (!v) throw new Error(notToPlace(pool.find(is)));
                if (!now || now.spots.length) throw new Error('Platz ' + p.name + (now ? ' ist inzwischen belegt' : ' gibt es nicht mehr'));
                go = () => startPlace(v, now);
            },
        });
        if (go) go();
    }

    // ---------- modes: einstellen, umsetzen, aus anderer Halle ----------
    // The size a position is worked out for, for the server to compare: measured anew since,
    // the vehicle would stand on a spot of its former size.
    const sizeOf = (v) => ({ length_m: v.length_m, width_m: v.width_m });
    const footOf = (v) => { const f = app.catFoot(v.type); return { w: v.length_m || f[0], h: v.width_m || f[1] }; };
    // The vehicle's previous spot, still there and empty as the plan stands now. A position on
    // it takes the spot over instead of running into it.
    const prevSpot = () => (mode && mode.prevId ? m.spots.find((s) => s.id === mode.prevId && !s.vehId && !s.held) || null : null);
    function spotUnder(c) { const s = prevSpot(); return s && meetsSpot(m, { ...c, noBuf: s.noBuf }, s) ? s : null; }
    function selfOf(c) { const s = mode.selfId == null ? spotUnder(c) : null; return s ? s.id : mode.selfId; }
    // For several at once the candidate is the box around them; m without them is what it meets.
    const shiftOf = (c) => ({ dx: r2(c.x - mode.box.x), dy: r2(c.y - mode.box.y) });
    const groupCheck = (c) => { const d = shiftOf(c); return checkGroup(m, mode.items, d.dx, d.dy, wallsC); };
    function snapCand(c) {
        if (mode.type === 'group') {
            const others = { ...m, spots: m.spots.filter((s) => !mode.ids.has(s.id)) }, d = magnet(others, c, null, wallsC, Math.max(0.15, Math.min(0.6, 14 / cam.k)));
            const rnd = (n, o) => o + Math.round((n - o) * 20) / 20;
            const tries = [[d.dx, d.dy], [d.dx, 0], [0, d.dy], [0, 0]].map(([dx, dy]) => ({ ...c, x: dx ? c.x + dx : rnd(c.x, mode.box.x), y: dy ? c.y + dy : rnd(c.y, mode.box.y) }));
            return tries.find((t) => groupCheck(t).ok) || tries[3];
        }
        // Flush to walls, areas and neighbours first; an axis that catches nothing lands on
        // a 5 cm raster. A catch that would make the position invalid is not taken.
        const reach = Math.max(0.15, Math.min(0.6, 14 / cam.k));
        const self = selfOf(c), d = magnet(m, c, self, wallsC, reach), rnd = (n) => Math.round(n * 20) / 20;
        const at = (dx, dy) => ({ ...c, x: dx ? c.x + dx : rnd(c.x), y: dy ? c.y + dy : rnd(c.y) });
        const tries = [[d.dx, d.dy], [d.dx, 0], [0, d.dy], [0, 0]].map(([dx, dy]) => at(dx, dy));
        const out = tries.find((t) => checkPlacement(m, t, self, wallsC).ok) || tries[0];
        // A named place pulls the vehicle in when it fits: that is what the number is for.
        const cc = centre(out), z = m.zones.find((x) => x.kind === 'stell' && x.name && pointInBlock(cc.x, cc.y, x));
        if (z) { const f = fitInZone(z, out.w, out.h); if (f.fits && places(m).list.find((p) => p.zone === z).spots.every((s) => s.id === self)) return { ...out, x: f.x, y: f.y, rot: f.rot }; }
        return out;
    }
    // Where it could stand in the plan as it is now, the vehicle's previous spot first. Worked out
    // again after every reload: what was free may be taken.
    function suggestFor(md) {
        if (md.type === 'group') return [];
        const found = suggest(m, md.cand.w, md.cand.h, { limit: 4, needsPower: md.needsPower, selfId: md.selfId, PG: window.PG, urgency: md.urgency || 0 });
        const prev = md.veh ? previousPlace(m, md.veh, md.cand.w, md.cand.h, wallsC) : null;
        md.prevId = prev ? prev.spot.id : null;
        if (!prev) return found;
        return [{ x: prev.x, y: prev.y, w: prev.w, h: prev.h, rot: prev.rot, place: null, power: inPower(m, prev), prev: md.veh.prev_from_copy ? 'Vorjahresplatz' : 'Bisheriger Platz' }].concat(found.slice(0, 3));
    }
    function enter(next) {
        mode = next;
        mode.cx = exitContext(window.PG, m, wallsC);
        mode.sugg = suggestFor(mode);
        if (!mode.keep && mode.sugg.length) mode.cand = { ...mode.cand, ...pick(mode.sugg[0]) };
        root.classList.add('in-mode');
        if (isNarrow()) setPane('plan');
        paintDetail(); paintPlanState();
        requestAnimationFrame(() => { if (mode) cam.reveal(spotBox(mode.cand), pad()); });
    }
    const pick = (sg) => ({ x: sg.x, y: sg.y, rot: sg.rot });
    function leave() { mode = null; root.classList.remove('in-mode'); banner.hidden = true; pointer.cancelDrag(); paintDetail(); paintPlanState(); }
    // What placing takes from the vehicle's entry in the list.
    const placing = (v) => ({ title: v.label + ' einstellen', veh: v, needsPower: !!v.needs_power, urgency: urgencyOf(v.end_date) });
    // from: the position the user already chose for it; the new footprint keeps its centre.
    function startPlace(v, place = null, from = null) {
        const f = footOf(v), c0 = cam.toWorld(cam.vw / 2, cam.vh / 2);
        let cand = { x: r2(c0.x - f.w / 2), y: r2(c0.y - f.h / 2), w: f.w, h: f.h, rot: 0 };
        let keep = false;
        if (place) { const z = fitInZone(place.zone, f.w, f.h); cand = { ...cand, x: z.x, y: z.y, rot: z.rot }; keep = true; }
        if (from) { const c = centre(from); cand = { ...cand, x: r2(c.x - f.w / 2), y: r2(c.y - f.h / 2), rot: from.rot }; keep = true; }
        dropGroup(); sel = null; placeHi = null;
        enter({ type: 'place', ...placing(v), numbered: place, touched: !!from, cand, keep, selfId: null, okLabel: 'Hier einstellen' });
    }
    // Its size decides where a vehicle fits, so it can be entered before it is placed: the
    // suggestions are then worked out for the new size.
    async function sizeFirst() {
        const v = mode.veh;
        const dims = await dimForm({ vehId: v.id, label: v.label, L: v.length_m, W: v.width_m, H: v.height_m, t: v.weight_t });
        // The saved size counts from here on, not only after the reload (which may take long or
        // fail): whatever is confirmed meanwhile stands with it. What else the list names comes
        // with the reload (apply): the category's default for a size left empty, and a size that
        // was stored although the form got no answer and was closed.
        if (dims && alive && mode && mode.type === 'place' && mode.veh.id === v.id) startPlace({ ...mode.veh, ...dims }, mode.numbered, mode.touched ? mode.cand : null);
    }
    // 0 = stays long, 1 = is collected soon: early pick-ups go near the gate.
    function urgencyOf(end) { const d = dueDays(end ? String(end).slice(0, 10) : null); return d == null || !Number.isFinite(d) ? 0 : Math.max(0, Math.min(1, 1 - (d - 30) / 150)); }
    function startMove(s, dragging = false) {
        enter({ type: 'move', urgency: urgencyOf(s.endDate), title: s.label + ' umsetzen', spot: s, cand: { x: s.x, y: s.y, w: s.w, h: s.h, rot: s.rot, noBuf: s.noBuf }, keep: true, selfId: s.id, needsPower: s.needsPower, okLabel: 'Hier abstellen', dragging });
    }
    function startGroupMove() {
        const items = group.map(vehOf);
        if (!items.length || busyAll || mode) return;
        const box = boxAround(items);
        enter({ type: 'group', title: count(items.length) + ' verschieben', items, rev: m.rev, ids: new Set(group), box, cand: { ...box }, keep: true, selfId: null, okLabel: 'Hier abstellen' });
    }
    function setCand(c, light = false) {
        if (!mode) return;
        mode.cand = { ...mode.cand, x: c.x, y: c.y, rot: c.rot == null || mode.type === 'group' ? mode.cand.rot : c.rot };
        mode.touched = true; mode.light = light; mode.chk = null;
        renderMode();
        if (!light) { keepFocus(detail, paintModePanel); cam.reveal(spotBox(mode.cand), pad()); }
    }
    function modeCheck() {
        if (mode.type === 'group') {
            const c = groupCheck(mode.cand);
            if (!c.ok || mode.light || !mode.cx || !mode.cx.on) return c;
            // Who can leave now and could not afterwards, moved along or not.
            const out = (all) => all.filter((s) => canExit(mode.cx, s, all.filter((o) => o !== s)));
            if (!mode.free) mode.free = out(m.spots).map((s) => s.id);
            const then = new Set(out(c.after.spots).map((s) => s.id)), shut = mode.free.filter((id) => !then.has(id));
            return shut.length ? { ok: true, warn: (shut.length === 1 ? vehOf(shut[0]).label + ' wäre' : shut.length + ' Gefährte wären') + ' zugeparkt' } : { ok: true };
        }
        const under = mode.selfId == null ? spotUnder(mode.cand) : null, self = under ? under.id : mode.selfId;
        const c = checkPlacement(m, under ? { ...mode.cand, noBuf: under.noBuf } : mode.cand, self, wallsC);
        if (!c.ok) return c;
        const pz = m.zones.find((z) => z.kind === 'stell' && z.name && pointInBlock(centre(mode.cand).x, centre(mode.cand).y, z));
        const res = { ok: true, place: pz ? pz.name : null, power: inPower(m, mode.cand) };
        // Way out: allowed either way, but said. Skipped while the pointer is still dragging.
        if (!mode.light && mode.cx && mode.cx.on) {
            const others = m.spots.filter((s) => s.id !== self), without = (s) => others.filter((o) => o !== s);
            if (!canExit(mode.cx, mode.cand, others)) res.warn = 'von hier führt kein Weg zur Fahrstraße';
            else {
                if (!mode.free || mode.freeOf !== self) { mode.free = others.filter((s) => canExit(mode.cx, s, without(s))); mode.freeOf = self; }
                const shut = mode.free.filter((s) => !canExit(mode.cx, s, without(s).concat([mode.cand])));
                if (shut.length) res.warn = (shut.length === 1 ? shut[0].label + ' wäre' : shut.length + ' Gefährte wären') + ' zugeparkt';
            }
        }
        return res;
    }
    // Rotation handle above the short side's middle, a constant size on screen.
    function knob(b) {
        const c = centre(b), d = b.h / 2 + 26 / cam.k;
        const g = svgEl('g', { class: 'pl-rot', 'data-rot': 1, transform: 'translate(' + c.x + ' ' + c.y + ') rotate(' + (b.rot || 0) + ')' },
            svgEl('line', { x1: 0, y1: -b.h / 2, x2: 0, y2: -d }),
            svgEl('circle', { class: 'pl-rot-hit', cx: 0, cy: -d, r: 20 / cam.k }),
            svgEl('circle', { class: 'pl-rot-dot', cx: 0, cy: -d, r: 8 / cam.k }));
        const t = svgEl('title'); t.textContent = 'Drehen (15°-Schritte, frei mit Alt)'; g.append(t);
        return g;
    }
    // A suggestion on the plan goes by where it is, not by its number: the plan may be loaded
    // again between press and release, and the list with it (bindPointer: aim).
    const suggName = (sg) => [sg.x, sg.y, sg.rot || 0].join(' ');
    function renderMode() {
        R.overlay.replaceChildren();
        if (!mode) { const s = canAct && sel ? vehOf(sel) : null; if (s) R.overlay.append(knob(s)); return; }
        mode.sugg.forEach((sg, i) => {
            const c = centre({ ...mode.cand, x: sg.x, y: sg.y });
            const g = svgEl('g', { class: 'pl-sugg', 'data-sugg': suggName(sg), transform: 'translate(' + c.x + ' ' + c.y + ') rotate(' + (sg.rot || 0) + ')' },
                svgEl('rect', { x: -mode.cand.w / 2, y: -mode.cand.h / 2, width: mode.cand.w, height: mode.cand.h, rx: 0.2 }));
            const t = svgEl('text', { x: c.x, y: c.y + 0.28, class: 'pl-sugg-n', 'text-anchor': 'middle', 'font-size': 0.8, 'data-sugg': suggName(sg) });
            t.textContent = String(i + 1);
            R.overlay.append(g, t);
        });
        const chk = mode.chk || (mode.chk = modeCheck()), c = centre(mode.cand);
        const tone = chk.ok ? (chk.warn ? 'warn' : 'ok') : 'bad';
        if (mode.type === 'group') {
            const d = shiftOf(mode.cand);
            mode.items.forEach((s) => { const k = centre(s); R.overlay.append(svgEl('g', { class: 'pl-ghost ' + tone, 'data-ghost': 1, transform: 'translate(' + (k.x + d.dx) + ' ' + (k.y + d.dy) + ') rotate(' + (s.rot || 0) + ')' }, svgEl('rect', { x: -s.w / 2, y: -s.h / 2, width: s.w, height: s.h, rx: 0.2 }))); });
        } else R.overlay.append(svgEl('g', { class: 'pl-ghost ' + tone, 'data-ghost': 1, transform: 'translate(' + c.x + ' ' + c.y + ') rotate(' + (mode.cand.rot || 0) + ')' },
            svgEl('rect', { x: -mode.cand.w / 2, y: -mode.cand.h / 2, width: mode.cand.w, height: mode.cand.h, rx: 0.2 }),
            svgEl('path', { d: 'M' + (-mode.cand.w / 2 + 0.15) + ' 0l0.35 -0.3v0.6z', class: 'pl-ghost-front' })), knob(mode.cand));
        banner.hidden = false;
        banner.className = 'hv-banner ' + tone;
        banner.textContent = chk.ok ? (chk.place ? 'Platz ' + chk.place + ' ist frei' : 'Hier ist frei') + (chk.warn ? ', aber ' + chk.warn + '.' : '.') : 'Hier geht es nicht: ' + chk.text + '.';
        const ok = detail.querySelector('.hv-mode-ok');
        if (ok) ok.disabled = !chk.ok;
        const why = detail.querySelector('.hv-mode-why');
        const turn = Math.round(mode.cand.rot || 0) % 90 ? ' · ' + Math.round(mode.cand.rot) + '°' : '';
        if (why) { why.textContent = chk.ok ? (chk.place ? 'Platz ' + chk.place : 'Freie Fläche') + (mode.needsPower && hasPowerZones(m) ? (chk.power ? ' · mit Strom' : ' · ohne Strom') : '') + turn + (chk.warn ? ' · Achtung: ' + chk.warn : '') : 'Nicht möglich: ' + chk.text; why.className = 'hv-mode-why ' + tone; }
    }
    function paintModePanel() {
        detail.replaceChildren();
        detail.hidden = false;
        const sugg = el('div', { class: 'hv-sugg' });
        if (mode.sugg.length) mode.sugg.forEach((sg, i) => sugg.append(el('button', { type: 'button', class: 'hv-sugg-btn', 'aria-label': 'Vorschlag ' + (i + 1) + (sg.prev ? ', ' + sg.prev : '') + (sg.place ? ', Platz ' + sg.place : '') + (sg.power ? ', mit Strom' : ''), onclick: () => setCand(pick(sg)) },
            el('span', { class: 'hv-sugg-no' }, String(i + 1)), el('span', { class: 'hv-sugg-txt' }, sg.prev ? sg.prev : sg.place ? 'Platz ' + sg.place : ((sg.reasons || []).filter((r) => r !== 'Strom').join(' · ') || 'Freie Fläche')), sg.power ? el('span', { class: 'hv-chip hv-chip-ok' }, 'Strom') : null)));
        else sugg.append(el('p', { class: 'hv-note' }, mode.cx && mode.cx.on ? 'Kein freier Vorschlag mit Weg zur Fahrstraße für diese Größe. Stelle auf dem Plan antippen.' : 'Kein freier Vorschlag für diese Größe. Stelle auf dem Plan antippen.'));
        detail.append(
            el('div', { class: 'hv-d-head' }, el('div', { class: 'hv-d-title' }, el('h3', {}, mode.title), el('p', {}, fmtM(mode.cand.w) + ' × ' + fmtM(mode.cand.h) + ' m' + (mode.veh && !(mode.veh.length_m && mode.veh.width_m) ? ' · Maße offen' : '') + (mode.from ? ' · aus ' + mode.from : '')))),
            el('p', { class: 'hv-mode-why' }),
            el('span', { class: 'hv-d-lab' }, 'Vorschläge'), sugg,
            el('p', { class: 'hv-note hv-mode-hint' }, 'Oder die Stelle auf dem Plan antippen und das Gefährt dorthin ziehen. Es rastet an Wänden und Nachbarn ein; der runde Griff dreht es, auch schräg.'),
            el('div', { class: 'hv-acts' },
                btn(mode.okLabel, confirmMode, 'btn-primary hv-mode-ok'),
                btn('Drehen', () => setCand({ ...mode.cand, rot: ((mode.cand.rot || 0) + 90) % 360 }), 'hv-mode-rot'),
                mode.veh ? btn('Maße', sizeFirst, 'hv-mode-size') : null,
                btn('Abbrechen', cancelMode, 'btn-ghost hv-mode-cancel')));
        if (mode.type === 'group') {
            detail.querySelectorAll('.hv-sugg,.hv-mode-rot').forEach((n) => n.remove());
            [...detail.querySelectorAll('.hv-d-lab')].forEach((n) => n.remove());
            detail.querySelector('.hv-d-title p').textContent = names(mode.items);
            detail.querySelector('.hv-mode-hint').textContent = 'Die Gruppe auf dem Plan ziehen oder die Stelle antippen, an der ihre Mitte stehen soll. Die Abstände untereinander bleiben.';
        }
        renderMode();
    }
    function cancelMode() { if (mode && mode.type === 'incoming') incoming = null; leave(); }
    async function confirmMode() {
        if (!mode || !modeCheck().ok) return;
        if (mode.type === 'group') { confirmGroup(); return; }
        const md = mode, c = md.cand;
        const geom = { x: r2(c.x), y: r2(c.y), w: r2(c.w), h: r2(c.h), rot: Math.round(c.rot || 0) };
        // The layout the position was just checked against: the server refuses the write if this
        // hall's layout is another one by now. For a vehicle from another hall that is this hall.
        const rev = m.rev;
        // What a move rests on: the spot as it was when the move began (`md.spot` is not replaced
        // by a reload) and the vehicle standing on it, or that none does. Changed since, the server refuses.
        // The plan the position was checked against, for the way back of a move.
        const lay = m, layWalls = wallsC;
        // The previous spot under the position, read before leave() ends the mode.
        const under = md.type === 'place' ? spotUnder(c) : null;
        if (under) {
            // Cut to the footprint and linked in one request: the server writes both or neither.
            leave();
            const res = await act(md.veh.label, [whom({ vehId: md.veh.id })], () => api.put('/spots/' + under.id + '/vehicle', { vehicle_id: md.veh.id, geometry: { ...geom, status: 'busy', noBuf: under.noBuf || undefined }, hall_rev: rev, expect_version: under.version || undefined, expect_empty: true, expect_unplaced: true, expect_size: sizeOf(md.veh) }),
                md.veh.label + (md.veh.prev_from_copy ? ' steht wieder auf dem Platz vom Vorjahr' : ' steht wieder auf dem bisherigen Platz'));
            if (res) { tab = 'plan'; paintTabs(); paintList(); select(under.id); }
        } else if (md.type === 'place') {
            leave();
            const res = await act(md.veh.label, [whom({ vehId: md.veh.id })], () => api.post('/halls/' + hallId + '/placements', { vehicle_id: md.veh.id, geometry: { ...geom, status: 'busy' }, hall_rev: rev, expect_size: sizeOf(md.veh) }), md.veh.label + ' steht im Plan');
            if (res && res.id) { tab = 'plan'; paintTabs(); paintList(); select(res.id); }
        } else if (md.type === 'move') {
            const s = md.spot, before = { x: s.x, y: s.y, w: s.w, h: s.h, rot: s.rot, status: s.status, noBuf: s.noBuf || undefined };
            const step = stepOf('Umsetzen von ' + s.label, s);
            leave();
            const res = await act(s.label, [whom(s)], async () => {
                const r = await api.post('/spots/' + s.id + '/move', { geometry: { ...geom, status: s.status, noBuf: s.noBuf || undefined }, ...held(s), hall_rev: rev });
                ledTo(step, { id: s.id, version: r && r.version });
                return r;
            });
            // Undo takes back this move only. The version the move answered with names this very
            // write, so a vehicle moved away and back again is noticed too; an answer without one
            // falls back to `expect`, where the move put the vehicle. If someone moved it again
            // since, the server refuses and the plan is reloaded.
            // The place it goes back to must be valid in the layout of the move, the one `rev` names:
            // the plan may have been reloaded while the vehicle was being moved, with a wall where it
            // stood. Then there is no way back to offer.
            const back = (at, within) => api.post('/spots/' + at.id + '/move', { geometry: before, ...(at.version ? { expect_version: at.version } : { expect: geom }), ...occupant(s), ...stillThere(s), hall_rev: rev }, undefined, within);
            if (res && checkPlacement(lay, before, s.id, layWalls).ok) offerStep(s.label + ' umgesetzt', step, back);
            else if (res) toast(s.label + ' umgesetzt', 'success');
        } else {
            const s = md.spot;
            leave(); incoming = null;
            const res = await act(s.label, [whom(s)], () => api.post('/spots/' + md.spotId + '/move', { hall_id: hallId, geometry: { ...geom, status: s.status, noBuf: s.noBuf || undefined }, ...held(s), hall_rev: rev }), s.label + ' steht jetzt in ' + m.name);
            if (res && res.id) select(res.id);
        }
    }

    // ---------- alle einstellen ----------
    // Places every unplaced vehicle at once (packVehicles: free numbered places first, a way
    // out for everyone). Vehicles already on the plan are not moved.
    // The buttons above the list and those of a chosen group wait while the plan is changed. Counted: something
    // may be taken back while a change still hangs (takeBack).
    function setBusy(on) { busyAll += on ? 1 : -1; if (alive) { paintList(); if (!mode) paintDetail(); } }
    let asking = false; // the question of this run is the one open in the app's confirm dialog
    async function placeAll() {
        const PG = window.PG;
        if (!PG || busyAll || mode || !unplaced.length) return;
        let work = null;
        setBusy(true);
        try {
            const walls = wallsC, pad = m.settings.buffer ? m.settings.bufferM : 0.3;
            // The layout this run is worked out for. The plan may be reloaded while the question
            // is open; the positions stay those of this revision, and the server refuses them
            // if the layout is another one by then.
            const rev = m.rev, seen = seenSpots(m);
            const res = packVehicles(PG, m, walls, unplaced.map((v) => ({ key: v.id, ...footOf(v), label: v.label, v })), pad);
            const plan = res.plan.map(({ it, g }) => ({ v: it.v, g }));
            if (!plan.length) { toast(res.exits ? 'Für kein Gefährt ist ein Platz mit Weg zur Fahrstraße frei.' : 'Für kein Gefährt ist ein Platz frei.', 'error'); return; }
            const all = unplaced.length, n = plan.length;
            const msg = (n === all ? (n === 1 ? 'Das Gefährt passt' : 'Alle ' + n + ' Gefährte passen') : n + ' von ' + all + ' Gefährten passen') + ' in die Halle.'
                + (res.exits ? ' Jedes behält einen Weg zur Fahrstraße.' : ' Diese Halle hat keine Fahrstraße und kein Tor; ein Weg hinaus wird deshalb nicht geprüft.')
                + ' Bereits platzierte Gefährte bleiben stehen.' + (n < all ? ' Die übrigen bleiben unter „Nicht platziert“.' : '');
            // The question belongs to this view: left while it waits in the queue, it does not open;
            // left while it is open, the cleanup closes it. Whatever it answers, a view that is
            // gone writes nothing.
            let ok = false;
            try { ok = await app.confirmDialog('Alle automatisch einstellen', msg, 'Einstellen', { valid: () => (asking = alive) }); }
            finally { asking = false; }
            if (!ok || !alive) return;
            work = began(plan.map(({ v }) => whom({ vehId: v.id })));
            const name = 'Alle einstellen', made = [], no = app.toastTurn();
            let failed = 0, stopped = null, cut = false;
            for (const { v, g } of plan) {
                // The way out holds for the hall as it was, with the ones this run has placed. One
                // whose answer named no version cannot be told from someone else's.
                const spots_seen = made.every((u) => u.to.version) ? [...seen, ...made.map((u) => u.to)] : undefined;
                // Left in the middle of the run: the request under way may finish, no further one starts.
                if (!alive) { cut = true; break; }
                goesOn(work);
                // The version in the answer names this very write; Undo deletes on that condition only. Without
                // an answer for so long (HANGS), it counts as none: what was placed before could not be taken back.
                try { const r = await api.post('/halls/' + hallId + '/placements', { vehicle_id: v.id, geometry: { ...g, status: 'busy' }, hall_rev: rev, spots_seen, expect_size: sizeOf(v) }, undefined, undefined, app.timeLimit(HANGS)); if (r && r.id) made.push(ledTo({ what: 'Einstellen von ' + v.label, no, x: { vehicle_id: v.id }, was: { left: r.left_spot } }, { id: r.id, version: r.version })); }
                catch (err) {
                    if (err && err.said) { cut = true; break; } // the app told that the session ended
                    // Any conflict means the plan is no longer the one this run was worked out for:
                    // the rest of it is void. The code only chooses the words. 412: not carried out, since the
                    // sign-in is another account's, another one or was not confirmed; so it would be with the rest.
                    if (err && (err.status === 409 || err.status === 412)) { stopped = conflictText(err) || (err.status === 412 ? err.message : 'Der Plan wurde inzwischen geändert'); break; }
                    // No answer or an error of the server: it may have stored this placement all the same. The
                    // run stops here. Which write put a vehicle where the plan then shows it cannot
                    // be told, so it is not counted and never Undo's to delete.
                    if (cutOff(err)) { stopped = silence(err); break; }
                    if (unclear(err)) { stopped = (noAnswer(err) ? 'Keine Verbindung zum Server. ' : 'Der Server meldet einen Fehler. ') + v.label + ' ist vielleicht trotzdem gespeichert, bitte im Plan prüfen'; break; }
                    failed++;
                }
            }
            const fresh = await refresh({ quiet: true });
            if (gone) return; // the page says so, and there is nothing left to take back
            // What Undo may take back, also when the hall was left: the placements whose answer named their
            // version. A spot someone changed since has another version by then, and the server refuses its delete.
            const undo = made.filter((u) => u.to.version), skipped = made.length - undo.length;
            // Whether it was "kurz weg" as the run ended, where the plan just loaded tells.
            for (const u of undo) { const s = fresh && vehOf(u.to.id); if (s) u.away = s.away; }
            if (alive) { tab = 'plan'; paintTabs(); paintList(); }
            const some = made.length + ' von ' + n + (n === 1 ? ' Gefährt' : ' Gefährten') + ' eingestellt';
            if (stopped) refused(name, stopped + '. ' + some + reloaded(fresh));
            if (failed) refused(name, cannot(failed, 'gespeichert'));
            const done = (cut ? 'Abgebrochen: ' + some : count(made.length) + ' eingestellt')
                + (!skipped ? '' : undo.length ? '. ' + skipped + ' davon ' + (skipped === 1 ? 'lässt' : 'lassen') + ' sich nicht zurücknehmen' : '. Zurücknehmen ist hier nicht möglich');
            if (undo.length) offerUndo(done, 'Einstellen von ' + undo.length + (undo.length === 1 ? ' Gefährt' : ' Gefährten'), undo,
                (view, name, press) => view.undoPlaced(undo, skipped, name, press), 9000);
            else if (made.length) toast(done, skipped ? '' : 'success');
        } finally { setBusy(false); if (work) ended(work); }
    }
    const cannot = (k, what) => k + (k === 1 ? ' Gefährt konnte' : ' Gefährte konnten') + ' nicht ' + what + ' werden' + (older ? '. ' + OLDER : '');
    // Takes the placements of a run back, one by one. skipped: how many of them cannot be. True when
    // all are, otherwise it says how many stay. Pressed again after that, only those are sent.
    async function undoPlaced(placed, skipped, name, press) {
        setBusy(true);
        try {
            if (!await allSettled(name, press)) return false;
            // off: how it would have left the plan, as far as this page knows: by this request or the one of an
            // earlier press, which the server may have carried out although no answer came (open), or by a later
            // step. One that a later step moved on is not sent, nor are the rest once nobody or another account
            // is signed in here, or the server cannot say who is (out). retry: whether those may go the next time.
            const due = placed.filter((p) => !p.undone), failed = [];
            let out = false, retry = false;
            for (const p of due) {
                const { id, version } = nowAt(p.x, p.to), led = end(p.x, p.to), off = { left: id }, later = since(p.x, p.to), open = p.open;
                if (later) { p.open = false; retry = retry || press.ahead; } // went on from there
                if (out || later) { failed.push({ p, id, off: led.left ? led : p.open ? off : {}, why: later && blocked(later) + '. ' }); continue; }
                p.open = true;
                goesOn(press);
                try { await delSpot(id, version, p.x.vehicle_id, p.away, false, press.within); putBack(p, off); }
                catch (err) {
                    const lost = unclear(err), kept = cutOff(err) && !open; // kept: for the words
                    p.open = open || lost;
                    failed.push({ p, id, off: p.open ? off : {}, lost, kept, why: reason(err) + '. ' });
                    retry = retry || ((!lost || kept) && mayGo(press, err));
                    if (err && [401, 412].includes(err.status)) out = true;
                }
            }
            // The reload tells what became of those: a vehicle whose spot is gone and which is
            // unplaced again is taken back, by whomever. Any other was kept, or stays open.
            // It also tells for one that was refused what became of an earlier press without an answer.
            const now = await refresh({ quiet: true });
            if (now) failed.forEach((x) => { if (x.lost === false) x.p.open = false; });
            const isOff = ({ p, id }) => now && !vehOf(id) && unplaced.some((v) => v.id === p.x.vehicle_id);
            failed.filter(isOff).forEach((x) => putBack(x.p, x.off));
            // All of them were off before, by a later step or by somebody else: nothing on the plan shows the press.
            if (failed.length === due.length && failed.every((x) => isOff(x) && !x.p.open)) {
                refused(name, due.length === 1 ? 'Das Gefährt steht schon nicht mehr im Plan' : 'Die Gefährte stehen schon nicht mehr im Plan');
                return false;
            }
            const unsaid = (x) => x.p.open && !x.kept, left = failed.filter((x) => !isOff(x)), unsure = left.filter(unsaid).length, kept = skipped + left.length - unsure;
            const why = (open) => [...new Set(left.filter((x) => x.why && unsaid(x) === open).map((x) => x.why))].join('');
            if (kept) refused(name, why(false) + cannot(kept, 'zurückgenommen'), retry && !unsure ? press : null);
            if (unsure) refused(name, why(true) + (unsure === 1 ? 'Bei 1 Gefährt ist offen, ob es zurückgenommen wurde' : 'Bei ' + unsure + ' Gefährten ist offen, ob sie zurückgenommen wurden') + ' – bitte im Plan prüfen', press);
            return !kept && !unsure;
        } finally { setBusy(false); }
    }

    // ---------- taking back ----------
    // A notice with "Rückgängig" belongs to the app and is still there on the next page, also when the hall was
    // left and opened again meanwhile. An earlier step often needs the later one to be taken back first, for its
    // place is free again and where its vehicles stand is known only then. So what is pressed waits for the
    // presses before it and for what is being written, in this hall or on one of its vehicles in another. The
    // plan on screen shows what came of it, or a message says so. If the server could not be reached, that
    // message offers it again (press.again), and nothing is sent for the ones pressed after it: they are
    // offered again as well, to go in the same order.
    // A request that hangs holds nothing up for good: some time after it began or last got on (HANGS), it no
    // longer counts. What became of a change of several on one of these vehicles the server is asked then
    // (allSettled), and by the versions it refuses what does not fit any more.
    // The step goes to the newest view of this hall by then, open or left: that one shows what comes of it.
    // steps: what is taken back. run(view, name, press): with the functions of that view, what its messages call
    // it, and the press, whose vehicles they are (of) and which goes on with each request.
    // It is for the session it was pressed in (within): after a new sign-in, also of the same account, its
    // request is not sent. Offered again it is only where the notices stayed (useToast in app.js).
    async function takeBack(what, steps, run) {
        const of = steps.map((s) => who(s.x)), before = [...line].filter((w) => w.undo && touches(w, of));
        const press = { hallId, of, undo: true, what, steps, before, last: Infinity, within: app.sessionMark() }; // last: until its turn, as long as it takes
        const first = (w) => (w.undo ? before.includes(w) : touches(w, of));
        line.add(press);
        for (let ms; (ms = Math.max(0, ...[...line].filter(first).map((w) => w.last + HANGS - performance.now())));) {
            await new Promise((go) => { const t = ms < Infinity ? setTimeout(go, ms) : 0; idle.push(() => { clearTimeout(t); go(); }); });
        }
        press.ahead = before.some((w) => line.has(w)); // of one that hangs: it may need that one to go first
        goesOn(press);
        try { await memo.get(memKey).undo(what, run, press); } finally { ended(press); }
        return press;
    }
    // Whether it is in this hall or on one of these vehicles.
    const touches = (w, of) => w.hallId === hallId || w.of.some((v) => of.includes(v));
    // In the order the steps were made: on a slow line their answers, and the plans after them, come in any other.
    const offer = (text, steps, action, ms) => app.toastAction(text, 'Rückgängig', action, ms, null, null, steps[0].no);
    const offerUndo = (text, what, steps, run, ms) => offer(text, steps, () => takeBack(what, steps, run), ms);
    mem.undo = async (what, run, press) => {
        const name = what + ' zurücknehmen', due = press.before.find((w) => w.again && w.steps !== press.steps);
        // One pressed before it is offered again, and goes first. The same one pressed twice is just tried again.
        if (due) { notSent(name, '„' + due.what + '“ ließ sich davor nicht zurücknehmen', press, true); return; }
        // Left, this view has heard of nothing since: neither the user's epoch, which the name of
        // the request begins with, nor that the hall is gone.
        if (!alive && !await refresh({ quiet: true })) { unasked(name, failed, press); return; }
        const took = await run({ undoStep, undoArrange, undoPlaced }, name, press);
        if (alive) return;
        // Nothing on the page open by now shows that it went well, and it may show the old stand.
        if (took) toast(what + ' zurückgenommen', 'success');
        app.render();
    };
    // Nothing was sent now. An earlier press without an answer may have been carried out all the same, and since
    // then the page may have heard of it. again: offered again.
    const maybeBack = (s) => !s.undone && (s.open || (s.rec && s.rec.undo));
    const notSent = (name, why, press, again) => (press.steps.every((s) => s.undone) ? toast(press.what + ' ist schon zurückgenommen', 'error')
        : refused(name, why + '. ' + (press.steps.some(maybeBack) ? 'Es ist weiter offen, ob die Änderung schon zurückgenommen wurde.' : 'Es wurde nichts geändert.'), again ? press : null));
    // For the server could not be asked first. err: why.
    const unasked = (name, err, press) => { if (!err.said) notSent(name, reason(err), press, mayGo(press, err)); };
    const reason = (err) => conflictText(err) || unread(err);
    // Why the plan could not be read. What the page itself found out about the sign-in it says in German.
    const unread = (err) => (isGone(err) ? HALL_GONE : [401, 412].includes(err.status) ? app.failText(err) : silence(err));

    // The trail of each vehicle: where the steps of this page led it, whichever the hall.
    // It stands on a spot under a version ({ id, version }) or, off the plan, has left a spot last
    // ({ left }). A step { what: its name, x: whose, was, to } led from one stand to the next, for one
    // vehicle or for each of several changed together (rec: that change).
    // Taken back, a step leaves the vehicle as it stood before, but under a new version, on a new spot
    // or with another one left last ({ again: that stand }). The steps before it go by that: nowAt() is
    // where they find the vehicle they left somewhere, since() the later step that still stands and has
    // to go first. Of these two the trail holds, for each stand, the one that came last.
    // Changed by anybody else, a vehicle stands where none of these leads, and the server refuses.
    const who = (x) => (x.vehicle_id ? 'v' + x.vehicle_id : 's' + x.id); // an empty spot stands for itself
    const whom = (s) => who({ id: s.id, vehicle_id: s.vehId });
    const key = (x, at) => who(x) + ' ' + (at.version || 'off ' + at.left);
    const known = (at) => !!(at.version || at.left); // a server of an older version does not always say
    const nowAt = (x, at) => { for (let n; (n = trail.get(key(x, at))) && n.again;) at = n.again; return at; };
    const since = (x, at) => trail.get(key(x, nowAt(x, at)));
    // Where everything this page did with it has led it.
    const end = (x, at) => { for (let s; (s = since(x, at));) at = s.to; return nowAt(x, at); };
    // A step from the spot it stands on. One that was kept without its vehicle ("Kurz weg", collected) can
    // be left a second time: what followed when it was left before is over, for the vehicle is back on it,
    // and that step enters nothing any more. no: its place among the steps, for its notice.
    function stepOf(what, s) {
        const x = { id: s.id, vehicle_id: s.vehId }, k = key(x, { left: s.id }), over = trail.get(k);
        if (over) { over.was = {}; trail.delete(k); }
        return { what, no: app.toastTurn(), x, was: { id: s.id, version: s.version }, to: {} };
    }
    // Carried out: it led there. Before the plan is painted, which offers what can be taken back.
    function ledTo(step, to) {
        step.to = to;
        if (known(step.was) && known(to)) trail.set(key(step.x, step.was), step);
        return step;
    }
    // Taken back: the vehicle stands there now. Not known where, the steps before it go by nothing, and
    // the server refuses them.
    function putBack(step, at) {
        step.undone = true;
        if (!known(step.was)) return;
        const k = key(step.x, step.was);
        if (known(at)) trail.set(k, { again: at }); else trail.delete(k);
    }
    // Why a step cannot be taken back while a later one stands.
    const blocked = (later) => (later.rec && later.rec === lastArranged() ? 'Zuerst die spätere Änderung zurücknehmen („' + backLabel(later.rec) + '“ in der Hallenansicht)'
        : 'Das geht nicht, solange ' + (later.open ? 'bei einer späteren Änderung offen ist, ob sie zurückgenommen wurde' : 'eine spätere Änderung noch steht') + ' („' + later.what + '“)');
    const inTheWay = (name, later, press) => refused(name, blocked(later), press.ahead ? press : null);
    // Whether a press may go well the next time, after err.
    const mayGo = (press, err) => !!press && (passing(err) || (err.status === 409 && press.ahead));
    // Offers to take a step of a single vehicle back. back(at): the request for that, from where it stands.
    const offerStep = (text, step, back, ms) => offerUndo(text, step.what, [step], (view, name, press) => view.undoStep(step, back, name, press), ms);
    async function undoStep(step, back, name, press) {
        if (!await allSettled(name, press)) return false;
        const later = since(step.x, step.to), open = step.open;
        if (later) { inTheWay(name, later, press); return false; }
        return act(name, press.of, async () => {
            let res;
            // Until an answer tells, it may have been carried out or not: then the steps before it wait. Refused
            // after a try without an answer, that may have been the one.
            step.open = true;
            try { res = await back(nowAt(step.x, step.to), press.within); } catch (err) { step.open = open || unclear(err); throw err; }
            putBack(step, { id: res && res.id, version: res && res.version });
            return res;
        }, null, press);
    }

    // ---------- neu anordnen ----------
    // A new arrangement of the vehicles already on the plan (rearrange in plan-core.js). It
    // goes out as one request, all or nothing, and so does taking it back. What the way back
    // needs is kept until it is used or the page is closed for good (mem outlives a rebuild of
    // the route): the server refuses it as soon as one of the vehicles was moved since, so an
    // old one can do no harm.
    const count = (n) => n + (n === 1 ? ' Gefährt' : ' Gefährte');
    const names = (l) => l.slice(0, 6).map((s) => s.label).join(', ') + (l.length > 6 ? ' …' : '');
    // The changes of several together in this hall, oldest first, one record each, from before the
    // request goes out. A view left meanwhile and the next one share the list, and every outcome
    // concerns its own record only, once: a late one cannot take away the way back of a newer
    // change. state: 'sent'; 'lost' (no answer); 'done' (it can be taken back). undo: the same for
    // the request that takes it back. steps: the step of each of its vehicles, with what the way
    // back needs (back); off: it was taken off the plan.
    const arrangements = mem.arrangements = mem.arrangements || [];
    // The name of a request begins with the epoch: made right before it is sent. The number of
    // results last heard by then stays known (sentAfter), also to the next view: by that the
    // server tells whether it may have removed the one of this request (askBatch).
    const sentAfter = mem.sentAfter = mem.sentAfter || new Map();
    const newOp = () => {
        const op = batch.epoch + '-' + Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
        sentAfter.set(op, batch.seq);
        return op;
    };
    const whose = (rec) => rec.steps.map((s) => who(s.x));
    // A later step that still stands on one of its vehicles: until that is taken back, rec cannot be.
    const laterThan = (rec) => rec.steps.map((s) => since(s.x, s.to)).find(Boolean);
    // Whether the plan on screen shows a vehicle there. Not where the steps of this page led it, somebody
    // else changed it since, or its user in a way that no step tells of.
    const shows = (x, at) => (at.version ? m.spots.some((s) => s.id === at.id && s.version === at.version && s.vehId === x.vehicle_id)
        : unplaced.some((v) => v.id === x.vehicle_id));
    // The newest one that can be taken back, for the button above the list. While one is open, it is not
    // passed over: what came of that decides about the older ones.
    function lastArranged() {
        const r = arrangements.filter((o) => o.state !== 'done' || (!laterThan(o) && o.steps.every((s) => shows(s.x, nowAt(s.x, s.to))))).pop();
        return r && r.state === 'done' ? r : null;
    }
    // What the button says. Not the newest one while a later step stands on that: it has to say so,
    // or it would set others back than expected.
    const backLabel = (rec) => (rec === arrangements[arrangements.length - 1] ? rec.what + ' rückgängig' : 'Frühere Änderung rückgängig');
    const undoArranged = (rec) => takeBack(rec.what, rec.steps, (view, name, press) => view.undoArrange(rec, name, press));
    // By the button above the list, which stays: only the reason is left to say.
    const pressArranged = async (rec) => { const { again } = await undoArranged(rec); if (again) toast(again, 'error'); };
    const dropArranged = (rec) => { const i = arrangements.indexOf(rec); if (i >= 0) arrangements.splice(i, 1); };
    // Gone for good, and with it the older ones of the same vehicles, of theirs and so on: what
    // they wrote was overwritten. The ones of other vehicles stay.
    function dropWithOlder(i) {
        const at = new Set(whose(arrangements[i]));
        const older = arrangements.slice(0, i).reverse().filter((o) => { const all = whose(o); if (!all.some((w) => at.has(w))) return true; all.forEach((w) => at.add(w)); return false; }).reverse();
        arrangements.splice(0, i + 1, ...older);
    }
    // Carried out: only a way back that names each write it takes back.
    function settleArranged(rec, versions) {
        const i = arrangements.indexOf(rec);
        if (i < 0 || rec.state === 'done') return;
        rec.steps.forEach((s) => ledTo(s, s.off ? { left: s.was.id } : { id: s.was.id, version: versions[s.was.id] }));
        // An older one stays behind it and can be taken back after it.
        if (rec.undoable && rec.steps.every((s) => known(s.to))) rec.state = 'done'; else dropWithOlder(i);
    }
    // Taken back. Whether an older one of the same vehicles can be next, the trail and the plan tell.
    function undone(rec, { versions = {}, placed = [] }) {
        if (!arrangements.includes(rec)) return;
        rec.undone = true;
        for (const s of rec.steps) {
            const n = s.off ? placed.find((p) => p.vehicle_id === s.x.vehicle_id) || {} : { id: s.at.id, version: versions[s.at.id] };
            putBack(s, { id: n.id, version: n.version });
        }
        dropArranged(rec);
    }
    // The server refused to take rec back. Someone merely in the way or "kurz weg", another
    // account signed in by now, or a failure: it can be tried again. After a new layout none can be taken back.
    // Else what it wrote was changed since. By a step of this page that came first, one that stands by now or is
    // still on its way: then rec can go once that was taken back. By anybody else it is for good, and
    // the older ones of those vehicles go with it: theirs was overwritten before.
    function refusedUndo(rec, code) {
        const i = arrangements.indexOf(rec);
        rec.undo = null;
        if (i < 0 || ['occupied', 'away', 'error', 'other_user'].includes(code)) return;
        if (code === 'layout_changed') arrangements.splice(0, i + 1);
        else if (!laterThan(rec) && !arrangements.some((r) => r !== rec && waits(r, true)) && ![...line].some((w) => !w.undo && touches(w, whose(rec)))) dropWithOlder(i);
    }
    // What became of a request, for good: { done, versions, placed }, or null without an answer
    // to that either. Not done means never: the server refuses it should it still arrive.
    // There is a time limit, for an undo waits for it: a question that hangs counts as one without an answer.
    // unknown: nobody can say any more. The server has removed old results since, or went back to
    // a version without this question, or the hall is gone (gone). It names whose request it was: with another account signed in by
    // now in this browser there is no answer either, until this one is back.
    // within: asked for a press, which counts for its session only (takeBack), not to know about a request of the page's own.
    async function askBatch(op, within) {
        const limit = app.timeLimit(HANGS);
        let err = {}; // stays so for an empty answer, which is none
        try { const res = heard(await api.post('/halls/' + hallId + '/spots/batches/' + op + '/settle', { user_id: app.userId, after_seq: sentAfter.get(op) || 0 }, undefined, within, limit)); if (res) return res; }
        catch (e) { err = e || err; }
        // That says an older version, but also a proxy or a maintenance page in its place. The
        // plan tells them apart: only the server has one, and an older one's has no batch_epoch.
        if ([404, 405].includes(err.status)) {
            try { const plan = await api.get('/halls/' + hallId + '/plan', limit); if (plan && plan.hall && plan.batch_epoch == null) return { unknown: true }; }
            catch (e) { err = e || {}; if (err.status === 404 && err.data && err.data.error) return { unknown: true, gone: true }; }
        }
        unheard = err;
        return null;
    }
    // Enters the answer. A cancelled undo can be tried again, under a new name (undoArrange).
    // Unknown, neither it nor the older ones of its vehicles can be taken back: they may stand
    // either way.
    function conclude(rec, op, res) {
        if (res.unknown) {
            const i = arrangements.indexOf(rec);
            if (i < 0 || (rec.state === 'done' ? rec.undoOp : rec.op) !== op) return;
            dropWithOlder(i);
            rec.unknown = true;
            rec.steps.forEach((s) => { s.open = true; });
            toast(res.gone ? HALL_GONE + '.' : 'Ob ' + (rec.state === 'done' ? 'das Zurücknehmen' : 'die letzte Änderung') + ' gespeichert ist, lässt sich nicht mehr feststellen, bitte im Plan nachsehen. Zurücknehmen geht dafür nicht mehr.', 'error');
        } else if (rec.op === op && rec.state !== 'done') { if (res.done) settleArranged(rec, res.versions || {}); else dropArranged(rec); }
        else if (rec.undoOp === op) { if (res.done) undone(rec, res); else Object.assign(rec, { undo: null, undoOp: null }); }
    }
    // Settles the requests without an answer, at once if the server can be reached, else with
    // the next plan that loads. False when the server gave no answer. all: also one that is still on its way.
    // Asked for that, the server calls it off if it has not arrived, and with it every other one of this
    // user in this hall that has not: their names begin with an older epoch then.
    const waits = (r, all) => (r.state !== 'done' ? all || r.state === 'lost' : r.undo && (all || r.undo === 'lost'));
    async function settle(due = (r) => waits(r), within = undefined) {
        let done = false, r;
        while ((r = arrangements.find(due))) {
            const op = r.state === 'done' ? r.undoOp : r.op, res = await askBatch(op, within);
            if (!res) break;
            done = done || res.done || res.unknown;
            conclude(r, op, res);
        }
        if (alive) paintList();
        // The plan on screen may have been read before that request was carried out.
        if (done && alive) refresh({ quiet: true });
        return !r;
    }
    // What became of every change of several on one of these vehicles has to be known: it decides whether the
    // step can still be taken back, and from where. Otherwise it says that nothing was sent. The requests for
    // other vehicles go their way.
    async function allSettled(name, press) {
        const due = (r) => waits(r, true) && whose(r).some((w) => press.of.includes(w));
        if (!arrangements.some(due) || await settle(due, press.within)) return true;
        unasked(name, unheard, press);
        return false;
    }
    const MAX_BATCH = 500; // the server takes no more entries in one request
    // One request that changes many spots, then the truth from the server: after an unclear
    // error it is asked whether the request was carried out. what, undo: as in refused(). moot: whether nobody
    // needs to hear any more why it was not.
    // Returns { versions, placed }, { refused: code } or { lost: true }.
    async function writeBatch(what, body, moot = () => false, undo = null) {
        let err;
        try { const res = await api.put('/halls/' + hallId + '/spots/geometry', { ...body, user_id: app.userId }, undo ? undo.within : undefined); return { versions: (res && res.versions) || {}, placed: (res && res.placed) || [] }; }
        catch (e) { err = e || {}; }
        const lost = unclear(err), said = lost ? await askBatch(body.op) : null, unknown = !!said && said.unknown, was = unknown ? null : said;
        if (was && was.done) return { versions: was.versions || {}, placed: was.placed || [] };
        const fresh = await refresh({ quiet: true });
        if (!gone && !err.said && !moot()) {
            const none = silence(err) + '. ';
            const why = was ? none + 'Es wurde nichts geändert' : !lost ? (conflictText(err) || (isGone(err) && HALL_GONE) || (older && OLDER) || (err.status === 409 ? 'Der Plan wurde inzwischen geändert' : failText(err))) + '. Es wurde nichts geändert'
                : cutOff(err) ? none + 'Bitte erneut versuchen, sobald sie wieder da ist' : none + 'Ob die Änderung gespeichert ist, zeigt der Plan';
            refused(what, why + reloaded(fresh), !unknown && mayGo(undo, err) ? undo : null);
        }
        return was ? { refused: 'cancelled' } : lost ? { lost: true } : { refused: err.status === 409 ? (err.data && err.data.code) || 'conflict' : [400, 404].includes(err.status) ? 'gone' : 'error' };
    }
    // Moves and takes off in one request and keeps its way back under `what`. moved [{ s, g }],
    // removed [s]; undoable as in rearrange; seen: the spots of the whole hall, where the
    // others count as well (the way out of every vehicle). Returns the record when it was carried out.
    async function writeArranged(what, rev, { moved, removed, undoable, seen }) {
        const rec = { what, op: newOp(), undoOp: null, state: 'sent', rev, undoable, names: names([...moved.map(({ s }) => s), ...removed]) };
        rec.steps = [...moved.map(({ s }) => ({ ...stepOf(what, s), rec, back: { geometry: spotGeom(s), ...occupant(s), ...stillThere(s) } })),
            ...removed.map((s) => ({ ...stepOf(what, s), rec, off: true, back: { vehicle_id: s.vehId, geometry: spotGeom(s), label: s.spotLabel || undefined, expect_size: sizeWas(s) } }))];
        arrangements.push(rec);
        const work = began(whose(rec));
        try {
            const out = await writeBatch(what, { op: rec.op, hall_rev: rev, spots_seen: seen,
                spots: moved.map(({ s, g }) => ({ id: s.id, geometry: spotGeom(s, g), ...held(s) })),
                remove: removed.map((s) => ({ id: s.id, ...held(s), ...placeable(s) })) });
            if (out.versions) settleArranged(rec, out.versions);
            else if (out.lost) { if (rec.state === 'sent') rec.state = 'lost'; settle(); }
            else if (rec.state !== 'done') dropArranged(rec);
            if (!out.versions) return null;
            if (alive) await refresh({ quiet: true });
            return rec;
        } finally { ended(work); }
    }
    // Whether the old positions could be put back: the server takes no overlap back in, nor a
    // vehicle archived by now, and a spot without a vehicle cannot be placed again. By id: the plan may have been loaded
    // again since the vehicles were chosen.
    const canUndo = (changed, removed) => removed.every((s) => s.vehId && !s.closed) && changed.every((s) => m.spots.every((o) => o.id === s.id || !window.PG.serverOverlap(s, o)));
    // Answered late, it may have been taken back by now, in the hall as it was opened again.
    const undoToast = (text, rec) => { if (rec.undone) return; if (rec.state === 'done') offer(text, rec.steps, () => undoArranged(rec), 7000); else toast(text, 'success'); };
    async function confirmGroup() {
        const md = mode, d = shiftOf(md.cand);
        if (!d.dx && !d.dy) { leave(); return; }
        if (md.items.length > MAX_BATCH) { toast('Das sind zu viele Gefährte auf einmal (höchstens ' + MAX_BATCH + ').', 'error'); return; }
        const moved = md.items.map((s) => ({ s, g: { x: r2(s.x + d.dx), y: r2(s.y + d.dy) } })), rev = m.rev;
        // Under a layout loaded during the move the old positions must still be free of walls
        // and areas. Under the one they stood in they may be taken back as they were.
        const bare = { ...m, spots: [] }, undoable = canUndo(md.items, []) && (m.rev === md.rev || md.items.every((s) => checkPlacement(bare, s, s.id, wallsC).ok));
        setBusy(true); leave();
        try {
            const rec = await writeArranged('Verschieben', rev, { moved, removed: [], undoable });
            if (rec) undoToast(count(moved.length) + ' verschoben', rec);
        } finally { setBusy(false); }
    }
    async function removeGroup() {
        // A spot held for a vehicle that is "kurz weg" stays, whether the vehicle still counts as
        // standing on it (away) or gave it up and returns to it (held, a server rule too).
        const waited = (s) => s.held || s.away, items = group.map(vehOf), removed = items.filter((s) => !waited(s)), kept = items.filter(waited);
        if (busyAll || mode || !items.length) return;
        if (!removed.length) { toast('Diese Plätze sind für Gefährte gehalten, die nur kurz weg sind.', 'error'); return; }
        if (removed.length > MAX_BATCH) { toast('Das sind zu viele Gefährte auf einmal (höchstens ' + MAX_BATCH + ').', 'error'); return; }
        setBusy(true);
        try {
            const rev = m.rev, undoable = canUndo(removed, removed);
            const off = removed.filter((s) => !s.closed), closed = removed.filter((s) => s.closed);
            const msg = [off.length ? names(off) + (off.length === 1 ? ' kommt' : ' kommen') + ' unter „Nicht platziert“.' : '',
                closed.length ? names(closed) + (closed.length === 1 ? ' ist archiviert und kann' : ' sind archiviert und können') + ' danach nicht wieder eingestellt werden.' : ''].filter(Boolean).join(' ')
                + (kept.length ? ' ' + names(kept) + (kept.length === 1 ? ' bleibt' : ' bleiben') + ' stehen: der Platz ist gehalten.' : '')
                + (undoable ? ' Du kannst das danach zurücknehmen.' : ' Achtung: Das lässt sich nicht zurücknehmen.');
            let ok = false;
            try { ok = await app.confirmDialog(count(removed.length) + ' aus dem Plan nehmen', msg, 'Aus dem Plan nehmen', { valid: () => (asking = alive), tone: undoable ? 'neutral' : 'danger' }); }
            finally { asking = false; }
            if (!ok || !alive) return;
            const rec = await writeArranged('Entfernen', rev, { moved: [], removed, undoable });
            if (rec) undoToast(count(removed.length) + ' aus dem Plan genommen', rec);
        } finally { setBusy(false); }
    }
    async function rearrangeAll() {
        const PG = window.PG;
        if (!PG || busyAll || mode) return;
        setBusy(true);
        try {
            const rev = m.rev, seen = seenSpots(m, true), res = rearrange(PG, m, wallsC), { moved, removed } = res;
            if (!moved.length && !removed.length) { toast('Es gibt nichts umzustellen.', ''); return; }
            if (moved.length + removed.length > MAX_BATCH) { toast('Das sind zu viele Gefährte für ein Anordnen (höchstens ' + MAX_BATCH + ').', 'error'); return; }
            const msg = count(moved.length) + (moved.length === 1 ? ' bekommt' : ' bekommen') + ' einen neuen Platz'
                + (res.kept ? ', ' + res.kept + (res.kept === 1 ? ' bleibt' : ' bleiben') + ' stehen' : '') + '.'
                + (removed.length ? ' Keinen Platz ' + (removed.length === 1 ? 'findet ' : 'finden ') + names(removed) + '; ' + (removed.length === 1 ? 'es kommt' : 'sie kommen') + ' unter „Nicht platziert“.' : '')
                + (res.exits ? ' Beim Umstellen behält jedes einen Weg zur Fahrstraße.' : ' Diese Halle hat keine Fahrstraße und kein Tor; ein Weg hinaus wird deshalb nicht geprüft.')
                + (res.undoable ? ' Du kannst die Anordnung danach zurücknehmen.' : ' Achtung: Das lässt sich nicht zurücknehmen, weil sich jetzt Gefährte überschneiden.');
            let ok = false;
            try { ok = await app.confirmDialog('Gefährte neu anordnen', msg, 'Neu anordnen', { valid: () => (asking = alive), tone: res.undoable && !removed.length ? 'neutral' : 'danger' }); }
            finally { asking = false; }
            if (!ok || !alive) return;
            if (!await writeArranged('Anordnung', rev, { ...res, seen }) || !alive) return;
            const done = count(moved.length) + ' umgestellt' + (removed.length ? ' · ' + removed.length + ' unter „Nicht platziert“' : '');
            toast(done, 'success');
        } finally { setBusy(false); }
    }
    // Takes u back, the change its button names, and never another one.
    async function undoArrange(u, name, press) {
        if (alive && mode) { refused(name, 'Erst das ' + ({ place: 'Einstellen', group: 'Verschieben' }[mode.type] || 'Umsetzen') + ' abschließen oder abbrechen.', press); return; }
        // Said once: pressed again, what became of the first request may be known before its answer comes.
        const taken = () => { if (!u.told) toast(u.what + ' zurückgenommen', 'success'); u.told = true; };
        setBusy(true);
        try {
            const before = u.undone;
            if (!await allSettled(name, press)) return;
            const later = laterThan(u);
            if (later || !arrangements.includes(u)) {
                if (before) toast(u.what + ' ist schon zurückgenommen', 'error');
                else if (u.undone) taken();
                else if (arrangements.includes(u)) inTheWay(name, later, press);
                // Unknown, conclude() has said so.
                else if (!u.unknown) toast(u.what + ' lässt sich nicht mehr zurücknehmen, der Plan wurde inzwischen geändert', 'error');
                if (alive) await refresh({ quiet: true });
                return;
            }
            const op = u.undoOp = newOp(), again = () => u.undone || (u.undoOp && u.undoOp !== op); // by another press, which tells
            u.undo = 'sent';
            u.steps.forEach((s) => { s.at = nowAt(s.x, s.to); });
            const out = await writeBatch(name, { op, undo_of: u.op, hall_rev: u.rev,
                spots: u.steps.filter((s) => !s.off).map((s) => ({ id: s.at.id, ...s.back, expect_version: s.at.version })),
                place: u.steps.filter((s) => s.off).map((s) => ({ ...s.back, undo_of_spot: s.at.left })) }, again, press);
            // A view opened meanwhile may have settled it already.
            if (out.versions) undone(u, out);
            else if (u.undoOp !== op) { /* settled */ }
            else if (out.lost) { u.undo = 'lost'; settle(); }
            else if (out.refused === 'cancelled') conclude(u, op, { done: false });
            else refusedUndo(u, out.refused);
            if (!out.versions) return;
            if (alive) await refresh({ quiet: true });
            taken();
        } finally { setBusy(false); }
    }

    // ---------- actions ----------
    const spotGeom = (s, patch = {}) => { const g = { x: r2(s.x), y: r2(s.y), w: r2(s.w), h: r2(s.h), rot: Math.round(s.rot || 0), status: s.status, noBuf: s.noBuf || undefined, ...patch }; if (!g.noBuf) delete g.noBuf; return g; };
    // Status and "ohne Abstand" write the whole spot, its position included. So the write names
    // what the panel shows: the spot's version, the layout revision and the vehicle on it. Moved,
    // reassigned or a new layout since, the server refuses and act() reloads the plan and says so.
    // The new version goes with the fields this write stored, never alone: should the reload
    // fail, the next write sends the spot as saved, not the old status under the new version
    // (which the server would accept and so take the saved change back).
    const saveSpot = (s, patch) => act(s.label, [whom(s)], async () => {
        const g = spotGeom(s, patch);
        const res = await api.put('/spots/' + s.id, { label: s.spotLabel || s.label, geometry: g, expect_version: s.version || undefined, hall_rev: m.rev, ...occupant(s) });
        if (res && res.version) Object.assign(s, { version: res.version, x: g.x, y: g.y, w: g.w, h: g.h, rot: g.rot, status: g.status, noBuf: !!g.noBuf });
        return res;
    });
    // Who stands on a spot as this view believes: the vehicle, or expressly nobody. A write that
    // names neither would skip the server's check of the occupant.
    const occupant = (s) => (s.vehId ? { vehicle_id: s.vehId } : { expect_empty: true });
    // Whether its vehicle is "kurz weg" as this view knows it. Gone since, its spot is kept where
    // it is for the return; back since, the vehicle stands on it. The server refuses both.
    const awayOf = (s) => (s.vehId ? { expect_away: !!s.away } : {});
    // For a way back: away or not is as good if the vehicle was away before.
    const stillThere = (s) => (s.away ? {} : awayOf(s));
    // A removal of a vehicle that could be placed again, as its question or its way back says.
    // Archived or collected since, the server refuses, and the reloaded plan asks accordingly.
    const placeable = (s) => (s.vehId && !s.closed ? { expect_placeable: true } : {});
    // The spot as this view shows it: what a move or a removal is decided on.
    const held = (s) => ({ expect_version: s.version || undefined, ...occupant(s), ...awayOf(s) });
    // A removal names the stand of the spot it means (its version, where known, and its occupant):
    // a spot someone else moved or assigned since is refused, not taken out of the plan.
    // away: whether its vehicle is "kurz weg" as the plan shows it, where that is known.
    // closed: that it cannot be placed again.
    // As a batch of one, not as a DELETE with these in the address: a server of an older version
    // passes over a condition in an address it does not know, and refuses one in a body.
    function delSpot(id, version, vehId, away, closed = false, within = undefined) {
        const s = { vehId, away, closed };
        return api.put('/halls/' + hallId + '/spots/geometry', { remove: [{ id, expect_version: version || undefined, ...occupant(s), ...(away == null ? {} : awayOf(s)), ...placeable(s) }] }, within);
    }
    // Putting a vehicle back names the spot it left last (undo_of_spot) and the size it had. Placed
    // by somebody else or measured anew since, the server refuses.
    const sizeWas = (s) => ({ length_m: s.L, width_m: s.W });
    async function removeSpot(s) {
        const geom = spotGeom(s), rev = m.rev;
        if (s.held) { toast('Dieser Platz ist für ein Gefährt gehalten, das nur kurz weg ist.', 'error'); return; }
        if (s.closed || s.away) {
            const why = s.closed ? ' ist archiviert und kann danach nicht wieder eingestellt werden.' : ' ist nur kurz weg, der Platz ist dafür gehalten. Danach ist er frei, und bei der Rückkehr braucht das Gefährt einen neuen.';
            let ok = false;
            try { ok = await app.confirmDialog('Aus dem Plan nehmen', s.label + why, 'Aus dem Plan nehmen', { valid: () => (asking = alive), tone: s.closed ? 'danger' : 'neutral' }); }
            finally { asking = false; }
            if (!ok || !alive) return;
        }
        const step = stepOf('Entfernen von ' + s.label, s);
        const ok = await act(s.label, [whom(s)], async () => { const r = await delSpot(s.id, s.version, s.vehId, !!s.away, !!s.closed); ledTo(step, { left: s.id }); return r; });
        if (!ok) return;
        if (s.closed) toast(s.label + ' aus dem Plan genommen', 'success');
        else if (s.vehId) offerStep(s.label + ' aus dem Plan genommen', step,
            (at, within) => api.post('/halls/' + hallId + '/placements', { vehicle_id: s.vehId, geometry: geom, hall_rev: rev, undo_of_spot: at.left, expect_size: sizeWas(s) }, undefined, within), 7000);
        else toast('Stellplatz entfernt', 'success');
    }
    // The form loads first: it opens only while the same vehicle is still selected.
    // The form opens only over the vehicle it is for. The spot alone does not say that: a plan
    // loaded meanwhile may show another vehicle on it, and it stays selected.
    async function handover(s, button) {
        if (button.getAttribute('aria-busy') === 'true') return;
        button.setAttribute('aria-busy', 'true');
        const still = () => alive && sel === s.id && (vehOf(sel) || {}).vehId === s.vehId;
        try { await app.handoverForm(s.vehId, { person_id: s.personId }, { rerender: false, still }); }
        finally { button.removeAttribute('aria-busy'); }
        refresh({ quiet: true });
    }
    const comeBack = (s) => act(s.label, [whom(s)], () => api.post('/vehicle-pauses/' + s.pauseId + '/return', {}), s.label + ' ist wieder da');
    // Resolves with the sizes saved, or null if the form was closed without.
    async function dimForm(s) {
        let saved = null;
        const vf = [['length_m', 'Länge (m)', s.L], ['width_m', 'Breite (m)', s.W], ['height_m', 'Höhe (m)', s.H], ['weight_t', 'Gewicht (t)', s.t]];
        // The stand the form was opened on, which the write names: the spot's version and the
        // layout the new footprint is worked out against. Not m.rev at save time: a reload in
        // between brings the newest layout, which this spot's position was never checked against.
        const ver = s.version, rev = m.rev, lay = m;
        // Why a write failed, in German; a refusal reloads the plan first, so the sentence is true.
        const reason = async (err) => {
            const fresh = (isGone(err) || (err && [400, 409].includes(err.status))) && await refresh({ quiet: true });
            if (gone) return HALL_GONE;
            if (isGone(err)) return 'Das Gefährt gibt es nicht mehr';
            if (!(err && err.status === 409)) return err && err.status === 400 ? refusedText(err, older) : failText(err);
            // The form keeps the stand it was opened on, so saving again from it cannot work. With
            // another vehicle in the way the stand still holds, and a smaller size may do. Once the
            // view was left, the form is closed.
            const code = err.data && err.data.code;
            return (conflictText(err) || err.message || 'Inzwischen geändert') + reloaded(fresh)
                + (!alive || code === 'occupied' ? '' : '. Bitte schließen und ' + (code === 'already_placed' ? 'die Maße an seinem Platz ändern.' : 'neu öffnen.'));
        };
        await app.formModal({
            title: 'Maße · ' + s.label, submitLabel: 'Speichern',
            fields: vf.map(([name, label, v]) => ({ name, label, type: 'number', step: '0.01', min: 0, value: v != null ? v : '' })),
            // Failures throw: the form stays open with the message and the values entered.
            save: async (f) => {
                const body = {}; vf.forEach(([n]) => { body[n] = f[n] === '' || f[n] == null ? null : Number(f[n]); });
                // A new length or width moves the spot's footprint along, about the same centre.
                // It goes in the same request as the dimensions: the server stores both or
                // neither, so a lost answer or a closed page cannot leave them apart. Height or
                // weight alone leave the spot as it stands, its own size included.
                // The new footprint must stand where a placement may (floor, walls, blocking
                // zones, other spots; the server checks the other spots again). If it does not,
                // nothing is written: the plan persists a footprint only where it is valid, and
                // dimensions without it would leave plan and vehicle apart. The form says so and
                // stays open; the vehicle is moved first.
                const L = body.length_m && r2(body.length_m), W = body.width_m && r2(body.width_m);
                const resized = L && W && ver && (L !== s.L || W !== s.W);
                // Not placed yet, it has no spot to name: placed by somebody else since, its new size
                // would leave the footprint behind, so the server refuses it (expect_unplaced).
                const req = { ...body, expect_spot_version: ver || undefined, expect_unplaced: s.id == null || undefined, expect_dims: { ...sizeOf({ length_m: s.L, width_m: s.W }), height_m: s.H, weight_t: s.t } };
                if (resized) {
                    const c = centre(s), g = spotGeom(s, { x: r2(c.x - L / 2), y: r2(c.y - W / 2), w: L, h: W });
                    const fit = checkPlacement(lay, g, s.id);
                    if (!fit.ok) throw new Error('Die neue Größe passt hier nicht (' + fit.text + '). Nichts gespeichert – bitte ' + s.label + ' zuerst an eine Stelle mit genug Platz umsetzen.');
                    Object.assign(req, { spot_geometry: g, hall_rev: rev });
                }
                // The answer names what counts now, the category's default for a size left empty.
                try { const res = await api.put('/vehicles/' + s.vehId + '/dimensions', req); saved = { ...body, ...(res && res.dims) }; }
                catch (err) { throw err && err.said ? err : new Error(await reason(err)); }
            },
        });
        if (alive) refresh({ quiet: true });
        return saved;
    }
    async function toOtherHall(s) {
        const others = halls.filter((h) => h.id !== hallId);
        let target = null;
        await app.formModal({
            title: s.label + ' in eine andere Halle', submitLabel: 'Halle öffnen',
            fields: [{ name: 'hall', label: 'Zielhalle', type: 'select', value: String(others[0].id), options: others.map((h) => ({ value: String(h.id), label: h.name })), help: 'Dort wählst du die Stelle. Bis dahin bleibt das Gefährt hier stehen.' }],
            save: async (d) => { target = Number(d.hall); },
        });
        if (!target) return;
        incoming = { by: app.userId, spotId: s.id, from: m.name, target, s: { ...s } };
        app.navigate('hall/' + target);
    }
    async function hallSettings() {
        // The revision the form's values come from. The plan may be reloaded while the form is
        // open; with the newer revision the server would take the old values for current ones.
        if (m.foreign) return;
        const st = m.settings, rev = m.rev;
        await app.formModal({
            title: 'Abstand zwischen Gefährten', submitLabel: 'Speichern',
            fields: [
                { name: 'buffer', label: 'Mindestabstand prüfen', type: 'checkbox', value: st.buffer, help: 'Gilt beim Einstellen und Umsetzen in dieser Halle, für alle Benutzer.' },
                { name: 'bufferM', label: 'Abstand (m)', type: 'number', step: '0.1', min: 0, max: 5, value: st.bufferM },
            ],
            save: async (d) => {
                // Only the two settings go to the server, which merges them into the stored plan:
                // a copy of the plan from here could put back something changed since it was loaded.
                try { await api.put('/halls/' + hallId + '/settings', { settings: { buffer: !!d.buffer, bufferM: Math.max(0, Math.min(5, Number(d.bufferM) || 0)) }, rev }); }
                catch (err) {
                    // The page says that the hall is gone, and the form goes with it.
                    if (isGone(err)) { await refresh({ quiet: true }); throw new Error(HALL_GONE); }
                    // Trying again from this form cannot work: it keeps the revision it opened with.
                    if (err && err.status === 409) throw new Error(CONFLICT.layout_changed + (alive ? '. Bitte abbrechen und neu öffnen.' : ''));
                    throw err && err.said ? err : new Error(failText(err));
                }
            },
        });
        if (alive) refresh({ quiet: true });
    }

    // ---------- scanner ----------
    // Reads the QR of a vehicle label or a place sign with the device camera. Only
    // routes of this app are followed (vehicles/<id>, hall/<id>), whatever host the
    // code names; anything else is refused.
    let stopScan = null, scanWait = false;
    function openScanned(text) {
        let u;
        try { u = new URL(text); } catch (e) { return false; }
        const h = u.hash.replace(/^#\/?/, '');
        const mv = /^vehicles\/(\d+)$/.exec(h);
        if (mv) {
            const id = Number(mv[1]), s = m.spots.find((x) => x.vehId === id), free = unplaced.find((x) => x.id === id);
            if (s) select(s.id, true);
            else if (free && canAct) { tab = 'frei'; paintTabs(); paintList(); startPlace(free); }
            else app.navigate('vehicles/' + id);
            return true;
        }
        const mh = /^hall\/(\d+)(?:\?(.*))?$/.exec(h);
        if (mh) {
            const name = new URLSearchParams(mh[2] || '').get('platz');
            if (Number(mh[1]) === hallId && name && showPlace(name, true)) return true;
            app.navigate('hall/' + mh[1] + (name ? '?platz=' + encodeURIComponent(name) : ''));
            return true;
        }
        return false;
    }
    async function scan() {
        if (stopScan || scanWait) return;
        if (!('BarcodeDetector' in window) || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
            toast('Dieser Browser kann im Programm nicht scannen. Die Kamera-App des Telefons öffnet die QR-Codes der Etiketten und Platzschilder genauso.', '');
            return;
        }
        let stream;
        scanWait = true;
        try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false }); }
        catch (err) { if (alive) toast(err && err.name === 'NotAllowedError' ? 'Die Kamera ist für diese Seite nicht freigegeben.' : 'Keine Kamera gefunden.', 'error'); return; }
        finally { scanWait = false; }
        // The permission may be answered after the view was left: its cleanup has run, so
        // nobody would ever switch this camera off.
        if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
        const video = el('video', { class: 'hv-scan-video', playsinline: '', 'aria-label': 'Kamerabild' });
        video.muted = true; video.srcObject = stream;
        const msg = el('p', { class: 'hv-note', role: 'status' }, 'QR-Code eines Etiketts oder Platzschilds vor die Kamera halten.');
        const dlg = el('dialog', { class: 'he-dialog hv-scan', 'aria-labelledby': 'hv-scan-title' });
        let on = true;
        stopScan = () => { on = false; stopScan = null; stream.getTracks().forEach((t) => t.stop()); if (dlg.open) dlg.close(); dlg.remove(); };
        dlg.append(el('h3', { id: 'hv-scan-title' }, 'Scannen'), video, msg, el('div', { class: 'he-dlg-acts' }, el('button', { type: 'button', class: 'btn', onclick: () => stopScan && stopScan() }, 'Schließen')));
        dlg.addEventListener('cancel', () => stopScan && stopScan());
        root.append(dlg);
        dlg.showModal();
        // Not awaited: a camera that is slow to deliver its first frame must not hold up the reading.
        video.play().catch(() => { /* the stream still feeds the detector */ });
        const det = new window.BarcodeDetector({ formats: ['qr_code'] });
        const tick = async () => {
            if (!on) return;
            try {
                const hit = (await det.detect(video)).map((c) => c.rawValue).find(Boolean);
                if (hit && on) { if (openScanned(hit)) { if (stopScan) stopScan(); return; } msg.textContent = 'Dieser Code gehört nicht zu Parkrr.'; }
            } catch (e) { /* frame not ready */ }
            setTimeout(tick, 250);
        };
        tick();
    }

    // ---------- wiring ----------
    search.addEventListener('input', () => { q = search.value; if (tab === 'plan' || tab === 'plaetze') paintPlanState(); paintList(); });
    search.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        const first = list.querySelector('.hv-row');
        if (first) first.click();
    });
    const onKey = (e) => {
        if (!root.isConnected) return;
        const typing = /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '') || document.querySelector('dialog[open]');
        if (e.key === 'Escape' && !document.querySelector('dialog[open]')) { if (mode) cancelMode(); else if (sel || placeHi || picking || group.length) { placeHi = null; select(null); paintList(); } else if (e.target === search) { search.value = ''; q = ''; paint(); } return; }
        if (typing) return;
        if (e.key === '/') { e.preventDefault(); if (isNarrow()) setPane('list'); search.focus(); }
        else if (e.key === '+' || e.key === '=') cam.zoomAt(cam.vw / 2, cam.vh / 2, 1.3);
        else if (e.key === '-') cam.zoomAt(cam.vw / 2, cam.vh / 2, 1 / 1.3);
        else if (e.key === '0') fit();
        else if (!mode && group.length && e.key === 'Delete') { e.preventDefault(); removeGroup(); }
        else if (mode && (e.key === 'r' || e.key === 'R')) setCand({ ...mode.cand, rot: ((mode.cand.rot || 0) + (e.shiftKey ? 15 : 90)) % 360 });
        // Enter on a button or link belongs to that control ("Abbrechen" must cancel).
        else if (mode && e.key === 'Enter') { if (!(e.target && e.target.closest && e.target.closest('button, a[href], summary, [role="button"], [contenteditable]'))) confirmMode(); }
        else if (mode && e.key.startsWith('Arrow')) { e.preventDefault(); const st = e.shiftKey ? 0.5 : 0.1, d = { ArrowLeft: [-st, 0], ArrowRight: [st, 0], ArrowUp: [0, -st], ArrowDown: [0, st] }[e.key]; setCand({ ...mode.cand, x: r2(mode.cand.x + d[0]), y: r2(mode.cand.y + d[1]) }); }
    };
    document.addEventListener('keydown', onKey);
    const onVisible = () => { if (document.visibilityState === 'visible' && !mode && !document.querySelector('dialog[open]')) refresh({ quiet: true }); };
    document.addEventListener('visibilitychange', onVisible);
    const onOnline = () => reload();
    window.addEventListener('online', onOnline);
    // A question of "Alle platzieren" still open is closed with the view, which answers it with no.
    const closeAsk = () => { const c = asking && document.getElementById('confirm'); if (c && c.open) c.close(); };
    const again = mine.open = () => refresh({ quiet: true });
    app.setCleanup(() => { alive = false; if (mine.open === again) mine.open = null; closeAsk(); if (stopScan) stopScan(); ro.disconnect(); document.removeEventListener('keydown', onKey); document.removeEventListener('visibilitychange', onVisible); window.removeEventListener('online', onOnline); memo.set(memKey, { ...mem, sel, tab, overlay, pane: root.dataset.pane }); });
    app.onReload(() => reload());
    memo.set(memKey, mem);

    // ---------- start ----------
    apply(ctx.data, ctx.unplaced, ctx.asked);
    settle();
    if (mine.written >= ctx.asked) again(); // the plan may be from before that
    if (symbolsDue) loadSymbols();
    const start = ctx.start || {};
    if (incoming && incoming.by === app.userId && incoming.target === hallId && canAct) {
        const s = incoming.s;
        enter({ type: 'incoming', title: s.label + ' hierher umsetzen', spot: s, spotId: incoming.spotId, from: incoming.from, cand: { x: 1, y: 1, w: s.w, h: s.h, rot: 0, noBuf: s.noBuf }, keep: false, selfId: null, needsPower: s.needsPower, okLabel: 'Hier abstellen' });
    } else {
        incoming = null;
        const byVeh = start.vehicle != null ? m.spots.find((s) => s.vehId === start.vehicle) : null;
        const bySpot = start.spot != null ? vehOf(start.spot) : null;
        const arm = start.arm != null ? unplaced.find((v) => v.id === start.arm) : (start.vehicle != null && !byVeh ? unplaced.find((v) => v.id === start.vehicle) : null);
        if (byVeh || bySpot) { sel = null; requestAnimationFrame(() => select((byVeh || bySpot).id, true)); }
        else if (arm && canAct) requestAnimationFrame(() => startPlace(arm));
        else if (start.place && showPlace(start.place, true)) { /* shown */ }
        else if (sel) requestAnimationFrame(() => select(sel));
    }
    return { refresh };
}

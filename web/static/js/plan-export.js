// Export of a hall plan: picture (PNG), print or PDF, vector picture (SVG) and CAD (DXF).
//
// Drawn from the same geometry as the plan on screen (plan-core.js), but on white and
// with fixed colours: a printout reads the same whatever theme is on. Everything is set
// with attributes, never with styles, because the print window runs under the same
// strict content security policy as the app.

import { layoutBounds, wallBodies, wallPieces, openingShape, quad, centre, occupancy, ZONES, fmtM } from './plan-core.js';

const S = 40; // px per metre
const TITLE = 70;
const MAX_SIDE = 8000, MAX_PIXELS = 4e7; // what browsers still draw on a canvas

// Text for XML: no markup, and none of the characters XML 1.0 does not allow at all
// (one of them in a name would make the whole file unreadable).
const clean = (s) => String(s == null ? '' : s).replace(/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/gu, ' ');
const esc = (s) => clean(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
const n1 = (v) => String(Math.round(v * 10) / 10);
const short = (text, px, per) => { const t = Array.from(clean(text)), max = Math.max(3, Math.floor(px / per)); return t.length > max ? t.slice(0, max - 1).join('') + '…' : t.join(''); };
// How much room a label has across, as on screen: the label itself is never turned.
const across = (b) => (Math.abs((Math.abs(b.rot || 0) % 180) - 90) < 45 ? b.h : b.w);
const areaName = (z) => (z.kind === 'stell' ? z.name : z.name || (ZONES[z.kind] || ZONES.wall).label);

export function fileName(name, ext) {
    const base = clean(name).replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-.]+|[-.]+$/g, '');
    return (Array.from(base).slice(0, 60).join('') || 'Hallenplan') + '.' + ext;
}

const openings = (bodies) => bodies.flatMap((w) => w.spans.filter((sp) => sp.own).map((sp) => openingShape(w, sp, bodies.filter((b) => b.i === w.i))));

// The plan as an SVG document: { svg, W, H } with its size in px.
export function planSVG(m, date = '') {
    const b = layoutBounds(m), pad = 1, W = Math.max(360, (b.w + 2 * pad) * S), planH = (b.h + 2 * pad) * S, H = planH + TITLE;
    const ox = (W / S - b.w) / 2 - b.x0, oy = pad - b.y0;
    const X = (x) => n1((x + ox) * S), Y = (y) => n1((y + oy) * S);
    const pts = (list) => list.map((p) => X(p[0]) + ',' + Y(p[1])).join(' ');
    const poly = (list, attrs) => '<polygon points="' + pts(list) + '" ' + attrs + '/>';
    const text = (x, y, t, attrs) => '<text x="' + x + '" y="' + y + '" ' + attrs + '>' + esc(t) + '</text>';
    const line = (p, q, attrs) => '<line x1="' + X(p[0]) + '" y1="' + Y(p[1]) + '" x2="' + X(q[0]) + '" y2="' + Y(q[1]) + '" ' + attrs + '/>';
    let s = '<rect width="' + n1(W) + '" height="' + n1(H) + '" fill="#ffffff"/>' + poly(m.floor, 'fill="#fafbfc" stroke="#9aa5b1" stroke-width="1"');
    const marks = m.zones.filter((z) => !(ZONES[z.kind] || ZONES.wall).solid), solid = m.zones.filter((z) => !marks.includes(z));
    for (const z of marks) {
        const place = z.kind === 'stell', blocks = (ZONES[z.kind] || {}).blocking;
        s += poly(quad(z), blocks ? 'fill="#64748b" fill-opacity="0.12" stroke="#64748b" stroke-width="1" stroke-dasharray="5 3"'
            : 'fill="#2f7a5a" fill-opacity="0.08" stroke="#2f9e6b" stroke-width="1"' + (place && z.name ? '' : ' stroke-dasharray="5 3"'));
    }
    for (const z of solid) s += poly(quad(z), 'fill="#6b7686" stroke="#4a5666" stroke-width="1"');
    const bodies = wallBodies(m);
    for (const w of bodies) for (const piece of wallPieces(w)) s += poly(piece, 'fill="' + (w.edge.kind === 'wall_fire' ? '#b03a2e' : '#3a4656') + '"');
    for (const o of openings(bodies)) {
        for (const [p, q, role] of o.lines) s += line(p, q, 'stroke="#2b7fd0" stroke-width="' + (role === 'slat' ? 0.6 : 1.4) + '"');
        if (o.swing) s += '<polyline points="' + pts(o.swing) + '" fill="none" stroke="#2b7fd0" stroke-width="0.8" stroke-dasharray="3 3"/>';
    }
    for (const v of m.spots) s += poly(quad(v), v.away ? 'fill="none" stroke="#2b6cb0" stroke-width="1.4" stroke-dasharray="6 4"' : 'fill="#4682b4" fill-opacity="0.26" stroke="#2b6cb0" stroke-width="1.4"');
    // Names last, so that nothing is drawn over them.
    for (const z of marks) {
        const name = areaName(z);
        if (!name) continue;
        const q = quad(z), c = centre(z);
        if (z.kind === 'stell') { const tl = q.reduce((a, p) => (p[0] + p[1] < a[0] + a[1] ? p : a)); s += text(X(tl[0] + (c.x - tl[0]) * 0.22), Y(tl[1] + (c.y - tl[1]) * 0.3), name, 'text-anchor="middle" font-size="11" font-weight="700" fill="#245a3f"'); }
        else if (z.kind === 'power') s += text(X(c.x), n1((Math.min(...q.map((p) => p[1])) + oy) * S + 11), name, 'text-anchor="middle" font-size="10" fill="#245a3f"');
        else s += text(X(c.x), Y(c.y), name, 'text-anchor="middle" font-size="10" fill="#475569"');
    }
    for (const v of m.spots) { const c = centre(v); s += text(X(c.x), n1((c.y + oy) * S + 4), short(v.label, across(v) * S, 6.2), 'text-anchor="middle" font-size="11" font-weight="600" fill="#173a5a"'); }
    // Title block: hall, date, usable area and a scale bar of one metre.
    const bx = W - 14 - S, ty = planH, net = occupancy(m).net;
    s += '<rect x="0" y="' + n1(ty) + '" width="' + n1(W) + '" height="' + TITLE + '" fill="#f4f6f8" stroke="#cbd5e1"/>'
        + text('14', n1(ty + 27), short(m.name || 'Hallenplan', W - 110, 8.5), 'font-size="15" font-weight="700" fill="#1f2937"')
        + text('14', n1(ty + 48), (date ? date + ' · ' : '') + 'Nutzbare Fläche ' + (net == null ? 'nicht berechenbar' : fmtM(net) + ' m²') + ' · ' + m.spots.length + (m.spots.length === 1 ? ' Gefährt' : ' Gefährte'), 'font-size="11" fill="#4b5563"')
        + '<path d="M' + n1(bx) + ' ' + n1(ty + 26) + 'v8m0 -4h' + S + 'm0 -4v8" fill="none" stroke="#1f2937" stroke-width="2"/>'
        + text(n1(bx + S / 2), n1(ty + 48), '1 m', 'text-anchor="middle" font-size="10" fill="#4b5563"');
    return { W, H, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="' + n1(W) + '" height="' + n1(H) + '" viewBox="0 0 ' + n1(W) + ' ' + n1(H) + '" font-family="system-ui, Segoe UI, Roboto, Arial, sans-serif">' + s + '</svg>' };
}

// How much larger than the SVG the picture is drawn, within what a canvas can hold.
export const pngScale = (W, H) => Math.min(2, MAX_SIDE / W, MAX_SIDE / H, Math.sqrt(MAX_PIXELS / (W * H)));

// The plan as a DXF drawing in metres (release 12, which every CAD program reads). DXF
// counts y upwards, the plan downwards.
export function planDXF(m) {
    const out = [], put = (...pairs) => { for (let i = 0; i < pairs.length; i += 2) out.push(pairs[i], pairs[i + 1]); };
    const f = (v) => { const t = v.toFixed(3); return t === '-0.000' ? '0.000' : t; };
    const line = (p, q, layer) => put(0, 'LINE', 8, layer, 10, f(p[0]), 20, f(-p[1]), 30, '0.0', 11, f(q[0]), 21, f(-q[1]), 31, '0.0');
    const poly = (list, layer, closed = 1) => {
        put(0, 'POLYLINE', 8, layer, 66, 1, 10, '0.0', 20, '0.0', 30, '0.0', 70, closed);
        for (const p of list) put(0, 'VERTEX', 8, layer, 10, f(p[0]), 20, f(-p[1]), 30, '0.0');
        put(0, 'SEQEND', 8, layer);
    };
    // Release 12 knows no umlauts: they go out as their code point.
    const ascii = (t) => clean(t).replace(/[^ -~]/g, (c) => '\\U+' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0'));
    const text = (b, t, layer) => { const c = centre(b); if (t) put(0, 'TEXT', 8, layer, 10, f(c.x), 20, f(-c.y), 30, '0.0', 40, '0.25', 1, ascii(t), 72, 1, 11, f(c.x), 21, f(-c.y), 31, '0.0'); };
    put(0, 'SECTION', 2, 'HEADER', 9, '$ACADVER', 1, 'AC1009', 0, 'ENDSEC', 0, 'SECTION', 2, 'ENTITIES');
    poly(m.floor, 'FLOOR');
    const bodies = wallBodies(m);
    for (const w of bodies) for (const piece of wallPieces(w)) poly(piece, 'WALLS');
    for (const o of openings(bodies)) { for (const [p, q] of o.lines) line(p, q, 'OPENINGS'); if (o.swing) poly(o.swing, 'OPENINGS', 0); }
    for (const z of m.zones) { const solid = (ZONES[z.kind] || ZONES.wall).solid; poly(quad(z), solid ? 'STRUCT' : 'ZONES'); if (!solid) text(z, areaName(z), 'ZONES'); }
    for (const v of m.spots) { poly(quad(v), 'VEHICLES'); text(v, v.label, 'VEHICLES'); }
    put(0, 'ENDSEC', 0, 'EOF');
    return out.join('\n') + '\n';
}

function save(name, data, mime) {
    const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type: mime })), a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}
function planPNG(ex) {
    return new Promise((resolve, reject) => {
        const k = pngScale(ex.W, ex.H), cv = document.createElement('canvas'), img = new Image(), fail = () => reject(new Error('Das Bild konnte nicht erstellt werden.'));
        cv.width = Math.round(ex.W * k); cv.height = Math.round(ex.H * k);
        img.onload = () => { const cx = cv.getContext('2d'); if (!cx) { fail(); return; } cx.drawImage(img, 0, 0, cv.width, cv.height); cv.toBlob((b) => (b ? resolve(b) : fail()), 'image/png'); };
        img.onerror = fail;
        img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(ex.svg);
    });
}
// The print window takes its styles from a file of the app: styles inside the document
// would be blocked. Printing is started from here for the same reason.
function printPlan(ex, title) {
    const w = window.open('', '_blank');
    if (!w) throw new Error('Der Browser hat das Druckfenster blockiert. Bitte Pop-ups für diese Seite erlauben.');
    w.document.write('<!doctype html><html lang="de"><meta charset="utf-8"><title>' + esc(title) + '</title><link rel="stylesheet" href="' + location.origin + '/css/print.css"><p class="hint">Im Druckdialog „Als PDF speichern“ wählen.</p>' + ex.svg);
    w.document.close();
    w.addEventListener('afterprint', () => w.close());
    setTimeout(() => { if (!w.closed) { w.focus(); w.print(); } }, 300);
}

// The dialog behind "Exportieren". The plan is taken as it is when a format is chosen.
export function openExport({ m, app, root, date }) {
    const { el, toast } = app;
    const dlg = el('dialog', { class: 'he-dialog hv-export-dlg', 'aria-labelledby': 'hv-export-title' });
    const close = () => { if (dlg.open) dlg.close(); dlg.remove(); };
    const run = (fn) => async () => { close(); try { await fn(); } catch (err) { toast((err && err.message) || 'Der Export hat nicht geklappt.', 'error'); } };
    const name = (ext) => fileName(m.name, ext);
    const btn = (label, sub, fn) => el('button', { type: 'button', class: 'btn', onclick: run(fn) }, el('strong', {}, label), el('span', {}, sub));
    dlg.append(el('h3', { id: 'hv-export-title' }, 'Hallenplan exportieren'),
        el('div', { class: 'hv-export-list' },
            btn('PNG', 'Bild', async () => save(name('png'), await planPNG(planSVG(m, date)))),
            btn('PDF', 'über den Druckdialog', () => printPlan(planSVG(m, date), m.name || 'Hallenplan')),
            btn('SVG', 'Vektorbild', () => save(name('svg'), planSVG(m, date).svg, 'image/svg+xml')),
            btn('DXF', 'für CAD-Programme, in Metern', () => save(name('dxf'), planDXF(m), 'application/dxf'))),
        el('div', { class: 'he-dlg-acts' }, el('button', { type: 'button', class: 'btn btn-ghost', onclick: close }, 'Schließen')));
    dlg.addEventListener('close', () => dlg.remove());
    root.append(dlg);
    dlg.showModal();
}

// Reading a building plan (picture or DXF) for the layout editor. The plan is stored
// inside the hall's layout, and the server takes at most 256 KiB for one: pictures are
// made smaller until they fit, drawings that are too detailed are refused.
import './geometry.js';

export const MAX_UNDERLAY = 230000; // characters
export const MAX_LAYOUT = 250000; // bytes of the whole layout
const MAX_PX = 1400, MAX_DXF_FILE = 8 * 1024 * 1024, MAX_IMG_FILE = 40 * 1024 * 1024, MAX_POINTS = 12000;
const r2 = (v) => Math.round(v * 100) / 100;

// Where a plan of the proportions w : h goes at first: as large as fits the floor, in its middle.
export function fitUnderlay(box, w, h) {
    const k = Math.min(box.w / w, box.h / h) || 1, pw = Math.max(0.5, r2(w * k)), ph = Math.max(0.5, r2(h * k));
    return { x: r2(box.x + (box.w - pw) / 2), y: r2(box.y + (box.h - ph) / 2), w: pw, h: ph };
}

// The text of a DXF file -> underlay. Throws with a message for the user.
export function dxfUnderlay(text, box, PG = window.PG) {
    let dxf;
    try { dxf = PG.parseDXF(text); } catch (e) { throw new Error('Die DXF-Datei konnte nicht gelesen werden.'); }
    if (!dxf.polylines.length) throw new Error('In der DXF-Datei sind keine Linien, die sich anzeigen lassen.');
    const { minX, minY, maxX, maxY } = dxf.bbox, dw = maxX - minX, dh = maxY - minY;
    if (!(dw > 0 && dh > 0 && Number.isFinite(dw) && Number.isFinite(dh))) throw new Error('Die Zeichnung in der DXF-Datei hat keine Ausdehnung.');
    const points = dxf.polylines.reduce((n, l) => n + l.length, 0);
    if (points > MAX_POINTS) throw new Error('Die Zeichnung ist zu detailliert (' + points + ' Punkte, höchstens ' + MAX_POINTS + '). Bitte eine einfachere verwenden.');
    // Moved to the origin and scaled to 0 … 10000 in whole numbers: drawings come in
    // millimetres as well as in metres, and far from their origin.
    const k = 10000 / Math.max(dw, dh), to = (v, o) => Math.round((v - o) * k);
    const vec = { pl: dxf.polylines.map((l) => l.map((p) => [to(p[0], minX), to(p[1], minY)])), minX: 0, minY: 0, dw: Math.max(1, Math.round(dw * k)), dh: Math.max(1, Math.round(dh * k)) };
    if (JSON.stringify(vec).length > MAX_UNDERLAY) throw new Error('Die Zeichnung ist zu detailliert. Bitte eine einfachere verwenden.');
    return { dxf: vec, ...fitUnderlay(box, dw, dh), opacity: 0.7 };
}

const loadImage = (url) => new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Das Bild konnte nicht gelesen werden. Möglich sind PNG, JPEG und WebP; ein PDF bitte vorher als Bild speichern.'));
    img.src = url;
});
const dataURL = (file) => new Promise((resolve, reject) => {
    const rd = new FileReader();
    rd.onload = () => resolve(String(rd.result));
    rd.onerror = () => reject(new Error('Die Datei konnte nicht gelesen werden.'));
    rd.readAsDataURL(file);
});
async function imageUnderlay(file, box) {
    if (file.size > MAX_IMG_FILE) throw new Error('Das Bild ist zu groß (höchstens 40 MB).');
    const img = await loadImage(await dataURL(file)), iw = img.naturalWidth || 1, ih = img.naturalHeight || 1;
    const cv = document.createElement('canvas'), cx = cv.getContext('2d');
    if (!cx) throw new Error('Das Bild konnte nicht verarbeitet werden.');
    for (const [px, q] of [[MAX_PX, 0.72], [MAX_PX, 0.5], [1000, 0.5], [700, 0.45]]) {
        const k = Math.min(1, px / Math.max(iw, ih));
        cv.width = Math.max(1, Math.round(iw * k)); cv.height = Math.max(1, Math.round(ih * k));
        cx.fillStyle = '#fff'; cx.fillRect(0, 0, cv.width, cv.height); cx.drawImage(img, 0, 0, cv.width, cv.height);
        const href = cv.toDataURL('image/jpeg', q);
        if (href.length <= MAX_UNDERLAY) return { href, ...fitUnderlay(box, iw, ih), opacity: 0.55 };
    }
    throw new Error('Das Bild ist zu detailliert. Bitte ein kleineres verwenden.');
}

export async function readUnderlay(file, box) {
    if (/\.dxf$/i.test(file.name || '')) {
        if (file.size > MAX_DXF_FILE) throw new Error('Die DXF-Datei ist zu groß (höchstens 8 MB).');
        return dxfUnderlay(await file.text(), box);
    }
    return imageUnderlay(file, box);
}

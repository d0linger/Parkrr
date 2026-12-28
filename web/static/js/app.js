import { createAPI } from './api.js';
import { loadTaxReview, loadTaxImport, loadRevenueChart, loadHallView, loadHallEditor, loadPlanCore } from './route-modules.js';

/* Parkrr SPA – vanilla JS, no external dependencies. */
(() => {
    'use strict';

    // ---------- client-error telemetry (AR4): report uncaught SPA errors to the
    // server (auth-gated, rate-limited, no PII). Capped per session so a repeating
    // error can't spam. Never throws itself. ----------
    const APP_VERSION = ((document.querySelector('meta[name="app-version"]') || {}).content) || 'dev'; // server-injected build version
    (function () {
        let sent = 0;
        const report = (message, stack) => {
            if (sent >= 5 || !message) return; sent++;
            try {
                // /api/client-error is auth-gated → carry a CSRF token. The cookie's, not the page's own
                // (sessionToken): an error during start has none yet, and this only writes a log line.
                fetch('/api/client-error', {
                    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': getCookie('parkrr_csrf') }, keepalive: true,
                    body: JSON.stringify({ message: String(message).slice(0, 500), stack: String(stack || '').slice(0, 4000), url: location.pathname, version: APP_VERSION }),
                }).catch(() => { });
            } catch (e) { /* never let reporting break the app */ }
        };
        window.addEventListener('error', (e) => report(e.message, e.error && e.error.stack));
        window.addEventListener('unhandledrejection', (e) => { const r = e.reason; report((r && r.message) || 'unhandledrejection', r && r.stack); });
        // CSP-Verstöße mitmelden (Hundert 44): die strikte style-src-'self'-Policy
        // ist die Wache gegen Inline-Styles — aber ein Verstoß war bisher nur in der
        // Browser-Konsole des betroffenen Nutzers sichtbar, also nirgends. Über
        // dasselbe gedeckelte Telemetrie-Ventil landet er jetzt im Server-Log.
        document.addEventListener('securitypolicyviolation', (e) => {
            report('CSP: ' + (e.violatedDirective || '?') + ' blockierte ' + (e.blockedURI || 'inline'),
                (e.sourceFile || '') + ':' + (e.lineNumber || 0) + ' — ' + String(e.originalPolicy || '').slice(0, 200));
        });
    })();

    // ---------- utilities ----------
    const $ = (sel, root = document) => root.querySelector(sel);
    const modalIsOpen = () => !!document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]');
    const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
    const el = (tag, attrs = {}, ...children) => {
        const node = document.createElement(tag);
        // Ohne type sendet ein Knopf das Formular ab, in dem er steht. Jeder Dialog ist eines, und Absenden schließt ihn.
        if (tag === 'button') node.type = 'button';
        for (const [k, v] of Object.entries(attrs)) {
            if (k === 'class') node.className = v;
            else if (k === 'html') node.innerHTML = v;
            // Apply styles property-by-property via the CSSOM. Setting `style.cssText`
            // (like an inline style attribute) counts as applying inline style and IS
            // blocked by the strict `style-src 'self'` CSP; individual setProperty
            // writes are not. Declarations are simple "prop:value" pairs (no url()/
            // data: values carry an inner ';'), so a split on ';' is safe.
            else if (k === 'style') {
                for (const decl of String(v).split(';')) {
                    const c = decl.indexOf(':');
                    if (c < 0) continue;
                    const prop = decl.slice(0, c).trim();
                    if (!prop) continue;
                    let val = decl.slice(c + 1).trim();
                    let prio = '';
                    const bang = val.toLowerCase().indexOf('!important');
                    if (bang >= 0) { prio = 'important'; val = val.slice(0, bang).trim(); }
                    node.style.setProperty(prop, val, prio);
                }
            }
            else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
            else if (v === true) node.setAttribute(k, '');
            else if (v !== false && v != null) node.setAttribute(k, v);
        }
        for (const c of children.flat()) {
            if (c == null || c === false) continue;
            node.append(c.nodeType ? c : document.createTextNode(String(c)));
        }
        return node;
    };
    // Coerces to a string for use as element text (via el()/textContent, which is
    // XSS-safe). NOT an HTML escaper — never concatenate esc() into innerHTML; build
    // markup from DOM nodes instead (see setPending, chart tooltips use static data).
    const esc = (s) => String(s ?? '');
    const getCookie = (name) => {
        const m = document.cookie.match('(^|;)\\s*' + name + '\\s*=\\s*([^;]+)');
        return m ? decodeURIComponent(m.pop()) : '';
    };
    const euroFormat = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
    const eur = (n) => euroFormat.format(Number(n) || 0);
    // Ein Kalendertag kommt als „2025-12-03“ oder als dessen Mitternacht in UTC. Er ist überall derselbe, wird also
    // nicht in die Zeitzone des Browsers umgerechnet: Westlich von UTC stünde sonst der Tag davor da.
    const CALENDAR_DAY = /^\d{4}-\d\d-\d\d(T00:00:00Z)?$/;
    const fmtDate = (s, locale = 'de-DE') => (s ? new Date(s).toLocaleDateString(locale, CALENDAR_DAY.test(s) ? { timeZone: 'UTC' } : {}) : '–');
    const fmtDateTime = (s) => (s ? new Date(s).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '–');
    // Local calendar date (not UTC): toISOString() would yield yesterday between
    // local midnight and the UTC offset, wrong-dating a payment/charge default.
    const localYMD = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const today = () => localYMD(new Date());
    // Diakritika falten, nicht bloß kleinschreiben. Vorher fand "Muller" kein
    // "Müller" und "Doebler" kein "Döbler" — in einem österreichischen Bestand der
    // häufigste Fehlschlag überhaupt. NFD zerlegt "ü" in "u" plus Kombinationszeichen,
    // \p{Diacritic} entfernt letztere. Wirkt auf JEDES Suchfeld der Anwendung, weil
    // alle Listen und die Palette über diese eine Funktion gehen.
    //
    // Das "ß" fällt AUSDRÜCKLICH mit auf "ss". NFD zerlegt es nicht, Postgres'
    // unaccent macht daraus aber 'ss' (nachgemessen). Ohne diesen Zusatz fände die
    // Server-Suche mit "Strasse" die "Straße", die Listenfilter daneben aber nicht —
    // zwei Suchfelder in derselben Anwendung mit verschiedenen Regeln.
    //
    // Die deutsche ue-Schreibweise fällt weiterhin NICHT ("Doebler" findet kein
    // "Döbler"): dafür müssten ue/oe/ae ebenfalls fallen, und dann fielen auch "Bauer"
    // und "Baur" zusammen. Postgres' unaccent hält es genauso.
    // Erst klein, dann falten: das große "ẞ" wird nur so zu "ss".
    const norm = (s) => String(s ?? '').toLowerCase()
        .normalize('NFD').replace(/\p{Diacritic}/gu, '')
        .replace(/ß/g, 'ss');

    // ---------- icons ----------
    // Consistent stroke icons (inline SVG, themable via currentColor) instead
    // of platform emojis, which render differently on every OS.
    const ICONS = {
        edit: '<path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 0 1 3 3L8 19l-4 1Z"/><path d="M14.5 6.5l3 3"/>',
        trash: '<path d="M4.5 7h15M9.5 7V5.2A1.2 1.2 0 0 1 10.7 4h2.6a1.2 1.2 0 0 1 1.2 1.2V7M6.5 7l1 12a1.5 1.5 0 0 0 1.5 1.4h6a1.5 1.5 0 0 0 1.5-1.4l1-12"/><path d="M10 11v6M14 11v6"/>',
        camera: '<path d="M4 8.5A1.5 1.5 0 0 1 5.5 7H8l1.4-2h5.2L16 7h2.5A1.5 1.5 0 0 1 20 8.5v9a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 17.5v-9Z"/><circle cx="12" cy="13" r="3.4"/>',
        redo: '<path d="M4 12a8 8 0 1 1 2.4 5.7"/><path d="M4 18v-5h5"/>',
        undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v4"/>',
        close: '<path d="M6 6l12 12M18 6 6 18"/>',
        settings: '<path d="M6 4v7M6 15v5M12 4v3M12 11v9M18 4v11M18 19v1"/><circle cx="6" cy="13" r="1.8"/><circle cx="12" cy="9" r="1.8"/><circle cx="18" cy="17" r="1.8"/>',
        users: '<circle cx="9" cy="8" r="3.4"/><path d="M3.5 20c.6-3.4 2.9-5.2 5.5-5.2s4.9 1.8 5.5 5.2"/><path d="M16 5.4a3.4 3.4 0 0 1 0 5.9M17.8 14.9c1.6.8 2.6 2.4 3 5.1"/>',
        // Person mit Kreuz: Anonymisieren entfernt die Stammdaten. Bisher das Schild,
        // das auch 2FA, Backup und Pufferzonen bedeutet und eher "schützen" liest.
        userx: '<circle cx="9" cy="8" r="3.4"/><path d="M3.5 20c.6-3.4 2.9-5.2 5.5-5.2s4.9 1.8 5.5 5.2"/><path d="M16.5 8.5l4 4M20.5 8.5l-4 4"/>',
        log: '<rect x="5" y="3.5" width="14" height="17" rx="2"/><path d="M9 8.5h6M9 12h6M9 15.5h4"/>',
        upload: '<path d="M12 15V4M8 8l4-4 4 4"/><path d="M5 15v3a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-3"/>',
        download: '<path d="M12 4v11M8 11l4 4 4-4"/><path d="M5 19h14"/>',
        mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="M4 7.5l8 6 8-6"/>',
        theme: '<path d="M12 3a9 9 0 1 0 9 9 7 7 0 0 1-9-9Z"/>',
        logout: '<path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3M15 8l4 4-4 4M19 12H9"/>',
        box: '<path d="M3 8l9-5 9 5v8l-9 5-9-5V8Z"/><path d="M3 8l9 5 9-5M12 13v8"/>',
        car: '<path d="M4 16v-3.2c0-.6.2-1.2.6-1.7l2-2.6c.4-.5 1-.8 1.6-.8h6.4c.7 0 1.3.3 1.7.9l1.9 2.5c.4.5.6 1.1.6 1.7V16"/><circle cx="7.5" cy="17" r="1.8"/><circle cx="16.5" cy="17" r="1.8"/><path d="M3 16h18"/>',
        image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="M4 17l4.5-4.5L13 17M13 17l3-3 4 4"/>',
        unlock: '<rect x="4.5" y="10.5" width="15" height="9" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 7.5-1.5"/>',
        alert: '<path d="M12 3.5 22 20H2L12 3.5Z"/><path d="M12 10v4M12 17.3v.2"/>',
        key: '<circle cx="7.6" cy="15.4" r="4"/><path d="M10.4 12.6 20 3M16.5 6.5l2.5 2.5M14 9l2 2"/>',
        power: '<path d="M12 4v8"/><path d="M7.4 6.8a7 7 0 1 0 9.2 0"/>',
        chevron: '<path d="M9 6l6 6-6 6"/>',
        tag: '<path d="M12.6 3.6 20.4 11.4a2 2 0 0 1 0 2.8l-6.2 6.2a2 2 0 0 1-2.8 0L3.6 12.6V5.6a2 2 0 0 1 2-2h7Z"/><circle cx="8.3" cy="8.3" r="1.3"/>',
        euro: '<path d="M17.5 6.5A7 7 0 1 0 17.5 17.5"/><path d="M5 10.2h9M5 13.8h9"/>',
        ledger: '<path d="M6 3.5h11a2 2 0 0 1 2 2V20.5H8a2 2 0 0 1-2-2Z"/><path d="M6 18.5a2 2 0 0 1 2-2h11M10 8h5M10 11.5h5"/>',
        receipt: '<path d="M6 3h12v18l-2.2-1.3-2 1.3-2-1.3-2 1.3-2-1.3L6 21V3Z"/><path d="M9.2 8.5h5.6M9.2 12h5.6"/>',
        check: '<path d="M20 6 9 17l-5-5"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        archive: '<rect x="3.5" y="5" width="17" height="4" rx="1"/><path d="M5 9v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
        pin: '<path d="M12 21s-6-5.3-6-10a6 6 0 0 1 12 0c0 4.7-6 10-6 10Z"/><circle cx="12" cy="11" r="2.3"/>',
        // Das Schild hiess 2FA, Backup UND Pufferzonen. Jetzt je eine eigene Glyphe:
        // Schloss fuer den zweiten Faktor, Abstandspfeile fuer den Puffer, Beleg mit
        // Zahnrad fuer die Rechnungs-Einstellungen (neben dem Regler "Einstellungen").
        lock: '<rect x="5" y="10.5" width="14" height="9.5" rx="2"/><path d="M8.5 10.5V7.5a3.5 3.5 0 0 1 7 0v3"/><path d="M12 14.5v2"/>',
        receiptGear: '<path d="M6 3h10v8M6 3v18l2-1.3 2 1.3 2-1.3"/><path d="M9 8h5"/><circle cx="17" cy="17" r="2.2"/><path d="M17 12.8v1.4M17 19.8v1.4M12.8 17h1.4M19.8 17h1.4M14 14l1 1M19 19l1 1M14 20l1-1M19 15l1-1"/>',
        book: '<path d="M5 4.5h9a3 3 0 0 1 3 3V20H8a3 3 0 0 1-3-3Z"/><path d="M5 17a3 3 0 0 1 3-3h9"/>',
        copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6a1.5 1.5 0 0 0-1.5-1.5H6A1.5 1.5 0 0 0 4.5 6v8A1.5 1.5 0 0 0 6 15.5h2.5"/>',
    };
    const icon = (name, size = 16) => {
        const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        s.setAttribute('viewBox', '0 0 24 24');
        s.setAttribute('width', size);
        s.setAttribute('height', size);
        s.setAttribute('fill', 'none');
        s.setAttribute('stroke', 'currentColor');
        s.setAttribute('stroke-width', '1.8');
        s.setAttribute('stroke-linecap', 'round');
        s.setAttribute('stroke-linejoin', 'round');
        s.setAttribute('aria-hidden', 'true');
        s.classList.add('ic-svg');
        s.innerHTML = ICONS[name] || '';
        return s;
    };

    // ---------- i18n ----------
    // Central message catalogue. User-facing strings should be added here and
    // referenced via t('key'); this is the foundation for future localisation.
    const MESSAGES = {
        de: {
            'validation.required': 'Pflichtfeld',
            'validation.email': 'Bitte eine gültige E-Mail-Adresse eingeben',
            'validation.min': 'Mindestens {n} Zeichen',
            'validation.numberMin': 'Muss mindestens {n} sein',
            'validation.number': 'Bitte eine gültige Zahl eingeben',
            'offline.banner': 'Keine Internetverbindung – Änderungen gelingen nur, wenn der Server trotzdem erreichbar ist.',
            'offline.server': 'Server nicht erreichbar – Änderungen sind erst nach erneuter Verbindung möglich.',
            // Bewusst ohne „nicht gespeichert“: geht nur die ANTWORT verloren, ist die
            // Änderung angekommen. Der Satz behauptet nur, was sicher ist.
            'offline.unreachable': 'Keine Verbindung zum Server – bitte erneut versuchen.',
        },
    };
    const LANG = (document.documentElement.lang || 'de').slice(0, 2);
    function t(key, params) {
        let s = (MESSAGES[LANG] && MESSAGES[LANG][key]) || MESSAGES.de[key] || key;
        if (params) for (const [k, v] of Object.entries(params)) s = s.split('{' + k + '}').join(v);
        return s;
    }
    const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    // ---------- API ----------
    // Erreichbarkeit des Servers, gemessen an den eigenen Anfragen statt an
    // navigator.onLine allein (siehe api.js). Ein fehlgeschlagener Abruf setzt den
    // Zustand, jede Antwort hebt ihn auf; dazwischen fragt ein leiser Abruf von
    // /healthz nach (der Service Worker reicht ihn immer ans Netz durch), damit der
    // Hinweis auch ohne weiteres Zutun wieder verschwindet. Schreibzugriffe werden
    // hier NICHT gesperrt: ein einzelner Aussetzer darf niemanden aussperren, der
    // nächste Versuch entscheidet selbst.
    const reach = { down: false, timer: 0, delay: 0, onChange: null };
    function setServerDown(down) {
        if (down && !reach.timer) scheduleReachProbe(4000);
        if (!down) { clearTimeout(reach.timer); reach.timer = 0; }
        if (reach.down === down) return;
        reach.down = down;
        if (reach.onChange) reach.onChange();
    }
    // `delay` ist nur die Wartezeit bis zum nächsten Abruf. Der Takt für danach
    // (reach.delay) bleibt mindestens vier Sekunden: ein sofortiger Abruf, etwa bei
    // der Rückkehr in die App, darf bei Misserfolg keine Dauerschleife auslösen.
    function scheduleReachProbe(delay) {
        clearTimeout(reach.timer);
        reach.delay = Math.max(delay, 4000);
        reach.timer = setTimeout(probeReach, delay);
    }
    async function probeReach() {
        reach.timer = 0;
        if (!reach.down) return;
        try {
            // Mit Frist: ein Abruf, der hängt (Empfang ohne Route), darf die Nachfrage nicht anhalten.
            const res = await fetch('/healthz', { cache: 'no-store', credentials: 'omit', signal: timeLimit(8000) });
            if (res.ok) { setServerDown(false); return; }
        } catch { /* weiter nicht erreichbar */ }
        if (reach.down) scheduleReachProbe(Math.min(reach.delay * 1.5, 30000));
    }
    const api = createAPI({
        sessionToken,
        handle,
        nextSequence: () => ++reqSeq,
        unreachableMessage: t('offline.unreachable'),
        onUnreachable: () => setServerDown(true),
        onReached: () => setServerDown(false),
    });
    // One Idempotency-Key per create dialog, so a retry after a lost response
    // returns the first result instead of booking twice. randomUUID needs a
    // secure context; plain-HTTP deployments fall back to 16 random bytes as hex,
    // which the server's key validation accepts.
    const idempotencyKey = () => (typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join(''));
    // Letzte gemeldete Gesamtzahl je Pfad. Der Server schickt X-Total-Count auf allen
    // Listen-Endpunkten, das Frontend hat ihn nie gelesen: eine am Serverlimit
    // abgeschnittene Liste war von einer vollständigen nicht zu unterscheiden — man
    // sah 1000 Personen und glaubte, das seien alle (Hundert UX-53).
    const totalCounts = new Map();
    const totalFor = (path) => totalCounts.get(path);

    // 2FA-Pflicht (Hundert 41): der Server sperrt Konten ohne zweiten Faktor mit
    // diesem maschinenlesbaren Grund. EINMAL hinführen statt bei jedem Aufruf einen
    // nackten Fehler zu zeigen.
    let twoFARedirected = false;
    let twoFALoggingOut = false;
    // Abgelaufene Sitzung: EIN Logout, egal wie viele Anfragen gleichzeitig 401
    // bekommen. Vorher meldete ein Formular nach Sitzungsablauf endlos "not
    // authenticated" inline, ohne Weg zurück zur Anmeldung.
    let sessionLoggingOut = false;
    // Dass die Sitzung endete, meldet die Seite selbst, und zwar einmal. Fehler, die nur das besagen, tragen
    // es dann (said). Die Hallenansicht, geschlossene Formulare und der Dialog der Icons schweigen dazu.
    // Nach dem eigenen Abmelden hat die Seite nichts gemeldet.
    let saidOver = false;
    // Anfragen sind durchnummeriert: ein 401 zählt nur, wenn danach keine JÜNGERE
    // Anfrage erfolgreich war (okSeq) und die Anfrage nicht aus einer früheren
    // Sitzung stammt (authFloor, beim Logout gesetzt). Sonst meldete eine späte
    // Antwort der alten Sitzung die gerade neu angemeldete ab.
    let reqSeq = 0, okSeq = 0, authFloor = 0;
    // Anmelde-/2FA-/Abmelde-Endpunkte liefern 401 als reguläre Antwort (falsches
    // Passwort, Code nötig) — das ist kein Sitzungsablauf.
    const isAuthFlowPath = (path) => /^\/auth\/(login|logout|passkey\/login)(\/|$|\?)/.test(path || '');
    // Was auch dann hinausgeht, wenn hier niemand angemeldet ist: das eben, und womit die Seite beginnt.
    const needsNoUser = (path, write) => isAuthFlowPath(path) || (!write && /^\/auth\/(me|capabilities)$/.test(path));

    // Eine geladene Seite gehört EINEM Konto. Die Cookies dagegen gehören dem ganzen Browser: Meldet
    // sich in einem anderen Tab jemand an, gelten sie auch hier, und was diese Seite noch speichert
    // oder löscht, liefe unter dessen Namen, auch eine Löschung, deren Hinweis noch steht. Darum
    // schickt sie den Schlüssel der eigenen Anmeldung mit, nicht den gerade vorgefundenen: Der Server
    // nimmt ihn nur zu der Sitzung an, aus der er berechnet ist. (Die eine Ausnahme beim Abmelden
    // steht in ownToken.)
    let session = null, asking = null; // session: { id, name, token, other }, die eigene Anmeldung
    const paintBanner = () => { if (reach.onChange) reach.onChange(); };
    // Abgelehnt wie vom Server, nur ist gar nichts gesendet. Ohne Status hielten es die Aufrufer für
    // eine verlorene Antwort, nach der offen ist, ob etwas ausgeführt wurde.
    const refusal = (message, status, more) => Object.assign(new Error(message), { status }, more);
    // Keine Antwort, wie nach einem Abbruch der Verbindung. Dass der Server weg ist, steht damit nicht fest (api.js).
    const unreachable = () => Object.assign(new Error(t('offline.unreachable')), { network: true });
    // token: nur, wenn feststeht, dass er zu diesem Konto gehört. Sonst klärt es die erste Anfrage;
    // zwischen einer Anmeldung und dem Lesen des Cookies könnte er schon einem anderen gehören.
    function signedIn(user, token = null) {
        // Ein anderes Konto beginnt mit einer frischen Seite. Sonst liefe unter seinem Namen weiter,
        // was das vorige noch angefangen hat, etwa das zweite von mehreren Fotos.
        if (session && session.id !== user.id) { $('#login-view').hidden = true; location.reload(); return; }
        session = { id: user.id, name: user.username, token, other: '' };
        saidOver = false;
        paintBanner();
        state.user = user;
        showApp();
    }
    // Woran eine Sitzung wiederzuerkennen ist: am Anfang ihres Schlüssels. Damit allein kann niemand etwas anfangen.
    const markOf = (token) => token.slice(0, 8);
    const sessionMark = () => markOf(getCookie('parkrr_csrf'));
    // Der Schlüssel für eine Anfrage, oder ein Fehler: Dann geht sie nicht hinaus, auch keine, die nur
    // liest. within: die eine Sitzung (sessionMark), für die sie gilt. Eine Rückfrage, die Löschung
    // danach und das Abmelden gehen nicht auf eine neue Sitzung über, auch nicht desselben Kontos.
    async function sessionToken(path, write = true, within = undefined) {
        const token = await ownToken(path, write);
        if (within !== undefined && markOf(token) !== within) throw refusal('Nicht ausgeführt, weil die Sitzung vorher endete', 412, { ended: true });
        return token;
    }
    // Hat der Browser eine andere Sitzung als diese Seite, gilt sie nur, wenn der Server eben gesagt
    // hat, dass sie demselben Konto gehört (Passwort geändert, neu angemeldet).
    async function ownToken(path, write) {
        const now = getCookie('parkrr_csrf'), signOut = path === '/auth/logout';
        const signedOut = () => { if (!state.user && !needsNoUser(path, write)) throw refusal((write ? 'Nicht ausgeführt: ' : '') + 'Hier ist niemand mehr angemeldet', 401, { signedOut: true, said: saidOver }); };
        signedOut();
        if (!session || (!state.user && !signOut)) return now; // vor und bei der Anmeldung
        if (now === session.token) return now;
        const { status, data, token, error } = await (asking = asking || confirmSession().finally(() => { asking = null; }));
        signedOut(); // Abgemeldet, während gefragt wurde.
        if (error && error.otherAccount) throw error;
        if (status === 200 && !error) return token;
        // Einer Sitzung ohne den verlangten zweiten Faktor bleibt nur das Abmelden, gleich wem sie gehört.
        if (signOut && lacksFactor(status, data)) return token;
        // Nichts zu beenden gibt es nur, wenn das feststeht. Ein 401 ohne den Code kann von einem Gateway
        // sein, oder von einer älteren Version, die auch so antwortet, wenn sie nicht nachsehen konnte.
        if (signOut && status === 401 && (!token || (data && data.code === 'no_session'))) throw refusal('Hier ist niemand mehr angemeldet', 401, { nobody: true });
        // Der Server hat es nicht gesagt: Für alles, was etwas ändert, steht fest, dass es nicht gesendet ist.
        const ended = status === 401 || lacksFactor(status, data);
        if (write && !ended) throw refusal('Nicht ausgeführt: Der Server hat die Anmeldung gerade nicht bestätigt, bitte erneut versuchen', 412);
        // Sonst ist es auch die Antwort auf diese Anfrage: zurück zur Anmeldung, oder die Ansicht fehlt.
        throw error || await refused(status, data, path, ++reqSeq);
    }
    // Ein Link auf den Server (CSV, PDF, Sicherung …) geht am Schlüssel vorbei: Der Browser holt ihn selbst, unter
    // dem Konto, das er gerade hat, und unter dessen Namen stünde er im Protokoll. Darum trägt er beim Klick das
    // Konto dieser Seite, und der Server lehnt ein anderes ab (auth.AccountParam). Hat der Browser eine andere
    // Sitzung als die Seite, klärt sie es vorher wie bei jeder Anfrage; bei einem anderen Konto steht dann da, warum
    // nichts kommt. Ein Klick rechts trägt es nur ein, für „Link speichern unter“.
    async function claimLink(e) {
        const a = e.target.closest?.('a[href^="/api/"]');
        if (!a || !session || (e.type === 'auxclick' && e.button !== 1)) return;
        const url = new URL(a.href);
        url.searchParams.set('account', session.id);
        a.setAttribute('href', url.pathname + url.search);
        if (e.type === 'contextmenu' || (state.user && getCookie('parkrr_csrf') === session.token)) return;
        e.preventDefault();
        try { await sessionToken(url.pathname.slice(4), false); }
        catch (err) { if (!err.said) toast(failText(err), 'error'); return; }
        // Derselbe Klick noch einmal: Was in einem neuen Tab aufgehen sollte, tut es weiter.
        const aside = e.type === 'auxclick';
        a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: e.ctrlKey || aside, metaKey: e.metaKey || aside, shiftKey: e.shiftKey, altKey: e.altKey }));
    }
    // Wie AbortSignal.timeout, das Safari erst seit Version 16 kennt.
    function timeLimit(ms) {
        if (AbortSignal.timeout) return AbortSignal.timeout(ms);
        const abort = new AbortController();
        setTimeout(() => abort.abort(Object.assign(new Error('Keine Antwort in der Zeit'), { name: 'TimeoutError' })), ms);
        return abort.signal;
    }
    // Wessen Sitzung hat der Browser gerade? Alle, die darauf warten, fragen gemeinsam, und mit einer
    // Frist für alles, denn bis zur Antwort geht hier nichts hinaus.
    async function confirmSession(limit = timeLimit(8000)) {
        const token = getCookie('parkrr_csrf');
        let status = 0, data = null, error = null, whose = null;
        try {
            const res = await api.send('/api/auth/me', { credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }, signal: limit });
            status = res.status;
            whose = res.headers.get('X-Parkrr-Account');
            data = await res.json().catch(() => null);
        } catch (e) { error = e.network ? e : unreachable(); } // Auch nach der Frist.
        if (token !== getCookie('parkrr_csrf')) return confirmSession(limit); // die Antwort galt der Sitzung davor
        if (status === 200 && data && data.id) {
            const same = data.id === session.id;
            session.other = same ? '' : 'In diesem Browser ist jetzt „' + data.username + '“ angemeldet, nicht mehr „' + session.name + '“';
            session.otherToken = token; // die Sitzung, von der das spricht
            if (same) session.token = token;
            else error = refusal(session.other + ', bitte die Seite neu laden', 412, { otherAccount: true, reloadRequired: true });
        } else if (status === 200) { // nicht vom Server, etwa die Anmeldeseite eines WLANs
            error = unreachable();
        } else if (status === 401 || lacksFactor(status, data)) {
            session.other = '';
            if (whose === String(session.id)) session.token = token; // Der zweite Faktor fehlt, aber es ist dieses Konto.
        }
        if (knownOwn()) noteLogout(); // Stand das beim Abmelden noch nicht fest, braucht die Seite auch neu geladen nicht mehr zu fragen.
        paintBanner();
        return { status, data, token, error };
    }

    // write: ob die Anfrage etwas ändern sollte. token: der Schlüssel, mit dem sie hinausging. until: wie
    // lange die Nachfrage, wer angemeldet ist, dauern darf (sonst nur ihre eigene Frist).
    async function handle(res, path, seq = 0, { write = false, token, until = (lookup) => lookup } = {}) {
        // Nach dem Blick auf den Schlüssel kann sich in einem anderen Tab jemand anmelden. Dann ist die
        // Antwort für ein anderes Konto (das sagt der Server dazu, eine ältere Version nicht), oder abgelehnt
        // hat eine Sitzung, die der Browser nicht mehr hat. Beides sagt nichts über die Sitzung von jetzt.
        // Ausgeführt ist davon nichts: Dazu hätte der Schlüssel zur Sitzung passen müssen.
        const whose = res.headers.get('X-Parkrr-Account');
        const drop = async () => {
            await until(ownToken(path, write));
            throw refusal((write ? 'Nicht ausgeführt: ' : '') + 'Die Anmeldung in diesem Browser hat sich gerade geändert, bitte erneut versuchen', 412);
        };
        if (session && whose && whose !== String(session.id)) await drop();
        const ct = res.headers.get('content-type') || '';
        // Was gelang, beantwortet der Server mit JSON, oder mit 204 und ohne Inhalt. Eine Webseite statt dessen ist
        // von jemandem dazwischen, etwa die Anmeldeseite eines WLANs: Ob er die Anfrage bekommen hat, ist offen.
        if (res.ok && res.status !== 204 && !ct.includes('application/json')) throw unreachable();
        if (res.ok && seq > okSeq) okSeq = seq;
        if (res.status === 204) return null;
        let data = null;
        const total = res.headers.get('X-Total-Count');
        if (path && total != null && total !== '') {
            const n = Number(total);
            if (Number.isFinite(n)) totalCounts.set(path, n);
        }
        if (ct.includes('application/json')) data = await res.json();
        // Erst hier, denn bis der Rest der Antwort da ist, kann die Sitzung noch wechseln.
        const past = [401, 403].includes(res.status) && token !== undefined && token !== getCookie('parkrr_csrf');
        if (past && (state.user || path === '/auth/logout')) await drop();
        if (!res.ok) throw await refused(res.status, data, path, seq);
        return data;
    }
    const lacksFactor = (status, data) => status === 403 && !!data && data.error === '2fa_authentication_required';
    const sessionOver = (e) => e.status === 401 || lacksFactor(e.status, e.data);
    // Warum etwas nicht ausgeführt ist, für einen Hinweis. Zum Ende der Sitzung sagt der Server nur, dass eine Anmeldung fehlt.
    const failText = (e, otherwise) => (sessionOver(e) && !e.signedOut ? 'Nicht ausgeführt, weil die Sitzung vorher endete' : e.message || otherwise);
    // Was eine Ablehnung für die ganze Seite heißt. Zurück kommt der Fehler für den Aufrufer.
    async function refused(status, data, path, seq) {
        if (status === 401 && state.user && !sessionLoggingOut && !twoFALoggingOut && !isAuthFlowPath(path)
            && seq > authFloor && seq >= okSeq) {
            sessionLoggingOut = saidOver = true;
            await logout();
            toast('Sitzung abgelaufen – bitte erneut anmelden.', 'warn');
        }
        if (lacksFactor(status, data)) {
            if (state.user && !twoFALoggingOut) {
                twoFALoggingOut = saidOver = true;
                await logout();
                toast('Bitte erneut mit Passkey oder Zwei-Faktor-Code anmelden.', 'warn');
            }
        }
        if (status === 403 && data && data.error === '2fa_enrollment_required' && !twoFARedirected) {
            twoFARedirected = true;
            toast('Dieser Betrieb verlangt einen zweiten Faktor — bitte jetzt einrichten.', 'warn');
            navigate('settings');
        }
        const err = new Error((data && data.error) || 'HTTP ' + status);
        err.status = status;
        err.data = data;
        err.said = saidOver && sessionOver(err);
        return err;
    }

    // ---------- state ----------
    const state = { user: null, persons: [], categories: [], services: [], capabilities: {} };

    // permission helpers
    const isAdmin = () => !!(state.user && state.user.is_admin);
    const role = () => (state.user ? state.user.role : '');
    // Editors may do everything except user management and the audit log.
    const canManage = () => isAdmin() || role() === 'editor';
    const canBill = () => isAdmin() || role() === 'editor';
    // Rollen Buchhaltung und Hallendienst (Ausbau 35). Die Rechte prüft der Server;
    // die Oberfläche blendet nur aus, was die Rolle ohnehin nicht darf.
    const isAccounting = () => role() === 'buchhaltung';
    const isHall = () => !isAdmin() && role() === 'hallendienst';
    const seesMoney = () => !isHall();
    const canHall = () => canManage() || isHall();
    const canTax = () => isAdmin() || isAccounting();

    // ---------- theme ----------
    function initTheme() {
        try { const saved = localStorage.getItem('parkrr-theme'); if (saved) document.documentElement.dataset.theme = saved; } catch (e) { /* storage blocked */ }
        syncThemeColor();
        // Ohne explizite Wahl folgt die App dem System, also muss die Titelleiste
        // mitwandern, wenn das System umschaltet.
        try { matchMedia('(prefers-color-scheme: dark)').addEventListener('change', syncThemeColor); } catch { /* alte Browser */ }
    }
    function toggleTheme() {
        const cur = document.documentElement.dataset.theme;
        let next;
        if (cur) next = cur === 'dark' ? 'light' : 'dark';
        else next = matchMedia('(prefers-color-scheme: dark)').matches ? 'light' : 'dark';
        document.documentElement.dataset.theme = next;
        try { localStorage.setItem('parkrr-theme', next); } catch (e) { /* storage blocked */ }
        syncThemeColor();
    }
    // theme-color steuert die Titelleiste der installierten App. Der Meta-Tag war ein
    // statisches Petrol, sodass eine helle Installation eine dunkle Leiste bekam
    // (Hundert PWA-69). Wert aus dem tatsächlich gerenderten Hintergrund lesen.
    function syncThemeColor() {
        const meta = document.querySelector('meta[name="theme-color"]');
        if (!meta) return;
        // Aus dem --bg-Token lesen: body ist bewusst transparent (style.css), der Grund
        // kommt aus der Token-Ebene, die hell/dunkel und data-theme bereits auflöst.
        const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
        if (bg) meta.setAttribute('content', bg);
    }

    // ---------- toast ----------
    let toastTimer = null;
    // QW2 — every toast is routed through the i18n layer t(). We use the gettext
    // convention (the source string IS the key): today German passes straight
    // through (t returns the key when untranslated), and a future language just
    // adds MESSAGES.<lang>['<german phrase>'] = '<translation>' — no call-site edits.
    // Toasts run through a small FIFO queue so several messages in quick succession are shown one
    // after another instead of the last one clobbering the rest. Rapid repeats of the same plain
    // message are deduped, and the backlog is capped so it can never flood (QW3).
    let toastQ = [], toastBack = [], toastCur = null, toastDeadline = 0, toastRemaining = 0, toastNo = 0, toastTop = 0, toastLeft = 0;
    function hideToast() { $('#toast').hidden = true; toastCur = null; clearTimeout(toastTimer); setTimeout(pumpToast, 150); }
    // Abgelaufen, ohne dass die Aktion gewählt wurde: erst JETZT darf onExpire laufen
    // (deleteWithUndo löscht dort). So endet das Rückgängig-Fenster nie vor dem Hinweis,
    // auch nicht, wenn er wegen Berührung oder Fokus angehalten war.
    function expireToast() { const it = toastCur; hideToast(); if (it && it.onExpire) it.onExpire(); }
    // Ein Hinweis mit Knopf gehört zu der Sitzung, in der er kam, und geht mit ihr. Sonst nähme
    // Strg+Z unter der nächsten Anmeldung im selben Tab die Änderung eines anderen zurück, und es
    // liefe eine Löschung, die dort niemand bestätigt hat. Was deshalb unterblieb, steht danach da.
    function leaveToasts() {
        toastLeft++;
        const due = [toastCur, ...toastQ].filter((q) => q && q.onExpire);
        toastQ = toastQ.filter((q) => !q.action); toastBack = [];
        if (toastCur && toastCur.action) hideToast();
        const left = new Map();
        for (const q of due) { const what = q.onExpire(true); left.set(what, (left.get(what) || 0) + 1); }
        leaving.clear();
        if (left.size) leftUndone([...left].map(([what, n]) => (n > 1 ? what + ' (' + n + ' ×)' : what)).join(', '), !sessionLoggingOut);
    }
    // Wer den Tab schließt oder neu lädt, hat die Löschung bestätigt und nicht zurückgenommen: Sie geht noch
    // hinaus. Mehrere zugleich, denn nacheinander ist keine Zeit mehr; setzt eine die vorige voraus, kann der
    // Server sie ablehnen, und der Eintrag bleibt. Kommt die Seite wieder (Zurück), ist der Hinweis fort.
    window.addEventListener('pagehide', () => {
        const due = [toastCur, ...toastQ].filter((q) => q && q.onExpire);
        toastQ = toastQ.filter((q) => !q.onExpire);
        if (toastCur && toastCur.onExpire) hideToast();
        for (const q of due) q.onExpire(false, true);
    });
    // signedOut: Hier wurde abgemeldet. Ob die Sitzung damit endet, sagt erst die Antwort des Servers.
    const leftUndone = (what, signedOut = false) => toast('Nicht ausgeführt, weil ' + (signedOut ? 'vorher abgemeldet wurde: ' : 'die Sitzung vorher endete: ') + what, 'warn');
    // Nur, wo es feststeht: Ohne Antwort oder nach einem Fehler des Servers kann es ausgeführt sein.
    const sayUndone = (e, what) => { if (e.ended || sessionOver(e)) leftUndone(what, e.signedOut); else toast(e.message, 'error'); };
    function armToast(ms) { clearTimeout(toastTimer); toastDeadline = Date.now() + ms; toastTimer = setTimeout(expireToast, ms); }
    // Lesezeit statt fester Dauer: ~60 ms pro Zeichen, nie unter der vom Aufrufer
    // verlangten Mindestdauer.
    const toastMs = (it) => Math.max(it.ms, 1200 + 60 * String(it.text || '').length);
    // Ob ein wartender neuer ist als old und jetzt schon kommen darf. Löschungen laufen der Reihe nach, denn eine
    // kann die vorige voraussetzen (erst das letzte Gefährt, dann sein Tarif): von ihnen nur die erste.
    const newerToast = (q, old) => q.no > old.no && (!q.onExpire || q === toastQ.find((d) => d.onExpire));
    // Welcher als Nächstes kommt. Ist die Zeit eines abgelösten (swapToast) nicht um, zuerst, was neuer ist als
    // er, dann er, und erst danach das Ältere, dessen Zeit noch nicht läuft. undo: nur einer mit „Rückgängig“.
    function nextToast(undo) {
        toastBack = toastBack.filter((old) => old.until > Date.now());
        const old = toastBack[toastBack.length - 1], i = toastQ.findIndex((q) => (!undo || q.undo) && (!old || newerToast(q, old)));
        return i < 0 ? toastBack.pop() : toastQ.splice(i, 1)[0];
    }
    function pumpToast() { const it = toastCur ? null : nextToast(); if (it) showToast(it); }
    function showToast(it) {
        toastCur = it; toastRemaining = 0; it.shownAt = Date.now(); it.shownNo = toastNo; const box = $('#toast');
        it.late = it.no < toastTop; if (it.undo) toastTop = Math.max(toastTop, it.no); // nach einem späteren mit „Rückgängig“
        box.innerHTML = ''; box.className = 'toast' + (it.kind ? ' ' + it.kind : ''); box.hidden = false;
        box.append(document.createTextNode(it.text + (it.action ? '  ' : '')));
        if (it.action) {
            const btn = el('button', { class: 'toast-undo', type: 'button', title: it.undo ? it.actionLabel + ' (Strg+Z)' : null }, it.actionLabel);
            btn.addEventListener('click', () => useToast(it));
            box.append(btn);
        }
        armToast(it.until ? Math.max(it.until - Date.now(), 1500) : toastMs(it)); // abgelöst und wieder da: der Rest
        if (toastMouse && box.matches(':hover')) pauseToast(); // unter der Maus gewechselt, dann meldet sie sich nicht neu
        if (it.onShow) { const f = it.onShow; it.onShow = null; f(); } // fire once, when the toast is actually visible
    }
    // Der Knopf im Hinweis, oder Strg+Z. Kam es diesmal zu nichts, weil der Server nicht zu erreichen war
    // ({ again: der Satz dazu }), ist der Hinweis damit wieder da, und zwar an seinem Platz unter den anderen
    // (no): Was später kam, geht weiterhin zuerst zurück. Endete die Sitzung unterdessen, ist er mit ihr
    // gegangen (leaveToasts), und es bleibt bei dem Satz.
    // Wartet so einer noch, weil gerade jemand einen älteren berührt (swapToast), ist er zuerst dran, und der
    // gedrückte kommt danach: Sonst ginge die frühere Änderung vor der späteren zurück. Eine Löschung
    // (onExpire) hält der Knopf dagegen immer gleich auf.
    async function useToast(it) {
        const due = it.undo && !it.onExpire ? toastQ.findIndex((q) => q.undo && q.kind === 'error' && q.no > it.no) : -1;
        if (due >= 0) { showToast(toastQ.splice(due, 1)[0]); enqueueToast({ ...it, until: 0 }); return; }
        const left = toastLeft, done = it.action();
        hideToast();
        const { again } = (await done) || {};
        if (again && left === toastLeft) enqueueToast({ ...it, text: t(again), kind: 'error', until: 0 });
        else if (again) toast(again, 'error');
    }
    // Knopf und Strg+Z nehmen zurück, was der sichtbare Hinweis nennt. Ein neuer mit „Rückgängig“
    // löst deshalb einen älteren gleich ab, statt dessen Ende abzuwarten: Bis dahin ginge sonst
    // eine frühere Änderung zurück statt der eben gemachten. Der ältere kommt wieder, wenn nichts
    // Neues wartet und seine Zeit nicht um ist. Dann weicht er auch einem Fehler, der danach kommt, ebenso
    // einer, der erst nach dem späteren an die Reihe kam (late), und einer, der selbst einen Fehler nennt
    // (useToast): Ging das Zurücknehmen davor nicht, steht das gleich da.
    // Stehen bleiben ein Angebot ohne „Rückgängig“ (etwa „Im Plan platzieren“), ein Hinweis, den
    // gerade jemand berührt (unter dem Finger wechselt kein Knopf), und einer, an dessen Ende
    // gelöscht wird (onExpire).
    function swapToast() {
        if (!toastCur || !toastCur.undo || toastCur.onExpire || toastRemaining) return;
        const old = toastCur, yields = old.late || old.kind === 'error';
        const i = toastQ.findIndex((q) => newerToast(q, old) && (q.undo || (yields && q.kind === 'error' && q.no > old.shownNo)));
        if (i < 0) return;
        old.until = toastDeadline;
        toastBack.push(old);
        showToast(toastQ.splice(i, 1)[0]);
    }
    // Wer den Hinweis berührt oder per Tastatur/Screenreader hineinspringt, liest ihn
    // gerade: dann läuft die Zeit nicht weiter (toastRemaining, 0 heißt: sie läuft).
    function pauseToast() { if (!toastCur || toastRemaining) return; clearTimeout(toastTimer); toastRemaining = Math.max(1, toastDeadline - Date.now()); }
    // Nach einem Tipp bleibt :hover stehen, obwohl kein Finger mehr da ist. Es zählt nur, solange
    // eine Maus auf dem Hinweis ist (toastMouse): Sonst liefe er nie weiter, und was an seinem
    // Ende gelöscht wird, bliebe.
    let toastMouse = false;
    function resumeToast() {
        const box = $('#toast');
        if (!toastCur || !toastRemaining || (toastMouse && box.matches(':hover')) || box.contains(document.activeElement)) return;
        const left = toastRemaining; toastRemaining = 0; armToast(Math.max(left, 1500));
        setTimeout(swapToast, 400); // nicht gleich: beim Tippen kommt der Klick erst nach dem Loslassen
    }
    $('#toast').addEventListener('pointerenter', (e) => { toastMouse = e.pointerType === 'mouse'; pauseToast(); });
    $('#toast').addEventListener('pointerleave', () => { toastMouse = false; setTimeout(resumeToast, 0); });
    $('#toast').addEventListener('focusin', pauseToast);
    $('#toast').addEventListener('focusout', () => setTimeout(resumeToast, 0));
    // Strg+Z / ⌘Z nimmt zurück, was der sichtbare Hinweis anbietet (welcher das ist: swapToast).
    // Nicht in Eingabefeldern (dort gehört Strg+Z dem Text), nicht hinter einem offenen Dialog
    // (dort ist auch der Knopf im Hinweis nicht erreichbar) und nicht im Grundriss-Editor, der
    // ein eigenes Rückgängig führt.
    document.addEventListener('keydown', (e) => {
        if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'z') return;
        const it = toastCur;
        if (!it || !it.undo || !it.action) return;
        if (e.target && e.target.closest && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
        if (modalIsOpen() || document.querySelector('#page .he')) return;
        e.preventDefault();
        if (e.repeat) return; // gehalten: Ein Druck nimmt einen Schritt zurück
        const before = toastNo;
        useToast(it);
        // Der Schritt davor steht gleich da, ohne die Pause und vor einfachen Hinweisen: Ein zweites
        // Strg+Z kurz danach träfe sonst keinen Hinweis mit „Rückgängig“ und bliebe ohne Wirkung.
        // Nur was dieser Schritt selbst gleich gesagt hat („Abgebrochen“), kommt noch davor, und einer, der zuerst dran ist.
        if (toastCur || toastQ.some((q) => q.no > before)) return;
        const next = nextToast(true);
        if (next) showToast(next);
    });
    function enqueueToast(it) {
        it.no = it.no || toastTurn(); // einer, der wieder da ist (useToast), behält seine
        const last = toastQ.length ? toastQ[toastQ.length - 1] : toastCur;
        if (!it.action && last && last.text === it.text && !last.action) return; // skip an immediate repeat
        // Action (undo) toasts jump ahead of plain toasts so the undo window isn't buried behind a
        // queue; plain toasts append. The 4-item cap trims only the OLDEST PLAIN toasts — never an
        // action toast (they sit at the front, so a plain splice-from-front must skip them).
        // Mehrere anstehende Löschungen behalten ihre Reihenfolge (warum: newerToast). Sonst steht vorn, was später kam.
        if (it.action) {
            const at = it.onExpire ? toastQ.map((q) => !!q.onExpire).lastIndexOf(true) + 1 : toastQ.findIndex((q) => !q.action || q.no < it.no);
            toastQ.splice(at < 0 ? toastQ.length : at, 0, it);
        } else {
            toastQ.push(it);
            let plain = toastQ.filter((t) => !t.action).length;
            for (let i = 0; i < toastQ.length && plain > 4;) { if (!toastQ[i].action) { toastQ.splice(i, 1); plain--; } else i++; }
        }
        // Eine neue Meldung wartet nicht die ganze Lesezeit einer alten ab: ein einfacher
        // Hinweis (ohne Aktion, nicht angehalten) weicht, sobald er 1,5 s sichtbar war.
        if (toastCur && !toastCur.action && !toastRemaining) {
            const minLeft = toastCur.shownAt + 1500 - Date.now();
            if (toastDeadline - Date.now() > minLeft) armToast(Math.max(0, minLeft));
        }
        swapToast(); pumpToast();
    }
    function toast(msg, kind = '') { enqueueToast({ text: t(msg), kind, ms: 3000 }); }
    // no: sein Platz unter den anderen (toastTurn), wenn der schon vorher feststand.
    function toastAction(msg, actionLabel, onAction, ms = 4500, onShow = null, onExpire = null, no = 0) {
        offerToast({ text: t(msg), action: onAction, actionLabel: t(actionLabel), ms, onShow, onExpire, undo: actionLabel === 'Rückgängig', no });
    }
    function toastTurn() { return ++toastNo; }
    // Kommt die Antwort erst nach dem Abmelden, ist niemand da, der es zurücknehmen könnte.
    function offerToast(it) { if (it.undo && !state.user) toast(it.text, it.kind); else enqueueToast(it); }

    // ---------- confirm ----------
    // Rot heisst "geht verloren oder ist nicht umkehrbar". Bisher war JEDE Rueckfrage
    // rot — auch "Rechnung erstellen?" —, und wer taeglich durch Rot klickt, klickt
    // auch beim Loeschen durch. tone 'neutral' behaelt denselben Dialog, aber ohne
    // Warnsymbol und mit der normalen Hauptaktion. Standard bleibt 'danger'.
    // single: nur EIN Knopf (ein Hinweis, der nichts zu entscheiden lässt).
    // Eine Rückfrage zur Zeit: #confirm gibt es nur einmal. Käme eine zweite, während
    // die erste offen ist (eine verspätete Löschvorschau über „Eingaben verwerfen?“),
    // tauschte sie Text und Knöpfe aus, und ein Tipp auf ihren Knopf beantwortete
    // beide. Die zweite wartet deshalb, bis die erste beantwortet ist.
    let confirmTail = null;
    // valid (in den Optionen): wird unmittelbar vor dem Öffnen gefragt. Musste die
    // Rückfrage warten und gilt inzwischen nicht mehr (die Ansicht, zu der sie gehört,
    // wurde ersetzt), erscheint sie nicht und gilt als abgelehnt.
    // Für jede gilt: Sie gehört zu der Seite, auf der sie gestellt wurde. Wer die verlässt (etwa
    // mit „Zurück“ oder weil die Sitzung endet), lehnt sie ab, ob sie schon offen ist oder noch
    // wartet (leaveQuestions). Und zu der Sitzung, in der sie gestellt wurde: Hat sich seither jemand neu
    // angemeldet, auch mit demselben Konto, gilt ein Ja nicht mehr, und ein Hinweis sagt es.
    // anySession (in den Optionen): Es gilt trotzdem, weil die Antwort nichts absendet oder weil auch
    // ein Nein etwas tut. Mit askedNow gilt dasselbe für Dialoge, die selbst ausführen, was sich nicht
    // zurücknehmen lässt: Formulare mit roter Warnung (danger), die Sammel-Erinnerung und „Entwurf übernehmen?“.
    let leftPages = 0;
    const openQuestions = new Set(); // je offener Rückfrage, womit sie abgelehnt wird; ebenso je Formular, das mit seiner Seite geht (ofPage), und die Suche
    function leaveQuestions() { leftPages++; for (const decline of [...openQuestions]) decline(); }
    // Auch ein Dialog, der erst noch etwas lädt, gehört zu der Seite, auf der er verlangt wurde. Gerufen, bevor
    // geladen wird; das Ergebnis sagt danach, ob er noch aufgehen darf: nicht auf einer anderen Seite, nicht
    // über der Anmeldung und nicht über einem Formular, das unterdessen aufging (#modal gibt es nur einmal).
    function openingHere() {
        const page = leftPages;
        return () => !!state.user && page === leftPages && !$('#modal').open;
    }
    // Gerufen, wenn sie gestellt wird. Das Ergebnis sagt nach einem Ja, ob es noch gilt.
    function askedNow(title) {
        const within = sessionMark();
        return async () => {
            if (sessionMark() === within) return true;
            try { await sessionToken('', true, within); return true; }
            catch (e) { sayUndone(e, title.replace('?', '')); return false; }
        };
    }
    function confirmDialog(title, message, okLabel, { valid = null, anySession = false, ...look } = {}) {
        const page = leftPages, holds = askedNow(title);
        const open = () => (!state.user || page !== leftPages || (valid && !valid()) ? false : confirmNow(title, message, okLabel, look));
        const mine = confirmTail ? confirmTail.then(open) : Promise.resolve(open());
        confirmTail = mine;
        mine.then(() => { if (confirmTail === mine) confirmTail = null; });
        return anySession || look.single ? mine : mine.then((yes) => yes && holds());
    }
    function confirmNow(title, message, okLabel = 'Löschen', { tone = 'danger', single = false } = {}) {
        return new Promise((resolve) => {
            const dlg = $('#confirm');
            const danger = tone !== 'neutral';
            dlg.classList.toggle('modal-danger', danger);
            dlg.querySelector('.confirm-ic').hidden = !danger;
            $('#confirm-title').textContent = title;
            $('#confirm-body').textContent = message;
            $('#confirm-body').style.whiteSpace = 'pre-line'; // Aufzählungen (mitgelöschte Gefährte) zeilenweise
            $('#confirm-body').style.maxHeight = '50vh'; // lange Listen rollen, die Knöpfe bleiben sichtbar
            $('#confirm-body').style.overflowY = 'auto';
            const ok = $('#confirm-ok'); const cancel = $('#confirm-cancel');
            cancel.hidden = single;
            ok.textContent = okLabel;
            ok.classList.toggle('btn-danger', danger);
            ok.classList.toggle('btn-primary', !danger);
            let settled = false;
            const done = (v) => {
                ok.removeEventListener('click', onOk);
                cancel.removeEventListener('click', onCancel);
                dlg.removeEventListener('close', onClosed);
                if (settled) return;
                settled = true; openQuestions.delete(onCancel);
                resolve(v); // resolve before close so the close-event's done(false) is a no-op
                dlg.close();
            };
            const onOk = () => done(true); const onCancel = () => done(false);
            ok.addEventListener('click', onOk); cancel.addEventListener('click', onCancel);
            openQuestions.add(onCancel);
            // Backdrop click / Escape close the dialog without a button — treat as
            // cancel and detach the listeners so they never accumulate on the shared
            // #confirm buttons (otherwise a re-opened confirm could fire a previously
            // backdrop-cancelled action).
            // Das close-Ereignis kommt einen Takt NACH dem Schließen. Öffnet in diesem Takt
            // schon die nächste Rückfrage, träfe das Ereignis der vorigen sie mit und
            // schlösse sie sofort wieder. Ein Ereignis bei offenem Dialog ist also nicht
            // das eigene und wird übergangen.
            function onClosed() { if (!dlg.open) done(false); }
            dlg.addEventListener('close', onClosed);
            dlg.showModal();
            // Rollt der Text, muss er auch mit der Tastatur erreichbar sein.
            const text = $('#confirm-body');
            if (text.scrollHeight > text.clientHeight) text.tabIndex = 0; else text.removeAttribute('tabindex');
        });
    }

    // Step-up re-authentication (SH-02): a sensitive change (enabling 2FA, adding a
    // passkey) is allowed without a password shortly after login; once that window
    // closes the server answers 403 "reauth_required". withStepUp runs the action,
    // and on that signal prompts for the account password and retries once. A
    // cancelled prompt throws an error flagged { cancelled: true } so callers can
    // bail silently.
    async function promptStepUpPassword() {
        // BEWUSST OHNE save (Hundert UX-51): dieser Dialog SAMMELT nur das Passwort,
        // die eigentliche Aktion wiederholt withStepUp danach. Ein save hier kennte
        // die Aktion gar nicht, die es absenden soll.
        const data = await formModal({
            title: 'Bestätigung erforderlich',
            submitLabel: 'Bestätigen',
            fields: [{ name: 'password', label: 'Kontopasswort', type: 'password', required: true, help: 'Zur Sicherheit bei sicherheitsrelevanten Änderungen.' }],
            guardDiscard: false, // ein Passwort ist keine Arbeit, die verloren ginge
        });
        return data ? data.password : null;
    }
    async function withStepUp(doCall, { allowPassword = true } = {}) {
        try {
            return await doCall('');
        } catch (e) {
            if (!e || (e.message || '') !== 'reauth_required') throw e;
            if (!allowPassword) throw new Error('Bitte erneut mit einem Passkey anmelden und die Aktion danach wiederholen.');
            const pw = await promptStepUpPassword();
            if (!pw) throw Object.assign(new Error('Abgebrochen'), { cancelled: true });
            return await doCall(pw);
        }
    }

    // delete with an undo window (delayed server call)
    // Jedes Loeschen fragt vorher nach (Betreiberentscheid 15.10.2026), auch mit dem
    // Rueckgaengig-Fenster danach: die Rueckfrage nennt, WAS mitgeht (Person samt
    // Gefaehrten, Garage samt Hallen), das Fenster faengt den Fehlgriff danach ab.
    // `confirm` setzt nur den Text der Hauptaktion (Zahlung: "Stornieren").
    // Vorschau fürs Löschen (POST …/delete-check): der Server prüft dieselben Sperren
    // wie beim echten Löschen, ändert aber nichts. So steht der Grund VOR der Rückfrage
    // da — bisher kam die Absage erst, nachdem das Rückgängig-Fenster abgelaufen war.
    // Ohne brauchbare Antwort (offline, alte Serverfassung) gilt der bisherige Weg.
    // Höchstens vier Sekunden: auf einer zähen Verbindung soll die Rückfrage nicht
    // ausbleiben, nur weil die Vorschau hängt. Und nur eine zur Zeit — ein zweiter Tipp
    // während der Wartezeit würde sonst eine zweite Rückfrage über die erste legen.
    let deleteCheckBusy = false;
    async function deleteCheck(path, expect = {}) {
        if (deleteCheckBusy) return 'busy';
        deleteCheckBusy = true;
        // Die Frist bricht die Anfrage ab, statt nur nicht länger zu warten: der Server
        // beendet damit auch die Transaktion und gibt ihre Sperren frei. (Er setzt sich
        // dieselbe Frist selbst, falls der Abbruch ihn nicht erreicht.)
        // Die Frist gilt außerdem für alles, was nach der Antwort noch folgt (bei einer
        // abgelaufenen Sitzung etwa das Abmelden): auch dann geht es nach vier Sekunden
        // ohne Vorschau weiter.
        const abort = new AbortController();
        let timer;
        const deadline = new Promise((resolve) => { timer = setTimeout(() => { abort.abort(); resolve(null); }, 4000); });
        try {
            const res = await Promise.race([
                api.request('POST', path + '/delete-check', expect, {}, false, abort.signal).catch(() => null),
                deadline,
            ]);
            return res && typeof res.deletable === 'boolean' ? res : null;
        } finally { clearTimeout(timer); deleteCheckBusy = false; }
    }
    const deleteBlocked = (title, who, reason, valid) =>
        confirmDialog(title, who + '\n\n' + reason, 'Verstanden', { tone: 'neutral', single: true, valid });
    // Was gerade gelöscht wird, je Pfad: Der Eintrag ist gleich weg, überall, wo er steht, und auch in einer Liste,
    // die unterdessen neu aufgebaut wird. Gelöschtes bleibt drin, denn eine Liste kann noch den Stand von vorher
    // zeigen; die Nummer bekommt kein anderer Eintrag. Nach einer Anmeldung beginnt es von vorn (leaveToasts):
    // Eine Wiederherstellung kann ihn zurückgebracht haben.
    const leaving = new Set();
    const entryOf = (path) => ({ 'data-entry': path, hidden: leaving.has(path) });
    function setLeaving(path, gone) {
        if (gone) leaving.add(path); else leaving.delete(path);
        document.querySelectorAll('[data-entry="' + path + '"]').forEach((n) => { n.hidden = gone; });
    }
    // path, body: was gelöscht wird; die Einträge dazu tragen ihn (entryOf). onDone(deleted) baut danach die
    // Ansicht neu, auch wenn es nicht ging.
    async function deleteWithUndo(title, message, path, onDone, { confirm = 'Löschen', valid = null, body = undefined } = {}) {
        const within = sessionMark(); // Sie gehört zu der Sitzung, in der gefragt wurde.
        // Von einer anderen Stelle aus läuft es schon, etwa von der Liste aus.
        const twice = () => { if (leaving.has(path)) toast('Das wird schon ' + (/stornieren\?$/.test(title) ? 'storniert' : 'gelöscht')); return leaving.has(path); };
        if (twice() || !await confirmDialog(title, message, confirm, { valid }) || twice()) return;
        // "Person löschen?" -> "Person wird gelöscht …": der Hinweis sagt, WAS gerade geht.
        const what = /^(.+) (löschen|stornieren)\?$/.exec(title);
        const kept = !!what && what[2] === 'stornieren', verb = kept ? 'storniert' : 'gelöscht';
        const pendingText = what ? what[1] + (/kosten$/i.test(what[1]) ? ' werden ' : ' wird ') + verb + ' …' : 'Wird gelöscht …';
        // Optimistic: the entry disappears immediately; the API call only runs
        // once the undo window has passed. Undo (or a failure) brings it back.
        setLeaving(path, true);
        // Gelöscht wird, wenn der Hinweis ABLÄUFT (onExpire) — nicht nach einem eigenen
        // Timer. Ein angehaltener oder länger stehender Hinweis verlängert damit auch das
        // Rückgängig-Fenster; "Rückgängig" kann nie nach dem Löschen noch sichtbar sein.
        const name = title.replace('?', '');
        const commit = async (closing) => {
            let deleted = false;
            try { await api.del(path, body, within, closing); deleted = true; toast(kept ? 'Storniert' : 'Gelöscht', 'success'); }
            catch (e) { sayUndone(e, name); }
            if (!deleted) setLeaving(path, false);
            else if (kept) leaving.delete(path); // Storniertes steht mit der neuen Liste wieder da, als storniert
            if (onDone) onDone(deleted);
        };
        // ended: Die Sitzung endet vorher (leaveToasts). Dann bleibt der Eintrag, und zurück kommt,
        // was unterblieb. closing: Die Seite geht zu, und die Anfrage muss sie überdauern.
        const expire = (ended, closing = false) => {
            if (!ended) { commit(closing); return ''; }
            setLeaving(path, false);
            return name;
        };
        toastAction(pendingText, 'Rückgängig', () => { setLeaving(path, false); toast('Abgebrochen'); }, 4500, null, expire);
        return true;
    }

    // ---------- form modal ----------
    // Client-side validation mirroring the server's rules, for fast feedback.
    function validateField(f, rawValue) {
        if (f.type === 'checkbox') return '';
        const v = String(rawValue ?? '').trim();
        if (f.required && !v) return t('validation.required');
        if (!v || f.type === 'select') return '';
        if (f.type === 'email' || f.name === 'email') {
            if (!EMAIL_RE.test(v)) return t('validation.email');
        }
        if (f.type === 'number') {
            const n = Number(v);
            if (!Number.isFinite(n)) return t('validation.number');
            if (f.min != null && n < Number(f.min)) return t('validation.numberMin', { n: f.min });
        }
        if (f.minLength && v.length < f.minLength) return t('validation.min', { n: f.minLength });
        return '';
    }

    // Reveal validation targets without discarding values in collapsed sections.
    function revealFormField(node) {
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
            if (parent.tagName === 'DETAILS') parent.open = true;
        }
    }

    // Hält einen Dialog offen, solange mayClose() ihn nicht zugehen lässt. Escape wird schon am Tastendruck
    // abgefangen: Das cancel-Ereignis lässt sich nur begrenzt aufhalten (der Browser erlaubt es je Dialog nicht
    // beliebig oft, und für die Zurück-Geste am Telefon gar nicht verlässlich). Schließt der Browser trotzdem,
    // sagt broken() es dem close-Ereignis, einmal: Dann öffnet es den Dialog samt Inhalt wieder.
    function holdDialog(dlg, mayClose) {
        let broken = false;
        const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented && !mayClose()) e.preventDefault(); };
        const onCancel = (e) => {
            if (mayClose()) return;
            e.preventDefault();
            if (!e.cancelable) broken = true;
        };
        dlg.addEventListener('cancel', onCancel);
        dlg.addEventListener('keydown', onKey);
        return {
            broken: () => { const was = broken; broken = false; return was; },
            release: () => { dlg.removeEventListener('cancel', onCancel); dlg.removeEventListener('keydown', onKey); },
        };
    }

    // save: optional async (data) => Promise. When given, formModal awaits it on
    // submit — showing a "Speichern…" busy button, keeping the modal open, and
    // surfacing a thrown error inline (with retry) instead of closing first.
    // Über der Anmeldung öffnet sich nichts: ein Formular, dessen Daten erst nach dem Abmelden
    // ankommen, gilt als abgebrochen (ebenso Rückfragen und contentModal). Sonst stünden dort
    // Kundendaten der beendeten Sitzung.
    // ofPage: Das Formular rechnet mit der Ansicht, aus der es kommt (hallApp), etwa mit ihrem Plan. Wird sie
    // verlassen oder neu aufgebaut, geht es mit ihr zu wie eine Rückfrage, auch mit Eingaben und während es
    // speichert. Jedes andere Formular steht für sich und bleibt offen.
    function formModal({ title, fields, submitLabel = 'Speichern', onRender = null, save = null, danger = null, guardDiscard = true, ofPage = false }) {
        if (!state.user) return Promise.resolve(null);
        const holds = danger ? askedNow(title) : null; // mit roter Warnung ist es eine Rückfrage
        return new Promise((resolve) => {
            const dlg = $('#modal');
            dlg.classList.remove('modal-booking');
            dlg.classList.toggle('modal-wide', fields.length >= 4);
            $('#modal-title').textContent = title;
            $('#modal-submit').textContent = submitLabel;
            $('#modal-submit').style.display = '';
            // Destructive forms turn the confirm button red; reset on every (re)open
            // so a prior danger form never leaves the shared button red.
            $('#modal-submit').classList.toggle('btn-danger', !!danger);
            $('#modal-submit').classList.toggle('btn-primary', !danger);
            $('#modal-submit').disabled = false; // a prior form (e.g. onRender gating) may have disabled it
            $('#modal-submit').setAttribute('aria-busy', 'false');
            let pending = false;
            // Ungespeicherte Eingaben: ein Tipp neben den Dialog, Escape, die Zurück-Geste
            // am Telefon oder das ✕ verwarfen bisher wortlos alles Getippte. Sobald im
            // Formular etwas geändert wurde, fragen diese Wege nach. „Abbrechen“ bleibt
            // ein Tipp: wer das Wort antippt, hat sich entschieden.
            let dirty = false, asking = false;
            // Nur echte Eingaben zählen (isTrusted): Formulare belegen Felder auch nach dem
            // Öffnen noch selbst vor und melden das als Ereignis; das ist keine Arbeit,
            // die verloren ginge. Die Datums-Schnellwahl meldet sich deshalb ausdrücklich.
            // Eigene Bedienelemente (Zahlart-Knöpfe, Auswahllisten, Datums-Vorgaben) setzen
            // den Wert per Skript und melden ihn selbst; auch das ist eine Eingabe, wenn es
            // WÄHREND eines echten Tipps oder Tastendrucks im Dialog geschieht (`gesture`).
            let gesture = false;
            const onGesture = (e) => {
                if (!e.isTrusted || gesture) return;
                gesture = true;
                setTimeout(() => { gesture = false; }, 0);
            };
            const markDirty = (e) => { if (!e || e.isTrusted || gesture) dirty = true; };
            // Knöpfe im Formular ändern oft, was gespeichert würde, ohne dass ein Feld ein
            // Ereignis meldet (Zeile entfernen, Gefährt hinzufügen, Schaden anlegen). Jeder
            // echte Tipp auf einen Knopf im Formular zählt deshalb als Eingabe. Das ist
            // bewusst zu weit gefasst: eine Rückfrage zu viel sieht man, eine verlorene
            // Eingabe nicht.
            const markPressed = (e) => { if (e.isTrusted && e.target.closest && e.target.closest('button')) dirty = true; };
            const markDrawn = (e) => { if (e.target && e.target.tagName === 'CANVAS') dirty = true; };
            // Eine Rückfrage zur Zeit. Ist die vorige schon zu, ihre Antwort aber noch
            // unterwegs (das close-Ereignis kommt einen Takt später), wartet die neue
            // darauf: sonst schlösse die Nachricht der alten die neue gleich wieder.
            let askP = null;
            const discardAndClose = () => {
                if (settled || !dlg.open) return askP;
                if (asking) return $('#confirm').open ? askP : askP.then(discardAndClose);
                asking = true;
                askP = (async () => {
                    const ok = await confirmDialog('Eingaben verwerfen?', 'Die Änderungen in diesem Formular sind noch nicht gespeichert.', 'Verwerfen', { anySession: true });
                    asking = false;
                    if (ok && !settled && !pending) leave();
                })();
                return askP;
            };
            const mayClose = () => {
                if (pending) return false;
                if (!guardDiscard || !dirty) return true;
                discardAndClose();
                return false;
            };
            dlg._canClose = mayClose;
            $('#modal-cancel').disabled = false; $('#modal-close').disabled = false; // clear a prior busy state
            $('#modal-cancel').style.display = '';
            $('#modal-cancel').textContent = 'Abbrechen';
            const body = $('#modal-body');
            body.innerHTML = '';
            // Async-save error banner (used only when `save` is provided).
            const formErr = el('p', { class: 'form-error', id: 'modal-form-error', role: 'alert', hidden: true });
            body.append(formErr);
            if (danger) body.append(el('p', { class: 'danger-note' }, icon('alert', 16), el('span', {}, danger)));
            const grid = el('div', { class: 'form-grid' });
            body.append(grid);
            const groups = new Map();
            for (const f of fields) {
                let target = grid;
                // Optional groups are explicitly assigned by each form, never
                // inferred from required=false (many essential fields allow blanks).
                if (f.optional) {
                    if (!groups.has(f.optional)) {
                        const contents = el('div', { class: 'form-grid' });
                        const count = el('span', { class: 'form-disclosure-count', hidden: true });
                        const details = el('details', { class: 'form-disclosure' },
                            el('summary', {}, el('span', {}, f.optional), count), contents);
                        const updateCount = () => {
                            const filled = Array.from(contents.querySelectorAll('input, select, textarea'))
                                .filter(node => !node.disabled && (node.type === 'checkbox' ? node.checked : node.value.trim() !== '')).length;
                            count.hidden = !filled;
                            count.textContent = filled ? ` · ${filled} ${filled === 1 ? 'Angabe' : 'Angaben'}` : '';
                        };
                        details.addEventListener('input', updateCount);
                        details.addEventListener('change', updateCount);
                        details.addEventListener('toggle', updateCount);
                        groups.set(f.optional, { details, contents });
                        body.append(details);
                    }
                    const group = groups.get(f.optional);
                    if (f.value != null && f.value !== '' && f.value !== false) group.details.open = true;
                    target = group.contents;
                }
                const field = el('div', { class: 'form-field' + (f.wide || f.type === 'textarea' || f.type === 'checkbox' ? ' form-field-wide' : '') + (f.compact ? ' form-field-compact' : '') });
                target.append(field);
                if (f.type === 'checkbox') {
                    const input = el('input', { type: 'checkbox', id: 'f_' + f.name, name: f.name });
                    if (f.value) input.checked = true;
                    field.append(el('label', { class: 'switch', for: 'f_' + f.name }, input, el('span', { class: 'track' }), el('span', {}, f.label)));
                    continue;
                }
                const id = 'f_' + f.name;
                const errId = 'err_' + f.name;
                const helpId = 'help_' + f.name;
                // The required asterisk is decorative — aria-required carries the
                // meaning, so hide the star from screen readers.
                field.append(el('label', { for: id }, f.label,
                    (f.required || f.anyOf) ? el('span', { 'aria-hidden': 'true' }, ' *') : null));
                let input;
                if (f.type === 'select') {
                    input = el('select', { id, name: f.name, required: !!f.required });
                    // A customer supplied by a booking or its parent may be outside the capped lookup page.
                    if (f.name === 'person_id' && f.required && !f.value && !f.options.some((o) => o.value === '')) {
                        input.append(el('option', { value: '', selected: true, disabled: true }, 'Person wählen …'));
                    } else if (f.name === 'person_id' && Number(f.value) > 0 && !f.options.some((o) => String(o.value) === String(f.value))) {
                        input.append(el('option', { value: f.value, selected: true }, f.selectedLabel || ('Person #' + f.value)));
                    }
                    for (const o of f.options) {
                        const opt = el('option', { value: o.value }, o.label);
                        if (String(o.value) === String(f.value)) opt.selected = true;
                        input.append(opt);
                    }
                } else if (f.type === 'textarea') {
                    input = el('textarea', { id, name: f.name, placeholder: f.placeholder || '' }, f.value || '');
                } else {
                    input = el('input', { id, name: f.name, type: f.type || 'text', value: f.value != null ? f.value : '', placeholder: f.placeholder || '' });
                    if (f.required) input.required = true;
                    if (f.step) input.step = f.step;
                    if (f.min != null) input.min = f.min;
                    // Allow manual keyboard/numpad entry (important for back-dating
                    // older records). We deliberately do NOT auto-open the native
                    // picker on focus/click — that hijacked the field and blocked
                    // typing. Mobile still opens its native date UI on tap, and
                    // desktop shows the built-in calendar icon to click.
                }
                // Link the field to its error message + help text so a screen
                // reader reads both when the field is focused, not just "invalid".
                if (f.required) input.setAttribute('aria-required', 'true');
                input.setAttribute('aria-describedby', f.help ? errId + ' ' + helpId : errId);
                // Password fields get a show/hide affix toggle to catch typos.
                if (f.type === 'password') field.append(el('div', { class: 'input-affix' }, input, pwToggleBtn(input)));
                else field.append(input);
                field.append(el('div', { class: 'field-error', id: errId, role: 'alert', hidden: true }));
                const clearFieldError = () => {
                    input.removeAttribute('aria-invalid');
                    const err = field.querySelector('.field-error');
                    if (err) err.hidden = true;
                };
                input.addEventListener('input', clearFieldError);
                input.addEventListener('change', clearFieldError);
                if (f.help) field.append(el('div', { class: 'card-meta', id: helpId }, f.help));
                if (f.quickDate) {
                    const shortcuts = el('div', { class: 'date-shortcuts', role: 'group', 'aria-label': f.label + ': Schnellauswahl' });
                    for (const [label, offset] of [['Heute', 0], ['Gestern', -1]]) {
                        shortcuts.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => {
                            const date = new Date(); date.setDate(date.getDate() + offset);
                            input.value = localYMD(date);
                            markDirty();
                            input.dispatchEvent(new Event('input', { bubbles: true }));
                            input.dispatchEvent(new Event('change', { bubbles: true }));
                            input.focus();
                        } }, label));
                    }
                    const row = el('div', { class: 'form-date-row' });
                    input.before(row);
                    row.append(input, shortcuts);
                }
            }
            // Pflichtfelder: der Stern erklaert sich nicht jedem, und "eins von mehreren"
            // (Vor- ODER Nachname) zeigte der Dialog gar nicht — man erfuhr es erst vom
            // Server. Ein Satz unter dem Formular; der Name traegt aria-required.
            const anyOf = fields.find((f) => f.anyOf);
            if (anyOf) body.append(el('p', { class: 'form-required-note' }, el('span', { 'aria-hidden': 'true' }, '* '), anyOf.anyOf));
            else if (fields.some((f) => f.required && f.type !== 'checkbox')) body.append(el('p', { class: 'form-required-note', 'aria-hidden': 'true' }, '* Pflichtfeld'));
            const form = $('#modal-form');
            let settled = false;
            const settle = (v) => { if (!settled) { settled = true; openQuestions.delete(leave); resolve(v); } };
            const leave = () => { cleanup(); settle(null); dlg.close(); };
            const cleanup = () => {
                form.removeEventListener('submit', onSubmit);
                form.removeEventListener('invalid', onInvalid, true);
                $('#modal-cancel').removeEventListener('click', onCancel);
                $('#modal-close').removeEventListener('click', onClose);
                hold.release();
                body.removeEventListener('keydown', onEnter);
                body.removeEventListener('input', markDirty, true);
                body.removeEventListener('change', markDirty, true);
                body.removeEventListener('pointerdown', markDrawn);
                body.removeEventListener('click', markPressed, true);
                for (const type of ['click', 'keydown']) dlg.removeEventListener(type, onGesture, true);
                if (dlg._canClose === mayClose) dlg._canClose = null; // nicht den Riegel eines Nachfolgers lösen
            };
            // Detach the submit handler on ANY close path (buttons, Escape, backdrop
            // click). Otherwise a re-opened form accumulates stale submit listeners on
            // the shared #modal-form, and a single OK fires the save once per prior
            // open — e.g. two accidental backdrop-dismisses then OK = three saves.
            dlg.addEventListener('close', onDlgClose);
            const onCancel = () => { if (!pending) leave(); };
            const onClose = () => { if (mayClose()) onCancel(); };
            // Ohne Felder und ohne save ist nichts abzusenden, der Knopf schließt nur. Enter in einem Feld, das onRender
            // dazugestellt hat, täte dasselbe, und ein Link, der nur einmal zu sehen ist, wäre weg.
            const onEnter = (e) => { if (e.key === 'Enter' && e.target.matches('input, select')) e.preventDefault(); };
            if (!fields.length && !save) body.addEventListener('keydown', onEnter);
            function onDlgClose() {
                if (hold.broken() && !settled && state.user) { // erst wieder auf, dann fragen, außer es wird gerade gespeichert
                    const ask = $('#confirm');
                    if (ask.open) ask.close(); // lag unter dem wieder geöffneten Formular
                    dlg.showModal();
                    mayClose();
                    return;
                }
                // Verspätetes Ereignis eines früheren Dialogs, während dieser noch offen ist.
                // Ist dagegen schon ein Nachfolger offen, räumt dieser hier hinter sich auf.
                if (dlg.open && dlg._canClose === mayClose) return;
                dlg.removeEventListener('close', onDlgClose);
                cleanup(); settle(null);
            }
            const onInvalid = (e) => {
                revealFormField(e.target);
                const err = body.querySelector('#err_' + e.target.name);
                if (err) { err.textContent = e.target.validationMessage; err.hidden = false; }
                e.target.setAttribute('aria-invalid', 'true');
            };
            const hold = holdDialog(dlg, mayClose);
            // Toggle the modal's busy state while an async save is in flight.
            const setPending = (on) => {
                pending = on;
                const submit = $('#modal-submit');
                submit.disabled = on;
                submit.setAttribute('aria-busy', on ? 'true' : 'false');
                if (on) {
                    // Build from DOM nodes rather than an innerHTML string, so the
                    // label is never interpreted as markup (esc() only coerces to a
                    // string; the DOM's textContent is what makes this XSS-safe).
                    submit.textContent = '';
                    const spin = document.createElement('span');
                    spin.className = 'spin';
                    spin.setAttribute('aria-hidden', 'true');
                    submit.append(spin, document.createTextNode(' ' + submitLabel + '…'));
                } else submit.textContent = submitLabel;
                $('#modal-cancel').disabled = on;
                $('#modal-close').disabled = on;
            };
            const onSubmit = async (e) => {
                e.preventDefault();
                if (pending) return;
                const data = {};
                let firstInvalid = null;
                for (const f of fields) {
                    const node = $('#f_' + f.name, body);
                    const value = f.type === 'checkbox' ? node.checked : node.value;
                    data[f.name] = value;
                    const msg = node.disabled ? '' : validateField(f, value);
                    const errNode = $('#err_' + f.name, body);
                    if (errNode) { errNode.textContent = msg; errNode.hidden = !msg; }
                    if (msg) {
                        node.setAttribute('aria-invalid', 'true');
                        if (!firstInvalid) firstInvalid = node;
                    } else {
                        node.removeAttribute('aria-invalid');
                    }
                }
                // Eins von mehreren: der Server verlangt Vor- ODER Nachname.
                const anyGroup = fields.filter((f) => f.anyOf);
                if (anyGroup.length && anyGroup.every((f) => !String(data[f.name] ?? '').trim())) {
                    anyGroup.forEach((f, i) => {
                        const node = $('#f_' + f.name, body); const errNode = $('#err_' + f.name, body);
                        if (i === 0 && errNode) { errNode.textContent = f.anyOfError || t('validation.required'); errNode.hidden = false; }
                        node.setAttribute('aria-invalid', 'true');
                        if (!firstInvalid) firstInvalid = node;
                    });
                }
                if (firstInvalid) { revealFormField(firstInvalid); firstInvalid.focus(); return; }
                if (holds) {
                    setPending(true);
                    const yes = await holds();
                    if (settled) return; // inzwischen mit der Seite geschlossen
                    setPending(false);
                    if (!yes) { leave(); return; }
                }
                // settle() before dlg.close() so the close-event's settle(null) is a
                // no-op and callers still receive the submitted data.
                if (!save) { cleanup(); settle(data); dlg.close(); return; }
                // Async save: keep the modal open, show progress, surface errors inline.
                formErr.hidden = true;
                setPending(true);
                try {
                    await save(data);
                    if (settled) return; // inzwischen mit der Seite oder der Sitzung geschlossen; hier kann schon ein anderes stehen
                    cleanup(); settle(data); dlg.close();
                } catch (err) {
                    // Mit der Seite geschlossen: Was nicht gespeichert ist, sagt ein Hinweis.
                    if (settled) { if (!err.said) toast(title + ': ' + failText(err, 'Speichern fehlgeschlagen'), 'error'); return; }
                    setPending(false);
                    // field: An diesem Feld geht es weiter. Dort steht dann auch, was nicht stimmt.
                    const node = err.field && $('#f_' + err.field, body);
                    if (node) {
                        const at = $('#err_' + err.field, body);
                        at.textContent = err.message; at.hidden = !err.message;
                        if (err.message) node.setAttribute('aria-invalid', 'true');
                        revealFormField(node); node.focus(); node.select?.();
                        return;
                    }
                    formErr.textContent = err.message || 'Speichern fehlgeschlagen';
                    formErr.hidden = false;
                    formErr.scrollIntoView({ block: 'nearest' }); // er steht oben, der Knopf unten
                }
            };
            form.addEventListener('submit', onSubmit);
            form.addEventListener('invalid', onInvalid, true);
            $('#modal-cancel').addEventListener('click', onCancel);
            $('#modal-close').addEventListener('click', onClose);
            if (typeof onRender === 'function') onRender(body);
            dlg.showModal();
            if (ofPage) openQuestions.add(leave);
            // Erst jetzt mithören: was onRender beim Aufbau vorbelegt, ist keine Eingabe.
            // Capture: manche Bedienelemente melden ihre Änderung, ohne dass sie aufsteigt.
            body.addEventListener('input', markDirty, true);
            body.addEventListener('change', markDirty, true);
            body.addEventListener('pointerdown', markDrawn);
            body.addEventListener('click', markPressed, true);
            for (const type of ['click', 'keydown']) dlg.addEventListener(type, onGesture, true);
            // Accessibility: move focus into the dialog's first field, or the one onRender marked with autofocus.
            const firstField = body.querySelector('[autofocus]') || Array.from(body.querySelectorAll('input, select, textarea, button'))
                .find((node) => !node.disabled && node.getClientRects().length && !node.closest('details:not([open])'));
            if (firstField) firstField.focus();
        });
    }

    // custom content modal (no form fields)
    // canClose: optional predicate; while it returns false the dialog cannot be
    // dismissed (cancel/close buttons, Escape, backdrop) — used to force an
    // acknowledgement before one-time content (e.g. backup codes) disappears.
    // onClose: läuft genau einmal, wenn dieser Dialog zu ist, auf welchem Weg auch immer.
    function contentModal(title, buildBody, { closeLabel = 'Schließen', canClose = null, hideCancel = false, onClose = null } = {}) {
        const dlg = $('#modal');
        if (!state.user) { if (onClose) onClose(); return dlg; } // siehe formModal
        dlg.classList.remove('modal-booking');
        dlg.classList.remove('modal-wide');
        $('#modal-title').textContent = title;
        $('#modal-submit').style.display = 'none';
        // Enter in einem Feld drückt den Absendeknopf, auch einen unsichtbaren, und der schlösse den Dialog samt canClose.
        $('#modal-submit').disabled = true;
        $('#modal-cancel').textContent = closeLabel;
        $('#modal-cancel').style.display = hideCancel ? 'none' : '';
        $('#modal-cancel').disabled = false; $('#modal-close').disabled = false; // ein gespeichertes Formular lässt sie gesperrt zurück
        const body = $('#modal-body');
        body.innerHTML = '';
        // Consulted by the shared backdrop-click handler. Own function per invocation, as in
        // formModal, so it also tells whose dialog is on the shared element right now.
        const mayClose = () => !canClose || canClose();
        dlg._canClose = mayClose;
        // Ist gerade DIESER Dialog zu sehen? Nach einem Warten kann er zu sein und schon ein anderer an
        // seiner Stelle stehen. Das close-Ereignis sagt es zu spät: Es kommt erst mit dem nächsten
        // gezeichneten Bild, in einem Tab im Hintergrund also gar nicht.
        const shown = () => dlg.open && dlg._canClose === mayClose;
        const close = () => { if (shown()) dlg.close(); }; // nie seinen Nachfolger
        function onDismiss() { if (mayClose()) close(); }
        function onClosed() {
            // The dialog's close event is async: it can be the one of an earlier dialog while this
            // one is open already (a form that closes and opens this one in the same turn). Then it
            // is none of this one's business. The other way round, with a newer one open already
            // (setup2FA closes, then synchronously opens showBackupCodes), this one detaches its own
            // listeners, or its buttons would go on working there, and leaves the newer one's gate.
            if (shown()) return;
            if (hold.broken() && dlg._canClose === mayClose && state.user && !mayClose()) { dlg.showModal(); return; }
            $('#modal-cancel').removeEventListener('click', onDismiss);
            $('#modal-close').removeEventListener('click', onDismiss);
            hold.release();
            dlg.removeEventListener('close', onClosed);
            if (onClose) onClose();
        }
        buildBody(body, close, shown);
        $('#modal-cancel').addEventListener('click', onDismiss);
        $('#modal-close').addEventListener('click', onDismiss);
        const hold = holdDialog(dlg, mayClose);
        dlg.addEventListener('close', onClosed);
        dlg.showModal();
        return dlg;
    }

    // Ein Dialog, der eine Auswahl abarbeitet. Das tut er EINMAL: Danach heißt sein Knopf „Fertig“ und
    // schließt nur noch. Auf welchem Weg er dann auch zugeht, die Seite lädt neu; sie zeigt sonst noch den
    // Stand davor und böte dieselbe Arbeit gleich wieder an. Solange er arbeitet, bleibt er offen wie ein
    // Formular beim Speichern. Geht er doch zu, etwa mit der Sitzung, läuft die Arbeit zu Ende, ein Hinweis
    // sagt, was sie ergab, und erst dann öffnet er sich wieder.
    // build füllt ihn und gibt die Arbeit zurück: work(say) sagt mit say, wie weit sie ist, und am Ende
    // { text, failed: [{ name, error }] }, oder null, wenn nichts getan ist.
    const jobsRunning = new Set(); // Titel
    function jobModal(title, label, build) {
        if (jobsRunning.has(title)) { toast('„' + title + '“ läuft noch, das Ergebnis kommt als Hinweis'); return; }
        const at = parseHash().name;
        let running = false, ran = false;
        const reload = () => { if (state.user && parseHash().name === at) render(); }; // nur die eigene Seite
        contentModal(title, (body, close, shown) => {
            const work = build(body, close);
            const out = el('div', { class: 'remind-out', role: 'status', 'aria-live': 'polite' });
            const show = (...what) => { out.replaceChildren(...what); out.scrollIntoView({ block: 'nearest' }); }; // am Telefon stünde es sonst unter dem Rand
            const go = el('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
                if (ran) { close(); return; }
                const busy = (on) => { running = on; if (shown()) [go, $('#modal-cancel'), $('#modal-close')].forEach((b) => { b.disabled = on; }); };
                let done = null;
                busy(true); jobsRunning.add(title);
                try { done = await work(show); }
                finally { jobsRunning.delete(title); busy(false); }
                if (!done) return;
                const { text, failed } = done;
                if (!shown()) {
                    const names = state.user ? failed.map((f) => f.name) : []; // über der Anmeldung steht nichts aus der beendeten Sitzung
                    toast(title + ': ' + text + (names.length ? ' Nicht: ' + names.slice(0, 3).join(', ') + (names.length > 3 ? ' und ' + (names.length - 3) + ' weitere' : '') : ''), failed.length ? 'warn' : 'success');
                    reload();
                    return;
                }
                ran = true; go.textContent = 'Fertig';
                show(el('p', {}, text), ...(failed.length ? [el('ul', { class: 'import-errors' }, ...failed.map((f) => el('li', {}, el('b', {}, f.name + ': '), f.error || 'fehlgeschlagen')))] : []));
            } }, label);
            body.append(el('div', { class: 'btn-row', style: 'margin-top:.8rem' }, go), out);
        }, { canClose: () => !running, onClose: () => { if (ran) reload(); } });
    }

    // ---------- charts (pure SVG, interactive) ----------
    const MONTHS = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
    const REDUCE_MOTION = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
    const lastPositive = (vals) => { for (let i = vals.length - 1; i >= 0; i--) if (vals[i] > 0.0001) return i; return -1; };
    const tipNames = (labels) => (labels && labels.length === 12 ? MONTH_NAMES : (labels || []));
    const gid = () => 'c' + Math.random().toString(36).slice(2, 7);

    // Tastatur + Screenreader für Charts (Hundert 62). Die Diagramme waren reine
    // Hover-Flächen: ohne Maus gab es weder die Werte noch eine Navigation, und der
    // Screenreader hörte nur "Verlauf". Drei Teile, für Linie und Balken gleich:
    //  - ein beschreibendes aria-label mit den Kernzahlen (statt eines Gattungsworts),
    //  - Pfeiltasten-Navigation über die Monate (tabindex=0, Home/Ende), die den
    //    vorhandenen Tooltip mitführt und den Wert über aria-live ansagt,
    //  - eine sr-only-Datentabelle als vollwertige Alternative zum Bild.
    function chartA11y(box, values, names, title, moveTo) {
        const hi = lastPositive(values);
        const sum = values.reduce((a, v) => a + v, 0);
        let peak = 0; for (let i = 1; i < values.length; i++) if (values[i] > values[peak]) peak = i;
        const svg = box.querySelector('svg');
        const label = title + ': '
            + (hi < 0 ? 'keine Werte.' : 'Summe ' + eur(sum) + ', höchster Wert ' + (names[peak] || '') + ' ' + eur(values[peak])
                + ', letzter Wert ' + (names[hi] || '') + ' ' + eur(values[hi]) + '.')
            + ' Mit den Pfeiltasten durch die Monate.';
        svg.setAttribute('aria-label', label);
        svg.setAttribute('role', 'img');
        box.tabIndex = 0;
        // Die Huelle ist eine GRUPPE, kein Bild. Mit role="img" auf dem Container waeren
        // alle Nachfahren aus dem Accessibility-Baum gefallen — der aria-live-Ansager und
        // die sr-only-Tabelle darunter kamen dann bei genau dem Publikum nicht an, fuer
        // das sie geschrieben wurden. Das Bild selbst traegt role="img" samt Beschriftung.
        box.setAttribute('role', 'group');
        box.setAttribute('aria-label', label);
        const live = el('span', { class: 'sr-only', 'aria-live': 'polite' });
        box.append(live);
        let idx = -1;
        box.addEventListener('keydown', (e) => {
            if (hi < 0) return;
            let next = idx;
            if (e.key === 'ArrowRight') next = Math.min(hi, idx < 0 ? 0 : idx + 1);
            else if (e.key === 'ArrowLeft') next = Math.max(0, idx < 0 ? hi : idx - 1);
            else if (e.key === 'Home') next = 0;
            else if (e.key === 'End') next = hi;
            else return;
            e.preventDefault();
            idx = next;
            moveTo(idx);
            live.textContent = (names[idx] || '') + ': ' + eur(values[idx]);
        });
        // sr-only-Tabelle: dieselben Zahlen als Text, für Screenreader-Tabellennavigation.
        const tbl = el('table', { class: 'sr-only' },
            el('caption', {}, title),
            el('tbody', {}, ...values.map((v, i) => el('tr', {}, el('th', { scope: 'row' }, names[i] || String(i + 1)), el('td', {}, eur(v))))));
        box.append(tbl);
    }

    // Shared hover tooltip positioned over the chart (viewBox coords -> pixels).
    function chartTip(box, svg) {
        // Rein visuell: derselbe Wert geht fuer Screenreader ueber den aria-live-Ansager
        // in chartA11y hinaus. Ohne aria-hidden wuerde er jetzt doppelt angesagt, seit
        // die Huelle eine Gruppe statt eines Bildes ist.
        const tip = el('div', { class: 'c-tip', 'aria-hidden': 'true' });
        box.append(tip);
        return {
            show: (vx, vy, html) => {
                const matrix = svg.getScreenCTM();
                if (!matrix) return;
                const point = new DOMPoint(vx, vy).matrixTransform(matrix);
                const r = box.getBoundingClientRect();
                tip.innerHTML = html;
                tip.style.left = (point.x - r.left) + 'px';
                tip.style.top = (point.y - r.top) + 'px';
                tip.style.opacity = 1;
            },
            hide: () => { tip.style.opacity = 0; },
        };
    }

    // Area/line chart with gradient fill, faint grid, hover crosshair + tooltip
    // and an emphasized latest point. Values are money; future (0) months aren't
    // drawn so the line stops at the latest activity.
    function chartLine(values, labels, title = 'Verlauf') {
        const W = 340, H = 160, pl = 8, pr = 8, pt = 16, pb = 22, n = values.length;
        const max = Math.max(1, ...values) * 1.12, iw = W - pl - pr, ih = H - pt - pb;
        const x = (i) => pl + (n <= 1 ? iw / 2 : i * iw / (n - 1));
        const y = (v) => pt + ih - (v / max) * ih;
        const hi = lastPositive(values), id = gid(), names = tipNames(labels);
        let line = '', area = '';
        if (hi >= 0) {
            const pts = [];
            for (let i = 0; i <= hi; i++) pts.push([x(i), y(values[i])]);
            line = pts.map((p, i) => (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1)).join(' ');
            area = `${line} L ${x(hi).toFixed(1)} ${H - pb} L ${x(0).toFixed(1)} ${H - pb} Z`;
        }
        let grid = '';
        for (let r = 0; r <= 3; r++) { const gy = pt + ih * r / 3; grid += `<line class="c-grid" x1="${pl}" y1="${gy.toFixed(1)}" x2="${W - pr}" y2="${gy.toFixed(1)}"/>`; }
        let lab = '';
        if (labels) values.forEach((v, i) => { lab += `<text class="lbl" x="${x(i).toFixed(1)}" y="${H - pb + 13}" text-anchor="middle">${labels[i]}</text>`; });
        let endMark = '';
        if (hi >= 0) { const ex = x(hi), ey = y(values[hi]); endMark = `<circle class="c-endring" cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="5.5"/><circle class="c-enddot" cx="${ex.toFixed(1)}" cy="${ey.toFixed(1)}" r="3.2"/>`; }
        const box = el('div', { class: 'chart' });
        box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Verlauf">
          <defs>
            <linearGradient id="af-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--chart-c1)" stop-opacity="0.32"/><stop offset="1" stop-color="var(--chart-c2)" stop-opacity="0"/></linearGradient>
            <linearGradient id="as-${id}" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="var(--chart-c1)"/><stop offset="1" stop-color="var(--chart-c2)"/></linearGradient>
          </defs>
          <g>${grid}</g>
          ${area ? `<path d="${area}" fill="url(#af-${id})"/>` : ''}
          ${line ? `<path class="c-line" d="${line}"/>` : ''}
          <g>${lab}</g>
          <line class="c-cross" y1="${pt}" y2="${H - pb}"/>
          <circle class="c-focus" r="4"/>
          ${endMark}
          <rect class="c-overlay" x="0" y="0" width="${W}" height="${H}" fill="transparent"/></svg>`;
        const svg = box.querySelector('svg'), cross = box.querySelector('.c-cross'), focus = box.querySelector('.c-focus');
        // Gradient stroke via the CSSOM: an inline stroke style attribute in the SVG
        // markup is blocked by the strict `style-src 'self'` CSP, but a per-
        // property write is not — and it still overrides the flat --primary from CSS.
        const cLine = box.querySelector('.c-line');
        if (cLine) cLine.style.stroke = `url(#as-${id})`;
        const tip = chartTip(box, svg);
        if (hi >= 0 && !REDUCE_MOTION()) {
            const el2 = box.querySelector('.c-line');
            const len = el2.getTotalLength();
            el2.style.strokeDasharray = len; el2.style.strokeDashoffset = len;
            el2.getBoundingClientRect(); el2.style.transition = 'stroke-dashoffset .9s ease'; el2.style.strokeDashoffset = 0;
        }
        const overlay = svg.querySelector('.c-overlay');
        const at = (ev) => {
            if (hi < 0) return;
            const matrix = svg.getScreenCTM();
            if (!matrix) return;
            // Height limits can letterbox the SVG; use its rendered coordinate system.
            const px = new DOMPoint(ev.clientX, ev.clientY).matrixTransform(matrix.inverse()).x;
            let i = Math.round((px - pl) / (iw / (n - 1 || 1))); i = Math.max(0, Math.min(hi, i));
            const cx = x(i), cy = y(values[i]);
            cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.style.opacity = 1;
            focus.setAttribute('cx', cx); focus.setAttribute('cy', cy); focus.style.opacity = 1;
            tip.show(cx, cy, `<span class="k">${names[i] || ''}</span><b>${eur(values[i])}</b>`);
        };
        const off = () => { cross.style.opacity = 0; focus.style.opacity = 0; tip.hide(); };
        overlay.addEventListener('pointermove', at);
        overlay.addEventListener('pointerdown', at);
        overlay.addEventListener('pointerleave', off);
        overlay.addEventListener('pointerup', off);
        chartA11y(box, values, names, title, (i) => {
            const cx = x(i), cy = y(values[i]);
            cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.style.opacity = 1;
            focus.setAttribute('cx', cx); focus.setAttribute('cy', cy); focus.style.opacity = 1;
            tip.show(cx, cy, `<span class="k">${names[i] || ''}</span><b>${eur(values[i])}</b>`);
        });
        box.addEventListener('blur', off);
        return box;
    }

    // Vertical bars with rounded ends, gradient fill, a highlighted latest bar and
    // per-bar hover tooltip.
    // highlightLast marks the latest non-zero bar as "the current one"; a closed
    // period (a past tax year) passes false so no month is singled out.
    function chartBars(values, labels, title = 'Balken', highlightLast = true) {
        const W = 340, H = 160, pl = 8, pr = 8, pt = 16, pb = 22, n = values.length;
        const max = Math.max(1, ...values) * 1.15, iw = W - pl - pr, ih = H - pt - pb;
        const gap = iw / n, bw = Math.min(24, gap * 0.62), hi = highlightLast ? lastPositive(values) : -1, id = gid(), names = tipNames(labels);
        let grid = '';
        for (let r = 0; r <= 3; r++) { const gy = pt + ih * r / 3; grid += `<line class="c-grid" x1="${pl}" y1="${gy.toFixed(1)}" x2="${W - pr}" y2="${gy.toFixed(1)}"/>`; }
        let bars = '', lab = '';
        for (let i = 0; i < n; i++) {
            const h = (values[i] / max) * ih, bx = pl + i * gap + (gap - bw) / 2, by = H - pb - h;
            const on = i === hi;
            bars += `<rect class="c-bar${on ? ' on' : ''}" data-i="${i}" x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0, h).toFixed(1)}" rx="4" fill="${on ? 'var(--accent)' : `url(#bf-${id})`}"/>`;
            if (labels) lab += `<text class="lbl" x="${(bx + bw / 2).toFixed(1)}" y="${H - pb + 13}" text-anchor="middle">${labels[i]}</text>`;
        }
        const box = el('div', { class: 'chart' });
        box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Balken">
          <defs><linearGradient id="bf-${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--chart-c2)"/><stop offset="1" stop-color="var(--chart-c1)"/></linearGradient></defs>
          <g>${grid}</g><g>${bars}</g><g>${lab}</g></svg>`;
        const svg = box.querySelector('svg');
        const tip = chartTip(box, svg);
        const marks = svg.querySelectorAll('.c-bar');
        marks.forEach((b) => {
            const focus = () => {
                const i = +b.dataset.i;
                marks.forEach((o) => o.classList.toggle('dim', o !== b));
                tip.show(+b.getAttribute('x') + +b.getAttribute('width') / 2, +b.getAttribute('y'),
                    `<span class="k">${names[i] || ''}</span><b>${eur(values[i])}</b>`);
            };
            b.addEventListener('pointerenter', focus);
            b.addEventListener('pointerdown', focus);
        });
        svg.addEventListener('pointerleave', () => { tip.hide(); marks.forEach((o) => o.classList.remove('dim')); });
        chartA11y(box, values, names, title, (i) => {
            const b = marks[i];
            if (!b) return;
            marks.forEach((o) => o.classList.toggle('dim', o !== b));
            tip.show(+b.getAttribute('x') + +b.getAttribute('width') / 2, +b.getAttribute('y'),
                `<span class="k">${names[i] || ''}</span><b>${eur(values[i])}</b>`);
        });
        box.addEventListener('blur', () => { tip.hide(); marks.forEach((o) => o.classList.remove('dim')); });
        return box;
    }
    // Legende zu chartBars: der kupferne Balken (lastPositive) brauchte eine Erklaerung.
    // "Laufender Monat" nur, wenn er es wirklich ist; sonst ist es der juengste Monat
    // mit Werten (ein vergangenes Jahr, oder der laufende Monat ist noch leer).
    function barLegend(values, year, seriesLabel) {
        const hi = lastPositive(values || []);
        const now = new Date();
        const running = year === now.getFullYear() && hi === now.getMonth();
        return el('div', { class: 'legend' },
            el('span', {}, el('span', { class: 'dotc', style: 'background:var(--primary)' }), seriesLabel),
            hi >= 0 ? el('span', {}, el('span', { class: 'dotc', style: 'background:var(--accent)' }),
                running ? 'laufender Monat · noch nicht abgeschlossen' : 'jüngster Monat mit Werten') : null);
    }

    // ---------- shared render helpers ----------
    // Empty-state illustration: a large muted stroke icon (by ICONS name) + text.
    const emptyState = (iconName, text) => el('div', { class: 'empty' }, el('span', { class: 'big' }, icon(iconName, 44)), text);
    // Einheitlicher Chevron fuer Karten, die als Ganzes oeffnen (.card-link).
    const cardChev = () => el('span', { class: 'card-chev', 'aria-hidden': 'true' }, icon('chevron', 18));
    // Aufklapp-Zeichen der eingeklappten Bloecke; dreht sich beim Oeffnen (wie .tf-chev).
    const foldChev = () => el('span', { class: 'fold-chev', 'aria-hidden': 'true' }, icon('chevron', 16));
    // Line icons for stat tiles (inline SVG; CSP blocks external assets).
    const STAT_ICONS = {
        users: '<path d="M16 19a4 4 0 0 0-8 0"/><circle cx="12" cy="8" r="3.2"/>',
        warehouse: '<path d="M3 9l9-5 9 5v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9z"/><path d="M9 20v-6h6v6"/>',
        car: '<rect x="3" y="10" width="18" height="6" rx="2"/><circle cx="7.5" cy="18" r="1.6"/><circle cx="16.5" cy="18" r="1.6"/><path d="M6 10l1.5-3h9L18 10"/>',
        tag: '<path d="M4 12V5h7l8 8-7 7-8-8z"/><circle cx="8.5" cy="8.5" r="1.2"/>',
        trend: '<path d="M4 15l5-5 3 3 6-7"/><path d="M16 6h3v3"/>',
        check: '<circle cx="12" cy="12" r="8.2"/><path d="M8.5 12.3l2.3 2.3 4.6-4.9"/>',
        clock: '<circle cx="12" cy="12" r="8.2"/><path d="M12 7.5V12l3 2"/>',
        receipt: '<path d="M6 3h12v18l-2.2-1.3-2 1.3-2-1.3-2 1.3-2-1.3L6 21V3Z"/><path d="M9.2 8.5h5.6M9.2 12h5.6"/>',
        // Backup-Kachel: Archiv statt Schild (das Schild war kein STAT_ICONS-Schluessel,
        // die Kachel stand ohne Symbol da).
        archive: '<rect x="3.5" y="5" width="17" height="4" rx="1"/><path d="M5 9v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9M10 13h4"/>',
    };
    function statIcon(key) {
        const p = STAT_ICONS[key];
        if (!p) return null;
        const span = el('span', { class: 'stat-ic' });
        span.innerHTML = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
        return span;
    }
    // A KPI tile: big tabular value + uppercase label, an optional muted icon, and
    // an optional tone (teal/green/amber) that tints the value + a left accent bar.
    const stat = (value, label, opts = {}) => {
        // Mit opts.onClick wird die Kachel ein echter <button>: anklickbar UND per Tab
        // erreichbar. Ein div mit onclick sähe gleich aus, wäre aber für Tastatur und
        // Screenreader unsichtbar.
        const cls = 'stat' + (opts.tone ? ' tone-' + opts.tone : '') + (opts.onClick ? ' stat-click' : '');
        const t = opts.onClick
            ? el('button', { class: cls, type: 'button', onclick: opts.onClick })
            : el('div', { class: cls });
        const ic = statIcon(opts.icon);
        if (ic) t.append(ic);
        t.append(el('div', { class: 'value' }, esc(value)), el('div', { class: 'label' }, label));
        return t;
    };
    // Backup-Health — Alter des jüngsten ERFOLGREICHEN Laufs, plus das serverseitige
    // Urteil "überfällig". Die Schwelle kommt aus dem Cron des jeweiligen Ziels und
    // wird bewusst NICHT hier gerechnet: ein wöchentlicher Plan darf nach zwei Tagen
    // nicht rot werden, ein stündlicher nach zwei Tagen nicht mehr grün sein.
    const backupAge = (sec) => {
        if (sec == null) return 'nie';
        const m = Math.floor(sec / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
        if (d >= 1) return d + (d === 1 ? ' Tag' : ' Tage');
        if (h >= 1) return h + (h === 1 ? ' Stunde' : ' Stunden');
        return Math.max(1, m) + ' Min.';
    };
    // Drei Stufen statt zwei, weil sie unterschiedliche Handlungen auslösen:
    //   failed  = rot   -> etwas ist KAPUTT, der Lauf hat es versucht und ist gescheitert
    //   never / stale / off = gelb -> Handlungsaufforderung (Zeitplan oder Einrichtung prüfen)
    //   ok      = grün
    // "Überfällig" wäre als Rot gleichbedeutend mit "fehlgeschlagen" — dann sagt die
    // Farbe nicht mehr, ob man etwas reparieren oder etwas einrichten muss.
    // off unter never: eine Einrichtungslücke ist weniger dringend als ein
    // eingerichtetes Ziel, das noch nie gelaufen ist.
    const BACKUP_RANK = { ok: 0, off: 1, stale: 2, never: 3, failed: 4 };
    // Reihenfolge wie serverseitig: never MUSS vor !last_ok geprüft werden. Die
    // Spalte last_*_ok hat den Default FALSE, ein noch nie gelaufenes Backup käme
    // sonst als "fehlgeschlagen" heraus — jede frische Installation zeigte Rot.
    const backupState = (th) => {
        if (!th || !th.configured) return 'off';
        if (th.never) return 'never';
        if (!th.last_ok) return 'failed';
        if (th.overdue) return 'stale';
        return 'ok';
    };
    const BACKUP_TONE = { ok: 'green', stale: 'amber', never: 'amber', off: 'amber', failed: 'red' };
    // "never" gilt seit der Korrektur in targetHealth auch für ein Ziel OHNE Zeitplan,
    // deshalb ohne "geplant": der Text muss für beide Fälle stimmen.
    const BACKUP_TEXT = { ok: 'Backup aktuell', stale: 'überfällig laut Zeitplan',
        never: 'noch nie gelaufen', off: 'kein Ziel aktiviert', failed: 'letzter Lauf fehlgeschlagen' };
    const backupWorst = (states) => states.reduce((a, b) => (BACKUP_RANK[b] > BACKUP_RANK[a] ? b : a), 'ok');
    const personName = (p) => (`${p.first_name || ''} ${p.last_name || ''}`).trim() || '(ohne Namen)';
    const vehicleTitle = (v) => v.label || v.license_plate || v.category_name;
    const catById = (id) => state.categories.find((c) => c.id === Number(id));
    const STATUS_LABEL = { reserved: 'reserviert', stored: 'eingelagert', collected: 'abgeholt', cancelled: 'storniert' };
    const STATUS_COLOR = { stored: 'var(--success)', reserved: 'var(--warning)', collected: 'var(--text-muted)', cancelled: 'var(--danger)' };
    const MONTH_NAMES = ['Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
    const ROLE_LABEL = { admin: 'Administrator', editor: 'Bearbeiter', reader: 'Nur-Lesen', buchhaltung: 'Buchhaltung', hallendienst: 'Hallendienst' };
    const statusBadge = (s) => el('span', { class: 'badge badge-' + s }, STATUS_LABEL[s] || s);

    async function refreshLookups() {
        const [persons, categories, services] = await Promise.all([
            api.get('/persons'), api.get('/categories'), api.get('/services'),
        ]);
        state.persons = persons; state.categories = categories; state.services = services;
    }

    // Per-list UI state (search text, sort, page), kept across render() rebuilds and
    // keyed by list, so a save no longer resets it (finding UX-54).
    const listState = new Map();
    // Eintraege pro Seite. In der Saison sind 200 Gefaehrte bei 10 pro Seite 20 Seiten;
    // Standard 25, gewaehlt wird je Liste und gemerkt (Geraetewunsch, kein Datensatz).
    const PAGE_SIZES = [10, 25, 50, 100];
    function readPageSize(key) {
        try { const n = Number(localStorage.getItem(key)); if (PAGE_SIZES.includes(n)) return n; } catch (e) { /* storage blocked */ }
        return 25;
    }
    // ---------- generic list with search / sort / pagination ----------
    function mountList(page, opts) {
        // Der Schluessel ist BEWUSST kein Anzeigetext mehr. Faellt er auf opts.title
        // zurueck, teilen sich zwei gleich betitelte Listen Suche, Sortierung, Seite
        // UND controlState — und der controlState ist der gefaehrliche Teil: liest der
        // extraFilter der einen Liste einen Schluessel, den die andere mit anderer
        // Bedeutung setzt, steht die Liste leer da unter einer Leiste, die "kein
        // Filter" behauptet. Suche, Sortierung und Seite erklaeren sich dagegen selbst.
        // Ein Titel ist Text fuer Menschen und darf sich jederzeit aendern; ein
        // Zustandsschluessel darf das nicht.
        const stateKey = opts.stateKey || 'list';
        const sizeKey = 'parkrr-pagesize-' + stateKey;
        let pageSize = opts.pageSize || readPageSize(sizeKey);
        const saved = listState.get(stateKey) || {};
        let qRaw = saved.qRaw || '', sortIdx = (saved.sortIdx != null ? saved.sortIdx : (opts.defaultSort || 0)), pageNum = saved.pageNum || 1;
        let q = norm(qRaw);

        page.innerHTML = '';
        const head = el('div', { class: 'page-head' }, el('h2', {}, opts.title));
        if (opts.onAdd && opts.canAdd !== false) {
            // Name statt "+ Neu": auf dem Telefon schwebt der Knopf ohne Seitenkopf (btn-add).
            head.append(el('button', { class: 'btn btn-primary btn-sm btn-add', 'aria-keyshortcuts': 'N', onclick: opts.onAdd }, opts.addLabel || '+ Neu'));
        }
        page.append(head);

        const search = el('input', { class: 'search', type: 'search', placeholder: 'Suche …', value: qRaw, 'aria-label': 'In ' + (opts.title || 'Liste') + ' suchen', 'aria-keyshortcuts': '/' });
        const sortSel = el('select', { 'aria-label': 'Sortierung' }, ...opts.sorts.map((s, i) => el('option', { value: i, selected: i === sortIdx }, s.label)));
        const toolbar = el('div', { class: 'toolbar' }, el('div', { class: 'toolbar-primary' }, search, sortSel));
        // Der Filterzustand der Werkzeugleiste gehoert zum Listenzustand wie Suche,
        // Sortierung und Seite. Ein frisches {} bei jedem Aufbau warf ihn weg — und
        // render() baut die Seite nach JEDER Massenaktion, nach "Abbrechen" und nach
        // jedem Speichern neu auf. Der Betreiber filterte auf drei Gefaehrte und stand
        // ohne Vorwarnung wieder vor der vollstaendigen Liste, oft kurz vor dem
        // naechsten Klick. controls() belegt deshalb nur noch vor, was leer ist.
        const controlState = saved.controlState || {};
        // `c == null` ueberspringen wie el() es tut: controls() liefert je nach Rolle
        // Loecher (die Mehrfachauswahl gibt es nur fuer Verwalter), und append(null)
        // schreibt nach WebIDL das WORT "null" als Textknoten in die Werkzeugleiste.
        if (opts.controls) {
            // keepPage: ein reiner Anzeige-Umschalter (Mehrfachauswahl) darf die Liste
            // nicht auf Seite 1 zurueckwerfen; ein Filterwechsel dagegen schon, sonst
            // zeigt eine hohe Seitenzahl in der geschrumpften Liste nichts mehr.
            for (const c of opts.controls((keepPage) => { if (!keepPage) pageNum = 1; refresh(); }, controlState)) {
                if (c == null || c === false) continue;
                toolbar.append(c);
            }
        }
        page.append(toolbar);

        const listEl = el('div', {});
        // Gespeicherte Ansichten und kompakte Darstellung (Ausbau 5 und 6): beides
        // Gerätewunsch, kein Datensatz; deshalb im Browser gemerkt.
        if (opts.views) toolbar.append(savedViewsSelect(stateKey, opts.views));
        if (opts.density) {
            const dk = 'parkrr-density-' + stateKey;
            let compact = false;
            try { compact = localStorage.getItem(dk) === 'compact'; } catch (e) { /* storage blocked */ }
            listEl.classList.toggle('list-compact', compact);
            const dBtn = el('button', { class: 'btn btn-sm ' + (compact ? 'btn-primary' : 'btn-ghost'), type: 'button',
                'aria-pressed': String(compact), title: 'Dichtere Zeilen für lange Listen' }, 'Kompakt');
            dBtn.addEventListener('click', () => {
                compact = !compact;
                listEl.classList.toggle('list-compact', compact);
                dBtn.classList.toggle('btn-primary', compact); dBtn.classList.toggle('btn-ghost', !compact);
                dBtn.setAttribute('aria-pressed', String(compact));
                try { localStorage.setItem(dk, compact ? 'compact' : 'cards'); } catch (e) { /* storage blocked */ }
            });
            toolbar.append(dBtn);
        }
        const pagerEl = el('div', {});
        const countEl = el('p', { class: 'list-summary', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
        // Warnt, wenn der Server MEHR Datensätze hat, als er geliefert hat. Ohne das
        // blättert man durch eine abgeschnittene Liste und hält sie für vollständig
        // (Hundert UX-53). opts.sourcePath ist der Listen-Endpunkt, aus dem
        // opts.items stammen; fehlt er, ist der Hinweis schlicht aus.
        const truncEl = el('div', { class: 'list-trunc', role: 'status', hidden: true });
        page.append(countEl, truncEl, listEl, pagerEl);

        // Entprellt, wie die Suche im Audit-Log. refresh() kopiert die Liste, filtert
        // und SORTIERT sie vollstaendig neu — das lief bisher bei JEDEM Tastendruck,
        // und die Sortierung ist der teure Teil. Der Rueckstellknopf weiter unten
        // ruft refresh() weiterhin direkt auf: dort soll nichts warten.
        let searchTimer = null;
        search.addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => {
                if (!search.isConnected) return; // die Liste ist schon neu aufgebaut oder verlassen
                qRaw = search.value; q = norm(qRaw); pageNum = 1; refresh();
            }, 200);
        });
        sortSel.addEventListener('change', () => { sortIdx = Number(sortSel.value); refresh(); });

        function refresh() {
            let items = opts.items.slice();
            if (opts.extraFilter) items = items.filter((it) => opts.extraFilter(it, controlState));
            // Wer eine Auswahl ÜBER die Liste hinweg hält (Mehrfachauswahl), muss
            // erfahren, was der aktuelle Filter überhaupt noch zeigt — sonst wirkt eine
            // Massenaktion auf Zeilen, die niemand mehr vor sich hat.
            //
            // VOR der Suche, und das ist der Punkt: der FILTER ist eine Entscheidung
            // ("nur diese Person"), die Suche ist fluechtig. Lief der Rueckruf danach,
            // loeschte schon der erste Tastendruck im Suchfeld — etwa um ein weiteres
            // Gefaehrt zu finden — die ganze bisherige Auswahl unwiderruflich; das
            // Leeren des Suchfelds holte sie nicht zurueck.
            if (opts.onFiltered) opts.onFiltered(items);
            if (q) items = items.filter((it) => opts.searchText(it).includes(q));
            // Einen gespeicherten Sortier-Index einfangen, der ins Leere zeigt: die
            // sorts-Liste einer Ansicht kann sich aendern, waehrend der Index die
            // Sitzung ueberlebt. Ohne die Klemme wurde GAR NICHT sortiert (das
            // `s && s.cmp` schluckt es), die Auswahl zeigte trotzdem den ersten
            // Eintrag, und der untaugliche Index wurde unten gleich wieder
            // weggeschrieben — die Liste blieb also dauerhaft unsortiert, ohne dass
            // etwas darauf hinwies.
            if (!(sortIdx >= 0 && sortIdx < opts.sorts.length)) sortIdx = opts.defaultSort || 0;
            const s = opts.sorts[sortIdx];
            if (s && s.cmp) items.sort(s.cmp);
            const total = items.length;
            const pages = Math.max(1, Math.ceil(total / pageSize));
            if (pageNum > pages) pageNum = pages;
            listState.set(stateKey, { qRaw, sortIdx, pageNum, controlState });
            const start = (pageNum - 1) * pageSize;
            const slice = items.slice(start, start + pageSize);
            listEl.innerHTML = '';
            // Trefferzahl fuer Screenreader ansagen (A11Y-77): die gefilterte Menge war
            // bisher nur visuell im Pager ablesbar.
            countEl.textContent = total
                ? `${start + 1}–${Math.min(start + pageSize, total)} von ${total}` + (q ? ' Treffern' : ' Einträgen')
                : (q ? 'Keine Treffer' : 'Keine Einträge');
            // Abgeschnitten? Dann sagen, WIE viele fehlen, statt so zu tun, als sei das
            // alles. Die Suche geht über die geladene Menge — deshalb der Hinweis, dass
            // sie hier nicht weiterhilft.
            const serverTotal = opts.sourcePath ? totalFor(opts.sourcePath) : undefined;
            const loaded = opts.items.length;
            if (serverTotal != null && serverTotal > loaded) {
                truncEl.textContent = `Es werden ${loaded} von ${serverTotal} Einträgen angezeigt. `
                    + 'Die restlichen sind nicht geladen — auch die Suche findet sie nicht.';
                truncEl.hidden = false;
            } else {
                truncEl.hidden = true;
            }
            // Gar keine Eintraege: EIN Leerzustand mit der einen Handlung — ohne Such- und
            // Filterleiste, die nichts zu durchsuchen hat, und ohne die zweite Meldung
            // "Keine Einträge" darueber.
            const none = !opts.items.length;
            toolbar.hidden = none; countEl.hidden = none;
            if (!slice.length) {
                const empty = emptyState(opts.emptyIcon || 'box', q ? 'Keine passenden Einträge.'
                    : opts.items.length ? 'Keine Einträge für die gewählten Filter.' : opts.firstText || opts.emptyText || 'Keine Einträge.');
                if (none && opts.onAdd && opts.canAdd !== false && opts.firstLabel) {
                    empty.append(el('div', {}, el('button', { class: 'btn btn-primary', type: 'button', style: 'margin-top:1rem', onclick: opts.onAdd }, opts.firstLabel)));
                }
                if (q) empty.append(el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => {
                    clearTimeout(searchTimer);
                    search.value = ''; qRaw = ''; q = ''; pageNum = 1; refresh(); search.focus();
                } }, 'Suche zurücksetzen'));
                listEl.append(empty);
            } else slice.forEach((it) => listEl.append(opts.render(it)));
            pagerEl.innerHTML = '';
            const pager = el('div', { class: 'pager' });
            if (total > pageSize) pager.append(
                el('button', { class: 'btn btn-ghost btn-sm', 'aria-label': 'Vorherige Seite', disabled: pageNum <= 1, onclick: () => changePage(-1) }, '‹'),
                el('span', { class: 'info' }, `${pageNum} / ${pages} · ${total}`),
                el('button', { class: 'btn btn-ghost btn-sm', 'aria-label': 'Nächste Seite', disabled: pageNum >= pages, onclick: () => changePage(1) }, '›'));
            // Auswahl erst, wenn es mehr Eintraege gibt als die kleinste Stufe.
            if (!opts.pageSize && total > PAGE_SIZES[0]) {
                const sizeSel = el('select', { class: 'pager-size', 'aria-label': 'Einträge pro Seite' },
                    ...PAGE_SIZES.map((n) => el('option', { value: n, selected: n === pageSize }, n + ' pro Seite')));
                sizeSel.addEventListener('change', () => {
                    pageSize = Number(sizeSel.value); pageNum = 1;
                    try { localStorage.setItem(sizeKey, String(pageSize)); } catch (e) { /* storage blocked */ }
                    refresh();
                    pagerEl.querySelector('.pager-size')?.focus();
                });
                pager.append(sizeSel);
            }
            if (pager.childElementCount) pagerEl.append(pager);
        }
        function changePage(delta) {
            pageNum += delta;
            refresh();
            countEl.tabIndex = -1;
            countEl.focus({ preventScroll: true });
            countEl.scrollIntoView({ block: 'start', behavior: 'instant' });
        }
        opts.refresh = refresh;
        refresh();
        return opts;
    }

    // Gespeicherte Filteransichten (Ausbau 5). Eine Ansicht ist der Suchteil der Route
    // (?status=…&person=…), den die Listen ohnehin schreiben; gespeichert wird er unter
    // einem Namen im Browser. Mitgelieferte Ansichten zeigen, wofür das gut ist.
    const VIEW_KEY = (listKey) => 'parkrr-views-' + listKey;
    function loadViews(listKey) {
        try {
            const v = JSON.parse(localStorage.getItem(VIEW_KEY(listKey)) || '[]');
            return Array.isArray(v) ? v.filter((x) => x && typeof x.name === 'string' && typeof x.q === 'string').slice(0, 30) : [];
        } catch (e) { return []; }
    }
    function storeViews(listKey, views) {
        try { localStorage.setItem(VIEW_KEY(listKey), JSON.stringify(views)); return true; } catch (e) { return false; }
    }
    const canonicalQuery = (params) => [...params.entries()].filter(([k, v]) => k && v !== '')
        .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
    function savedViewsSelect(listKey, { base, system = [] }) {
        const views = loadViews(listKey);
        const curQ = canonicalQuery(parseHash().query);
        const all = system.map((s) => ({ ...s, system: true })).concat(views);
        const match = all.find((v) => v.q === curQ && curQ);
        const sel = el('select', { class: 'views-select', 'aria-label': 'Gespeicherte Ansichten' },
            el('option', { value: '' }, match ? 'Ansicht: ' + match.name : 'Ansichten …'),
            ...all.map((v, i) => el('option', { value: 'v' + i, disabled: v === match || null }, (v.system ? '' : '★ ') + v.name)),
            curQ && !match ? el('option', { value: 'save' }, 'Aktuelle Filter speichern …') : null,
            match && !match.system ? el('option', { value: 'del' }, '„' + match.name + '“ entfernen …') : null,
            curQ ? el('option', { value: 'reset' }, 'Alle Filter aufheben') : null);
        sel.addEventListener('change', async () => {
            const v = sel.value; sel.value = '';
            if (v.startsWith('v')) { const view = all[Number(v.slice(1))]; if (view) navigate(base + (view.q ? '?' + view.q : '')); return; }
            if (v === 'reset') { navigate(base); return; }
            if (v === 'save') {
                await formModal({ title: 'Ansicht speichern', submitLabel: 'Speichern',
                    fields: [{ name: 'name', label: 'Name', required: true, help: 'Zum Beispiel „Halle B, endet bald“. Gespeichert in diesem Browser.' }],
                    save: async (data) => {
                        const name = String(data.name || '').trim().slice(0, 40);
                        if (!name) throw new Error('Bitte einen Namen angeben.');
                        const next = loadViews(listKey).filter((x) => x.name !== name).concat([{ name, q: curQ }]);
                        if (!storeViews(listKey, next)) throw new Error('Dieser Browser erlaubt das Speichern nicht.');
                        toast('Ansicht „' + name + '“ gespeichert', 'success'); render();
                    } });
                return;
            }
            if (v === 'del' && match) {
                if (!await confirmDialog('Ansicht entfernen?', '„' + match.name + '“ wird aus diesem Browser entfernt. Die Daten bleiben unverändert.', 'Entfernen', { anySession: true })) return;
                storeViews(listKey, loadViews(listKey).filter((x) => x.name !== match.name));
                toast('Ansicht entfernt', 'success'); render();
            }
        });
        return sel;
    }

    // collapsibleRows renders the first `limit` items and tucks the rest behind a
    // "N weitere anzeigen" toggle, so long Zahlungs-/Rechnungslisten don't flood the
    // page. All data is already loaded — this is pure client-side reveal, no paging.
    function collapsibleRows(items, renderFn, limit = 5) {
        // margin-bottom matches a .card so the list (and its toggle button, which is
        // inline-flex and wouldn't space the next section on its own) keeps the normal
        // 0.75rem gap to whatever follows. Verified: 12px in the rendered layout.
        const wrap = el('div', { style: 'margin-bottom:.75rem' });
        items.slice(0, limit).forEach((it) => wrap.append(renderFn(it)));
        const rest = items.slice(limit);
        if (!rest.length) return wrap;
        const overflow = el('div', { style: 'display:none' });
        rest.forEach((it) => overflow.append(renderFn(it)));
        let open = false;
        const btn = el('button', { class: 'btn btn-ghost btn-sm btn-block', type: 'button', 'aria-expanded': 'false', style: 'margin-top:.4rem' });
        const label = () => { btn.textContent = open ? 'Weniger anzeigen' : `${rest.length} weitere anzeigen`; };
        btn.addEventListener('click', () => { open = !open; overflow.style.display = open ? '' : 'none'; btn.setAttribute('aria-expanded', String(open)); label(); });
        label();
        wrap.append(overflow, btn);
        return wrap;
    }

    // ================= ROUTER =================
    const routes = {};
    async function loadRouteModule(loader) {
        try { return await loader(); }
        catch (cause) {
            // A failed module fetch may be remembered for the lifetime of this document.
            const error = new Error('Bestandteil der Ansicht konnte nicht geladen werden.', { cause });
            error.reloadRequired = true;
            throw error;
        }
    }
    // Set before navigate('hall/<id>') to focus a spot on arrival (the hash router
    // can't carry a ?query, so we pass it out-of-band). The hall planner reads + clears it.
    let pendingSpotFocus = null;
    // "Im Plan platzieren" (Gefaehrtkarte): dieses Gefaehrt steht im Planer bereit
    // (Tippen statt Ziehen). Wie pendingSpotFocus einmalig verbraucht.
    let pendingArmVehicle = null;
    function parseHash() {
        const raw = (location.hash || '#/dashboard').replace(/^#\/?/, '');
        const splitAt = raw.indexOf('?');
        const path = splitAt >= 0 ? raw.slice(0, splitAt) : raw;
        const search = splitAt >= 0 ? raw.slice(splitAt + 1) : '';
        const [name, id] = path.split('/');
        return { name: name || 'dashboard', id: id ? Number(id) : null, query: new URLSearchParams(search) };
    }
    // garage/hall sind Unteransichten des Planers und markieren denselben Reiter.
    // Kalender öffnet die Übersicht, Übergabevorlagen gehören zu den Gefährten.
    const TAB_FOR = { dashboard: 'dashboard', persons: 'persons', person: 'persons', vehicles: 'vehicles', vehicle: 'vehicles', tariffs: 'tariffs',
        garages: 'garages', garage: 'garages', hall: 'garages', calendar: 'dashboard', 'handover-templates': 'vehicles', waitlist: 'persons' };
    // Ziele, die nur im Menü (☰) stehen: dort markiert, und ☰ selbst zeigt an, dass
    // die aktuelle Seite darin liegt — bisher war auf diesen Seiten nichts markiert.
    const MENU_ROUTES = new Set(['invoices', 'billing', 'finance', 'taxyear', 'settings', 'users', 'audit', 'backup', 'help', 'service', 'keys', 'bank']);
    function navigate(path) {
        if (('#/' + path) === location.hash) renderRoute();
        else location.hash = '#/' + path;
    }
    function updateRouteQuery(changes) {
        const parsed = parseHash();
        for (const [key, value] of Object.entries(changes)) {
            if (value == null || value === '' || value === false) parsed.query.delete(key);
            else parsed.query.set(key, String(value));
        }
        const base = [parsed.name, parsed.id].filter((value) => value != null).join('/');
        const search = parsed.query.toString();
        navigate(base + (search ? '?' + search : ''));
    }
    // Loading placeholder: a few shimmering rows instead of a bare "Lädt…".
    function skeleton(rows = 4) {
        const wrap = el('div', { class: 'skeleton-wrap', 'aria-hidden': 'true' });
        wrap.append(el('div', { class: 'sk sk-head' }));
        for (let i = 0; i < rows; i++) wrap.append(el('div', { class: 'sk sk-card' }));
        return wrap;
    }
    // Persistent <details>: remembers open/closed across re-renders (render()
    // rebuilds the DOM), so toggling something that triggers a refresh no longer
    // collapses an expanded dropdown. `key` must be stable for the same section.
    const detailsState = new Map();
    // remember: der Zustand ueberlebt auch den Neustart (Geraetewunsch, kein Datensatz).
    function persistDetails(key, cls, summaryText, defaultOpen, { remember = false } = {}) {
        let open = detailsState.has(key) ? detailsState.get(key) : !!defaultOpen;
        if (remember && !detailsState.has(key)) {
            try { const v = localStorage.getItem('parkrr-open-' + key); if (v != null) open = v === '1'; } catch (e) { /* storage blocked */ }
        }
        const det = el('details', { class: cls });
        if (open) det.open = true;
        det.append(el('summary', {}, summaryText));
        det.addEventListener('toggle', () => {
            detailsState.set(key, det.open);
            if (remember) { try { localStorage.setItem('parkrr-open-' + key, det.open ? '1' : '0'); } catch (e) { /* storage blocked */ } }
            // Sliders mounted while the section was closed had zero width and
            // hid their thumb — measure them once the content is visible.
            if (det.open) $$('.seg-mini', det).forEach(placeThumb);
        });
        return det;
    }
    // Laufende Nummer je Seitenaufbau. Ohne sie kann ein Routenwechsel WÄHREND eines
    // laufenden Aufbaus die neue Seite wieder zerstören: die alte Route wacht später
    // aus ihrem await auf und schreibt in dasselbe #page — oder, häufiger, ihr
    // abgebrochener fetch landet im catch und ersetzt die inzwischen fertige Seite
    // durch "Fehler: …". Genau das passierte beim schnellen Wechsel zwischen zwei
    // Reitern, und es war die Ursache der wechselnd fehlschlagenden Oberflächentests.
    // Die Befehlspalette löst dasselbe Problem seit jeher mit einer Sequenznummer.
    let renderSeq = 0;
    let routeLayoutCleanup = null;
    function clearRouteLayout() {
        if (routeLayoutCleanup) routeLayoutCleanup();
        routeLayoutCleanup = null; routeReload = null;
    }
    // Den Stand der offenen Seite neu zeigen, meist nach dem Speichern. Die Antwort kann von
    // einer Seite kommen, die längst verlassen ist. Hallenansicht und Grundriss-Editor übernehmen
    // das an Ort und Stelle (onReload): neu aufgebaut verlören sie eine offene Rückfrage, ein
    // begonnenes Platzieren und die Schritte zum Rückgängigmachen. Ein Seitenwechsel, navigate()
    // auf dieselbe Seite und die Anmeldung bauen immer neu auf (renderRoute).
    let routeReload = null;
    const reloadsInPlace = () => !!routeReload && routeReload.at === location.hash;
    function render() { return reloadsInPlace() ? routeReload.fn() : renderRoute(); }
    async function renderRoute() {
        const mySeq = ++renderSeq;
        clearRouteLayout();
        const portalToken = consumePortalToken();
        if (portalToken) { await renderPortal(portalToken); return; }
        if (state.user && !$('#portal-view').hidden) {
            ++portalRenderSeq; $('#portal-view').hidden = true; $('#app-view').hidden = false;
        }
        const { name, id, query } = parseHash();
        const routeName = id != null && (name === 'persons' || name === 'vehicles') ? name.slice(0, -1) : name;
        $$('.tab').forEach((t) => {
            t.hidden = t.dataset.route === 'tariffs' && isHall();
            const on = t.dataset.route === (TAB_FOR[routeName] || TAB_FOR[name]);
            t.classList.toggle('active', on);
            if (on) t.setAttribute('aria-current', 'page');
            else t.removeAttribute('aria-current');
        });
        // Nur sichtbar markiert; der Name "Menü" bleibt stabil (Sprachsteuerung).
        // Im geöffneten Menü trägt der Eintrag der Seite aria-current="page".
        const menuBtn = $('#menu-btn');
        if (menuBtn) menuBtn.classList.toggle('is-current', MENU_ROUTES.has(routeName));
        const host = $('#page');
        occupancyRead = null;
        // Der Planer bekommt ab 1200 px die breite Fläche, bevor er sich aufbaut — würde
        // die Breite erst danach wachsen, baute er Liste und Plan ein zweites Mal auf.
        // Der Kalender nutzt sie für größere Tageszellen.
        host.classList.toggle('page-wide', routeName === 'hall' || routeName === 'calendar');
        host.setAttribute('aria-busy', 'true');
        const status = $('#route-status');
        if (status) status.textContent = 'Ansicht wird geladen …';
        // EIGENER Container je Aufbau, und die Route bekommt IHN statt #page. Der
        // Sequenzvergleich unten allein genügt nicht: die Routen schreiben INNERHALB
        // ihrer async-Funktion, also lange bevor sie zurückkehrt. Räumt ein neuerer
        // Aufbau #page leer, ist der Container des älteren damit aus dem Dokument
        // gelöst — seine späten Schreibzugriffe landen im Nichts statt auf der Seite,
        // die der Benutzer inzwischen sieht.
        host.innerHTML = '';
        const page = el('div', { class: 'route-view' });
        host.append(page);
        page.append(skeleton());
        const fn = routes[routeName] || routes.dashboard;
        try {
            await fn(page, id, query);
            if (mySeq !== renderSeq) return; // überholt: eine neuere Route hat die Seite schon
            finishRouteLayout(page, routeName);
            mountRegister(page, routeName, id);
            window.scrollTo(0, 0);
            syncPageTitle(host);
        } catch (err) {
            // 401: handle() entscheidet über das Abmelden (inkl. Schutz vor veralteten
            // Antworten und authFloor) — hier nur nichts anzeigen.
            if (err.status === 401) return;
            if (mySeq !== renderSeq) return; // der Abbruch gehört zur alten Route — nicht anzeigen
            routeReload = null; // hier steht keine Ansicht: „Erneut versuchen“ baut neu auf
            page.innerHTML = '';
            const { text, tech } = routeErrorText(err);
            page.append(el('div', { class: 'empty route-error', role: 'alert' },
                el('div', { class: 'page-head' }, el('h2', {}, 'Ansicht nicht geladen')),
                el('p', {}, text),
                tech ? el('details', { class: 'route-error-tech' }, el('summary', {}, 'Technische Details'), el('code', {}, tech)) : null,
                el('button', { class: 'btn btn-primary', type: 'button', onclick: () => {
                    if (err.reloadRequired) reloadPage(); else render();
                } }, 'Erneut versuchen')));
            syncPageTitle(host);
        } finally {
            if (mySeq === renderSeq) host.setAttribute('aria-busy', 'false');
        }
    }
    // Seitenfehler in Alltagssprache: der Status sagt, was jetzt zu tun ist. Der rohe
    // Servertext ("query failed", "HTTP 503") hilft nur beim Nachforschen und steht
    // deshalb eingeklappt darunter. Unbekannte 4xx-Texte kommen vom Server bereits
    // als Satz für Menschen (Validierung) und bleiben stehen.
    function routeErrorText(err) {
        const status = err && err.status;
        const raw = String((err && err.message) || '').trim();
        const tech = raw ? (status ? 'HTTP ' + status + ' · ' : '') + raw : '';
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        let text;
        if (!status && (offline || (err && err.network) || err instanceof TypeError || /failed to fetch|networkerror|load failed/i.test(raw))) {
            text = 'Keine Verbindung zum Server. Prüfe das Netz und versuche es erneut.';
        } else if (status === 403) {
            text = 'Für diese Ansicht fehlen dir die Rechte. Ein Admin kann sie freischalten.';
        } else if (status === 404) {
            text = 'Diesen Eintrag gibt es nicht mehr – vielleicht wurde er gelöscht.';
        } else if (status === 429) {
            text = 'Zu viele Anfragen in kurzer Zeit. Warte einen Moment und versuche es dann erneut.';
        } else if (status === 503 || /database|datenbank|connection refused/i.test(raw)) {
            text = 'Die Datenbank antwortet gerade nicht. Deine Daten sind sicher – versuche es in einer Minute erneut. Bleibt es dabei, prüfe den Datenbank-Container.';
        } else if (status >= 500) {
            text = 'Der Server konnte die Ansicht nicht laden. Versuche es erneut; bleibt der Fehler, steht der Grund im Server-Protokoll.';
        } else {
            return { text: raw || 'Die Verbindung ist unterbrochen. Bitte erneut versuchen.', tech: '' };
        }
        return { text, tech };
    }
    const PAGE_CONTEXT = {
        persons: 'Kontakte finden, offene Salden prüfen und die nächste Saison vorbereiten.',
        person: 'Gefährte, Vereinbarungen und Abrechnung dieser Person an einem Ort.',
        vehicles: 'Status und Zahlung direkt ändern. Für Fotos, Standort und Verlauf das Gefährt öffnen.',
        vehicle: 'Status ändern, Standort prüfen und Fotos oder Übergabeprotokolle ergänzen.',
        finance: 'Einmalige und wiederkehrende Zusatzkosten prüfen und begleichen.',
        tariffs: 'Standardpreise pflegen und Leistungen für die schnelle Erfassung vorbereiten.',
        users: 'Zugänge und Berechtigungen für dein Team verwalten.',
        billing: 'Aussteller, Steuer und Zahlungsdaten für neue Rechnungen festlegen.',
        taxyear: 'Einnahmen, Werbungskosten, Abschreibungen und E1b-Werte eines Steuerjahres nach dem Zufluss-Abfluss-Prinzip.',
        backup: 'Sicherungen herunterladen, automatische Abläufe prüfen und Daten wiederherstellen.',
        audit: 'Änderungen nach Zeitpunkt, Aktion und Objekt nachvollziehen.',
        settings: 'Dein Konto schützen und angemeldete Geräte verwalten.',
        calendar: 'Abholungen, Reservierungen und fällige Rechnungen im gewählten Monat.',
        garages: 'Garage wählen, Halle öffnen und Gefährte im Plan zuordnen.',
        garage: 'Halle auswählen, um Belegung und Grundriss zu bearbeiten.',
        help: 'Installieren, sichern, aktualisieren und im Ernstfall wiederherstellen – das Betreiber-Handbuch.',
    };
    function sectionIndex(page, headings) {
        if (headings.length < 2) return;
        const nav = el('nav', { class: 'section-index no-print', 'aria-label': 'Abschnitte dieser Seite' });
        headings.forEach((heading, i) => {
            if (!heading.id) heading.id = 'section-' + i;
            nav.append(el('a', { href: '#' + heading.id, onclick: (e) => {
                e.preventDefault();
                const details = heading.closest('details'); if (details) details.open = true;
                heading.tabIndex = -1;
                heading.focus({ preventScroll: true });
                heading.scrollIntoView({ block: 'start', behavior: 'instant' });
            } }, heading.textContent.trim()));
        });
        const intro = page.querySelector('.page-context') || page.firstElementChild;
        intro.after(nav);
    }
    // Nur-Lesen-Konten sehen weder Schieber noch Bearbeiten-Knöpfe – der Seitenhinweis
    // versprach ihnen trotzdem "direkt ändern". Wo der Text eine Änderung verspricht,
    // gibt es hier die ehrliche Fassung.
    const PAGE_CONTEXT_READ = {
        persons: 'Kontakte finden und offene Salden prüfen.',
        vehicles: 'Status und Zahlung ansehen. Ändern können Bearbeiter und Admins.',
        vehicle: 'Status, Standort, Fotos und Übergabeprotokolle ansehen.',
        finance: 'Zusatzkosten und ihren Zahlstatus ansehen.',
        tariffs: 'Standardpreise und Leistungen ansehen.',
        garages: 'Garage wählen, Halle öffnen und die Belegung ansehen.',
        garage: 'Halle auswählen, um Belegung und Grundriss anzusehen.',
    };
    // Hallenblick: Register neben dem Dossier. Ab 1200 px bleibt beim Öffnen einer Person,
    // eines Gefährts oder einer Rechnung die Liste ihrer Art links im Blick — kompakt, mit
    // Filterfeld, der geöffnete Datensatz markiert —, rechts unverändert die Einzelansicht.
    // Die volle Liste mit allen Filtern bleibt unter „Alle …“. Die Zeilen werden nach dem
    // Aufbau nachgeladen und nur auf breiten Bildschirmen (am Telefon kein Zusatzabruf).
    const REGISTER_WIDE = typeof matchMedia === 'function' ? matchMedia('(min-width: 1200px)') : null;
    const registerQuery = {};
    const REGISTER = {
        person: { title: 'Personen', all: 'persons', allLabel: 'Alle Personen',
            async rows() {
                // Wie in der Personenliste: ohne geladene Salden (Fehler) und für Personen
                // ohne Abrechenbares kein „ausgeglichen“ — das wäre eine erfundene Aussage.
                const owed = seesMoney() ? await api.get('/persons/outstanding').catch(() => null) : null;
                return state.persons.slice()
                    .sort((a, b) => personName(a).localeCompare(personName(b), 'de', { numeric: true }))
                    .map((p) => {
                        const known = !!owed && owed[p.id] !== undefined;
                        const due = known ? Number(owed[p.id]) || 0 : 0;
                        return { id: p.id, href: '#/persons/' + p.id, title: personName(p), sub: p.city || p.email || '',
                            right: known ? (due > 0.005 ? eur(due) : 'ausgeglichen') : '', tone: due > 0.005 ? 'money' : 'muted' };
                    });
            } },
        vehicle: { title: 'Gefährte', all: 'vehicles', allLabel: 'Alle Gefährte',
            async rows(id) {
                const [list, occ] = await Promise.all([api.get('/vehicles').then((x) => x || []), occupancyData()]);
                const active = (v) => v.status === 'stored' || v.status === 'reserved';
                return list.filter((v) => !v.archived || v.id === id)
                    .sort((a, b) => (active(b) - active(a)) || vehicleTitle(a).localeCompare(vehicleTitle(b), 'de', { numeric: true }))
                    .map((v) => {
                        const hall = v.spot_id && v.hall_id ? occupancyHall(occ, v.hall_id) : null;
                        return { id: v.id, href: '#/vehicles/' + v.id, title: vehicleTitle(v),
                            sub: [v.license_plate, v.person_name].filter(Boolean).join(' · '),
                            right: STATUS_LABEL[v.status] || '', tone: 'status-' + v.status,
                            mini: hall ? () => planMini(hall.geometry, hall.spots, { width: 48, height: 30, pad: 2, own: v.id, cls: 'reg-mini' }) : null };
                    });
            } },
        invoice: { title: 'Rechnungen', all: 'invoices', allLabel: 'Alle Rechnungen',
            async rows() {
                const list = (await api.get('/invoices')) || [];
                return list.slice().sort((a, b) => String(b.number).localeCompare(String(a.number), 'de', { numeric: true }))
                    .map((iv) => ({ id: iv.id, href: '#/invoices/' + iv.id, title: 'Rechnung ' + iv.number, sub: iv.person_name || '',
                        right: invOpen(iv) ? eur(iv.open_amount) + ' offen' : (INV_STATUS[iv.status] || [iv.status])[0], tone: invOverdue(iv) ? 'late' : invOpen(iv) ? 'money' : 'muted' }));
            } },
    };
    function mountRegister(page, route, id) {
        const kind = route === 'person' ? 'person' : route === 'vehicle' ? 'vehicle' : route === 'invoices' && id != null ? 'invoice' : null;
        if (!kind || !REGISTER_WIDE || !REGISTER_WIDE.matches || !page.querySelector(':scope > .detail-head')) return;
        const cfg = REGISTER[kind];
        const list = el('ul', { class: 'reg-list' });
        const count = el('span', { class: 'reg-count' });
        const filter = el('input', { type: 'search', class: 'reg-filter', placeholder: 'Filtern …', 'aria-label': cfg.title + ' filtern', autocomplete: 'off', value: registerQuery[kind] || '' });
        const nav = el('nav', { class: 'register', 'aria-label': cfg.title + ' · Register' },
            el('div', { class: 'reg-panel' },
                el('div', { class: 'reg-head' }, el('a', { class: 'reg-title', href: '#/' + cfg.all }, cfg.allLabel), count),
                filter, list));
        page.classList.add('has-register');
        page.append(nav);
        let rows = [];
        const draw = () => {
            const q = norm(filter.value.trim());
            const shown = q ? rows.filter((r) => norm(r.title + ' ' + r.sub).includes(q)) : rows;
            count.textContent = shown.length === rows.length ? String(rows.length) : shown.length + ' von ' + rows.length;
            list.replaceChildren(...shown.map((r) => el('li', {}, el('a', { class: 'reg-row' + (r.id === id ? ' is-current' : '') + (r.mini ? ' has-mini' : ''), href: r.href,
                'aria-current': r.id === id ? 'page' : null },
                r.mini ? r.mini() : null,
                el('span', { class: 'reg-t' }, r.title, r.sub ? el('small', {}, r.sub) : null),
                r.right ? el('span', { class: 'reg-r reg-' + r.tone }, r.right) : null))));
            if (!shown.length) list.append(el('li', { class: 'reg-empty' }, q ? 'Kein Treffer für „' + filter.value.trim() + '“.' : 'Keine Einträge.'));
        };
        filter.addEventListener('input', () => { registerQuery[kind] = filter.value; draw(); });
        cfg.rows(id).then((loaded) => {
            if (!nav.isConnected) return;
            rows = loaded;
            draw();
            const current = list.querySelector('.is-current');
            if (current) current.scrollIntoView({ block: 'nearest' });
        }).catch((err) => {
            if (!nav.isConnected || (err && err.status === 401)) return;
            list.replaceChildren(el('li', { class: 'reg-empty' }, 'Die Liste konnte nicht geladen werden.'));
        });
    }
    function finishRouteLayout(page, route) {
        page.classList.add('screen-' + route);
        const head = page.querySelector(':scope > .page-head, :scope > .detail-head');
        if (!head) return; // Access-denied, missing records, and the planner own their layout.
        const context = (!canManage() && PAGE_CONTEXT_READ[route]) || PAGE_CONTEXT[route];
        if (context) head.after(el('p', { class: 'page-context' }, context));
        const back = head.querySelector('.back-btn');
        if (back && !back.hasAttribute('aria-label')) back.setAttribute('aria-label', 'Zurück');
        if (route === 'person') {
            // Hallenblick: die Gleichung steht IN der Saldokarte; nur getrennte Karten
            // werden noch nebeneinander gruppiert.
            const hero = page.querySelector('.bal-hero-num')?.closest('.card');
            const figures = page.querySelector('.bal-figs');
            if (hero && figures && !hero.contains(figures)) { const overview = el('div', { class: 'person-overview' }); hero.before(overview); overview.append(hero, figures); }
            sectionIndex(page, [...page.querySelectorAll(':scope > .section-head h3, :scope > .person-fold > summary h3')]);
        } else if (route === 'help') {
            sectionIndex(page, [...page.querySelectorAll('.md h3')]);
        } else if (route === 'vehicle') {
            const cards = [...page.children].filter(n => n.classList.contains('card'));
            const controls = cards.find(n => ['Status & Zahlung', 'Archiviert'].includes(n.querySelector('h3')?.textContent));
            if (cards[0] && controls && cards[0] !== controls) {
                const overview = el('div', { class: 'vehicle-overview' });
                cards[0].classList.add('record-main');
                controls.classList.add('record-side');
                cards[0].before(overview);
                overview.append(controls, cards[0]);
            }
            sectionIndex(page, [...page.querySelectorAll(':scope > .card h3')].filter(n => n.closest('.card')?.parentElement === page));
        } else if (route === 'invoices') {
            routeLayoutCleanup = watchInvoiceOverflow(page);
        } else if (route === 'backup') {
            const cards = [...page.children].filter(n => n.classList.contains('card'));
            const restore = cards.find(n => n.querySelector('h3')?.textContent === 'Wiederherstellen');
            if (restore) restore.classList.add('restore-section');
            sectionIndex(page, cards.map(n => n.querySelector('h3')).filter(Boolean));
        } else if (route === 'settings') {
            sectionIndex(page, [...page.querySelectorAll('.set-col > .card h3')]);
        }
    }

    function watchInvoiceOverflow(page) {
        const region = page.querySelector('.invoice-table-scroll');
        const table = region?.querySelector('table');
        const hint = page.querySelector('.invoice-scroll-hint');
        if (!region || !table || !hint) return null;
        let active = true;
        const update = () => {
            if (!active || !region.isConnected) return;
            const overflowing = region.scrollWidth > region.clientWidth + 1;
            hint.hidden = !overflowing;
            if (overflowing) region.setAttribute('aria-describedby', hint.id);
            else region.removeAttribute('aria-describedby');
        };
        const observer = new ResizeObserver(update);
        observer.observe(region);
        observer.observe(table);
        const frame = requestAnimationFrame(update);
        document.fonts.ready.then(update);
        return () => {
            active = false;
            observer.disconnect();
            cancelAnimationFrame(frame);
        };
    }

    // Mirror each route's leading heading into the visually-hidden page-level h1
    // so screen-reader heading navigation has a root. Layout is untouched.
    function syncPageTitle(page) {
        const h1 = $('#page-title');
        if (!h1) return;
        // Hallenansicht und Grundriss-Editor haben keinen page-head, ihr Titel ist .hv-name.
        // Ohne den Zusatz bliebe der Routenwechsel dort unangesagt.
        const lead = page.querySelector('.page-head h2, .page-head h3, .detail-head h2, .hv-name');
        const name = lead ? lead.textContent.trim() : '';
        h1.textContent = name || 'Parkrr';
        // Tab, History-Eintrag und Task-Switcher der installierten App hiessen bisher
        // immer nur "Parkrr" (Hundert A11Y-73).
        document.title = name ? name + ' · Parkrr' : 'Parkrr';
        // Routenwechsel gezielt ansagen. Vorher war das ganze <main> aria-live, was
        // bei jedem render() die KOMPLETTE Seite vorlesen liess (A11Y-72).
        const st = $('#route-status');
        // Fallback: auch ohne gefundene Überschrift ansagen, damit KEINE Route stumm bleibt.
        if (st) st.textContent = name || 'Parkrr';
    }

    // ================= DASHBOARD =================
    // Selected dashboard year; null = current year (server default). Kept across
    // re-renders so slider toggles etc. don't reset the view.
    // Kept once across a reload of the page too (reloadPage).
    const dashYearKey = 'parkrr.dashYear';
    let dashYear = (() => {
        try {
            const year = Number(sessionStorage.getItem(dashYearKey));
            sessionStorage.removeItem(dashYearKey);
            return Number.isInteger(year) && year > 0 ? year : null;
        } catch { return null; }
    })();
    // Ein Baustein, der nicht geladen wurde, kommt erst mit der Seite wieder (loadRouteModule).
    function reloadPage() {
        try { if (dashYear) sessionStorage.setItem(dashYearKey, String(dashYear)); } catch { /* storage may be unavailable */ }
        location.reload();
    }
    // Umsatz year-over-year compare mode, persisted: A = growth vs same window last
    // year, B = share of the full previous year, C = projected full-year vs last year.
    let yoyMode = (() => { try { return localStorage.getItem('parkrr-yoy') || 'A'; } catch (e) { return 'A'; } })();
    const YOY_MODE_TITLE = {
        A: 'Wachstum ggü. dem gleichen Zeitraum im Vorjahr',
        B: 'Anteil am kompletten Vorjahresumsatz (keine Wachstumsrate)',
        C: 'Hochrechnung aufs Gesamtjahr, verglichen mit dem Vorjahr gesamt',
    };
    // Fraction of the given year elapsed, aligned with the API's revenue numerator:
    // Overview accrues through until := now.AddDate(0,0,1) (now + 1 day, continuous),
    // so the projection denominator must use the same +1-day cutoff — otherwise the
    // year looks less elapsed than the numerator implies and the projection runs high.
    // 1 for a past year, ~0 for a future one.
    function yearElapsedFraction(year) {
        const now = new Date();
        const curYear = now.getUTCFullYear();
        if (year < curYear) return 1;
        if (year > curYear) return 0.01;
        const start = Date.UTC(year, 0, 1);
        const cutoff = now.getTime() + 86400000; // now + 1 day, matching the API cutoff
        const total = ((year % 4 === 0 && year % 100 !== 0) || year % 400 === 0) ? 366 : 365;
        return Math.min(Math.max((cutoff - start) / 86400000, 1) / total, 1);
    }
    // The Umsatz delta for the chosen compare mode. Returns {txt,cls,title,label}
    // or null when there's nothing sensible to compare.
    function yoyDelta(ov, mode) {
        const thisY = Number(ov.accrued_this_year) || 0;
        const prevW = Number(ov.accrued_prev_year) || 0; // same window last year
        const prevF = Number(ov.accrued_prev_full) || 0; // full previous calendar year
        const lbl = (suffix) => 'Umsatz ' + ov.year + ' · ' + suffix;
        if (mode === 'B') {
            if (prevF <= 0) return null;
            const share = Math.round((thisY / prevF) * 100);
            return { txt: share + ' %', cls: share >= 100 ? 'up' : 'flat',
                title: 'Anteil am kompletten Vorjahr (' + eur(prevF) + ') — keine Wachstumsrate', label: lbl('% vom Vorjahr') };
        }
        if (mode === 'C') {
            if (prevF <= 0) return null;
            const proj = thisY / yearElapsedFraction(ov.year);
            const pct = Math.round(((proj - prevF) / prevF) * 100);
            const txt = (pct > 999 ? '▲ >+999' : pct >= 0 ? '▲ +' + pct : '▼ ' + Math.abs(pct)) + ' %';
            return { txt, cls: pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat',
                title: 'Lineare Hochrechnung ≈ ' + eur(proj) + ' ggü. Vorjahr gesamt (' + eur(prevF) + ')', label: lbl('Lineare Hochrechnung ggü. ' + (ov.year - 1)) };
        }
        // Mode A (default): growth vs the same window last year. A tiny prior-year
        // base makes the ratio explode, so fall back to the absolute € gain (or
        // "neu" when there was no prior-year window at all).
        if (prevW <= 0) {
            return thisY > 0 ? { txt: '▲ neu', cls: 'up', title: 'kein Vorjahres-Zeitraum zum Vergleich', label: lbl('ggü. ' + (ov.year - 1)) } : null;
        }
        const pct = Math.round(((thisY - prevW) / prevW) * 100);
        const cls = pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat';
        const txt = (pct > 999 || prevW < 0.10 * thisY)
            ? '▲ +' + eur(thisY - prevW)
            : pct >= 0 ? '▲ +' + pct + ' %' : '▼ ' + Math.abs(pct) + ' %';
        return { txt, cls, title: 'ggü. gleichem Zeitraum ' + (ov.year - 1), label: lbl('ggü. ' + (ov.year - 1)) };
    }
    // Kundenwünsche aus dem Portal (Hundert 85/87): das Betreiber-Postfach. Nur
    // gerendert, wenn offene Wünsche da sind — kein Dauerrauschen auf der Übersicht.
    function portalRequestsCard(reqs = []) {
        if (!canManage()) return null;
        const open = (reqs || []).filter((r) => r.status === 'offen');
        if (!open.length) return null;
        const card = el('div', { class: 'card' },
            el('h3', {}, 'Kundenwünsche ', el('span', { class: 'sec-count' }, String(open.length))));
        const KIND = { contact_update: 'Kontaktdaten', pickup: 'Abholung', extend: 'Verlängerung', pause: 'Kurz weg' };
        const resolve = async (req, action, node) => {
            try {
                await api.post('/portal-requests/' + req.id + '/resolve', { action });
                toast(action === 'apply' ? 'Übernommen' : action === 'reject' ? 'Abgelehnt' : 'Erledigt', 'success');
                node.remove();
                if (!card.querySelector('.pr-row')) render();
            } catch (e) { toast(e.message, 'error'); }
        };
        open.forEach((rq) => {
            const pl = asObj(rq.payload);
            const dd = (v) => v ? fmtDate(v) : '?';
            const detail = rq.kind === 'pickup'
                ? ('Wunschtermin ' + dd(pl.date) + (pl.time ? ' um ' + pl.time : '') + (pl.note ? ' — ' + pl.note : ''))
                : rq.kind === 'extend'
                    ? ((pl.vehicle || 'Gefährt') + ' bis ' + dd(pl.until) + (pl.previous_end ? ' (bisher ' + dd(pl.previous_end) + ')' : '') + (pl.note ? ' — ' + pl.note : ''))
                    : rq.kind === 'pause'
                        ? ((pl.vehicle || 'Gefährt') + ' ab ' + dd(pl.from) + (pl.until ? ', zurück ' + dd(addDaysYmd(pl.until, 1)) : ', Rückkehr offen') + (pl.note ? ' — ' + pl.note : ''))
                        : Object.entries(pl).map(([k, v]) => (k === 'email' ? 'E-Mail' : k === 'phone' ? 'Telefon' : 'Adresse') + ': ' + v).join(' · ');
            const row = el('div', { class: 'pr-row' },
                el('div', { class: 'pay-main' },
                    el('div', { class: 'pay-method' },
                        el('a', { href: '#/person/' + rq.person_id }, esc(rq.person_name)), ' · ' + (KIND[rq.kind] || rq.kind)),
                    el('div', { class: 'pay-date' }, esc(detail) + ' · ' + new Date(rq.created_at).toLocaleDateString('de-DE'))),
                el('div', { class: 'card-actions' },
                    rq.kind === 'contact_update'
                        ? el('button', { class: 'btn btn-primary btn-sm', title: 'Gewünschte Kontaktdaten in die Stammdaten übernehmen', onclick: (e) => resolve(rq, 'apply', e.currentTarget.closest('.pr-row')) }, 'Übernehmen')
                        : rq.kind === 'extend'
                            ? el('button', { class: 'btn btn-primary btn-sm', title: 'Neues Ende am Gefährt eintragen und den Wunsch schließen', onclick: (e) => applyExtension(rq, e.currentTarget.closest('.pr-row'), resolve) }, 'Übernehmen')
                        : rq.kind === 'pause'
                            ? el('button', { class: 'btn btn-primary btn-sm', title: 'Ruhezeit am Gefährt eintragen und den Wunsch schließen', onclick: (e) => applyPauseRequest(rq, e.currentTarget.closest('.pr-row'), resolve) }, 'Übernehmen')
                            : el('button', { class: 'btn btn-primary btn-sm', title: 'Termin vereinbart — Wunsch schließen', onclick: (e) => resolve(rq, 'done', e.currentTarget.closest('.pr-row')) }, 'Erledigt'),
                    el('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => resolve(rq, 'reject', e.currentTarget.closest('.pr-row')) }, 'Ablehnen')));
            card.append(row);
        });
        return card;
    }

    // Verlängerungswunsch übernehmen (Ausbau 22): das Gefährt mit seinen eigenen Werten
    // und dem neuen Ende speichern, über denselben Weg wie das Formular (mit allen
    // Prüfungen am Server), dann den Wunsch schließen.
    async function applyExtension(rq, node, resolve) {
        const pl = asObj(rq.payload);
        if (!await confirmDialog('Verlängerung übernehmen?', (pl.vehicle || 'Gefährt') + ' wird bis ' + fmtDate(pl.until) + ' verlängert.', 'Übernehmen', { tone: 'neutral' })) return;
        try {
            const v = await api.get('/vehicles/' + pl.vehicle_id);
            await api.put('/vehicles/' + v.id, {
                person_id: v.person_id, category_id: v.category_id, label: v.label, license_plate: v.license_plate, notes: v.notes,
                billing_period: v.billing_period, rate: Number(v.rate) !== 0 ? v.rate : (v.effective_rate ?? v.rate),
                start_date: String(v.start_date).slice(0, 10), status: v.status, end_date: pl.until,
                reserved_from: v.reserved_from ? v.reserved_from.slice(0, 10) : null, reserved_until: v.reserved_until ? v.reserved_until.slice(0, 10) : null,
                needs_power: !!v.needs_power, planner_symbol: v.planner_symbol || null,
            });
            await resolve(rq, 'done', node);
        } catch (e) { toast(e.message || 'Verlängerung nicht möglich', 'error'); }
    }

    // „Kurz abholen“ aus dem Portal übernehmen: Ruhezeit eintragen (Platz gehalten),
    // dann den Wunsch schließen.
    async function applyPauseRequest(rq, node, resolve) {
        const pl = asObj(rq.payload);
        const ret = pl.until ? ', zurück am ' + fmtDate(addDaysYmd(pl.until, 1)) : ', Rückkehr offen';
        if (!await confirmDialog('Kurz weg eintragen?', (pl.vehicle || 'Gefährt') + ' ab ' + fmtDate(pl.from) + ret + '. Der Platz bleibt reserviert.', 'Eintragen', { tone: 'neutral' })) return;
        try {
            await api.post('/vehicles/' + pl.vehicle_id + '/pause', { from: pl.from, until: pl.until || null, hold_spot: true, note: 'Kundenwunsch' + (pl.note ? ': ' + pl.note : '') });
            await resolve(rq, 'done', node);
        } catch (e) { toast(e.message || 'Ruhezeit nicht möglich', 'error'); }
    }

    function readinessChecklist(data, compact = false) {
        if (!data || !Array.isArray(data.items)) return null;
        const wrap = el('section', { class: 'readiness' + (compact ? ' readiness-compact' : ''), 'aria-label': 'Betriebsbereitschaft' },
            el('div', { class: 'readiness-head' },
                el('h3', {}, 'Betriebsbereitschaft'),
                el('span', { class: 'badge readiness-state readiness-' + data.state },
                    data.state === 'ready' ? 'bereit' : data.state === 'blocked' ? 'Handlungsbedarf' : 'prüfen')));
        const list = el('div', { class: 'readiness-list' });
        for (const item of data.items) {
            if (compact && item.state === 'ready') continue;
            list.append(el('a', { class: 'readiness-row readiness-' + item.state, href: item.href || '#/settings' },
                el('span', { class: 'readiness-mark', 'aria-hidden': 'true' }, icon(item.state === 'ready' ? 'check' : 'alert', 16)),
                el('span', { class: 'readiness-copy' }, el('strong', {}, item.label), el('span', {}, item.reason)),
                el('span', { class: 'readiness-action' }, item.state === 'ready' ? 'Öffnen' : 'Beheben')));
        }
        if (!list.childNodes.length) list.append(el('p', { class: 'readiness-ok' }, 'Alle geprüften Punkte sind einsatzbereit.'));
        wrap.append(list);
        return wrap;
    }

    function todayWorklist({ overdue, ending, portalRequests, occ, readiness, incomplete, waitlist, service, pauses }) {
        const items = [];
        // Ruhezeit: Rückkehr fällig oder seit 30 Tagen unterwegs (nichts endet von selbst).
        (Array.isArray(pauses) ? pauses : []).forEach((p) => items.push({
            priority: 1, tone: 'attention',
            title: p.label + (p.reason === 'return' ? ' · Rückkehr fällig' : ' · seit 30 Tagen unterwegs'),
            meta: p.person_name + (p.until ? ' · geplant ' + fmtDate(addDaysYmd(String(p.until).slice(0, 10), 1)) : ' · Rückkehr offen') + ' · Hallendienst',
            href: '#/vehicle/' + p.vehicle_id, action: 'Gefährt öffnen' }));
        // Serviceaufgaben (Ausbau 25): überfällige zuerst, der Ladevorschlag ist Pflege.
        const svcDue = service && Array.isArray(service.items) ? service.items.length : 0;
        if (svcDue) items.push({ priority: service.overdue ? 1 : 2, tone: service.overdue ? 'attention' : 'normal',
            title: svcDue + (svcDue === 1 ? ' Serviceaufgabe fällig' : ' Serviceaufgaben fällig'),
            meta: (service.overdue ? service.overdue + ' überfällig · ' : '') + 'Hallendienst', href: '#/service', action: 'Serviceaufgaben öffnen' });
        if (service && service.power_without_task > 0) items.push({ priority: 3, tone: 'normal',
            title: service.power_without_task + (service.power_without_task === 1 ? ' Gefährt' : ' Gefährte') + ' mit Ladebedarf ohne Ladeaufgabe',
            meta: '„Erhaltungsladung prüfen“ anlegen · Hallendienst', href: '#/service', action: 'Serviceaufgaben öffnen' });
        (overdue || []).forEach((invoice) => items.push({
            priority: 0, tone: 'critical', title: invoice.person_name + ' · Rechnung ' + invoice.number,
            meta: (invoice.days_overdue > 0 ? invoice.days_overdue + (invoice.days_overdue === 1 ? ' Tag' : ' Tage') + ' überfällig' : 'heute fällig')
                + ' · ' + eur(invoice.open_amount) + ' offen · Buchhaltung',
            href: '#/invoices/' + invoice.id, action: 'Rechnung öffnen',
        }));
        (portalRequests || []).filter((request) => request.status === 'offen').forEach((request) => items.push({
            priority: 1, tone: 'attention', title: request.person_name + ' · Kundenwunsch',
            meta: (request.kind === 'pickup' ? 'Abholung abstimmen' : request.kind === 'extend' ? 'Verlängerung prüfen' : request.kind === 'pause' ? 'Kurz weg eintragen' : 'Kontaktdaten prüfen') + ' · Kundenservice',
            href: '#/person/' + request.person_id, action: 'Person öffnen',
        }));
        (ending || []).forEach((vehicle) => items.push({
            priority: vehicle.days_left <= 7 ? 1 : 2, tone: vehicle.days_left <= 7 ? 'attention' : 'normal',
            title: vehicle.label + ' · Vertrag endet ' + (vehicle.days_left === 0 ? 'heute' : 'in ' + vehicle.days_left + ' Tagen'),
            meta: vehicle.person_name + ' · Disposition', href: '#/vehicle/' + vehicle.id, action: 'Gefährt öffnen',
        }));
        const unplaced = occ ? Math.max(0, Number(occ.active || 0) - Number(occ.placed || 0)) : 0;
        if (unplaced) items.push({ priority: 2, tone: 'normal', title: unplaced + ' aktive Gefährte ohne Platz',
            meta: 'Hallenzuordnung fehlt · Disposition', href: '#/vehicles?unplaced=1', action: 'Gefährte anzeigen' });
        // Ladebedarf ohne Strom ist ein echtes Problem (leere Batterie im Frühjahr);
        // fehlende Maße und Kennzeichen sind Datenpflege und stehen weiter hinten.
        const pm = incomplete && Array.isArray(incomplete.power_missing) ? incomplete.power_missing : [];
        if (pm.length) {
            const halls = [...new Set(pm.map((x) => x.hall_id))];
            items.push({ priority: 1, tone: 'attention', title: pm.length + (pm.length === 1 ? ' Gefährt' : ' Gefährte') + ' mit Ladebedarf ohne Strom',
                meta: (halls.length === 1 ? pm[0].hall_name + ' · ' : '') + 'nicht in einer Stromzone · Disposition',
                href: halls.length === 1 ? '#/hall/' + halls[0] : '#/vehicles?missing=power', action: halls.length === 1 ? 'Planer öffnen' : 'Gefährte anzeigen' });
        }
        // Warteliste (Ausbau 31): Wartende, für deren Tarif gerade ein Platz frei wurde.
        ((waitlist && waitlist.by_category) || []).filter((m) => m.freed > 0).forEach((m) => items.push({
            priority: 2, tone: 'attention', title: m.waiting + (m.waiting === 1 ? ' Wartender' : ' Wartende') + ' für ' + m.category_name,
            meta: m.freed + (m.freed === 1 ? ' Gefährt' : ' Gefährte') + ' dieses Tarifs in den letzten 14 Tagen abgeholt · Vertrieb', href: '#/waitlist', action: 'Warteliste öffnen',
        }));
        const nd = incomplete ? Number(incomplete.no_dimensions) || 0 : 0;
        if (nd) items.push({ priority: 3, tone: 'normal', title: nd + (nd === 1 ? ' Gefährt' : ' Gefährte') + ' ohne Maße',
            meta: 'Der Planer kann die Passung nicht prüfen · Stammdaten', href: '#/vehicles?missing=dims', action: 'Gefährte anzeigen' });
        const np = incomplete ? Number(incomplete.no_plate) || 0 : 0;
        if (np) items.push({ priority: 3, tone: 'normal', title: np + (np === 1 ? ' Gefährt' : ' Gefährte') + ' ohne Kennzeichen',
            meta: 'Etikett und Suche bleiben unvollständig · Stammdaten', href: '#/vehicles?missing=plate', action: 'Gefährte anzeigen' });
        // Optional setup is not a daily emergency. A blocked backup remains visible.
        if (readiness && Array.isArray(readiness.items)) readiness.items.filter((item) => item.state !== 'ready').forEach((item) => items.push({
            priority: item.id === 'backup' && item.state === 'blocked' ? 0 : 3,
            tone: item.id === 'backup' && item.state === 'blocked' ? 'critical' : 'normal',
            title: item.label, meta: item.reason + ' · Administration', href: item.href || '#/settings', action: 'Konfiguration öffnen',
        }));
        items.sort((a, b) => a.priority - b.priority);
        const urgent = items.filter(item => item.priority <= 1);
        const visible = urgent.slice(0, 3);
        const remaining = [...urgent.slice(3), ...items.filter(item => item.priority > 1)];
        const card = el('section', { class: 'today-card', 'aria-label': 'Aufgaben und Hinweise' });
        const row = item => el('a', { class: 'today-row today-' + item.tone, href: item.href },
            el('span', { class: 'today-priority', 'aria-hidden': 'true' }),
            el('span', { class: 'today-copy' }, el('strong', {}, item.title), el('span', {}, item.meta)),
            el('span', { class: 'today-action' }, item.action));
        if (urgent.length) card.append(
            el('div', { class: 'today-head' }, el('h3', {}, 'Heute'),
                el('span', { class: 'today-count' }, urgent.length + ' dringend')),
            el('div', { class: 'today-list' }, ...visible.map(row)));
        // Nothing is discarded: secondary items (and overflow) stay one click away.
        if (remaining.length) card.append(el('details', { class: 'today-more' },
            el('summary', {}, el('span', {}, urgent.length ? 'Weitere Hinweise' : 'Hinweise'),
                el('span', { class: 'today-more-count' }, remaining.length + (urgent.length > 3 ? ' · davon ' + (urgent.length - 3) + ' dringend' : ''))),
            el('div', { class: 'today-list' }, ...remaining.map(row))));
        if (!items.length) card.append(el('p', { class: 'today-empty' }, 'Heute keine offenen Aufgaben.'));
        return card;
    }

    // Jahreswaehler ‹ Auswahl ›, geteilt von Uebersicht und Steuerjahr (dort stand
    // bisher ‹ Text › — dieselbe Aufgabe in zwei Formen). Nach dem Neuzeichnen kehrt
    // der Fokus zum benutzten Bedienelement zurueck, oder zur Auswahl, wenn es nun
    // gesperrt ist.
    function yearPicker({ years, year, label, cls, onChange }) {
        const i = years.indexOf(year);
        const go = async (next, selector) => {
            await onChange(next);
            const target = document.querySelector('.' + cls + '-nav ' + selector);
            const focusTarget = target && !target.disabled ? target : document.querySelector('.' + cls + '-select');
            focusTarget?.focus({ preventScroll: true });
        };
        const select = el('select', { class: 'year-picker-select ' + cls + '-select', 'aria-label': label },
            ...years.map((y) => el('option', { value: y, selected: y === year }, String(y))));
        select.addEventListener('change', () => go(Number(select.value), '.' + cls + '-select'));
        return el('div', { class: 'pager year-picker ' + cls + '-nav' },
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Vorheriges Jahr', disabled: i <= 0,
                onclick: () => go(years[i - 1], '[aria-label="Vorheriges Jahr"]') }, '‹'), select,
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Nächstes Jahr', disabled: i >= years.length - 1,
                onclick: () => go(years[i + 1], '[aria-label="Nächstes Jahr"]') }, '›'));
    }

    // Hallendienst (Ausbau 35): der Tag in der Halle, ohne Beträge.
    async function hallDashboard(page) {
        const optional = (path, fallback) => api.get(path).then((d) => d ?? fallback).catch((err) => { if (err.status === 401) throw err; return fallback; });
        const [occ, ending, incomplete, service, pauses] = await Promise.all([
            optional('/occupancy', null), optional('/vehicles/ending-soon?days=14', []),
            optional('/vehicles/incomplete', null), optional('/service-tasks/due?days=0', null), optional('/pauses/due', [])]);
        page.innerHTML = '';
        page.classList.add('dashboard-view');
        page.append(el('div', { class: 'page-head' }, el('h2', {}, 'Heute in der Halle')));
        page.append(todayWorklist({ overdue: [], ending, portalRequests: [], occ, readiness: null, incomplete, waitlist: null, service, pauses }));
        page.append(el('div', { class: 'card hall-links' }, el('h3', {}, 'Schnell'),
            el('div', { class: 'card-actions' },
                el('a', { class: 'btn btn-ghost btn-sm', href: '#/garages' }, 'Stellplätze'),
                el('a', { class: 'btn btn-ghost btn-sm', href: '#/service' }, 'Serviceaufgaben'),
                el('a', { class: 'btn btn-ghost btn-sm', href: '#/keys' }, 'Schlüsselbuch'),
                el('a', { class: 'btn btn-ghost btn-sm', href: '#/calendar' }, 'Kalender'))));
    }
    // Person für den Hallendienst: Kontakt, Gefährte mit Standort, ausgegebene
    // Zugangsmittel — keine Salden, Rechnungen oder Zahlungen.
    async function hallPersonView(page, id) {
        await refreshLookups();
        const p = (state.persons || []).find((x) => x.id === Number(id));
        const [vehicles, loans] = await Promise.all([api.get('/vehicles?person_id=' + id), api.get('/persons/' + id + '/access-media').catch(() => [])]);
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' },
            el('button', { class: 'back-btn', onclick: () => navigate('persons'), 'aria-label': 'Zurück' }, '‹'),
            el('h2', { style: 'margin:0;flex:1' }, p ? personName(p) : 'Person')));
        if (p) page.append(el('div', { class: 'card' },
            el('div', { class: 'balance' }, el('span', {}, 'Telefon'), el('span', {}, p.phone || '–')),
            el('div', { class: 'balance' }, el('span', {}, 'E-Mail'), el('span', {}, p.email || '–'))));
        const vc = el('div', { class: 'card' }, el('h3', {}, 'Gefährte'));
        const active = (vehicles || []).filter((v) => !v.archived);
        if (!active.length) vc.append(el('p', { class: 'muted' }, 'Keine aktiven Gefährte.'));
        active.forEach((v) => vc.append(el('div', { class: 'balance' },
            el('a', { href: '#/vehicle/' + v.id }, vehicleTitle(v)), el('span', {}, statusBadge(v.status), ' ', vehLocationChip(v, { compact: true })))));
        page.append(vc);
        if ((loans || []).length) page.append(el('div', { class: 'card' }, el('h3', {}, 'Zugangsmittel'),
            ...loans.map((l) => el('div', { class: 'balance' }, el('span', {}, (ACCESS_KIND_LABEL[l.kind] || l.kind) + ' ' + l.label), el('span', {}, 'seit ' + fmtDate(l.issued_on))))));
    }

    routes.dashboard = async (page) => {
        if (isHall()) { await hallDashboard(page); return; }
        const requestedYear = dashYear;
        const missing = [];
        const optional = (path, label, fallback) => api.get(path).then(data => data ?? fallback).catch((err) => {
            if (err.status === 401) throw err;
            missing.push(label);
            return fallback;
        });
        // These independent reads share one network round trip, instead of five.
        const [ov, occ, overdue, ending, portalRequests, readiness, incomplete, waitlist, service, pauses, planCore] = await Promise.all([
            api.get('/overview' + (dashYear ? '?year=' + dashYear : '')),
            optional('/occupancy', 'Belegung', null),
            optional('/invoices/overdue', 'Überfällige Rechnungen', []),
            optional('/vehicles/ending-soon?days=30', 'Auslaufende Verträge', []),
            canManage() ? optional('/portal-requests', 'Kundenwünsche', []) : Promise.resolve([]),
            isAdmin() ? optional('/admin/readiness', 'Betriebsbereitschaft', null) : Promise.resolve(null),
            optional('/vehicles/incomplete', 'Unvollständige Gefährte', null),
            canManage() ? optional('/waitlist/summary', 'Warteliste', null) : Promise.resolve(null),
            optional('/service-tasks/due?days=0', 'Serviceaufgaben', null),
            optional('/pauses/due', 'Ruhezeiten', []),
            loadRouteModule(loadPlanCore).catch(() => { missing.push('Flächenauslastung'); return null; }),
        ]);
        const prCard = portalRequestsCard(portalRequests);
        dashYear = ov.year;
        page.innerHTML = '';
        page.classList.add('dashboard-view');
        // Navigation follows source-data years, including real zero-price data.
        // Future planning belongs to the optional chart, never these overview KPIs.
        const nowYear = Number.isInteger(ov.current_year) ? ov.current_year : new Date().getFullYear();
        const years = [...new Set([...(Array.isArray(ov.available_years) ? ov.available_years : []), ov.year, nowYear])]
            .filter(year => Number.isInteger(year) && year <= nowYear).sort((a, b) => a - b);
        const yearSel = yearPicker({ years, year: ov.year, label: 'Dashboard-Jahr', cls: 'dashboard-year',
            onChange: async (year) => { dashYear = year; await render(); } });
        page.append(el('div', { class: 'page-head' }, el('h2', {}, 'Übersicht'),
            el('div', { class: 'page-head-actions' },
                el('a', { class: 'btn btn-ghost btn-sm', href: '#/calendar', title: 'Abholungen, Reservierungen, fällige Rechnungen und Abholwünsche im Monat' }, 'Kalender'), yearSel)));
        if (requestedYear != null && requestedYear !== ov.year) page.append(el('p', { class: 'load-notice', role: 'status' },
            'Für ' + requestedYear + ' sind keine auswählbaren Jahresdaten verfügbar. Angezeigt wird ' + ov.year + '.'));
        if (ov.has_year_data === false) page.append(el('p', { class: 'card-meta dashboard-year-empty' },
            'Für ' + ov.year + ' sind noch keine umsatzrelevanten Vorgänge vorhanden. Offene Salden und Bestandszahlen zeigen weiterhin den Stand heute.'));
        if (missing.length) page.append(el('div', { class: 'load-notice', role: 'status' },
            el('span', {}, missing.join(', ') + ' konnten nicht geladen werden.'),
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => (planCore ? render() : reloadPage()) }, 'Erneut versuchen')));

        // Empty state for a fresh install: no persons yet -> onboard instead of
        // showing a wall of zeros and empty charts.
        if (ov.total_persons === 0) {
            const empty = el('div', { class: 'empty' },
                el('span', { class: 'big' }, icon('users', 44)),
                el('div', {}, 'Noch keine Daten. Lege deine erste Person an, dann füllt sich die Übersicht.'));
            if (canManage()) empty.append(el('button', { class: 'btn btn-primary', style: 'margin-top:1rem', onclick: () => navigate('persons') }, '+ Erste Person'));
            page.append(empty);
            return;
        }

        // Hallenblick: Heute und die Geldkarte stehen oben nebeneinander, Kennzahlen unter
        // Heute, Belegung neben ihnen; Umsatz über die volle Breite, Status und Export
        // darunter. Unter 1200 px eine Spalte in dieser Reihenfolge.
        const grid = el('div', { class: 'dash-grid' });
        page.append(grid);
        const todayCard = todayWorklist({ overdue, ending, portalRequests, occ, readiness, incomplete, waitlist, service, pauses });
        // Betreiber-Postfach (Hundert 85/87) — nur sichtbar, wenn Wünsche offen sind; es
        // steht in derselben Spalte direkt unter Heute.
        if (prCard) grid.append(el('div', { class: 'dash-stack dash-a-today' }, todayCard, prCard));
        else { todayCard.classList.add('dash-a-today'); grid.append(todayCard); }

        // Offen gesamt und die größten offenen Salden in EINER Karte: die Zahl und wer
        // dahintersteht. Jeder Saldo trägt seinen Anteil als Balken ohne Schiene.
        const oweCard = el('section', { class: 'card dash-owe dash-a-owe', 'aria-label': 'Offene Salden' });
        oweCard.append(el('button', { class: 'dash-hero dash-hero-click', type: 'button', onclick: () => navigate('persons?owed=1'),
            'aria-label': 'Offene Salden anzeigen' },
            el('span', { class: 'dash-hero-label' }, 'Offen gesamt'),
            el('span', { class: 'dash-hero-num' }, eur(ov.outstanding_total)),
            el('span', { class: 'dash-hero-sub' }, 'Stand heute · offene Salden zum Nachfassen')));
        const topOwed = Array.isArray(ov.top_outstanding) ? ov.top_outstanding : [];
        if (topOwed.length) {
            const topMax = Math.max(0.01, ...topOwed.map((o) => Number(o.outstanding) || 0));
            oweCard.append(el('div', { class: 'owe-head' },
                el('h3', {}, 'Top offene Salden'),
                el('span', { class: 'muted' }, eur(ov.outstanding_total) + ' gesamt')));
            const list = el('ol', { class: 'owe-list' });
            topOwed.forEach((o, i) => list.append(el('li', {}, el('button', { class: 'owe-row', type: 'button', onclick: () => navigate('persons/' + o.person_id),
                'aria-label': o.name + ' öffnen · ' + eur(o.outstanding) + ' offen' },
                el('span', { class: 'owe-rank', 'aria-hidden': 'true' }, String(i + 1)),
                el('span', { class: 'owe-nm' }, el('span', { class: 'owe-name' }, esc(o.name)),
                    el('span', { class: 'owe-bar', 'aria-hidden': 'true', style: 'width:' + (Math.max(0, Number(o.outstanding) || 0) / topMax * 100).toFixed(1) + '%' })),
                el('span', { class: 'owe-amt' }, eur(o.outstanding)),
                el('span', { class: 'owe-chev', 'aria-hidden': 'true' }, icon('chevron', 16))))));
            oweCard.append(list);
            oweCard.append(el('p', { class: 'card-meta owe-note' }, 'Saldo = aufgelaufene Miete und Zusatzkosten bis heute, abzüglich der erfassten Zahlungen.'));
        }
        grid.append(oweCard);

        // Kennzahlen: EINE Leitzahl (Umsatz mit Vergleich), zwei Nebenzahlen mit eigener
        // Darstellung, die Zähler als eine Zeile und das Backup als Statuszeile. Beim
        // ersten Besuch offen (Betreiberentscheid 15.10.2026); wer ihn zuklappt, findet
        // ihn auch nach dem Neustart zu.
        const hasPayments = (Number(ov.payments_this_year) || 0) > 0 || (Number(ov.payments_total) || 0) > 0;
        const kpiFacts = ['Umsatz ' + eur(ov.accrued_this_year)];
        if (hasPayments) kpiFacts.push('Eingegangen ' + eur(ov.payments_this_year));
        kpiFacts.push(ov.total_persons + ' Personen', ov.active_vehicles + ' aktiv');
        const kpis = persistDetails('dash-kpis', 'card dash-kpis dash-a-kpi', el('span', { class: 'fold-sum' }, foldChev(),
            el('span', { class: 'fold-title' }, 'Kennzahlen ' + ov.year), el('span', { class: 'fold-meta' }, kpiFacts.join(' · '))), true, { remember: true });
        const yd = ov.previous_year_has_data === true ? yoyDelta(ov, yoyMode) : null;
        const band = el('div', { class: 'dash-money kband' });
        const lead = el('div', { class: 'kfig kfig-lead' },
            el('p', { class: 'kfig-l' }, 'Umsatz ' + ov.year),
            el('p', { class: 'kfig-v' }, eur(ov.accrued_this_year)));
        lead.append(yd
            ? el('p', { class: 'kfig-d' }, el('span', { class: 'yoy ' + yd.cls, title: yd.title }, yd.txt), el('span', { class: 'kfig-n' }, yd.label.replace('Umsatz ' + ov.year + ' · ', '')))
            : el('p', { class: 'kfig-n' }, 'Miete und Zusatzkosten, aufgelaufen.'));
        band.append(lead);
        // "Eingegangen" = erfasste Zahlungen (Geldeingang), erst sobald es welche gibt.
        if (hasPayments) band.append(el('div', { class: 'kfig' },
            el('p', { class: 'kfig-l' }, 'Eingegangen ' + ov.year),
            el('p', { class: 'kfig-v' }, eur(ov.payments_this_year)),
            el('p', { class: 'kfig-n' }, 'Zahlungen laut Zahlungsbuch')));
        // Die Zahl der markierten aktiven Gefährte, nicht eine Summe: paid_total ist die
        // Summe der erfassten Zahlungen und stand hier bis Dezember 2026 unter einem
        // Etikett, das ausdrücklich „kein Zahlungseingang“ sagte.
        const nFlag = Number(ov.paid_flagged_active) || 0, nActive = Number(ov.active_vehicles) || 0;
        const flagged = el('div', { class: 'kfig kfig-flag' },
            el('p', { class: 'kfig-l' }, 'Als bezahlt markiert'),
            el('p', { class: 'kfig-v' }, String(nFlag), el('small', {}, ' von ' + nActive)));
        if (nActive > 0 && nActive <= 40) {
            const pips = el('span', { class: 'pips', role: 'img', 'aria-label': nFlag + ' von ' + nActive + ' aktiven Gefährten als bezahlt markiert' });
            for (let i = 0; i < nActive; i++) pips.append(el('i', { class: i < nFlag ? 'on' : '' }));
            flagged.append(pips);
        } else if (nActive > 0) {
            flagged.append(el('span', { class: 'split2', role: 'img', 'aria-label': nFlag + ' von ' + nActive + ' aktiven Gefährten als bezahlt markiert' },
                nFlag ? el('i', { class: 'split2-on', style: 'flex:' + nFlag }) : null,
                nActive - nFlag ? el('i', { class: 'split2-rest', style: 'flex:' + (nActive - nFlag) }) : null));
        }
        flagged.append(el('p', { class: 'kfig-n' }, 'aktive Gefährte · Markierung auf den Karten, kein Zahlungseingang'));
        band.append(flagged);
        kpis.append(band);
        // Vergleichsmodus des Umsatzes — nur mit Vorjahr. Die Wahl bleibt gespeichert.
        if (ov.previous_year_has_data === true && ((Number(ov.accrued_prev_year) || 0) > 0 || (Number(ov.accrued_prev_full) || 0) > 0)) {
            const modeBtns = [['A', 'Zeitraum'], ['B', '% Vorjahr'], ['C', 'Lineare Hochrechnung']].map(([m, lbl]) =>
                el('button', { class: 'yoy-mode' + (yoyMode === m ? ' active' : ''), type: 'button',
                    'aria-pressed': String(yoyMode === m), title: YOY_MODE_TITLE[m],
                    onclick: () => { yoyMode = m; try { localStorage.setItem('parkrr-yoy', m); } catch (e) { /* storage blocked */ } render(); } }, lbl));
            kpis.append(el('div', { class: 'kcmp' }, el('span', { class: 'kcmp-l' }, 'Umsatz ' + ov.year + ' vergleichen'),
                el('div', { class: 'yoy-modes', role: 'group', 'aria-label': 'Vergleichsmodus Umsatz' }, ...modeBtns)));
        }
        const kc = (n, label, onClick) => el('button', { class: 'kc', type: 'button', onclick: onClick }, el('b', {}, String(n)), ' ' + label);
        const counts = el('div', { class: 'dash-counts kcounts' },
            kc(ov.total_persons, 'Personen', () => navigate('persons')),
            kc(ov.active_vehicles, 'aktiv eingestellt', () => navigate('vehicles?active=1')),
            kc(ov.total_vehicles, 'Gefährte gesamt', () => navigate('vehicles?archived=1')),
            kc(ov.total_categories, 'Tarife', () => navigate('tariffs')));
        kpis.append(counts);
        grid.append(kpis);

        // Backup-Health als Statuszeile der Kennzahlen. Nur für Admins: /api/backup/status
        // ist admin-only, ein Bearbeiter bekäme hier bloß einen 403. Der Aufruf ist bewusst
        // NICHT Teil des Übersichts-Ladens, damit ein langsamer S3-Bucket das Dashboard
        // nicht ausbremst — die Zeile wird nachgereicht, sobald die Antwort da ist. Sie
        // steht UNTER der Zählerzeile, nicht in ihr: die Zähler kommen fertig mit der
        // Übersicht, die nachgereichte Zeile soll ihren Text nicht verändern.
        if (isAdmin()) {
            const slot = el('div', { class: 'dash-backup-slot', 'aria-live': 'polite' });
            kpis.append(slot);
            const backupLine = (tone, value, note, title) => el('button', { class: 'dash-backup tone-' + tone, type: 'button', title, onclick: () => navigate('backup') },
                el('span', { class: 'dot', 'aria-hidden': 'true' }), el('span', { class: 'dash-backup-l' }, 'Backup'),
                el('span', { class: 'dash-backup-v' }, value), el('span', { class: 'stat-note' }, note));
            api.get('/backup/status').then((bs) => {
                const hh = bs && bs.health;
                if (!hh) return;
                const targets = [['Volume', hh.volume], ['S3', hh.s3]].filter(([, th]) => th && th.configured);

                // Ohne konfiguriertes Ziel gibt es zwei sehr verschiedene Zustände, und der
                // gefährlichere war bisher der stumme: PARKRR_BACKUP_KEY gesetzt, aber weder
                // Verzeichnis noch S3 — Backups sind eingeschaltet und laufen ins Leere.
                // Ganz ohne Key ist es dagegen eine bewusst nicht eingerichtete Funktion.
                if (!targets.length) {
                    slot.append(backupLine('amber', bs.enabled ? 'Ziel fehlt' : 'nicht eingerichtet',
                        bs.enabled ? 'Backup aktiviert, aber weder Verzeichnis noch S3 konfiguriert' : 'kein Backup-Schlüssel gesetzt',
                        // Auch dieser Zweig braucht einen Titel: sonst hängt die Zusicherung
                        // im E2E daran, dass die Testumgebung zufällig ein Backup-Ziel
                        // konfiguriert hat, und schlägt ohne Produktfehler fehl.
                        'Zeitplan: kein Ziel konfiguriert — klicken für die Backup-Verwaltung'));
                    return;
                }

                // EINE Zeile für alle Ziele: die Übersicht soll das Risiko zeigen, nicht die
                // Backup-Verwaltung nachbauen. Die Farbe folgt dem SCHLECHTESTEN Ziel, damit
                // ein grünes Volume ein totes S3 nicht überdeckt.
                const states = targets.map(([, th]) => backupState(th));
                const worst = backupWorst(states);
                // Der Wert ist das Alter des JÜNGSTEN erfolgreichen Laufs über alle Ziele —
                // die Frage lautet "wie alt ist mein neuester Wiederherstellungspunkt?".
                const ages = targets.map(([, th]) => th.age_seconds).filter((a) => a != null);
                const newest = ages.length ? Math.min(...ages) : null;
                // Begründung: Zustand, dann je Ziel ein Kurzbefund, dann die Verschlüsselung —
                // sie ist der Grund, warum die Archive überhaupt ausgelagert werden dürfen.
                const parts = [BACKUP_TEXT[worst]];
                targets.forEach(([name], i) => parts.push(name + ' ' + (states[i] === 'ok' ? 'ok' : BACKUP_TEXT[states[i]])));
                if (bs.enabled) parts.push('verschlüsselt');
                slot.append(backupLine(BACKUP_TONE[worst], newest == null ? 'nie' : 'vor ' + backupAge(newest), parts.join(' · '),
                    targets.map(([name, th]) => name + ': Zeitplan ' + (th.cron || 'aus')
                        + ', letzter Erfolg ' + (th.last_at ? fmtDateTime(th.last_at) : 'nie')).join(' | ') + ' — klicken für die Backup-Verwaltung'));
            }).catch(() => { /* Backup-Status ist Zusatzinfo, nie ein Grund die Übersicht zu stören */ });
        }

        // Belegung — wie viele aktive Gefährte im Hallenplan stehen, als Zweiteiler
        // platziert/ohne Platz, dazu je Halle die Flächenauslastung wie in der Hallenansicht. Der Plan
        // ist flächenbasiert (keine festen Plätze): eine Platzierungszahl, keine "freien Plätze".
        if (occ && occ.active > 0) {
            const unplaced = Math.max(0, occ.active - occ.placed);
            const occCard = el('section', { class: 'card dash-occ dash-a-occ', 'aria-labelledby': 'dash-occ-h' },
                el('h3', { id: 'dash-occ-h' }, 'Belegung · im Plan platziert'));
            occCard.append(el('p', { class: 'occ-line' }, el('b', { class: 'occ-n' }, String(occ.placed)),
                el('span', {}, 'von ' + occ.active + (occ.active === 1 ? ' aktivem Gefährt steht' : ' aktiven Gefährten stehen') + ' im Plan')));
            occCard.append(el('span', { class: 'split2', 'aria-hidden': 'true' },
                occ.placed ? el('i', { class: 'split2-on', style: 'flex:' + occ.placed }) : null,
                unplaced ? el('i', { class: 'split2-off', style: 'flex:' + unplaced }) : null));
            if (unplaced) occCard.append(el('button', { class: 'linkbtn occ-unplaced', type: 'button', onclick: () => navigate('vehicles?unplaced=1') },
                unplaced + ' ohne Platz anzeigen'));
            // FE4 — placement trend sparkline over the daily snapshots (last ~30 days).
            const tr = (occ.trend || []).filter((d) => d && Number.isFinite(d.placed));
            if (tr.length >= 2) {
                const W = 260, H = 46, pad = 4, n = tr.length, mx = Math.max(1, ...tr.map((d) => d.placed));
                const px = (i) => pad + i / (n - 1) * (W - 2 * pad), py = (v) => H - pad - (v / mx) * (H - 2 * pad);
                const spark = svgEl('svg', { class: 'dash-spark', viewBox: '0 0 ' + W + ' ' + H, width: '100%', height: String(H), preserveAspectRatio: 'none', role: 'img', 'aria-label': 'Belegungs-Trend: letzte ' + n + ' Aufnahmen, maximal ' + mx + ' platziert' });
                spark.append(svgEl('polyline', { points: tr.map((d, i) => px(i).toFixed(1) + ',' + py(d.placed).toFixed(1)).join(' '), fill: 'none', class: 'dash-spark-line' }));
                spark.append(svgEl('circle', { cx: String(px(n - 1)), cy: String(py(tr[n - 1].placed)), r: '2.6', class: 'dash-spark-dot' }));
                occCard.append(el('div', { class: 'dash-spark-wrap' },
                    el('p', { class: 'occ-cap' }, 'Trend · platziert (letzte ' + n + ' Aufnahmen, max ' + mx + ')'), spark));
            }
            // UX4 — per-hall occupancy as a small proportional bar chart (inline SVG-free, CSP-safe).
            // Jede Halle ist ein Weg in ihren Planer, auch eine leere: gerade die freie
            // Halle ist die Antwort auf "wo stelle ich das nächste Gefährt hin?".
            // Ausbauplan O1: der Balken ist die Flächenauslastung, dieselbe Zahl wie in der Hallenansicht
            // (belegte m² / nutzbare Fläche). Eine Halle ohne gezeichneten Grundriss
            // hat keine; sie zeigt die Zahl der Gefährte ohne Balken.
            const halls = occ.halls || [];
            if (halls.length) occCard.append(el('p', { class: 'occ-cap' }, 'Je Halle · Fläche belegt'));
            const m2 = (v) => Math.round(v).toLocaleString('de-DE') + ' m²';
            const isDrawn = (hh) => !!hh.geometry && ((hh.geometry.floor || []).length >= 3 || hh.geometry.Wm != null || hh.geometry.Hm != null);
            // Je Zeile, was sie zeigt. area: das Ergebnis von occupancy() für die Halle, null solange
            // es aussteht, false ohne den Baustein, der rechnet.
            const occRows = halls.map((hh) => {
                const mini = planMini(hh.geometry, hh.spots, { width: 72, height: 44, cls: 'occ-mini' });
                const bar = el('span', { class: 'dash-bar' }), val = el('span', { class: 'bar-val' });
                const row = el('button', { class: 'status-row dash-occrow dash-occrow-btn' + (mini ? ' has-mini' : ''), type: 'button',
                    onclick: () => navigate('hall/' + hh.hall_id) }, mini,
                    el('span', { class: 'status-name' },
                        el('span', { class: 'occ-hallnm' }, esc(hh.name)),
                        el('span', { class: 'muted occ-garnm' }, esc(hh.garage_name))), bar, val);
                const n = hh.placed || 0, count = n ? n + (n === 1 ? ' Gefährt' : ' Gefährte') : 'leer', drawn = isDrawn(hh);
                const show = (area) => {
                    const pct = area ? area.pct : null;
                    const why = !drawn ? 'Grundriss noch nicht gezeichnet' : area === null ? 'Fläche wird berechnet' : !area ? 'Fläche nicht geladen'
                        : area.blocked ? 'keine nutzbare Fläche' : 'Fläche nicht berechenbar';
                    const detail = pct != null ? pct + ' % belegt, ' + m2(area.used) + ' von ' + m2(area.net) + ', ' + count : count + ', ' + why;
                    row.setAttribute('aria-label', hh.name + ' (' + hh.garage_name + ') im Planer öffnen, ' + detail);
                    bar.title = detail;
                    bar.replaceChildren(...(pct ? [el('span', { class: 'dash-bar-fill', style: 'width:' + Math.min(100, pct) + '%' })] : []));
                    val.className = 'bar-val' + (pct || n ? '' : ' muted');
                    val.textContent = pct != null ? pct + ' %' : drawn && area === null ? '…' : n ? String(n) : 'leer';
                };
                show(planCore ? null : false);
                occCard.append(row);
                return { hh, drawn, show };
            });
            // Gerechnet wird wie in der Hallenansicht und aus derselben Antwort wie alles in dieser Karte.
            // Eine Halle je Schritt: ein Grundriss mit vielen Flächen hält die Seite nicht auf.
            const workOut = async () => {
                for (const { hh, show } of occRows.filter((r) => r.drawn)) {
                    await new Promise((go) => { setTimeout(go); });
                    if (!page.isConnected) return;
                    // Ein Server einer älteren Version nennt keine Flächen: dann lieber keine Zahl.
                    show(hh.excl === undefined ? {} : planCore.occupancy(planCore.parseHall({ hall: { geometry: { ...hh.geometry, excl: hh.excl } }, spots: hh.spots }, { catFoot })));
                }
            };
            if (planCore) workOut();
            grid.append(occCard);
        }

        // Umsatz: Monatssäulen mit Zeitklammern, Prognose aufgesetzt und die Zusatzkosten
        // als Streifen unter derselben Monatsachse (vorher eine eigene Karte).
        const { createRevenueChart } = await loadRouteModule(loadRevenueChart);
        const revCard = createRevenueChart(ov, { el, eur, api, chartLine });
        revCard.classList.add('dash-a-rev');
        grid.append(revCard);

        // Gefährte nach Status: der aktive Bestand als EIN Ganzes in Lebenslauf-Reihenfolge
        // (reserviert, eingelagert); abgeholt und storniert stehen als Zähler daneben,
        // jeder Zähler führt in die gefilterte Liste.
        const sc = ov.status_counts || {};
        const nRes = sc.reserved || 0, nStored = sc.stored || 0, nAct = nRes + nStored;
        const statusCard = el('section', { class: 'card dash-status dash-a-status', 'aria-labelledby': 'dash-status-h' },
            el('h3', { id: 'dash-status-h' }, 'Gefährte nach Status'),
            el('p', { class: 'st-lead' }, el('b', {}, String(nAct)), ' aktiv'));
        if (nAct) {
            statusCard.append(el('div', { class: 'sbar', role: 'img', 'aria-label': nAct + ' aktive Gefährte: ' + nRes + ' reserviert, ' + nStored + ' eingelagert' },
                nRes ? el('span', { class: 'sb sb-res', style: 'flex:' + nRes }, String(nRes)) : null,
                nStored ? el('span', { class: 'sb sb-ok', style: 'flex:' + nStored }, String(nStored)) : null));
        }
        const stRow = (key, label, q) => el('button', { class: 'st-row', type: 'button', onclick: () => navigate('vehicles?' + q) },
            el('span', { class: 'key key-' + key, 'aria-hidden': 'true' }), el('span', {}, label), el('b', {}, String(sc[key] || 0)));
        statusCard.append(el('div', { class: 'sleg' },
            stRow('reserved', 'reserviert', 'status=reserved'), stRow('stored', 'eingelagert', 'status=stored'),
            stRow('collected', 'abgeholt', 'status=collected&archived=1'), stRow('cancelled', 'storniert', 'status=cancelled&archived=1')));
        grid.append(statusCard);

        // CSV export for accounting — a plain download link carries the session
        // cookie; the server sends it as a ;-separated, BOM-prefixed attachment.
        const expLink = (entity, label) => el('a', { class: 'btn btn-ghost btn-sm', href: '/api/export/' + entity, download: '' }, icon('download', 15), ' ' + label);
        grid.append(el('section', { class: 'card dash-export dash-a-export', 'aria-labelledby': 'dash-exp-h' },
            el('h3', { id: 'dash-exp-h' }, 'Export (CSV)'),
            el('p', { class: 'card-meta' }, 'Für Buchhaltung und Steuerberatung, öffnet direkt in Excel oder LibreOffice.'),
            el('div', { class: 'btn-row exp-row' },
                expLink('outstanding', 'Offene Posten'),
                el('a', { class: 'btn btn-ghost btn-sm', href: '/api/reports/outstanding.pdf', download: '' }, icon('receipt', 15), ' Offene Posten (PDF)'),
                expLink('invoices', 'Rechnungen'),
                expLink('payments', 'Zahlungen'),
                expLink('charges', 'Zusatzkosten'),
                expLink('persons', 'Personen'),
                expLink('vehicles', 'Gefährte'),
                expLink('occupancy', 'Belegung'))));
    };

    // ================= PERSONS =================
    routes.persons = async (page, _id, query = new URLSearchParams()) => {
        await refreshLookups();
        // Open balance per person, batched in one request so each row can show its
        // settlement status (and a status-coloured rail) without an N+1 of stats.
        // Ohne Einblick in Beträge fragt die Seite nicht danach und bietet auch nichts dazu an.
        const money = seesMoney();
        let oweMap = {};
        let oweOk = money;
        try { if (money) oweMap = (await api.get('/persons/outstanding')) || {}; }
        catch (e) { oweOk = false; toast('Salden konnten nicht geladen werden', 'error'); }
        // Overdue invoices → worst days-overdue per person, for a Fälligkeits-Badge.
        const overdueByPerson = {};
        try { if (money) ((await api.get('/invoices/overdue')) || []).forEach((o) => { overdueByPerson[o.person_id] = Math.max(overdueByPerson[o.person_id] || 0, o.days_overdue); }); }
        catch (e) { /* dashboard already surfaces overdue; ignore here */ }
        const personListState = listState.get('persons') || {};
        personListState.controlState = personListState.controlState || {};
        personListState.controlState.owedOnly = money && query.get('owed') === '1';
        personListState.controlState.overdueOnly = money && query.get('overdue') === '1';
        listState.set('persons', personListState);
        mountList(page, {
            stateKey: 'persons', // fester Schluessel, unabhaengig vom Anzeigetitel
            title: 'Personen', emptyIcon: 'users', emptyText: 'Noch keine Personen.', sourcePath: '/persons',
            density: true,
            views: { base: 'persons', system: !money ? [] : [
                { name: 'Mit offenem Saldo', q: 'owed=1' },
                { name: 'Überfällige Rechnung', q: 'overdue=1' },
            ] },
            onAdd: canManage() ? () => personForm() : null, addLabel: '+ Person', firstLabel: '+ Erste Person',
            items: state.persons,
            searchText: (p) => norm(personName(p) + ' ' + p.email + ' ' + p.phone),
            // Filter toggle: only persons with an open balance (Mahn-/Nachfass-Sicht).
            controls: (refresh, cs) => {
                // Aus cs vorbelegen, nicht hart auf "aus": der Filterzustand ueberlebt
                // jetzt ein render() (siehe mountList), und ein fest verdrahtetes
                // aria-pressed="false" zeigte sonst "alle Personen", waehrend die Liste
                // auf offene Posten gefiltert ist.
                const btn = el('button', { class: 'btn btn-sm ' + (cs.owedOnly ? 'btn-primary' : 'btn-ghost'), type: 'button', 'aria-pressed': String(!!cs.owedOnly),
                    onclick: () => updateRouteQuery({ owed: cs.owedOnly ? null : 1 }) },
                    'Nur offen');
                const overdueBtn = el('button', { class: 'btn btn-sm ' + (cs.overdueOnly ? 'btn-primary' : 'btn-ghost'), type: 'button', 'aria-pressed': String(!!cs.overdueOnly),
                    onclick: () => updateRouteQuery({ overdue: cs.overdueOnly ? null : 1 }) }, 'Überfällig');
                const out = money ? [btn, overdueBtn] : [];
                // CSV bulk import (editor+): opens a dialog to download an example
                // file or pick a CSV. Round-trips the "Personen" export.
                if (canManage()) {
                    out.push(el('button', { class: 'btn btn-ghost btn-sm', type: 'button',
                        title: 'Personen aus CSV importieren', onclick: () => importPersonsDialog() }, icon('upload'), ' Import'));
                    out.push(el('a', { class: 'btn btn-ghost btn-sm', href: '#/waitlist' }, 'Warteliste'));
                }
                return out;
            },
            // `oweOk` gehoert in die Bedingung, seit cs.owedOnly ein render() ueberlebt:
            // schlaegt /persons/outstanding fehl, ist oweMap leer, und der Filter haette
            // JEDE Person ausgeblendet — die Seite meldete "Noch keine Personen." und sah
            // aus wie eine leere Datenbank. Vorher rettete das frische {} bei jedem Aufbau
            // den Fall, weil cs.owedOnly dann falsy war. Ohne Salden lieber ungefiltert
            // zeigen als nichts: der Toast oben sagt bereits, dass sie fehlen.
            extraFilter: (p, cs) => (!cs.owedOnly || !oweOk || (Number(oweMap[p.id]) || 0) > 0.005) &&
                (!cs.overdueOnly || !!overdueByPerson[p.id]),
            sorts: [
                { label: 'Name A–Z', cmp: (a, b) => personName(a).localeCompare(personName(b)) },
                { label: 'Name Z–A', cmp: (a, b) => personName(b).localeCompare(personName(a)) },
                money && { label: 'Offen zuerst', cmp: (a, b) => (Number(oweMap[b.id]) || 0) - (Number(oweMap[a.id]) || 0) },
                { label: 'Neueste zuerst', cmp: (a, b) => b.id - a.id },
            ].filter(Boolean),
            render: (p) => {
                // "known" = the person has billing activity, i.e. appears in the
                // outstanding map (has a Gefährt / Pauschale / Zusatzkosten). A person
                // with none isn't "Bezahlt" — there's simply nothing to settle — so
                // show a neutral row with no status chip. Also suppressed if the
                // balances failed to load. Amount/status + actions stack in a right rail.
                const known = oweOk && oweMap[p.id] !== undefined;
                const bal = Number(oweMap[p.id]) || 0;
                const owes = bal > 0.005;
                const stateCls = known ? (owes ? ' is-owed' : ' is-clear') : '';
                // Die ganze Karte oeffnet die Person: der Namenslink spannt sich per CSS
                // ueber die Karte (.card-link). Der "›"-Knopf daneben war die fuenfte Form
                // derselben Geste (Benutzer: Chevron, Tarife: Akkordeon, Garagen: Text).
                return el('div', { class: 'card pcard card-link' + stateCls, ...entryOf('/persons/' + p.id) },
                    el('div', { class: 'card-row' },
                        el('div', { class: 'person-identity', style: 'flex:1' },
                            el('h3', {}, el('a', { class: 'record-link', href: '#/persons/' + p.id }, personName(p)), ' ', p.has_flat_rate ? el('span', { class: 'badge badge-active', title: 'Pauschale' }, 'Pauschale') : null),
                            el('div', { class: 'card-meta' }, [p.email, p.phone].filter(Boolean).join(' · ') || 'keine Kontaktdaten')),
                        el('div', { class: 'row-side' },
                            known ? el('div', { class: 'pcard__status' },
                                owes
                                    ? el('span', { class: 'pcard__owe', title: 'Offener Saldo' }, eur(bal))
                                    : el('span', { class: 'pcard__paid', title: 'Keine offenen Beträge' }, 'Bezahlt'),
                                overdueByPerson[p.id] ? el('span', { class: 'badge', style: 'background:var(--danger);color:#fff;margin-top:.25rem', title: 'Überfällige Rechnung' }, overdueByPerson[p.id] + ' Tg. überfällig') : null) : null,
                            el('div', { class: 'card-actions' },
                                // Anonymisierte Stammdaten bleiben im Dialog schreibgeschützt.
                                canManage() && el('button', { class: 'btn btn-ghost btn-sm', title: personName(p) + ' bearbeiten', 'aria-label': personName(p) + ' bearbeiten', onclick: () => personForm(p) }, icon('edit')),
                                // Anonymisieren und Löschen stehen in der Gefahrenzone der
                                // Personenbearbeitung, getrennt von den täglichen Aktionen.
                            )),
                        cardChev()));
            },
        });
    };

    // Doppeleintrag-Hinweis: fragt eine eigene, genaue Prüfung (gleicher Name, gleiche
    // E-Mail oder Telefonnummer, gleiches Kennzeichen). Vorher lief er über die Suche der
    // Befehlspalette; die ist absichtlich unscharf und meldete beim Bearbeiten von
    // „Günter Kitzmüller“ einen „Wolfgang Atzmüller“. Das bearbeitete Objekt schließt
    // der Server über exclude aus.
    function attachDuplicateWarning(body, { path, fields, params }) {
        const region = el('div', { class: 'duplicate-warning', role: 'status', 'aria-live': 'polite', hidden: true });
        body.append(region);
        let sequence = 0;
        const check = async () => {
            const mySequence = ++sequence;
            const query = new URLSearchParams();
            Object.entries(params()).forEach(([key, value]) => { const v = String(value ?? '').trim(); if (v) query.set(key, v); });
            if (![...query.keys()].some((key) => key !== 'exclude')) { region.hidden = true; region.replaceChildren(); return; }
            try {
                const results = await api.get(path + '?' + query.toString());
                if (mySequence !== sequence) return;
                const matches = (results || []).slice(0, 3);
                region.replaceChildren();
                if (!matches.length) { region.hidden = true; return; }
                region.hidden = false;
                region.append(el('strong', {}, matches.length === 1 ? 'Möglicher Doppeleintrag' : 'Mögliche Doppeleinträge'),
                    el('p', {}, 'Bitte kurz prüfen. Speichern bleibt weiterhin möglich.'));
                const links = el('div', { class: 'duplicate-links' });
                matches.forEach((match) => links.append(el('a', { href: match.url, target: '_blank', rel: 'noopener' },
                    el('span', {}, match.label), el('small', {}, match.sub || 'Bestehenden Eintrag prüfen'))));
                region.append(links);
            } catch (error) {
                region.hidden = true;
            }
        };
        fields.forEach((fieldName) => {
            const input = body.querySelector('#f_' + fieldName);
            if (input) input.addEventListener('blur', check);
        });
    }

    async function personForm(existing) {
        await formModal({
            title: existing ? 'Person bearbeiten' : 'Neue Person',
            fields: [
                { name: 'first_name', label: 'Vorname', value: existing?.first_name, anyOf: 'Vor- oder Nachname: eines davon genügt.', anyOfError: 'Vor- oder Nachname angeben' },
                { name: 'last_name', label: 'Nachname', value: existing?.last_name, anyOf: 'Vor- oder Nachname: eines davon genügt.' },
                { name: 'email', label: 'E-Mail', type: 'email', value: existing?.email },
                { name: 'phone', label: 'Telefon', value: existing?.phone },
                { name: 'address', label: 'Adresse', type: 'textarea', value: existing?.address, optional: 'Adresse & Notizen' },
                { name: 'notes', label: 'Notizen', type: 'textarea', value: existing?.notes, optional: 'Adresse & Notizen' },
            ],
            onRender: (body) => {
                if (existing?.anonymized) {
                    body.querySelectorAll('input, textarea').forEach((input) => { input.disabled = true; });
                    $('#modal-submit').disabled = true;
                    $('#modal-submit').style.display = 'none';
                    $('#modal-cancel').textContent = 'Schließen';
                } else {
                    const field = (name) => body.querySelector('#f_' + name)?.value;
                    attachDuplicateWarning(body, {
                        path: '/persons/duplicates', fields: ['first_name', 'last_name', 'email', 'phone'],
                        params: () => ({ first_name: field('first_name'), last_name: field('last_name'), email: field('email'), phone: field('phone'), exclude: existing?.id }),
                    });
                }
                if (!existing || !canManage()) return;
                const dlg = $('#modal');
                body.append(el('div', { class: 'person-danger form-field-wide' },
                    el('div', { class: 'tf-danger-label' }, icon('alert', 13), 'Gefahrenzone'),
                    el('p', { class: 'card-meta' }, existing.anonymized
                        ? 'Die Stammdaten sind anonymisiert. Löschen ist nur möglich, solange keine Rechnungen bestehen.'
                        : 'Löschen entfernt die Person samt Gefährten. Bestehen Rechnungen, bleibt nur Anonymisieren: Stammdaten werden geleert, Belege bleiben erhalten.'),
                    el('div', { class: 'person-danger-actions' },
                        existing.anonymized ? null : el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async (e) => {
                            const btn = e.currentTarget; // steht dieses Formular danach noch?
                            if (await anonymizePerson(existing) && btn.isConnected) dlg.close();
                        } }, icon('userx', 15), ' Anonymisieren (DSGVO)'),
                        el('button', { class: 'btn btn-danger btn-sm', type: 'button', onclick: async (e) => {
                            const btn = e.currentTarget;
                            if (await delPerson(existing, { leave: true }) && btn.isConnected) dlg.close();
                        } }, icon('trash', 15), ' Person löschen'))));
            },
            save: async (data) => {
                if (existing) await api.put('/persons/' + existing.id, data);
                else await api.post('/persons', data);
                toast('Person gespeichert', 'success'); render();
            },
        });
    }
    // leave: von der Personenseite aus aufgerufen — nach dem tatsächlichen Löschen
    // zurück zur Liste, statt eine Seite neu aufzubauen, deren Person es nicht mehr
    // gibt. Ein abgelehntes Löschen (Rechnungen vorhanden) bleibt auf der Seite.
    async function delPerson(p, { leave = false } = {}) {
        const here = location.hash;
        const seq = renderSeq;
        const check = await deleteCheck('/persons/' + p.id);
        if (check === 'busy') return false;
        // Die Vorschau braucht einen Moment. Wer inzwischen woanders war (auch wenn er
        // wieder hier ist: die Ansicht ist dann eine neue), bekommt keine Rückfrage mehr
        // zu der Ansicht, die er verlassen hat.
        // Dieselbe Frage noch einmal, wenn die Rückfrage hinter einer anderen warten musste.
        const sameView = () => seq === renderSeq;
        if (!sameView()) return false;
        if (check && !check.deletable) {
            await deleteBlocked('Person kann nicht gelöscht werden', `„${personName(p)}“`, check.reason || 'Der Server lehnt das Löschen ab.', sameView);
            return false;
        }
        // Die Rückfrage nennt, WAS mitgeht: jedes Gefährt mit Bezeichnung und Kennzeichen.
        // Ohne Vorschau (Zeitüberschreitung, Fehler) gibt es keine geprüfte Liste. Das
        // sagt die Rückfrage dann auch, statt eine Zusage zu machen, die nicht gilt.
        let message = `„${personName(p)}“ und alle zugehörigen Gefährte werden gelöscht.\n\n`
            + 'Welche das sind, ließ sich gerade nicht prüfen. Gelöscht werden alle Gefährte, die der Person im Moment des Löschens zugeordnet sind.';
        const list = check && Array.isArray(check.vehicles) ? check.vehicles : null;
        if (list && !list.length) message = `„${personName(p)}“ wird gelöscht. Es sind keine Gefährte zugeordnet.`;
        else if (list) {
            // Alle, nicht nur die ersten: bestätigt wird genau diese Liste (der Dialog rollt).
            const shown = list.map((v) => '• ' + ([v.label, v.license_plate].filter(Boolean).join(' · ') || 'Gefährt ohne Bezeichnung'));
            message = `„${personName(p)}“ und ${list.length === 1 ? 'das zugehörige Gefährt werden' : 'alle ' + list.length + ' zugehörigen Gefährte werden'} gelöscht:\n` + shown.join('\n');
        }
        return deleteWithUndo('Person löschen?', message, '/persons/' + p.id,
            // Neu aufgebaut wird nur diese Route: wer während des Rückgängig-Fensters
            // weitergegangen ist, behält seine neue Ansicht samt Arbeit. Hier zählt die
            // Route, nicht die Ansicht von vorhin: wurde sie inzwischen neu aufgebaut, zeigte
            // sie den Eintrag sonst weiter, obwohl er gelöscht ist.
            (deleted) => { if (location.hash !== here) return; if (leave && deleted) navigate('persons'); else render(); },
            // Der Server löscht nur, solange genau die gezeigten Gefährte dazugehören.
            { valid: sameView, body: list ? { expect_vehicle_ids: list.map((v) => v.id) } : undefined });
    }

    // DSGVO Art. 17, wenn Löschen nicht geht: sobald Rechnungen an einer Person
    // hängen, lehnt der Server das Löschen ab (FK-RESTRICT + Aufbewahrungspflicht).
    // Anonymisieren leert stattdessen den Stammsatz und lässt die Belege stehen.
    // Bewusst NICHT über deleteWithUndo: ein Rückgängig-Knopf wäre hier eine
    // Lüge — die Daten sind nach dem OK unwiederbringlich weg.
    async function anonymizePerson(p) {
        const ok = await confirmDialog('Person anonymisieren?',
            `Name, E-Mail, Telefon, Adresse und Notiz von „${personName(p)}“ werden unwiderruflich gelöscht. `
            + 'Gefährte, Zahlungen und Rechnungen bleiben erhalten — Belege sind sieben Jahre '
            + 'aufbewahrungspflichtig und dürfen nicht verändert werden. Nicht umkehrbar.',
            'Anonymisieren');
        if (!ok) return;
        try {
            const result = await api.post('/persons/' + p.id + '/anonymize', {});
            const retained = result?.retained_legacy;
            if (retained && (retained.signatures || retained.attachments)) {
                toast(`Person anonymisiert. Historische Zuordnung prüfen: ${retained.signatures} Unterschriften, ${retained.attachments} Anhänge.`, 'warn');
            } else {
                toast('Person anonymisiert · Belege bleiben erhalten', 'success');
            }
            render();
            return true;
        } catch (e) {
            toast(e.message || 'Anonymisieren fehlgeschlagen', 'error');
        }
    }

    // Import dialog: offer an example-file download or pick a CSV to import.
    // CSV-Import (Personen, und seit Ausbau 9 auch Gefährte). Ein Dialog für beide:
    // Beispiel-Datei holen, Datei wählen, Ergebnis lesen. Fehlerhafte Zeilen werden
    // mit Zeilennummer aufgelistet, damit man sie in der Datei findet.
    const IMPORT_KINDS = {
        persons: { title: 'Personen importieren', endpoint: '/import/persons', template: 'parkrr-personen-vorlage.csv',
            help: 'CSV mit den Spalten vorname, nachname, email, telefon, adresse (optional notiz). Trennzeichen ; oder , — erste Zeile ist die Kopfzeile. Doppelte E-Mails und ungültige Zeilen werden übersprungen.' },
        vehicles: { title: 'Gefährte importieren', endpoint: '/import/vehicles', template: 'parkrr-gefaehrte-vorlage.csv',
            help: 'CSV mit email oder person, kategorie (Name des Tarifs) und beginn; optional bezeichnung, kennzeichen, ende, abrechnung, preis, status, länge, breite, höhe, ladebedarf, notiz. Personen müssen schon angelegt sein. Ein Kennzeichen, das es schon gibt, wird übersprungen.' },
    };
    async function importCsvDialog(kind) {
        const cfg = IMPORT_KINDS[kind];
        const csvIn = el('input', { type: 'file', accept: '.csv,text/csv', style: 'display:none' });
        csvIn.addEventListener('change', async () => {
            const f = csvIn.files[0];
            csvIn.value = '';
            if (!f) return;
            const fd = new FormData();
            fd.append('file', f);
            let res;
            try {
                res = await api.upload(cfg.endpoint, fd);
            } catch (e) {
                toast('Import fehlgeschlagen: ' + (e.message || e), 'error');
                return;
            }
            // Report the result first, then close — a close/render hiccup must not
            // be surfaced as an import failure.
            const parts = [res.imported + ' importiert'];
            if (res.skipped) parts.push(res.skipped + ' übersprungen');
            if (res.failed) parts.push(res.failed + ' fehlerhaft');
            toast(parts.join(' · '), res.failed ? 'error' : 'success');
            $('#modal-cancel').click();
            render();
            if (res.failed && Array.isArray(res.errors) && res.errors.length) {
                contentModal('Nicht importierte Zeilen', (body) => {
                    body.append(el('p', { class: 'card-meta', style: 'margin-top:0' }, res.imported + ' Zeilen wurden übernommen. Diese ' + res.failed + ' nicht:'),
                        el('ul', { class: 'import-errors' }, ...res.errors.map((er) => el('li', {}, el('b', {}, 'Zeile ' + er.row + ': '), er.message))),
                        res.failed > res.errors.length ? el('p', { class: 'card-meta' }, 'Weitere ' + (res.failed - res.errors.length) + ' Zeilen sind ebenfalls fehlerhaft.') : null);
                });
            }
        });
        await formModal({
            title: cfg.title,
            submitLabel: 'Schließen',
            fields: [],
            onRender: (body) => {
                body.append(el('p', { class: 'muted', style: 'margin-top:0;font-size:var(--text-base)' }, cfg.help));
                body.append(el('div', { class: 'btn-row', style: 'gap:.5rem;flex-wrap:wrap;margin-top:.3rem' },
                    el('a', { class: 'btn btn-ghost btn-sm', href: '/api' + cfg.endpoint + '/template', download: cfg.template }, icon('download', 14), ' Beispiel-Datei'),
                    el('button', { type: 'button', class: 'btn btn-primary btn-sm', onclick: () => csvIn.click() }, icon('upload', 14), ' Datei wählen …'),
                    csvIn));
            },
            save: null,
        });
    }
    const importPersonsDialog = () => importCsvDialog('persons');

    // Absolute, copy-paste-able URL: the backend returns an absolute link when
    // PARKRR_PUBLIC_BASE_URL is set, otherwise a relative "/#/portal/…" that we
    // resolve against the current origin so it can be shared as-is.
    const absLink = (link) => (link && link.startsWith('/')) ? location.origin + link : link;

    // Self-service access management for a person: create links (chosen duration,
    // optional e-mail), list all links with usage stats, revoke them singly or all.
    async function portalLinkFor(personId) {
        await formModal({
            title: 'Self-Service-Zugänge',
            submitLabel: 'Schließen',
            fields: [],
            onRender: async (body) => {
                // ---- create a new link ----
                const create = el('div', { class: 'card', style: 'padding:.75rem;margin-bottom:.6rem' },
                    el('div', { class: 'sec-eyebrow', style: 'margin-bottom:.4rem' }, 'Neuen Zugang erstellen'));
                const dur = el('select', { style: 'font:inherit;padding:.3rem .5rem' },
                    ...[[7, '7 Tage'], [30, '30 Tage'], [90, '90 Tage'], [180, '180 Tage'], [365, '1 Jahr']].map(([v, l]) => {
                        const o = el('option', { value: String(v) }, l); if (v === 30) o.selected = true; return o;
                    }));
                const ctl = el('div', { class: 'btn-row', style: 'gap:.6rem;flex-wrap:wrap;align-items:center' },
                    el('label', { style: 'font-size:var(--text-base)' }, 'Gültigkeit ', dur));
                let sendChk = null;
                if (state.capabilities.mail) {
                    sendChk = el('input', { type: 'checkbox' });
                    ctl.append(el('label', { style: 'font-size:var(--text-base);display:inline-flex;align-items:center;gap:.3rem' }, sendChk, 'per E-Mail'));
                }
                const createBtn = el('button', { type: 'button', class: 'btn btn-primary btn-sm' }, '+ Link erzeugen');
                ctl.append(createBtn);
                const fresh = el('div', { style: 'margin-top:.5rem' });
                create.append(ctl, fresh);
                body.append(create);

                // ---- existing links ----
                body.append(el('div', { class: 'sec-eyebrow', style: 'margin:.2rem 0 .3rem' }, 'Bestehende Zugänge'));
                const listWrap = el('div');
                body.append(listWrap,
                    el('p', { class: 'muted', style: 'font-size:var(--text-sm);margin-top:.5rem' },
                        'Der Link ist aus Sicherheitsgründen nur einmal beim Erstellen sichtbar. Bestehende Zugänge lassen sich einsehen und widerrufen.'));

                async function refresh() {
                    listWrap.innerHTML = '';
                    let links = [];
                    try { links = (await api.get('/persons/' + personId + '/portal-links')) || []; }
                    catch (e) { listWrap.append(el('p', { class: 'muted' }, 'Konnte nicht geladen werden.')); return; }
                    if (!links.length) { listWrap.append(el('p', { class: 'muted', style: 'font-size:var(--text-base)' }, 'Noch keine Zugänge.')); return; }
                    links.forEach((l) => listWrap.append(portalLinkRow(l, refresh)));
                    if (links.filter((l) => l.status === 'aktiv').length > 1) {
                        listWrap.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', style: 'margin-top:.4rem',
                            onclick: async () => { if (!await confirmDialog('Alle Zugänge widerrufen?', 'Alle aktiven Self-Service-Links dieser Person werden ungültig.', 'Widerrufen')) return; try { await api.post('/persons/' + personId + '/portal-link/revoke', {}); toast('Alle widerrufen', 'success'); refresh(); } catch (e) { toast(e.message, 'error'); } } }, 'Alle widerrufen'));
                    }
                }

                createBtn.onclick = async () => {
                    createBtn.disabled = true;
                    try {
                        const send = !!(sendChk && sendChk.checked);
                        const r = await api.post('/persons/' + personId + '/portal-link', { days: Number(dur.value), send });
                        const url = absLink(r.link);
                        fresh.innerHTML = '';
                        const inp = el('input', { type: 'text', readonly: 'readonly', value: url, style: 'width:100%;font-size:var(--text-sm)', onclick: (e) => e.currentTarget.select() });
                        fresh.append(el('label', { style: 'font-size:var(--text-sm)' }, 'Neuer Link (nur jetzt sichtbar)'), inp,
                            el('button', { type: 'button', class: 'btn btn-ghost btn-sm', style: 'margin-top:.35rem',
                                onclick: async () => { try { await navigator.clipboard.writeText(url); toast('Link kopiert', 'success'); } catch (_) { inp.select(); toast('Bitte manuell kopieren', 'error'); } } }, 'Kopieren'));
                        if (send) toast(r.emailed ? 'Link erstellt & per E-Mail gesendet' : (r.has_email ? 'Link erstellt · E-Mail nicht gesendet (Basis-URL fehlt?)' : 'Link erstellt · kein E-Mail-Kontakt'), r.emailed ? 'success' : 'error');
                        else toast('Link erstellt', 'success');
                        refresh();
                    } catch (e) { toast(e.message || 'Fehler', 'error'); }
                    finally { createBtn.disabled = false; }
                };

                await refresh();
            },
            save: null,
        });
    }

    function portalLinkRow(l, refresh) {
        const created = new Date(l.created_at).toLocaleDateString('de-DE');
        const exp = new Date(l.expires_at).toLocaleDateString('de-DE');
        const used = l.last_used_at ? ('zuletzt ' + fmtDateTime(l.last_used_at)) : 'nie genutzt';
        const badge = el('span', { class: 'badge' + (l.status === 'aktiv' ? ' badge-active' : ''),
            style: l.status === 'aktiv' ? '' : 'background:var(--muted);color:#fff' }, l.status);
        return el('div', { class: 'pay-row card' },
            el('div', { class: 'pay-main' },
                el('div', { class: 'pay-method' }, 'gültig bis ' + exp, ' ', badge),
                el('div', { class: 'pay-date' }, 'erstellt ' + created + ' · ' + used + (l.created_by ? ' · ' + esc(l.created_by) : ''))),
            (l.status === 'aktiv') ? el('button', { class: 'btn btn-ghost btn-sm', title: 'Widerrufen', 'aria-label': 'Zugang widerrufen',
                onclick: async () => { if (!await confirmDialog('Zugang widerrufen?', 'Dieser Link wird sofort ungültig.', 'Widerrufen')) return; try { await api.post('/portal-links/' + l.id + '/revoke', {}); toast('Widerrufen', 'success'); refresh(); } catch (e) { toast(e.message, 'error'); } } }, 'Widerrufen') : null);
    }

    // ---------- PERSON DETAIL ----------
    // Datei-Anhänge (Hundert 57): eine Karte für Person UND Gefährt. ownerPath ist
    // '/persons/<id>' bzw. '/vehicles/<id>'. Nachgeladen; Upload mit demselben
    // Fortschritts-XHR wie die Fotos.
    function attachmentsCard(ownerPath) {
        const card = el('div', { class: 'card' });
        const head = el('div', { class: 'page-head' }, el('h3', {}, 'Anhänge'));
        const listEl = el('div', {});
        const prog = el('span', { class: 'upl-progress', role: 'progressbar', 'aria-label': 'Anhang-Upload', 'aria-valuemin': '0', 'aria-valuemax': '100', hidden: true }, el('i', {}));
        const reload = async () => {
            listEl.innerHTML = '';
            let items = [];
            try { items = await api.get(ownerPath + '/attachments'); } catch (e) { listEl.append(el('p', { class: 'muted' }, 'Anhänge konnten nicht geladen werden.')); return; }
            if (!items.length) { listEl.append(el('p', { class: 'muted' }, 'Keine Anhänge.')); return; }
            items.forEach((a) => {
                const row = el('div', { class: 'att-row', ...entryOf('/attachments/' + a.id) },
                    el('span', { class: 'att-ic' }, icon(a.content_type === 'application/pdf' ? 'receipt' : 'camera', 15)),
                    el('a', { class: 'att-name', href: '/api/attachments/' + a.id, download: '' }, esc(a.filename || ('Anhang #' + a.id))),
                    el('span', { class: 'att-meta' }, Math.max(1, Math.round(a.byte_size / 1024)) + ' KB · ' + new Date(a.created_at).toLocaleDateString('de-DE')));
                if (canManage()) row.append(el('button', { class: 'btn btn-ghost btn-sm', title: (a.filename || 'Anhang') + ' löschen', 'aria-label': (a.filename || 'Anhang') + ' löschen',
                    onclick: () => deleteWithUndo('Anhang löschen?', `„${a.filename || 'Anhang'}" wird dauerhaft entfernt.`, '/attachments/' + a.id, () => reload()) }, icon('trash', 14)));
                listEl.append(row);
            });
        };
        if (canManage()) {
            const fileIn = el('input', { type: 'file', accept: 'application/pdf,image/jpeg,image/png', style: 'display:none' });
            fileIn.addEventListener('change', async () => {
                const f = fileIn.files[0];
                if (!f) return;
                // Vorher pruefen, wie es der DXF-Import laengst tut: der globale
                // Body-Deckel der Middleware greift VOR dem Handler, also auch vor
                // dessen freundlicher Meldung. Ein 12-MB-Scan brach damit als nackte
                // Absage ab, statt zu sagen, was zu klein zu machen ist.
                if (f.size > 8 * 1024 * 1024) {
                    toast('Datei ist zu groß (max. 8 MB)', 'error');
                    fileIn.value = '';
                    return;
                }
                const bar = prog.querySelector('i');
                const show = (frac) => { prog.hidden = false; if (bar) bar.style.width = Math.round(frac * 100) + '%'; prog.setAttribute('aria-valuenow', String(Math.round(frac * 100))); };
                try {
                    show(0);
                    const fd = new FormData(); fd.append('file', f, f.name);
                    await uploadWithProgress(ownerPath + '/attachments', fd, show);
                    toast('Anhang hochgeladen', 'success');
                    prog.hidden = true; fileIn.value = '';
                    reload();
                } catch (e) { toast(e.message, 'error'); prog.hidden = true; }
            });
            head.append(el('button', { class: 'btn-sect', onclick: () => fileIn.click() }, '+ Anhang'), prog, fileIn);
        }
        card.append(head, listEl);
        reload();
        return card;
    }

    routes.person = async (page, id) => {
        if (isHall()) { await hallPersonView(page, id); return; }
        await refreshLookups();
        const stats = await api.get('/persons/' + id + '/stats');
        const person = state.persons.find((p) => p.id === Number(id));
        // Load all billing reads together and let a failure propagate to the route's
        // error handling — a failed read must not masquerade as "no data" (which would
        // hide real records and invite writes against a wrong picture). `|| []` only
        // covers an empty body, never an error.
        const [vehicles, charges, paymentsR, invoicesR] = await Promise.all([
            api.get('/vehicles?person_id=' + id), api.get('/charges?person_id=' + id),
            api.get('/persons/' + id + '/payments'), api.get('/persons/' + id + '/invoices'),
        ]);
        const payments = paymentsR || [];
        const invoices = invoicesR || [];
        const recs = stats.recurring_charges || [];
        // Per-vehicle summary of bound extra costs (one-off total + recurring
        // accrued), surfaced on the vehicle cards and their Pauschale nesting.
        const chargeByVeh = {};
        const addBoundCharge = (vid, amt) => {
            if (vid == null) return;
            const e = chargeByVeh[vid] || (chargeByVeh[vid] = { sum: 0, count: 0 });
            e.sum += Number(amt) || 0; e.count += 1;
        };
        charges.forEach((c) => addBoundCharge(c.vehicle_id, c.total));
        recs.forEach((rc) => addBoundCharge(rc.vehicle_id, rc.accrued));
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' },
            el('button', { class: 'back-btn', onclick: () => navigate('persons'), 'aria-label': 'Zurück' }, '‹'),
            el('h2', { style: 'margin:0;flex:1' }, stats.person_name || 'Person'),
            canManage() && person && el('button', { class: 'btn btn-ghost', type: 'button', onclick: () => personForm(person) }, icon('edit', 15), ' Bearbeiten'),
            canManage() ? el('button', { class: 'btn btn-ghost btn-sm', title: 'Read-only Kundenzugang (Magic-Link)', onclick: () => portalLinkFor(id) }, icon('mail', 15), ' Self-Service') : null));

        // Personendaten in einer Zeile unter dem Namen: wie viel läuft, seit wann.
        const activeCount = vehicles.filter((v) => !v.archived && (v.status === 'stored' || v.status === 'reserved')).length;
        const firstStart = vehicles.map((v) => String(v.start_date || '').slice(0, 10)).filter(Boolean).sort()[0];
        page.append(el('p', { class: 'person-meta' },
            el('span', {}, activeCount ? activeCount + (activeCount === 1 ? ' aktives Gefährt' : ' aktive Gefährte') : 'kein aktives Gefährt'),
            firstStart ? el('span', {}, firstStart <= today()
                ? 'Kundschaft seit ' + MONTH_NAMES[Number(firstStart.slice(5, 7)) - 1] + ' ' + firstStart.slice(0, 4)
                : 'neu, erste Ankunft am ' + fmtDate(firstStart)) : null));

        // Hallenblick: der Saldo als EIN Ganzes — die offenen Rechnungen, älteste zuerst
        // (so ordnet die Zahlungserfassung standardmäßig zu), dann der noch nicht
        // verrechnete Rest — und darunter die Gleichung, aus der er entsteht. Alle Beträge
        // kommen vom Server: balance und invoiced_open aus /stats, open_amount je Rechnung.
        const owed = stats.balance > 0.005;
        const balCard = el('section', { class: 'card bal-card', 'aria-labelledby': 'bal-l' },
            el('div', { class: 'bal-hero-label', id: 'bal-l' }, 'Offener Saldo'),
            el('div', { class: 'bal-hero-row' },
                el('div', { class: 'bal-hero-num ' + (owed ? 'is-owed' : 'is-clear') }, eur(stats.balance)),
                owed && canBill() ? el('button', { class: 'btn btn-primary', type: 'button', onclick: () => paymentForm(id, stats) }, 'Zahlung erfassen') : null),
            el('div', { class: 'bal-hero-sub' }, 'Stand heute · Aufgelaufen − Eingegangen'));
        const openInvoices = invoices.filter((iv) => invOpen(iv) && (Number(iv.open_amount) || 0) > 0.005)
            .sort((a, b) => String(a.issued_on).localeCompare(String(b.issued_on)) || a.id - b.id);
        const cents = (v) => Math.round((Number(v) || 0) * 100);
        const openCents = openInvoices.reduce((sum, iv) => sum + cents(iv.open_amount), 0);
        const serverOpen = cents(stats.invoiced_open), restCents = cents(stats.balance) - serverOpen;
        if (owed && openCents === serverOpen && restCents >= 0) {
            const parts = openInvoices.map((iv) => ({ cents: cents(iv.open_amount), late: invOverdue(iv), iv }));
            if (restCents > 0) parts.push({ cents: restCents, rest: true });
            balCard.append(el('div', { class: 'cbar', 'aria-hidden': 'true' }, ...parts.map((p) =>
                el('span', { class: 'cb ' + (p.rest ? 'cb-rest' : 'cb-inv') + (p.late ? ' is-late' : ''), style: 'flex:' + p.cents + ' 1 0' }))));
            const legend = el('ul', { class: 'cleg', 'aria-label': 'Zusammensetzung des offenen Saldos' });
            parts.forEach((p) => legend.append(el('li', {},
                el('span', { class: 'cleg-key ' + (p.rest ? 'cb-rest' : 'cb-inv') + (p.late ? ' is-late' : ''), 'aria-hidden': 'true' }),
                p.rest
                    ? el('span', { class: 'cleg-t' }, 'Noch nicht verrechnet', el('small', {}, 'aufgelaufen, aber in keiner offenen Rechnung'))
                    : el('a', { class: 'cleg-t', href: '#/invoices/' + p.iv.id }, 'Rechnung ' + p.iv.number,
                        el('small', {}, p.iv.due_on ? (p.late ? 'überfällig seit ' : 'fällig am ') + fmtDate(p.iv.due_on) : 'offen',
                            p.iv.status === 'teilbezahlt' ? ' · Rest von ' + eur(p.iv.total) : '')),
                el('b', {}, eur(p.cents / 100)))));
            balCard.append(legend);
            if (parts.length > 1) balCard.append(el('p', { class: 'card-meta cleg-note' }, 'Zahlungen begleichen standardmäßig die ältesten offenen Posten zuerst, von links nach rechts.'));
        } else if (owed && openCents > 0 && openCents !== serverOpen) {
            balCard.append(el('p', { class: 'card-meta' }, 'Offene Rechnungen: ' + eur(openCents / 100) + '.'));
        } else if (owed && restCents < 0) {
            // Mehr offen fakturiert als der Saldo: Zahlungen, die noch keiner Rechnung zugeordnet sind.
            balCard.append(el('p', { class: 'card-meta' }, 'Offene Rechnungen ' + eur(serverOpen / 100)
                + ' – mehr als der Saldo, weil Zahlungen noch keiner Rechnung zugeordnet sind.'));
        }
        // Die Gleichung: Bestandteile, die genau den Saldo ergeben. USt (nur fakturiert)
        // und Pauschale-Zahlungen (nur wenn genutzt) erscheinen nur, wenn es sie gibt.
        // "Eingegangen" = erfasste Zahlungen (stats.total_paid = PaymentsTotal). "Bezahlt"
        // heisst in Parkrr die Markierung auf den Karten — zwei Wahrheiten, zwei Wörter.
        const fig = (label, value, op, cls = '') => [op ? el('span', { class: 'fig-op' }, op) : null,
            el('div', { class: 'fig' + cls }, el('div', { class: 'fig-l' }, label), el('div', { class: 'fig-v' }, eur(value)))];
        const figs = [...fig('Miete', stats.total_accrued), ...fig('Zusatzkosten', stats.total_charges, '+')];
        if ((stats.invoiced_tax || 0) > 0.005) figs.push(...fig('USt (fakturiert)', stats.invoiced_tax, '+'));
        figs.push(...fig('Eingegangen', stats.total_paid, '−', ' is-paid'));
        if ((stats.period_paid || 0) > 0.005) figs.push(...fig('Pauschale-Zahlung', stats.period_paid, '−', ' is-paid'));
        figs.push(...fig('Saldo', stats.balance, '=', ' is-total'));
        balCard.append(el('div', { class: 'bal-figs' }, ...figs.filter(Boolean)));
        page.append(balCard);

        // flat-rate agreements (Pauschalen). Per-vehicle coverage badges/payment
        // come from the backend (v.flat_rate_covered / v.uncovered_cost).
        const ags = stats.agreements || [];
        if (canBill() || ags.length) {
            // A Pauschale only moves to the archive once it has ended AND is fully
            // paid — an ended-but-unpaid agreement stays visible so the open payment
            // isn't hidden. "Fully paid" uses the same invoice-aware state as the
            // progress bar (agreementPaid().done), so a Pauschale settled through a
            // paid Rechnung archives too — not only ones cleared via the paid flags.
            const ended = (a) => agreementPaid(a).done && a.end_date && a.end_date.slice(0, 10) <= today();
            const activeAg = ags.filter((a) => !ended(a));
            const endedAg = ags.filter(ended);
            const frCard = el('div', { class: 'card' });
            // Badge counts the rows actually shown here (active); ended ones sit in
            // their own "Beendete Pauschalen" section with its own count.
            frCard.append(el('div', { class: 'card-row', style: 'align-items:baseline' },
                el('div', { class: 'sec-group' },
                    el('h3', { class: 'sec-eyebrow' }, 'Pauschalen'),
                    activeAg.length ? el('span', { class: 'sec-count' }, activeAg.length) : null),
                canBill() ? el('button', { class: 'btn-sect', type: 'button', onclick: () => agreementForm(id, vehicles) }, '+ Pauschale') : null));
            if (!ags.length) frCard.append(el('div', { class: 'card-meta', style: 'margin-top:.3rem' }, 'Keine Pauschale – Abrechnung je Gefährt.'));
            else activeAg.forEach((a) => frCard.append(agreementRow(id, a, vehicles, chargeByVeh)));
            if (activeAg.length === 0 && ags.length) frCard.append(el('div', { class: 'card-meta', style: 'margin-top:.3rem' }, 'Keine laufende Pauschale.'));
            if (endedAg.length) {
                const det = persistDetails('person-ag-archive-' + id, 'archive-section', 'Beendete Pauschalen (' + endedAg.length + ')', false);
                endedAg.forEach((a) => det.append(agreementRow(id, a, vehicles, chargeByVeh)));
                frCard.append(det);
            }
            page.append(frCard);
        }

        // Standalone vehicles only — vehicles bound to a Pauschale are shown nested
        // under their Pauschale above, not here. Active first; archived collapsed.
        const standalone = vehicles.filter((v) => !v.flat_rate_covered);
        const activeVeh = standalone.filter((v) => !v.archived);
        const archivedVeh = standalone.filter((v) => v.archived);
        const vh = el('div', { class: 'page-head section-head' },
            el('div', { class: 'sec-group' }, el('h3', { class: 'sec-eyebrow' }, 'Einzelne Gefährte'),
                activeVeh.length ? el('span', { class: 'sec-count' }, activeVeh.length) : null));
        // Ein Stil für alle Abschnitts-"Hinzufügen" (wie "+ Anhang", "+ Foto"): vorher
        // standen fünf gefüllte Hauptknöpfe, ein Geister- und ein Textknopf auf einer Seite.
        if (canManage()) vh.append(el('button', { class: 'btn-sect', type: 'button', onclick: () => vehicleForm(null, id, null, stats.person_name) }, '+ Gefährt'));
        page.append(vh);
        if (!activeVeh.length) page.append(el('p', { class: 'muted' }, 'Keine einzeln abgerechneten Gefährte.'));
        else activeVeh.forEach((v) => page.append(vehicleCard(v, { linkable: true, chargeInfo: chargeByVeh[v.id] })));
        if (archivedVeh.length) {
            const det = persistDetails('person-archive-' + id, 'archive-section', 'Archiv (' + archivedVeh.length + ')', false);
            archivedVeh.forEach((v) => det.append(vehicleCard(v, { linkable: true, chargeInfo: chargeByVeh[v.id] })));
            page.append(det);
        }

        // Zusatzkosten: one section for both — recurring as accruing cards on top,
        // one-off as rows below. The "+ Position" dialog chooses the billing type.
        const chCount = charges.length + recs.length;
        const ch = el('div', { class: 'page-head section-head' },
            el('div', { class: 'sec-group' }, el('h3', { class: 'sec-eyebrow' }, 'Zusatzkosten'),
                chCount ? el('span', { class: 'sec-count' }, chCount) : null));
        if (canBill()) ch.append(el('button', { class: 'btn-sect', type: 'button', onclick: () => chargeForm(id, null, stats.person_name) }, '+ Position'));
        page.append(ch);
        if (!chCount) page.append(el('p', { class: 'muted' }, 'Keine Zusatzkosten.'));
        else {
            recs.forEach((rc) => page.append(recurringRow(id, rc)));
            if (charges.length) page.append(financeList(charges));
        }

        // Zahlungen (recorded money-in). A dedicated log + Kontoauszug, separate
        // from the per-item "bezahlt" toggle above. The Saldo uses these payments
        // (Balance = owed − received, stats.go), not the toggles.
        const activePayments = payments.filter((p) => !p.reversed).length; // count excludes storniert, like the money figures
        const pz = el('div', { class: 'page-head section-head' },
            el('div', { class: 'sec-group' }, el('h3', { class: 'sec-eyebrow' }, 'Zahlungen'),
                activePayments ? el('span', { class: 'sec-count' }, activePayments) : null));
        if (canBill()) pz.append(el('button', { class: 'btn-sect', type: 'button', onclick: () => paymentForm(id, stats) }, '+ Zahlung'));
        page.append(pz);
        const kontoCard = el('div', { class: 'card konto' },
            kontoFig('Eingegangen ' + stats.year, eur(stats.payments_year), 'in'),
            kontoFig('Eingegangen gesamt', eur(stats.payments_total), ''));
        if ((Number(stats.credit) || 0) > 0.005) {
            kontoCard.append(kontoFig('Guthaben', eur(stats.credit), 'in'));
        }
        page.append(kontoCard);
        if ((Number(stats.credit) || 0) > 0.005 && canBill()) {
            page.append(el('div', { class: 'card-row', style: 'margin:-.3rem 0 .2rem;align-items:center;gap:.5rem' },
                el('div', { class: 'card-meta', style: 'flex:1' }, 'Guthaben ' + eur(stats.credit) + ' verfügbar.'),
                el('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => applyCredit(id, e.currentTarget) }, 'Guthaben anrechnen')));
        }
        if (!payments.length) page.append(el('p', { class: 'muted' }, 'Noch keine Zahlungen erfasst.'));
        else page.append(collapsibleRows(payments, (p) => paymentRow(p)));

        // Rechnungen (fortlaufend nummeriert, unveränderlich)
        const rz = el('div', { class: 'page-head section-head' },
            el('div', { class: 'sec-group' }, el('h3', { class: 'sec-eyebrow' }, 'Rechnungen'),
                invoices.length ? el('span', { class: 'sec-count' }, invoices.length) : null));
        if (canBill()) rz.append(el('button', { class: 'btn-sect', type: 'button', onclick: (e) => createInvoiceFor(id, e.currentTarget) }, '+ Rechnung'));
        page.append(rz);
        // Ausbau 20: diese Person von automatischen Mahnungen ausnehmen.
        if (canBill()) {
            const pr = state.persons.find((x) => x.id === Number(id));
            const nd = el('input', { type: 'checkbox', id: 'p_no_dunning' }); nd.checked = !!(pr && pr.no_dunning);
            nd.addEventListener('change', async () => {
                try { await api.put('/persons/' + id + '/dunning', { no_dunning: nd.checked }); if (pr) pr.no_dunning = nd.checked; toast(nd.checked ? 'Keine automatischen Mahnungen mehr' : 'Automatische Mahnungen wieder an', 'success'); }
                catch (e) { nd.checked = !nd.checked; toast(e.message || 'Nicht gespeichert', 'error'); }
            });
            page.append(el('label', { class: 'switch person-no-dunning' }, nd, el('span', { class: 'track' }), el('span', {}, 'Nicht automatisch mahnen')));
        }
        if (!invoices.length) page.append(el('p', { class: 'muted' }, 'Noch keine Rechnungen. „+ Rechnung" erstellt eine aus den offenen Einzelposten.'));
        else {
            // Nach Jahr gruppiert, neuestes zuerst. Das laufende Jahr und jedes Jahr mit
            // offener Rechnung bleiben sichtbar; abgeschlossene Jahre stehen eingeklappt
            // mit Anzahl, Summe und „nichts offen“ (Zustand gemerkt).
            const byYear = new Map();
            invoices.slice().sort((a, b) => String(b.issued_on).localeCompare(String(a.issued_on)) || b.id - a.id)
                .forEach((iv) => { const y = String(iv.issued_on || '').slice(0, 4) || '–'; if (!byYear.has(y)) byYear.set(y, []); byYear.get(y).push(iv); });
            const thisYear = String(new Date().getFullYear());
            [...byYear.entries()].forEach(([year, list], index) => {
                const live = list.filter((iv) => !invDocDead(iv));
                const nOpen = list.filter((iv) => invOpen(iv)).length;
                const sum = live.reduce((s, iv) => s + cents(iv.total), 0) / 100;
                const meta = list.length + (list.length === 1 ? ' Rechnung' : ' Rechnungen') + ' · ' + eur(sum) + ' · ' + (nOpen ? nOpen + ' offen' : 'nichts offen');
                if (index === 0 || year === thisYear || nOpen) {
                    page.append(el('div', { class: 'inv-year' }, el('p', { class: 'inv-year-h' }, el('span', {}, year), el('span', { class: 'muted' }, meta)),
                        collapsibleRows(list, (iv) => invoiceRow(iv))));
                } else {
                    const det = persistDetails('person-inv-' + id + '-' + year, 'inv-year-fold', el('span', { class: 'inv-year-h' }, el('span', {}, year), el('span', { class: 'muted' }, meta)), false, { remember: true });
                    list.forEach((iv) => det.append(invoiceRow(iv)));
                    page.append(det);
                }
            });
        }

        // Schlüsselbuch (Ausbau 34): was die Person noch an Zugangsmitteln hat.
        {
            const keyCard = el('div', { class: 'card person-keys', hidden: true }, el('h3', {}, 'Zugangsmittel'));
            page.append(keyCard);
            api.get('/persons/' + id + '/access-media').then((loans) => {
                if (!loans || !loans.length) return;
                keyCard.hidden = false;
                loans.forEach((l) => keyCard.append(el('div', { class: 'balance' },
                    el('span', {}, (ACCESS_KIND_LABEL[l.kind] || l.kind) + ' ' + l.label),
                    el('span', {}, 'seit ' + fmtDate(l.issued_on)))));
                keyCard.append(el('a', { class: 'btn btn-ghost btn-sm', href: '#/keys' }, 'Schlüsselbuch'));
            }).catch(() => { /* optional */ });
        }

        // Anhänge (Hundert 57): Vertrag, Typenschein, Gutachten — beim Datensatz.
        page.append(attachmentsCard('/persons/' + id));

        // Verlauf (Hundert 56): alles, was bei dieser Person passiert ist, in EINEM
        // Strom — statt fünfmal blättern (Zahlungen, Rechnungen, Posten, Status,
        // Übergaben). Nachgeladen, damit die Seite nicht auf die Historie wartet.
        // Verlauf und Statistik eingeklappt (Zustand gemerkt): die Seite war rund
        // 4.800 px lang, beides kam erst nach allen Abschnitten. Die Zeile nennt die Zahl.
        {
            const tlCount = el('span', { class: 'fold-meta' }, 'lädt …');
            const tlFold = persistDetails('person-history', 'card person-fold', el('span', { class: 'fold-sum' }, foldChev(),
                el('h3', { class: 'sec-eyebrow' }, 'Verlauf'), tlCount), false, { remember: true });
            const tlCard = el('div', { class: 'tl-list' });
            tlFold.append(tlCard);
            page.append(tlFold);
            const KIND_ICON = { payment: 'receipt', invoice: 'receipt', charge: 'tag', status: 'car', handover: 'key', agreement: 'check' };
            api.get('/persons/' + id + '/timeline').then((events) => {
                tlCount.textContent = events && events.length ? events.length + (events.length === 1 ? ' Ereignis' : ' Ereignisse') : 'keine Ereignisse';
                if (!events || !events.length) { tlCard.append(el('p', { class: 'muted' }, 'Noch keine Ereignisse.')); return; }
                const rows = events.map((ev) => el('div', { class: 'tl-row' },
                    el('span', { class: 'tl-ic' }, icon(KIND_ICON[ev.kind] || 'log', 14)),
                    el('span', { class: 'tl-text' }, esc(ev.text)),
                    el('span', { class: 'tl-date' }, fmtDate(ev.at))));
                // collapsibleRows erwartet Items+Renderer — hier sind die Zeilen schon gebaut.
                const first = rows.slice(0, 8), rest = rows.slice(8);
                first.forEach((r) => tlCard.append(r));
                if (rest.length) {
                    const more = el('button', { class: 'btn btn-ghost btn-sm' }, rest.length + ' weitere anzeigen');
                    more.addEventListener('click', () => { rest.forEach((r) => tlCard.append(r)); more.remove(); });
                    tlCard.append(more);
                }
            }).catch(() => { tlCount.textContent = 'nicht geladen'; tlCard.append(el('p', { class: 'muted' }, 'Verlauf konnte nicht geladen werden.')); });
        }

        // statistics at the bottom, below the actionable sections
        const chartCard = el('div', { class: 'chart-card' }, el('h3', {}, 'Kosten pro Monat · ' + stats.year));
        chartCard.append(chartBars(stats.monthly_accrued, MONTHS, 'Aufgelaufene Kosten pro Monat'),
            barLegend(stats.monthly_accrued, stats.year, 'Aufgelaufene Kosten'));
        const yearSum = (stats.monthly_accrued || []).reduce((a, b) => a + (Number(b) || 0), 0);
        const statFold = persistDetails('person-stats', 'card person-fold', el('span', { class: 'fold-sum' }, foldChev(),
            el('h3', { class: 'sec-eyebrow' }, 'Kostenstatistik'), el('span', { class: 'fold-meta' }, eur(yearSum) + ' in ' + stats.year)), false, { remember: true });
        statFold.append(chartCard);
        page.append(statFold);
        if (stats.years.length) {
            const yc = el('div', { class: 'chart-card' }, el('h3', {}, 'Kosten pro Jahr'));
            const max = Math.max(...stats.years.map((y) => y.cost), 1);
            // Look up each year's predecessor to show a year-over-year delta.
            const byYear = {};
            stats.years.forEach((y) => { byYear[y.year] = y.cost; });
            const bars = el('div', { class: 'bars' });
            for (const y of stats.years) {
                const prior = byYear[y.year - 1];
                let yoy = null, yoyCls = '';
                if (prior != null && prior > 0) {
                    const pct = Math.round(((y.cost - prior) / prior) * 100);
                    if (pct > 0) { yoy = '▲ +' + pct + ' %'; yoyCls = 'up'; }
                    else if (pct < 0) { yoy = '▼ ' + Math.abs(pct) + ' %'; yoyCls = 'down'; }
                    else { yoy = '± 0 %'; yoyCls = 'flat'; }
                }
                bars.append(el('div', { class: 'bar-row' },
                    el('div', {}, String(y.year)),
                    el('div', { class: 'bar-track' }, el('div', { class: 'bar-fill' + (y.cost > 0 ? '' : ' is-zero'), style: `width:${(y.cost / max) * 100}%` })),
                    el('div', { class: 'bar-val' }, eur(y.cost),
                        yoy ? el('span', { class: 'yoy ' + yoyCls, title: 'Veränderung gegenüber ' + (y.year - 1) }, yoy) : null)));
            }
            yc.append(bars);
            statFold.append(yc);
        }

        // Kaution (Ausbau 32): eigenes Konto. Erhalten und Zurückzahlen sind kein Erlös;
        // einbehalten bucht der Server als Zahlung (offene Rechnungen zuerst).
        {
            const depCard = el('div', { class: 'card person-deposit' });
            page.append(depCard);
            const DEP = { erhalten: 'Erhalten', einbehalten: 'Einbehalten', zurueck: 'Zurückgezahlt' };
            const pendingKey = 'parkrr.deposit.' + state.user.id + '.' + id;
            const readPending = () => JSON.parse(sessionStorage.getItem(pendingKey));
            const clearPending = (key) => {
                if (readPending()?.key === key) sessionStorage.removeItem(pendingKey);
            };
            const submitDeposit = async (attempt) => {
                try {
                    const receipt = await api.post('/persons/' + id + '/deposits', attempt.payload, { 'Idempotency-Key': attempt.key });
                    if (!receipt?.id) throw new Error('Buchungsbestätigung fehlt.');
                } catch (e) {
                    // A validation rejection is definitive. A lost response or
                    // server error must keep the original request available.
                    if ([400, 404, 409, 422].includes(e.status)) clearPending(attempt.key);
                    await loadDeposits();
                    throw e;
                }
                clearPending(attempt.key);
                toast(attempt.payload.kind === 'einbehalten' ? 'Einbehalten und als Zahlung gebucht' : 'Gebucht', 'success');
                if (attempt.payload.kind === 'einbehalten') render();
                else loadDeposits();
            };
            const depositForm = (kind, balance) => formModal({
                title: kind === 'erhalten' ? 'Kaution erhalten' : kind === 'zurueck' ? 'Kaution zurückzahlen' : 'Kaution einbehalten',
                submitLabel: kind === 'einbehalten' ? 'Einbehalten' : 'Buchen',
                fields: [
                    { name: 'amount', label: 'Betrag (€)', type: 'number', step: '0.01', min: '0.01', required: true, value: kind === 'erhalten' ? '' : balance.toFixed(2) },
                    { name: 'booked_on', label: 'Datum', type: 'date', value: today(), quickDate: true },
                    kind === 'einbehalten'
                        ? { name: 'note', label: 'Grund', type: 'textarea', required: true, placeholder: 'z. B. Schaden am Heck laut Übergabeprotokoll' }
                        : { name: 'method', label: 'Zahlungsart', type: 'select', value: 'ueberweisung', options: [{ value: 'ueberweisung', label: 'Überweisung' }, { value: 'bar', label: 'Bar' }, { value: 'sonstiges', label: 'Sonstiges' }] },
                ].concat(kind === 'einbehalten' ? [] : [{ name: 'note', label: 'Notiz', type: 'textarea' }]),
                save: async (d) => {
                    const payload = { kind, amount: Number(d.amount), booked_on: d.booked_on || today(), method: d.method || '', note: d.note || '' };
                    const attempt = readPending() || { key: idempotencyKey(), payload };
                    if (JSON.stringify(attempt.payload) !== JSON.stringify(payload)) {
                        throw new Error('Bitte das Formular schließen und die ausstehende Buchung zuerst bestätigen.');
                    }
                    sessionStorage.setItem(pendingKey, JSON.stringify(attempt));
                    await submitDeposit(attempt);
                },
            });
            const loadDeposits = async () => {
                let dep;
                try { dep = await api.get('/persons/' + id + '/deposits'); } catch (e) { depCard.hidden = true; return; }
                // Unerwartete Antwort (alter Server, Proxy): Karte weglassen statt abstürzen.
                if (!dep || !Array.isArray(dep.entries)) { depCard.hidden = true; return; }
                dep.balance = Number(dep.balance) || 0;
                depCard.hidden = false;
                depCard.textContent = '';
                const open = dep.balance > 0.005;
                depCard.append(el('div', { class: 'page-head' }, el('h3', {}, 'Kaution'),
                    el('strong', { class: 'amt' }, open ? 'offen ' + eur(dep.balance) : (dep.entries.length ? 'ausgeglichen' : '–'))));
                if (!dep.entries.length) depCard.append(el('p', { class: 'card-meta' }, 'Keine Kaution. Eine Kaution ist kein Erlös, solange sie nicht einbehalten wird.'));
                dep.entries.slice().reverse().forEach((e) => depCard.append(el('div', { class: 'balance' },
                    el('span', {}, fmtDate(e.booked_on) + ' · ' + DEP[e.kind] + (e.reversed ? ' · storniert' : '') + (e.note ? ' · ' + e.note : '')),
                    el('span', { class: 'dep-amt' }, (e.kind === 'erhalten' ? '+' : '−') + eur(e.amount),
                        isAdmin() && !e.payment_id ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Kautionsbuchung vom ' + fmtDate(e.booked_on) + ' löschen', onclick: async () => {
                            if (!await confirmDialog('Kautionsbuchung löschen?', DEP[e.kind] + ' ' + eur(e.amount) + ' vom ' + fmtDate(e.booked_on) + ' wird gelöscht.', 'Löschen')) return;
                            try { await api.del('/deposits/' + e.id); toast('Gelöscht', 'success'); loadDeposits(); } catch (err) { toast(err.message, 'error'); }
                        } }, icon('trash', 14)) : null))));
                if (!canManage()) return;
                let pending;
                try { pending = readPending(); } catch {
                    depCard.append(el('p', { class: 'card-meta' }, 'Der Sitzungsspeicher für sichere Kautionsbuchungen ist nicht verfügbar.'));
                    return;
                }
                if (pending) {
                    const retry = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: async () => {
                        retry.disabled = true;
                        try { await submitDeposit(pending); } catch (e) { toast(e.message, 'error'); }
                        finally { retry.disabled = false; }
                    } }, 'Buchung bestätigen');
                    depCard.append(el('p', { class: 'card-meta' }, 'Bestätigung ausstehend: ' + DEP[pending.payload.kind] + ' · ' +
                        eur(pending.payload.amount) + ' · ' + fmtDate(pending.payload.booked_on) + '. Erneutes Bestätigen verwendet dieselbe Buchung.'), retry);
                    return;
                }
                depCard.append(el('div', { class: 'card-actions dep-actions' },
                    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => depositForm('erhalten', dep.balance) }, '+ Erhalten'),
                    open ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => depositForm('zurueck', dep.balance) }, 'Zurückzahlen') : null,
                    open ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => depositForm('einbehalten', dep.balance) }, 'Einbehalten') : null));
            };
            loadDeposits();
        }

        // Datenauskunft nach Art. 15 DSGVO (Ausbau 28): alles zur Person in einem ZIP.
        // Nur Admins; der Server vermerkt den Abruf im Änderungsprotokoll.
        if (isAdmin()) {
            page.append(el('div', { class: 'card person-privacy' },
                el('h3', {}, 'Datenschutz'),
                el('p', { class: 'card-meta' }, 'Auskunftsersuchen: Stammdaten, Gefährte, Rechnungen als PDF, Zahlungen, Übergaben, Fotos, Anhänge, Kundenwünsche und Mailverlauf in einem Paket. Frist: ein Monat ab Anfrage.'),
                el('a', { class: 'btn btn-ghost btn-sm', href: '/api/persons/' + id + '/export', download: '' }, icon('download', 15), ' Datenauskunft (ZIP)')));
        }

    };

    // ---------- Payments (Zahlungen / Kontoauszug) ----------
    const PAY_METHODS = [{ v: 'bar', l: 'Bar' }, { v: 'ueberweisung', l: 'Überweisung' }, { v: 'paypal', l: 'PayPal' }, { v: 'sonstiges', l: 'Sonstiges' }];
    const payMethodLabel = (m) => (PAY_METHODS.find((x) => x.v === m) || { l: m }).l;
    function kontoFig(label, value, tone) {
        return el('div', { class: 'konto-fig' + (tone ? ' tone-' + tone : '') },
            el('div', { class: 'konto-v' }, value),
            el('div', { class: 'konto-l' }, label));
    }
    // attrText names a position with its kind context: a Gefährt line reads as rent
    // ("… · Miete"); the other kinds already carry it in the label.
    function attrText(it) {
        return it.kind === 'vehicle' ? it.label + ' · Miete' : it.label;
    }
    // attrHeadline is the one-line summary of what a payment settles: the distinct
    // position labels, capped so the collapsed row stays short.
    function attrHeadline(items) {
        const labels = [...new Set(items.map((i) => i.label))];
        if (labels.length <= 2) return labels.join(' · ');
        return labels.slice(0, 2).join(' · ') + ' · +' + (labels.length - 2);
    }
    // attrDetails is the Variant-D collapsible (only used for ≥2 positions): a summary
    // line that expands to the full breakdown with per-position amount.
    function attrDetails(items) {
        const det = el('details', { class: 'pay-attr' });
        det.append(el('summary', {}, el('span', { class: 'caret' }, '▸'), el('span', {}, attrHeadline(items))));
        const list = el('div', { class: 'attr-list' });
        for (const it of items) {
            list.append(el('div', { class: 'attr-row' },
                el('div', { class: 'attr-lab' }, esc(attrText(it)),
                    it.period ? el('div', { class: 'attr-per' }, esc(it.period)) : null),
                (Number(it.amount) || 0) > 0.005 ? el('div', { class: 'attr-amt' }, eur(it.amount)) : el('span', {})));
        }
        det.append(list);
        return det;
    }
    function paymentRow(p) {
        const meta = fmtDate(p.paid_on) + (p.note ? ' · ' + p.note : '')
            + (p.reversed ? ' · storniert' : '');
        const head = el('div', { class: 'pay-head' },
            el('div', { class: 'pay-main' },
                el('div', { class: 'pay-method' }, payMethodLabel(p.method)),
                el('div', { class: 'pay-date' }, meta)),
            el('div', { class: 'pay-amt' }, eur(p.amount)));
        // A reversed payment is kept for the record (BAO) — no further action on it.
        if (canBill() && !p.reversed && !p.managed_settlement) {
            head.append(el('button', { class: 'btn btn-ghost btn-sm', 'aria-label': 'Zahlung stornieren', title: 'Zahlung stornieren', onclick: () => delPayment(p) }, icon('trash', 15)));
        }
        const card = el('div', { class: 'card pay-card' + (p.reversed ? ' is-reversed' : ''), ...entryOf('/payments/' + p.id) }, head);
        // What the payment settled. One position → a compact line (no redundant
        // expand, amount already in the header); several → the collapsible breakdown.
        const items = p.items || [];
        if (items.length === 1) {
            const it = items[0];
            card.append(el('div', { class: 'pay-attr1' }, attrText(it) + (it.period ? ' · ' + it.period : '')));
        } else if (items.length > 1) {
            card.append(attrDetails(items));
        }
        return card;
    }
    function delPayment(p) {
        // BAO: the payment is not deleted but reversed (Storno) — the record is kept.
        deleteWithUndo('Zahlung stornieren?',
            eur(p.amount) + ' vom ' + fmtDate(p.paid_on) + ' wird als Erfassungsfehler korrigiert. Der Datensatz bleibt erhalten und zählt nicht mehr als Einnahme. Dies erfasst keine tatsächliche Rückzahlung.',
            '/payments/' + p.id, () => render(), { confirm: 'Stornieren' });
    }
    async function paymentForm(personId, stats) {
        const here = openingHere();
        const open = Math.max(0, Number(stats && stats.balance) || 0);
        let items = [];
        try { items = (await api.get('/persons/' + personId + '/open-items')) || []; } catch (e) { /* keep empty */ }
        // Selection state: default = automatic (oldest first), everything ticked.
        // A charge dated ahead (due_from) is not owed yet: only ticking it pays it.
        const due = items.filter((i) => !i.due_from);
        const sel = { auto: true, checked: new Set(due.map((i) => i.kind + ':' + i.id)) };
        // Keep one key for the lifetime of this modal: a network retry can safely
        // return the first result instead of recording the money twice.
        const paymentKey = idempotencyKey();

        if (!here()) return;
        await formModal({
            title: 'Zahlung erfassen',
            fields: [
                { name: 'amount', label: 'Betrag (€)', type: 'number', step: '0.01', required: true, value: open ? open.toFixed(2) : '', help: open ? 'Vorausgefüllt: offener Saldo – für Teil-/Vorauszahlung anpassen.' : '' },
                { name: 'paid_on', label: 'Datum', type: 'date', value: today(), quickDate: true },
                { name: 'method', label: 'Methode', type: 'select', value: 'bar', options: PAY_METHODS.map((m) => ({ value: m.v, label: m.l })) },
                { name: 'note', label: 'Notiz (optional)', value: '' },
            ],
            onRender: (body) => {
                segmentedField(body, 'method', PAY_METHODS);
                const amountEl = () => body.querySelector('#f_amount');
                const box = el('div', { class: 'alloc-box' });
                const foot = el('div', { class: 'alloc-foot' });
                const list = el('div', { class: 'alloc-list' });

                const refresh = () => {
                    const amt = Number(amountEl().value) || 0;
                    let selTotal = 0;
                    items.forEach((it) => { if (sel.checked.has(it.kind + ':' + it.id)) selTotal += Number(it.owed) || 0; });
                    list.style.display = sel.auto ? 'none' : '';
                    const covered = sel.auto ? Math.min(amt, due.reduce((s, i) => s + (Number(i.owed) || 0), 0)) : Math.min(amt, selTotal);
                    const credit = Math.max(0, amt - covered);
                    foot.innerHTML = '';
                    foot.append(el('span', {}, sel.auto ? 'Automatisch – älteste zuerst' : ('Zugeordnet ' + eur(covered))));
                    foot.append(el('span', { class: credit > 0.005 ? 'is-credit' : '' }, credit > 0.005 ? ('Guthaben ' + eur(credit)) : 'Rest ' + eur(0)));
                };

                const autoChk = el('input', { type: 'checkbox' }); autoChk.checked = true;
                autoChk.addEventListener('change', () => { sel.auto = autoChk.checked; refresh(); });
                box.append(el('label', { class: 'switch alloc-auto' }, autoChk, el('span', { class: 'track' }), el('span', {}, 'Automatisch – offene Posten älteste zuerst begleichen')));

                if (!items.length) {
                    box.append(el('div', { class: 'card-meta', style: 'margin:.3rem 0' }, 'Keine offenen Einzelposten – der Betrag wird als Guthaben verbucht.'));
                } else {
                    items.forEach((it) => {
                        const key = it.kind + ':' + it.id;
                        const cb = el('input', { type: 'checkbox' }); cb.checked = !it.due_from;
                        cb.addEventListener('change', () => { if (cb.checked) sel.checked.add(key); else sel.checked.delete(key); refresh(); });
                        list.append(el('label', { class: 'alloc-item' }, cb,
                            el('span', { class: 'ai-m' }, esc(it.label) + (it.due_from ? ' (ab ' + fmtDate(it.due_from) + ')' : '')),
                            el('span', { class: 'ai-a' }, eur(it.owed))));
                    });
                    box.append(list);
                }
                box.append(foot);
                body.append(box);
                amountEl().addEventListener('input', refresh);
                refresh();
            },
            save: async (data) => {
                if (!(Number(data.amount) > 0)) { toast('Betrag muss größer als 0 sein', 'error'); throw new Error('invalid amount'); }
                const payload = { amount: Number(data.amount), paid_on: data.paid_on, method: data.method, note: data.note || '' };
                if (sel.auto) payload.allocate = true;
                else payload.allocations = [...sel.checked].map((k) => { const [kind, id] = k.split(':'); return { kind, id: Number(id) }; });
                const res = await api.post('/persons/' + personId + '/payments', payload, { 'Idempotency-Key': paymentKey });
                const n = res && res.settled;
                toast(n ? `Zahlung erfasst · ${n} Posten abgestempelt` : 'Zahlung erfasst', 'success'); render();
            },
        });
    }
    async function applyCredit(personId, btn) {
        const o = btn.textContent; btn.disabled = true; btn.textContent = 'Rechne an …';
        try {
            const r = await api.post('/persons/' + personId + '/apply-credit', {});
            const n = r && r.settled;
            toast(n ? `Guthaben angerechnet · ${n} Posten abgestempelt` : 'Kein offener Posten zum Anrechnen', n ? 'success' : 'error');
            render();
        } catch (e) { toast(e.message, 'error'); btn.disabled = false; btn.textContent = o; }
    }

    // ---------- Rechnungen (invoices) ----------
    const fmtQty = (q) => Number(q).toLocaleString('de-DE', { maximumFractionDigits: 2 });
    const fmtRate = (r) => Number(r).toLocaleString('de-DE', { maximumFractionDigits: 2 });
    const INV_STATUS = { offen: ['offen', 'warn'], teilbezahlt: ['teilbezahlt', 'warn'], bezahlt: ['bezahlt', 'ok'], storniert: ['storniert', 'muted'], storno: ['Storno', 'muted'] };
    function invStatusBadge(iv) {
        const [label, tone] = INV_STATUS[iv.status] || [iv.status || '', 'muted'];
        return el('span', { class: 'inv-badge ' + tone }, label);
    }
    // invSummary groups an invoice's billed positions by label with their periods:
    // "Wohnwagen (2025, 2026) · Frostschutz-Check".
    function invSummary(positions) {
        const byLabel = new Map();
        for (const p of positions) {
            if (!byLabel.has(p.label)) byLabel.set(p.label, new Set());
            if (p.period) byLabel.get(p.label).add(p.period);
        }
        return [...byLabel].map(([label, pers]) => label + (pers.size ? ' (' + [...pers].join(', ') + ')' : '')).join(' · ');
    }
    // person: in der globalen Rechnungsliste fehlt der Kontext der Personenseite —
    // dort führt die Zeile den Namen und die Fälligkeit offener Rechnungen.
    function invoiceRow(iv, { person = false } = {}) {
        const neg = iv.status === 'storno' || Number(iv.total) < 0;
        const main = el('div', { class: 'pay-main' },
            el('div', { class: 'pay-method' }, 'Rechnung ' + esc(iv.number), ' ', invStatusBadge(iv)),
            el('div', { class: 'pay-date' }, (person && iv.person_name ? esc(iv.person_name) + ' · ' : '')
                + fmtDate(iv.issued_on)
                + (iv.kleinunternehmer ? '' : ' · inkl. USt')
                + (iv.status === 'teilbezahlt' ? ' · offen ' + eur(iv.open_amount) : '')
                // Mahn-Gedächtnis (Hundert 15): sichtbar, wie oft und wann zuletzt —
                // sonst mahnt jeder Kollege noch einmal von vorn.
                + (iv.reminder_count ? ' · ' + iv.reminder_count + '× gemahnt' + (iv.last_reminded_at ? ' (zuletzt ' + new Date(iv.last_reminded_at).toLocaleDateString('de-DE') + ')' : '') : '')));
        // What the invoice bills (Gefährt/Pauschale · Periode) — one muted line; the
        // card links to the invoice page for the full positions.
        if ((iv.positions || []).length) {
            main.append(el('div', { class: 'inv-bills' }, 'berechnet: ' + invSummary(iv.positions)));
        }
        if (person && invOpen(iv) && iv.due_on) {
            const overdue = invOverdue(iv);
            main.append(el('div', { class: 'pay-date' + (overdue ? ' is-overdue' : '') },
                (overdue ? 'überfällig seit ' : 'fällig am ') + fmtDate(iv.due_on)));
        }
        return el('a', { class: 'card pay-row inv-link', href: '#/invoices/' + iv.id }, main,
            el('div', { class: 'pay-amt', style: neg ? 'color:var(--danger)' : 'color:var(--text)' }, eur(iv.total)));
    }
    async function payInvoiceFor(iv) {
        // Ein Schlüssel pro Dialog: geht die Antwort verloren und der Benutzer
        // speichert erneut, bucht der Server die Zahlung nicht ein zweites Mal.
        const payKey = idempotencyKey();
        await formModal({
            title: 'Rechnung ' + iv.number + ' bezahlen',
            fields: [
                { name: 'amount', label: 'Betrag (€)', type: 'number', step: '0.01', required: true, value: Number(iv.open_amount).toFixed(2), help: 'Offen: ' + eur(iv.open_amount) + ' – für Teilzahlung anpassen.' },
                { name: 'paid_on', label: 'Datum', type: 'date', value: today(), quickDate: true },
                { name: 'method', label: 'Methode', type: 'select', value: 'bar', options: PAY_METHODS.map((m) => ({ value: m.v, label: m.l })) },
            ],
            onRender: (body) => segmentedField(body, 'method', PAY_METHODS),
            save: async (d) => {
                if (!(Number(d.amount) > 0)) { toast('Betrag muss größer als 0 sein', 'error'); throw new Error('invalid amount'); }
                const r = await api.post('/persons/' + iv.person_id + '/pay-invoices', {
                    amount: Number(d.amount), paid_on: d.paid_on, method: d.method,
                    allocations: [{ invoice_id: iv.id, amount: Number(d.amount) }],
                }, { 'Idempotency-Key': payKey });
                toast((r && r.unallocated > 0.005) ? ('Bezahlt · Rest ' + eur(r.unallocated) + ' nicht zugeordnet') : 'Rechnung bezahlt', 'success');
                render();
            },
        });
    }
    async function stornoInvoice(iv) {
        if (!await confirmDialog('Rechnung ' + iv.number + ' stornieren?', 'Gesamtbetrag ' + eur(iv.total) + '. Erstellt einen unveränderlichen Storno-Gegenbeleg (§ 131 BAO: Aufzeichnungen dürfen nicht so verändert werden, dass der ursprüngliche Inhalt verloren geht). Die abgerechneten Positionen werden wieder fakturierbar.', 'Stornieren')) return;
        try {
            const st = await api.post('/invoices/' + iv.id + '/cancel', {});
            toast('Storniert · Gegenbeleg ' + st.number, 'success');
            location.hash = '#/invoices/' + st.id;
        } catch (e) { toast(e.message, 'error'); }
    }
    async function remindInvoice(iv) {
        // Die nächste Stufe VOR dem Senden benennen (Hundert 15): wer auf "Senden"
        // klickt, soll wissen, ob eine freundliche Erinnerung oder die letzte
        // Mahnung hinausgeht.
        const lvl = Math.min((iv.reminder_count || 0) + 1, 3);
        const name = lvl === 1 ? 'Zahlungserinnerung' : lvl === 2 ? '1. Mahnung' : '2. Mahnung (letzte Mahnung)';
        if (!await confirmDialog(name + ' senden?',
            'Sendet eine E-Mail mit den offenen Rechnungsdaten an den hinterlegten Kontakt der Person.'
            + (iv.reminder_count ? ' Bisher ' + iv.reminder_count + '× gemahnt.' : ''), 'Senden', { tone: 'neutral' })) return;
        // Wohin der Benutzer gerade schaut, VOR dem Warten festhalten: der Aufruf kann
        // die vollen 20 Sekunden der SMTP-Zustellung dauern.
        const at = location.hash;
        try {
            const r = await api.post('/invoices/' + iv.id + '/remind', {});
            const sent = r && r.level === 1 ? 'Zahlungserinnerung' : r && r.level === 2 ? '1. Mahnung' : '2. Mahnung';
            toast(sent + ' gesendet' + (r && r.to ? ' an ' + r.to : ''), 'success');
            // Neu laden, sonst zeigt die Seite weiter den Stand von vorhin: `iv` ist die
            // einmal geholte Kopie, und der Dialog leitet die naechste Stufe aus
            // iv.reminder_count ab. Ein zweiter Klick fragte darum erneut
            // "Zahlungserinnerung senden?", waehrend der Server aus der Tabelle die
            // 1. Mahnung ableitete und sie auch verschickte — genau die Ungleichheit,
            // gegen die fetchInvoice die Mahnspalten ueberhaupt erst mitliefert.
            //
            // Aber nur, wenn die Rechnung noch offen ist: render() baut IMMER die
            // aktuelle Route neu auf, nicht die, von der der Klick kam. Wer waehrend der
            // Zustellung in den Hallenplaner wechselte, bekam ihn spaeter grundlos
            // zerlegt — samt der noch nicht gespeicherten Geometrie im Autosave-Fenster.
            if (location.hash === at) render();
        } catch (e) {
            toast(e.message || 'Senden fehlgeschlagen', 'error');
            // Auch hier: bei unklarer Zustellung verweist die Meldung auf „Versand“, und die Karte steht erst nach dem Laden da.
            if (location.hash === at) render();
        }
    }
    async function createInvoiceFor(personId, btn, onCreated = null) {
        if (!await confirmDialog('Rechnung erstellen?', 'Erstellt eine fortlaufend nummerierte Rechnung aus allen offenen Einzelposten (Gefährte + Einmal-Zusatzkosten). Rechnungen sind unveränderlich.', 'Erstellen', { tone: 'neutral' })) return;
        const o = btn.textContent; btn.disabled = true; btn.textContent = 'Erstelle …';
        try {
            const iv = await api.post('/persons/' + personId + '/invoices', {});
            toast('Rechnung ' + iv.number + ' erstellt', 'success');
            if (onCreated) onCreated();
            location.hash = '#/invoices/' + iv.id;
        } catch (e) { toast(e.message, 'error'); btn.disabled = false; btn.textContent = o; }
    }
    const metaRow = (l, v) => el('div', { class: 'inv-metarow' }, el('span', { class: 'inv-muted' }, l), el('span', {}, v));
    const totRow = (l, v, strong) => el('div', { class: 'inv-totrow' + (strong ? ' strong' : '') }, el('span', {}, l), el('span', { class: 'num' }, v));
    function leistungLabel(from, to) {
        const f = fmtDate(from);
        const t = to ? fmtDate(to) : f;
        return f === t ? f : (f + ' – ' + t);
    }
    // Titel und Zahlbarkeit eines Belegs — identisch zu invoice_pdf.go, damit
    // Vorschau, Ausdruck und PDF nicht auseinanderlaufen.
    function invDocTitle(iv) {
        let t = iv.cancels_id ? 'STORNO-RECHNUNG' : 'RECHNUNG';
        if (iv.canceled) t += ' (STORNIERT)';
        return t;
    }
    // Ein Storno und eine stornierte Rechnung fordern kein Geld mehr.
    function invDocDead(iv) { return Boolean(iv.canceled || iv.cancels_id); }
    function invoiceDocument(iv) {
        const s = iv.seller || {}, b = iv.buyer || {};
        // Der gedruckte Beleg MUSS eine Stornierung zeigen. Die Kopfzeile mit dem
        // Status-Abzeichen traegt `no-print`, und das Dokument selbst las weder
        // `canceled` noch `cancels_id` — `Drucken` lieferte fuer eine stornierte
        // Rechnung also sauberes Papier, das eine gueltige Rechnung behauptet.
        // Der PDF-Weg (invoice_pdf.go:147-167, 244-246) macht es richtig; die
        // Vorschau folgt jetzt genau derselben Logik, damit beide dasselbe sagen.
        const doc = el('div', { class: 'invoice-doc' });
        doc.append(el('div', { class: 'inv-head' },
            el('div', { class: 'inv-seller' },
                el('div', { class: 'inv-seller-name' }, esc(s.name || 'Aussteller')),
                s.address ? el('div', { class: 'inv-muted pre' }, esc(s.address)) : null,
                s.uid ? el('div', { class: 'inv-muted' }, 'UID: ' + esc(s.uid)) : null),
            el('div', { class: 'inv-title' }, el('div', { class: 'inv-h' }, invDocTitle(iv)), el('div', { class: 'inv-num' }, esc(iv.number)))));
        doc.append(el('div', { class: 'inv-parties' },
            el('div', {}, el('div', { class: 'inv-label' }, 'Rechnung an'),
                el('div', { class: 'inv-strong' }, esc(b.name || '')),
                b.address ? el('div', { class: 'inv-muted pre' }, esc(b.address)) : null),
            el('div', { class: 'inv-meta' },
                metaRow('Rechnungsdatum', fmtDate(iv.issued_on)),
                iv.due_on ? metaRow('Fällig am', fmtDate(iv.due_on)) : null,
                // § 11 Abs 1 Z 4: Leistungszeitraum (a period, or a single date if from==to).
                iv.leistung_from ? metaRow('Leistungszeitraum', leistungLabel(iv.leistung_from, iv.leistung_to)) : null,
                (iv.cancels_id && iv.cancels_number) ? metaRow('Storniert Rechnung', esc(iv.cancels_number)) : null,
                metaRow('Rechnungsnr.', esc(iv.number)))));
        const tb = el('tbody', {});
        (iv.items || []).forEach((it) => tb.append(el('tr', {},
            el('td', {}, String(it.pos)), el('td', {}, esc(it.description)),
            el('td', { class: 'r' }, fmtQty(it.quantity)),
            el('td', { class: 'r' }, eur(it.unit_amount)),
            el('td', { class: 'r' }, eur(it.line_total)))));
        doc.append(el('div', { class: 'invoice-table-scroll', role: 'region', 'aria-label': 'Rechnungspositionen', tabindex: '0' }, el('table', { class: 'inv-table' },
            el('thead', {}, el('tr', {}, el('th', {}, 'Pos'), el('th', {}, 'Beschreibung'),
                el('th', { class: 'r' }, 'Menge'), el('th', { class: 'r' }, 'Einzel'), el('th', { class: 'r' }, 'Betrag'))),
            tb)));
        doc.append(el('p', { class: 'invoice-scroll-hint no-print', id: 'invoice-scroll-hint', hidden: true },
            'Weitere Spalten: horizontal scrollen · Tastatur: Pfeiltasten.'));
        const tot = el('div', { class: 'inv-totals' });
        if (iv.kleinunternehmer) {
            tot.append(totRow('Gesamtbetrag', eur(iv.total), true));
        } else {
            tot.append(totRow('Zwischensumme (netto)', eur(iv.subtotal)));
            tot.append(totRow('USt ' + fmtRate(iv.ust_rate) + '%', eur(iv.tax_amount)));
            tot.append(totRow('Gesamtbetrag', eur(iv.total), true));
        }
        doc.append(tot);
        if (iv.kleinunternehmer) doc.append(el('div', { class: 'inv-note' }, 'Kleinunternehmer gemäß § 6 Abs 1 Z 27 UStG — kein Ausweis von Umsatzsteuer.'));
        if (s.iban && !invDocDead(iv)) doc.append(el('div', { class: 'inv-pay' }, 'Zahlbar auf IBAN ' + esc(s.iban) + (s.bic ? ' · BIC ' + esc(s.bic) : '') + (iv.due_on ? ' · bis ' + fmtDate(iv.due_on) : '') + ' · Zahlungsreferenz ' + esc(iv.number)));
        if (iv.note) doc.append(el('div', { class: 'inv-note' }, esc(iv.note)));
        if (s.footer) doc.append(el('div', { class: 'inv-footer' }, esc(s.footer)));
        return doc;
    }
    // Offen = noch zahlbar (Storno und stornierte Belege fordern nichts mehr);
    // überfällig = offen und der Fälligkeitstag liegt vor heute — dieselbe Grenze
    // wie /invoices/overdue (Stichtag vor heute).
    const invOpen = (iv) => iv.status === 'offen' || iv.status === 'teilbezahlt';
    const invOverdue = (iv) => invOpen(iv) && !!iv.due_on && iv.due_on.slice(0, 10) < today();
    const INV_FILTERS = [['', 'Alle'], ['open', 'Offen'], ['overdue', 'Überfällig'], ['paid', 'Bezahlt']];
    // Hallenblick: Stand einer Liste als EIN Balken über ihr — dieselbe Anatomie wie
    // „Gefährte nach Status“ auf der Übersicht, mit Legende, damit nichts nur an der
    // Farbe hängt. Zählt alle geladenen Einträge, nicht den Filter darunter.
    function listBand(label, lead, parts) {
        const shown = parts.filter((p) => p.n > 0 || p.always);
        const inBar = parts.filter((p) => p.bar && p.n > 0);
        const band = el('section', { class: 'card list-band', 'aria-label': label }, el('p', { class: 'st-lead' }, ...lead));
        if (inBar.length) band.append(el('div', { class: 'sbar', role: 'img', 'aria-label': label + ': ' + inBar.map((p) => p.n + ' ' + p.label).join(', ') },
            ...inBar.map((p) => el('span', { class: 'sb ' + p.cls, style: 'flex:' + p.n }, String(p.n)))));
        band.append(el('ul', { class: 'band-leg' }, ...shown.map((p) => el('li', {},
            el('span', { class: 'key ' + p.key, 'aria-hidden': 'true' }), el('span', {}, p.label), el('b', {}, String(p.n))))));
        return band;
    }
    // Offen ist die Summe der Restbeträge, die der Server je Rechnung liefert
    // (open_amount) — keine eigene Rechnung im Browser.
    function invoiceBand(items) {
        if (!items.length) return null;
        const open = items.filter(invOpen), late = open.filter(invOverdue).length;
        const paid = items.filter((iv) => iv.status === 'bezahlt').length;
        const voided = items.length - open.length - paid;
        const openSum = Math.round(open.reduce((s, iv) => s + (Number(iv.open_amount) || 0), 0) * 100) / 100;
        const partial = (totalFor('/invoices') || 0) > items.length;
        const lead = open.length
            ? [el('b', { class: 'lead-money' }, eur(openSum)), ' offen · ' + open.length + (open.length === 1 ? ' Rechnung' : ' Rechnungen') + (partial ? ' (der geladenen)' : '')]
            : [el('b', {}, 'Nichts offen'), partial ? ' (in den geladenen Rechnungen)' : ''];
        return listBand('Rechnungen nach Status', lead, [
            { n: late, label: 'überfällig', cls: 'sb-late', key: 'key-late', bar: true },
            { n: open.length - late, label: 'offen, nicht überfällig', cls: 'sb-res', key: 'key-open', bar: true },
            { n: paid, label: 'bezahlt', cls: 'sb-ok', key: 'key-paid', bar: true },
            { n: voided, label: 'storniert', key: 'key-void' }]);
    }
    async function invoiceList(page) {
        const items = (await api.get('/invoices')) || [];
        mountList(page, {
            stateKey: 'invoices',
            title: 'Rechnungen', emptyIcon: 'receipt', sourcePath: '/invoices', items,
            emptyText: 'Noch keine Rechnungen. Eine Rechnung erstellst du auf der Personenseite mit „+ Rechnung“.',
            searchText: (iv) => norm([iv.number, iv.person_name].join(' ')),
            sorts: [
                { label: 'Neueste zuerst', cmp: (a, b) => String(b.issued_on).localeCompare(String(a.issued_on)) || b.id - a.id },
                { label: 'Fälligkeit', cmp: (a, b) => String(a.due_on || '9999').localeCompare(String(b.due_on || '9999')) },
                { label: 'Offener Betrag', cmp: (a, b) => (invOpen(b) ? b.open_amount : 0) - (invOpen(a) ? a.open_amount : 0) },
            ],
            // Ein Tipp statt Auswahlliste: offen / überfällig / bezahlt ist DIE Frage
            // dieser Seite. Stornierte Belege zeigt nur "Alle".
            controls: (refresh, cs) => {
                const seg = el('div', { class: 'segments inv-filter', role: 'group', 'aria-label': 'Rechnungen filtern' });
                const btns = INV_FILTERS.map(([value, label]) => {
                    const on = (cs.status || '') === value;
                    const b = el('button', { type: 'button', class: on ? 'active' : '', 'aria-pressed': String(on), onclick: () => {
                        cs.status = value;
                        btns.forEach((x) => { const hit = x === b; x.classList.toggle('active', hit); x.setAttribute('aria-pressed', String(hit)); });
                        refresh();
                    } }, label);
                    seg.append(b);
                    return b;
                });
                const extra = [];
                if (canBill() && state.capabilities.mail && items.some(invOverdue)) extra.push(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => remindOverdueDialog(items) }, icon('mail', 15), ' Überfällige erinnern'));
                return [seg, ...extra];
            },
            extraFilter: (iv, cs) => !cs.status
                || (cs.status === 'open' && invOpen(iv))
                || (cs.status === 'overdue' && invOverdue(iv))
                || (cs.status === 'paid' && iv.status === 'bezahlt'),
            render: (iv) => invoiceRow(iv, { person: true }),
        });
        const head = page.querySelector(':scope > .page-head');
        // Im Kopf, nicht in der Werkzeugleiste: die verschwindet ohne Rechnungen, und
        // gerade vor der ersten Rechnung ist die Vorschau am nützlichsten.
        if (head && canBill()) head.append(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => invoiceRunPreview() }, 'Vorschau Rechnungslauf'));
        if (head) head.after(el('p', { class: 'page-context' }, 'Alle Rechnungen aller Personen. Eine neue Rechnung erstellst du auf der Personenseite.'));
        const band = invoiceBand(items);
        if (band) (page.querySelector(':scope > .page-context') || head || page.firstChild).after(band);
    }
    routes.invoices = async (page, id) => {
        if (!id) return invoiceList(page);
        const iv = await api.get('/invoices/' + id);
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head no-print' },
            el('button', { class: 'back-btn', onclick: () => history.back(), 'aria-label': 'Zurück' }, '‹'),
            el('h2', { style: 'margin:0;flex:1' }, 'Rechnung ' + esc(iv.number), ' ', invStatusBadge(iv)),
            // Alle Aktionen als EIN Block: umbrechen sie, dann gemeinsam und rechtsbündig —
            // nicht "Storno" allein in einer zweiten Zeile unter dem Zurück-Knopf.
            el('div', { class: 'invoice-actions' },
                (canBill() && (iv.status === 'offen' || iv.status === 'teilbezahlt')) ? el('button', { class: 'btn btn-primary btn-sm', onclick: () => payInvoiceFor(iv) }, 'Bezahlen') : null,
                // Payment reminder by e-mail — only when the invoice is still open and
                // SMTP is configured (capability flag), so the button never dead-ends.
                (canBill() && (iv.status === 'offen' || iv.status === 'teilbezahlt') && state.capabilities.mail)
                    ? el('button', { class: 'btn btn-ghost btn-sm', onclick: () => remindInvoice(iv) }, icon('mail', 15), ' Erinnerung') : null,
                // Ausbau 19: die Rechnung selbst als PDF per Mail, über die Warteschlange.
                (canBill() && !iv.canceled && iv.status !== 'storno' && state.capabilities.mail)
                    ? el('button', { class: 'btn btn-ghost btn-sm', onclick: () => sendInvoiceMail(iv) }, icon('mail', 15), ' Per Mail') : null,
                // Server-rendered A4 PDF (authoritative deliverable). A plain GET anchor
                // carries the session cookie and opens the document inline.
                el('div', { class: 'invoice-document-actions', role: 'group', 'aria-label': 'Rechnungsdokument' },
                    el('a', { class: 'btn btn-ghost btn-sm', href: '/api/invoices/' + id + '/pdf', target: '_blank', rel: 'noopener' }, icon('receipt', 15), ' PDF'),
                    el('button', { class: 'btn btn-ghost btn-sm', onclick: () => window.print() }, 'Drucken')),
                // Storno erzeugt einen unumkehrbaren Gegenbeleg: zuletzt und rot umrandet,
                // nicht im selben Gewicht wie "Drucken" gleich neben "Bezahlen".
                (canBill() && !iv.canceled && iv.status !== 'storno') ? el('button', { class: 'btn btn-ghost-danger btn-sm', onclick: () => stornoInvoice(iv) }, 'Storno') : null)));
        if (iv.status === 'teilbezahlt' || iv.status === 'bezahlt') {
            page.append(el('div', { class: 'card-meta no-print', style: 'margin:-.3rem 0 .4rem' }, 'Bezahlt ' + eur(iv.paid_amount) + ' von ' + eur(iv.total) + (iv.open_amount > 0.005 ? ' · offen ' + eur(iv.open_amount) : '')));
        }
        page.append(invoiceDocument(iv));
        // SEPA pay-QR (Girocode) for open invoices whose seller has an IBAN. Hidden
        // in print — the PDF carries its own QR.
        if ((iv.status === 'offen' || iv.status === 'teilbezahlt') && iv.seller && iv.seller.iban) {
            page.append(el('div', { class: 'card no-print', style: 'text-align:center' },
                el('h3', { style: 'margin-top:0' }, 'Bezahlen (SEPA-QR)'),
                el('img', { src: '/api/invoices/' + iv.id + '/pay-qr', alt: 'SEPA-Zahlungs-QR', width: 200, height: 200, style: 'max-width:200px;height:auto' }),
                el('p', { class: 'muted', style: 'font-size:var(--text-base);margin-bottom:0' }, 'Mit der Banking-App scannen — Betrag und Zahlungsreferenz sind vorausgefüllt.')));
        }
        const documentView = page.querySelector('.invoice-doc');
        const workspace = el('div', { class: 'invoice-workspace' });
        documentView.before(workspace); workspace.append(documentView);
        const paymentCard = page.querySelector(':scope > .card.no-print');
        if (paymentCard) workspace.append(paymentCard);
        // Versand und Mahnungen aus der Mail-Warteschlange (Ausbau 19, 20, 36).
        const mailCard = el('div', { class: 'card no-print invoice-mailings', hidden: true },
            el('h3', { style: 'margin-top:0' }, 'Versand'));
        workspace.append(mailCard);
        api.get('/invoices/' + iv.id + '/mailings').then((list) => {
            if (!list || !list.length) return;
            mailCard.hidden = false;
            list.forEach((m) => mailCard.append(outboxRow(m)));
        }).catch(() => { /* Versandstand ist Zusatz */ });
    };

    // Eine Zeile der Mail-Warteschlange: was, an wen, in welchem Zustand.
    const OUTBOX_STATUS = { queued: ['wartet', 'badge-reserved'], sending: ['wird gesendet', 'badge-reserved'], sent: ['zugestellt', 'badge-stored'], failed: ['fehlgeschlagen', 'badge-cancelled'] };
    function outboxRow(m) {
        const [label, cls] = m.needs_review ? [m.status === 'sent' ? 'nicht verbucht' : 'Zustellung unklar', 'badge-reserved'] : OUTBOX_STATUS[m.status] || [m.status, ''];
        const what = m.kind === 'invoice' ? 'Rechnung als PDF' : m.kind === 'price_change' ? 'Preisanpassung' : m.kind === 'contract_end' ? 'Erinnerung an das Vertragsende' : (m.level === 1 ? 'Zahlungserinnerung' : m.level === 2 ? '1. Mahnung' : '2. Mahnung');
        const unknown = m.status === 'sent' && !m.recipient; // aus einer Sicherung, von Hand bestätigt
        const when = unknown ? 'als angekommen vermerkt ' + fmtDateTime(m.sent_at) : m.sent_at ? 'zugestellt ' + fmtDateTime(m.sent_at) : m.status === 'queued' && m.attempts ? 'nächster Versuch ' + fmtDateTime(m.next_attempt_at) : 'eingereiht ' + fmtDateTime(m.created_at);
        const row = el('div', { class: 'outbox-row' },
            el('div', {}, el('strong', {}, what), ' ', el('span', { class: 'badge ' + cls }, label),
                el('div', { class: 'card-meta' }, (unknown ? 'Adresse unbekannt' : 'an ' + esc(m.recipient)) + ' · ' + when + (m.attempts > 1 ? ' · ' + m.attempts + ' Versuche' : ''))),
            m.last_error ? el('div', { class: 'card-meta outbox-error' }, esc(m.last_error)) : null);
        // Die Zeile selbst mitziehen: im Fenster „E-Mail-Versand“ zeichnet render() nur die Seite dahinter neu.
        const act = (label, path, done, next) => row.append(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            const follow = (now) => {
                const fresh = outboxRow(now);
                row.replaceWith(fresh);
                fresh.tabIndex = -1; fresh.focus();
                render();
            };
            try {
                const res = await api.post('/mail-outbox/' + m.id + path, { next_attempt_at: m.next_attempt_at }); // dieser Versuch, kein späterer
                toast(done, 'success');
                follow({ ...m, last_error: '', needs_review: false, ...next(res || {}) });
            } catch (err) {
                toast(err.message || 'Nicht möglich', 'error');
                // 409: Inzwischen hat jemand anderes entschieden. Dann den jetzigen Stand zeigen.
                const now = err.status === 409 && (await api.get('/mail-outbox').catch(() => null) || []).find((x) => x.id === m.id);
                if (now && row.isConnected) follow(now); else btn.disabled = false;
            }
        } }, label));
        if (canBill() && m.recipient !== 'anonymisiert') {
            if (m.needs_review) act('Ist angekommen', '/delivered', 'Als zugestellt vermerkt', (res) => ({ status: 'sent', sent_at: res.sent_at, recipient: res.recipient }));
            if (m.status === 'failed') act('Erneut senden', '/retry', 'Erneut eingereiht', () => ({ status: 'queued', attempts: 0 }));
        }
        return row;
    }
    async function sendInvoiceMail(iv) {
        if (!await confirmDialog('Rechnung per E-Mail senden?', 'Die Rechnung ' + iv.number + ' geht als PDF an die hinterlegte Adresse der Person. Der Versand läuft im Hintergrund; den Stand siehst du unter „Versand“.', 'Senden', { tone: 'neutral' })) return;
        try {
            const res = await api.post('/invoices/' + iv.id + '/send', {});
            toast('Versand eingereiht' + (res && res.to ? ' an ' + res.to : ''), 'success');
            render();
        } catch (e) { toast(e.message || 'Versand nicht möglich', 'error'); }
    }

    // Sammel-Erinnerung (Ausbau 1): alle überfälligen auf einmal, je Rechnung mit der
    // Stufe, die der Server danach verschicken würde. Gesendet wird in Zehnerpaketen.
    async function remindOverdueDialog(items) {
        const due = items.filter(invOverdue);
        if (!due.length) { toast('Keine überfälligen Rechnungen'); return; }
        const levelName = (n) => n === 1 ? 'Zahlungserinnerung' : n === 2 ? '1. Mahnung' : '2. Mahnung';
        const title = 'Überfällige erinnern', holds = askedNow(title); // was verschickt ist, holt niemand zurück
        jobModal(title, 'Senden', (body, close) => {
            const boxes = new Map();
            body.append(el('p', { class: 'card-meta', style: 'margin-top:0' }, 'Jede Rechnung bekommt ihre nächste Stufe, genau wie über den Knopf an der Rechnung. Ohne hinterlegte Adresse wird übersprungen.'));
            const list = el('div', { class: 'remind-list' });
            due.forEach((iv) => {
                // Ohne Haken, wer heute schon erinnert ist: Ging es bei einigen nicht, meint ein zweites
                // Senden diese, nicht die nächste Stufe für alle anderen.
                const already = !!iv.last_reminded_at && localYMD(new Date(iv.last_reminded_at)) === today();
                const cb = el('input', { type: 'checkbox', id: 'rm_' + iv.id, checked: !already });
                boxes.set(iv.id, cb);
                list.append(el('label', { class: 'remind-row', for: 'rm_' + iv.id }, cb,
                    el('span', {}, el('strong', {}, esc(iv.person_name || '') + ' · ' + esc(iv.number)),
                        el('span', { class: 'card-meta' }, eur(iv.open_amount) + ' offen · ' + levelName(Math.min((iv.reminder_count || 0) + 1, 3)) + (already ? ' · heute schon erinnert' : '')))));
            });
            body.append(list);
            return async (say) => {
                const ids = [...boxes].filter(([, cb]) => cb.checked).map(([id]) => id);
                if (!ids.length) { say('Keine Rechnung gewählt.'); return null; }
                if (!await holds()) { close(); return null; }
                let sent = 0; const failed = [];
                for (let i = 0; i < ids.length; i += 10) {
                    say('Sende ' + Math.min(i + 10, ids.length) + ' von ' + ids.length + ' …');
                    try {
                        const res = await api.post('/invoices/remind', { ids: ids.slice(i, i + 10) });
                        sent += res.sent || 0;
                        (res.results || []).filter((x) => !x.sent).forEach((x) => failed.push(x));
                    } catch (e) { ids.slice(i, i + 10).forEach((id) => failed.push({ invoice_id: id, error: e.message })); }
                }
                return { text: sent + ' von ' + ids.length + ' versendet.', failed: failed.map((x) => {
                    const iv = due.find((d) => d.id === x.invoice_id);
                    return { name: iv ? iv.number : '#' + x.invoice_id, error: x.error };
                }) };
            };
        });
    }

    // Vorschau für den Rechnungslauf (Ausbau 26): was fakturiert würde, ohne Nummer.
    async function invoiceRunPreview() {
        const here = openingHere();
        let data;
        try { data = await api.get('/invoices/preview'); } catch (e) { toast(e.message || 'Vorschau nicht möglich', 'error'); return; }
        if (!here()) return;
        contentModal('Vorschau Rechnungslauf', (body, close) => {
            const persons = (data && data.persons) || [];
            if (!persons.length) { body.append(el('p', { class: 'muted' }, 'Zurzeit gibt es nichts zu fakturieren.')); return; }
            body.append(el('p', { class: 'card-meta', style: 'margin-top:0' }, persons.length + ' Rechnungen über zusammen ' + eur(data.total) + ' (Stand ' + fmtDateTime(data.as_of) + '). Nur abgeschlossene Perioden; nichts wird gespeichert, keine Nummer vergeben.'));
            persons.forEach((pp) => {
                const det = el('details', { class: 'preview-person' + (pp.warnings.length ? ' has-warn' : '') },
                    el('summary', {}, el('strong', {}, esc(pp.name)), el('span', { class: 'preview-total' }, eur(pp.total)),
                        pp.warnings.length ? el('span', { class: 'badge badge-reserved' }, pp.warnings.length === 1 ? '1 Hinweis' : pp.warnings.length + ' Hinweise') : null));
                det.append(el('ul', { class: 'preview-lines' }, ...pp.lines.map((ln) => el('li', {}, el('span', {}, esc(ln.label)), el('span', {}, eur(ln.amount))))));
                pp.warnings.forEach((w) => det.append(el('p', { class: 'card-meta outbox-error' }, esc(w))));
                if (canBill()) det.append(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: (e) => createInvoiceFor(pp.person_id, e.currentTarget, close) }, 'Rechnung erstellen'));
                body.append(det);
            });
        });
    }

    // ---------- Rechnungs-Einstellungen (admin) ----------
    // ---------- Steuerjahr (Einnahmenaufstellung) ----------
    // Zahlungseingänge eines Kalenderjahres nach Zufluss (§ 19 EStG), als Grundlage
    // für die Beilage E1b (Vermietung und Verpachtung). Die 15-Tage-Regel ist nur ein
    // Vorschlag und standardmäßig aus: sie setzt voraus, dass auch die Fälligkeit im
    // Fenster um den Jahreswechsel liegt, und die kennt Parkrr nicht.
    let taxYear = null, taxRule = false;
    // Missing capability also means read-only (e.g. during a rolling upgrade).
    function taxWritesEnabled(rep) { return rep.write_enabled === true; }
    /** Keep forms inspectable without suggesting that a preview can be saved. */
    function taxFormPreview(rep, form) {
        if (taxWritesEnabled(rep)) return form;
        form.prepend(el('p', { class: 'card-meta tax-preview-note' }, 'Formularvorschau · Eingaben und Speichern sind im Lesemodus gesperrt.'));
        form.querySelectorAll('input, select, textarea, button').forEach(control => { control.disabled = true; });
        form.addEventListener('submit', event => {
            event.preventDefault();
            event.stopImmediatePropagation();
        }, { capture: true });
        return form;
    }
    /** Activation is deliberately a server option, not an accidental UI click. */
    function taxAccessNotice(rep) {
        const active = taxWritesEnabled(rep);
        return el('section', { class: 'card tax-mode', 'aria-labelledby': 'tax-mode-title' },
            el('h3', { id: 'tax-mode-title' }, active ? 'Steuerbereich · Bearbeitung aktiviert' : 'Steuerbereich · Nur lesen'),
            el('p', {}, active
                ? 'Steuerdaten können manuell erfasst werden. Die Nutzung bleibt optional; eine Aktivierung ist keine steuerliche Freigabe.'
                : 'Auswertungen, Belege und Formulare ansehen, Simulationen prüfen und Exporte herunterladen – ohne Steuerdaten zu verändern.'),
            el('p', { class: 'card-meta' }, 'Buchung anlegen, bezahlt markieren und abholen bleiben unabhängig davon nutzbar. Vorhandene Daten und Jahressperren bleiben erhalten.'),
            // Schritt fuer Schritt statt "Variable setzen und neu starten": beide Befehle mit
            // Kopierknopf, und der Hinweis, dass ein blosses docker restart die geaenderte
            // Konfiguration NICHT uebernimmt (Handbuch §4).
            el('details', { class: 'tax-details' }, el('summary', {}, active ? 'Zurück zum Lesemodus' : 'Später aktivieren'),
                el('ol', { class: 'cmd-steps' },
                    el('li', {}, el('span', {}, 'In der ', el('code', {}, '.env'), ' des Servers setzen:'),
                        copyCmd('PARKRR_TAX_WRITES_ENABLED=' + (active ? 'false' : 'true'), 'tax-env')),
                    el('li', {}, el('span', {}, 'App-Container mit der geänderten Konfiguration neu erstellen – ein bloßes ', el('code', {}, 'docker restart'), ' übernimmt sie nicht:'),
                        copyCmd('docker compose up -d app')),
                    el('li', {}, el('span', {}, 'Diese Seite neu laden. ' + (active ? 'Der Bereich steht danach wieder auf „Nur lesen“.' : '„Nur lesen“ verschwindet.')))),
                el('p', { class: 'card-meta' }, 'Die laufende Instanz wird hier nicht umgestellt. Bei mehreren App-Replikaten denselben Wert auf allen setzen.'),
                el('p', { class: 'card-meta' }, 'Diese Option startet keine automatische Rechnung, Buchung oder Datenübernahme. Zum Lesemodus zurückzukehren löscht keine Daten und entsperrt keine abgeschlossenen Jahre.'),
                el('p', { class: 'card-meta' }, 'E1b und Jahreswechsel bleiben Prüfansichten. Ein Import extern geprüfter Jahreskorrekturen ist noch nicht vorhanden.'),
                helpLink('Steuerbereich: zuerst nur lesen, später aktivieren', 'Handbuch: Steuerbereich aktivieren')));
    }
    function taxRows(groups, total) {
        const box = el('div', { class: 'tax-rows' });
        if (!groups.length) box.append(el('div', { class: 'card-meta' }, 'Keine Einnahmen in diesem Jahr.'));
        for (const g of groups) {
            const share = total > 0 ? Math.max(0, Math.min(100, (g.amount / total) * 100)) : 0;
            box.append(el('div', { class: 'tax-row' },
                el('span', {}, g.label), el('span', { class: 'v' }, eur(g.amount)),
                el('div', { class: 'bar', 'aria-hidden': 'true' }, el('span', { style: 'width:' + share.toFixed(1) + '%' }))));
        }
        return box;
    }
    function taxShiftList(rep) {
        const list = el('ul', { class: 'tax-shift' });
        const item = (p, sign, to) => list.append(el('li', {},
            el('span', { class: 'v' }, sign + ' ' + eur(p.amount)),
            el('span', {}, fmtDate(p.paid_on) + ' · ' + p.person + ' · Periode ' + p.period + ' → ' + to)));
        rep.shifted_in.forEach((p) => item(p, '+', 'zählt zu ' + rep.year));
        rep.shifted_out.forEach((p) => item(p, '−', 'zählt zu ' + p.rule_year));
        return list;
    }
    /** Im Voraus bezahlte Perioden, deren Zahlungen in den Zahlen des Jahres noch fehlen. */
    function taxPrepaidNotice(rep) {
        if (rep.prepaid_open === null) return el('p', { class: 'card card-meta tax-unchecked' }, 'Ob in diesen Zahlen im Voraus bezahlte Perioden fehlen, ließ sich nicht prüfen. Bitte die Seite neu laden.');
        const open = rep.prepaid_open || [];
        if (!open.length) return null;
        const one = open.length === 1;
        const what = (one ? 'Eine im Voraus bezahlte Periode ' : open.length + ' im Voraus bezahlte Perioden ')
            + (rep.locked ? (one ? 'fehlt' : 'fehlen') + ' in diesem Jahr' : 'noch nicht gebucht');
        const why = !rep.locked
            ? 'In den Zahlen dieser Seite ist das Geld noch nicht enthalten. Parkrr bucht jede Zahlung, sobald ihre Periode vorbei ist, mit dem Tag, an dem sie als bezahlt markiert wurde.'
                + (taxWritesEnabled(rep) ? ' Erst danach lässt sich das Jahr abschließen.' : '')
            : 'Das Jahr wurde abgeschlossen, bevor das Geld gebucht war.'
                + (taxWritesEnabled(rep) ? ' Ist das Jahr wieder entsperrt, bucht Parkrr jede Zahlung nach, deren Periode vorbei ist.' : '');
        const list = el('ul', { class: 'tax-shift' });
        open.forEach((p) => list.append(el('li', {}, el('span', { class: 'v' }, eur(p.amount)),
            el('span', {}, p.person + ' · ' + (p.kind === 'recurring' ? 'Nebenkosten ' : 'Pauschale ') + p.period
                + ' · bezahlt am ' + fmtDate(p.marked_on) + (p.running ? ' · läuft noch' : rep.locked ? '' : ' · wird in Kürze gebucht')))));
        return el('details', { class: 'card tax-details', open: rep.locked },
            el('summary', {}, what + ' · ' + eur(open.reduce((sum, p) => sum + p.amount, 0))), el('p', { class: 'card-meta' }, why), list);
    }
    /** Wraps a tax form control with its label and optional help text. */
    function taxField(label, control, help) {
        const wrap = el('label', { class: 'tax-field' }, el('span', {}, label), control);
        if (help) wrap.append(el('small', { class: 'card-meta' }, help));
        return wrap;
    }
    /** Builds a tax-property select from the current report data. */
    function taxPropertySelect(rep, value, attrs = {}) {
        return el('select', attrs, ...rep.properties.map((p) => el('option', {
            value: p.id, selected: Number(value || rep.properties[0]?.id) === Number(p.id),
        }, p.name)));
    }
    /** Builds an expense-category select from the current report data. */
    function taxCategorySelect(rep, value, attrs = {}) {
        return el('select', attrs, ...rep.categories.map((c) => el('option', {
            value: c.id, selected: Number(value || rep.categories[0]?.id) === Number(c.id),
        }, c.label + ' · KZ ' + c.e1b_code)));
    }
    /** Returns a valid default entry date within the selected tax year. */
    function taxYearDate(year) {
        return year === new Date().getFullYear() ? today() : year + '-12-31';
    }
    /** Renders the expense ledger and its retry-safe receipt workflow. */
    function taxExpenseBook(rep) {
        const section = el('section', { class: 'tax-section' },
            el('div', { class: 'section-title' }, el('h3', {}, 'Werbungskosten'), el('span', { class: 'v' }, eur(rep.expense_total))));
        if (!rep.locked) {
            const prop = taxPropertySelect(rep, null, { hidden: rep.properties.length === 1 });
            const cat = taxCategorySelect(rep);
            const paid = el('input', { type: 'date', value: taxYearDate(rep.year), required: true });
            const desc = el('input', { placeholder: 'z. B. Wartung Hallentor', maxlength: 500, required: true });
            const payee = el('input', { placeholder: 'Empfänger', maxlength: 500 });
            const amount = el('input', { type: 'number', min: '0.01', step: '0.01', placeholder: '0,00', required: true });
            const vat = el('input', { type: 'number', min: '0', step: '0.01', value: '0' });
            const method = el('select', {}, el('option', { value: 'ueberweisung' }, 'Überweisung'), el('option', { value: 'bar' }, 'Bar'),
                el('option', { value: 'paypal' }, 'PayPal'), el('option', { value: 'sonstiges' }, 'Sonstiges'));
            const receipt = el('input', { type: 'file', accept: '.pdf,image/jpeg,image/png' });
            const form = el('form', { class: 'tax-form-grid' }, prop,
                taxField('Kategorie', cat), taxField('Bezahlt am', paid), taxField('Beschreibung', desc),
                taxField('Empfänger', payee), taxField('Betrag brutto', amount), taxField('davon USt', vat),
                taxField('Zahlungsart', method), taxField('Beleg (PDF/JPEG/PNG)', receipt));
            if (rep.properties.length > 1) form.prepend(taxField('Steuerobjekt', prop));
            const submit = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Ausgabe buchen');
            const bookedFields = [prop, cat, paid, desc, payee, amount, vat, method];
            const expenseKey = idempotencyKey();
            let createdExpenseID = null;
            form.append(submit);
            form.addEventListener('submit', async (e) => {
                e.preventDefault(); submit.disabled = true;
                const retryingReceipt = createdExpenseID !== null;
                try {
                    if (createdExpenseID === null) {
                        const created = await api.post('/tax/expenses', {
                            property_id: Number(prop.value), category_id: Number(cat.value), paid_on: paid.value,
                            description: desc.value, payee: payee.value, amount: Number(amount.value),
                            vat_amount: Number(vat.value || 0), payment_method: method.value,
                        }, { 'Idempotency-Key': expenseKey });
                        createdExpenseID = created.id;
                    }
                    if (receipt.files[0]) {
                        const fd = new FormData(); fd.append('file', receipt.files[0]);
                        await api.upload('/tax/expenses/' + createdExpenseID + '/receipts', fd);
                    }
                    toast(retryingReceipt ? 'Beleg gespeichert' : 'Ausgabe gebucht', 'success'); render();
                } catch (err) {
                    if (createdExpenseID !== null) {
                        bookedFields.forEach((field) => { field.disabled = true; });
                        submit.textContent = 'Beleg erneut hochladen';
                        toast('Ausgabe wurde gebucht. Beleg konnte nicht gespeichert werden: ' + err.message, 'error');
                    } else {
                        toast(err.message, 'error');
                    }
                    submit.disabled = false;
                }
            });
            section.append(el('details', { class: 'card tax-details' }, el('summary', {}, '+ Ausgabe erfassen'), taxFormPreview(rep, form)));
        }
        const list = el('div', { class: 'tax-ledger' });
        if (!rep.expenses.length) list.append(el('div', { class: 'card-meta' }, 'Keine Werbungskosten in diesem Jahr.'));
        rep.expenses.forEach((expense) => {
            const actions = el('div', { class: 'btn-row tax-row-actions' });
            if (expense.receipt_count) {
                const show = el('button', { class: 'btn btn-ghost btn-sm' }, 'Belege ' + expense.receipt_count);
                show.addEventListener('click', async () => {
                    try {
                        const items = await api.get('/tax/expenses/' + expense.id + '/receipts');
                        show.replaceWith(el('div', { class: 'tax-receipts' }, ...items.map((a) =>
                            el('a', { href: '/api/tax/receipts/' + a.id, download: '', class: 'btn btn-ghost btn-sm' }, a.filename))));
                    } catch (err) { toast(err.message, 'error'); }
                });
                actions.append(show);
            }
            if (!rep.locked && !expense.reverses_id && !expense.reversed) {
                const file = el('input', { type: 'file', accept: '.pdf,image/jpeg,image/png', hidden: true, disabled: !taxWritesEnabled(rep) });
                file.addEventListener('change', async () => {
                    if (!file.files[0]) return;
                    const fd = new FormData(); fd.append('file', file.files[0]);
                    try { await api.upload('/tax/expenses/' + expense.id + '/receipts', fd); toast('Beleg gespeichert', 'success'); render(); }
                    catch (err) { toast(err.message, 'error'); }
                });
                actions.append(el('button', { class: 'btn btn-ghost btn-sm', disabled: !taxWritesEnabled(rep), onclick: () => file.click() }, '+ Beleg'), file);
                const reverse = el('button', { class: 'btn btn-ghost btn-sm', disabled: !taxWritesEnabled(rep) }, 'Stornieren');
                reverse.addEventListener('click', async () => {
                    if (!await confirmDialog('Ausgabe stornieren?', 'Es wird eine unveränderliche Gegenbuchung erstellt.', 'Stornieren')) return;
                    try { await api.post('/tax/expenses/' + expense.id + '/reverse', {}); toast('Gegenbuchung erstellt', 'success'); render(); }
                    catch (err) { toast(err.message, 'error'); }
                });
                actions.append(reverse);
            }
            list.append(el('div', { class: 'tax-ledger-row' },
                el('div', {}, el('b', {}, expense.description),
                    el('small', {}, fmtDate(expense.paid_on) + ' · ' + expense.category + (rep.properties.length > 1 ? ' · ' + expense.property : '') + (expense.payee ? ' · ' + expense.payee : ''))),
                el('span', { class: 'v ' + (expense.amount < 0 ? 'negative' : '') }, eur(expense.amount)), actions));
        });
        section.append(list);
        return section;
    }

    /** Renders recurring tax-expense templates and booking actions. */
    function taxRecurringBook(rep) {
        const section = el('details', { class: 'card tax-details' },
            el('summary', {}, 'Wiederkehrende Ausgaben · ' + rep.recurring_expenses.length));
        if (!rep.locked) {
            const prop = taxPropertySelect(rep, null, { hidden: rep.properties.length === 1 });
            const cat = taxCategorySelect(rep);
            const desc = el('input', { required: true, maxlength: 500, placeholder: 'z. B. Versicherung' });
            const amount = el('input', { required: true, type: 'number', min: '0.01', step: '0.01' });
            const frequency = el('select', {}, el('option', { value: 'monthly' }, 'Monatlich'), el('option', { value: 'yearly' }, 'Jährlich'));
            const day = el('input', { type: 'number', min: 1, max: 28, value: 1 });
            const month = el('input', { type: 'number', min: 1, max: 12, value: 1 });
            const start = el('input', { type: 'date', value: rep.year + '-01-01' });
            const form = el('form', { class: 'tax-form-grid' }, prop, taxField('Kategorie', cat), taxField('Beschreibung', desc),
                taxField('Betrag', amount), taxField('Rhythmus', frequency), taxField('Fälligkeitstag', day),
                taxField('Monat (jährlich)', month), taxField('Beginn', start));
            if (rep.properties.length > 1) form.prepend(taxField('Steuerobjekt', prop));
            const submit = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Vorlage anlegen'); form.append(submit);
            form.addEventListener('submit', async (e) => {
                e.preventDefault();
                try {
                    await api.post('/tax/recurring', { property_id: Number(prop.value), category_id: Number(cat.value), description: desc.value,
                        payee: '', amount: Number(amount.value), payment_method: 'ueberweisung', frequency: frequency.value,
                        due_day: Number(day.value), due_month: Number(month.value), start_on: start.value, end_on: '' });
                    toast('Vorlage angelegt', 'success'); render();
                } catch (err) { toast(err.message, 'error'); }
            });
            section.append(taxFormPreview(rep, form));
        }
        const list = el('div', { class: 'tax-ledger' });
        if (!rep.recurring_expenses.length) list.append(el('div', { class: 'card-meta' }, 'Noch keine wiederkehrenden Ausgaben.'));
        rep.recurring_expenses.forEach((item) => {
            const date = el('input', { type: 'date', 'aria-label': 'Bezahlt am · ' + item.description, value: taxYearDate(rep.year), disabled: !taxWritesEnabled(rep) || rep.locked || !item.active });
            const book = el('button', { class: 'btn btn-ghost btn-sm', disabled: !taxWritesEnabled(rep) || rep.locked || !item.active }, 'Buchen');
            book.addEventListener('click', async () => {
                try { await api.post('/tax/recurring/' + item.id + '/book', { paid_on: date.value }); toast('Ausgabe gebucht', 'success'); render(); }
                catch (err) { toast(err.message, 'error'); }
            });
            const toggle = el('button', { class: 'btn btn-ghost btn-sm', disabled: !taxWritesEnabled(rep) || rep.locked }, item.active ? 'Deaktivieren' : 'Aktivieren');
            toggle.addEventListener('click', async () => {
                try { await api.put('/tax/recurring/' + item.id, { active: !item.active }); toast('Vorlage gespeichert', 'success'); render(); }
                catch (err) { toast(err.message, 'error'); }
            });
            list.append(el('div', { class: 'tax-ledger-row' },
                el('div', {}, el('b', {}, item.description), el('small', {}, eur(item.amount) + ' · ' + (item.frequency === 'monthly' ? 'monatlich' : 'jährlich') + (item.active ? '' : ' · inaktiv'))),
                date, el('div', { class: 'btn-row' }, book, toggle)));
        });
        section.append(list);
        return section;
    }

    /** Renders the depreciation ledger and asset entry form. */
    function taxAssetBook(rep) {
        const section = el('details', { class: 'card tax-details' },
            el('summary', {}, 'Anlageverzeichnis · AfA ' + eur(rep.depreciation_total)));
        if (!rep.locked) {
            const prop = taxPropertySelect(rep, null, { hidden: rep.properties.length === 1 });
            const name = el('input', { required: true, maxlength: 500, placeholder: 'z. B. Torantrieb' });
            const service = el('input', { type: 'date', required: true, value: rep.year + '-01-01' });
            const basis = el('input', { type: 'number', min: '0.01', step: '0.01', required: true });
            const life = el('input', { type: 'number', min: '0.1', max: 200, step: '0.1', required: true });
            const half = el('input', { type: 'checkbox' }); half.checked = true;
            const form = el('form', { class: 'tax-form-grid' }, prop, taxField('Wirtschaftsgut', name),
                taxField('In Betrieb seit', service), taxField('Bemessungsgrundlage', basis), taxField('Nutzungsdauer (Jahre)', life),
                el('label', { class: 'switch' }, half, el('span', { class: 'track' }), el('span', {}, 'Halbjahresregel anwenden')));
            if (rep.properties.length > 1) form.prepend(taxField('Steuerobjekt', prop));
            const submit = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Wirtschaftsgut anlegen'); form.append(submit);
            form.addEventListener('submit', async (e) => {
                e.preventDefault();
                try {
                    await api.post('/tax/assets', { property_id: Number(prop.value), name: name.value, in_service_on: service.value,
                        depreciable_basis: Number(basis.value), useful_life_years: Number(life.value), half_year_rule: half.checked,
                        disposed_on: '', notes: '' });
                    toast('Wirtschaftsgut angelegt', 'success'); render();
                } catch (err) { toast(err.message, 'error'); }
            });
            section.append(taxFormPreview(rep, form));
        }
        const list = el('div', { class: 'tax-ledger' });
        if (!rep.assets.length) list.append(el('div', { class: 'card-meta' }, 'Noch keine Wirtschaftsgüter.'));
        rep.assets.forEach((asset) => list.append(el('div', { class: 'tax-ledger-row' },
            el('div', {}, el('b', {}, asset.name), el('small', {}, 'In Betrieb ' + asset.in_service_on + ' · ' + eur(asset.depreciable_basis)
                + ' / ' + asset.useful_life_years + ' Jahre' + (rep.properties.length > 1 ? ' · ' + asset.property : ''))),
            el('span', { class: 'v' }, eur(asset.year_depreciation) + ' AfA'))));
        section.append(list);
        return section;
    }

    /** Renders tax-object assignments, settings, and year-lock controls. */
    function taxManagement(rep, garages) {
        const wrap = document.createDocumentFragment();
        const objects = el('details', { class: 'card tax-details' }, el('summary', {}, 'Steuerobjekte verwalten · ' + rep.properties.length));
        const name = el('input', { required: true, maxlength: 500 });
        const address = el('input', { maxlength: 500 });
        const postalCode = el('input', { maxlength: 500 });
        const eawz = el('input', { maxlength: 500, placeholder: 'optional' });
        /** Builds the garage assignment checkboxes for the property editor. */
        const garageChecks = garages.map((garage) => {
            const cb = el('input', { type: 'checkbox', value: garage.id });
            return { cb, node: el('label', { class: 'toggle-inline' }, cb, el('span', {}, garage.name)) };
        });
        let editingID = 0;
        const submit = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Steuerobjekt anlegen');
        const cancel = el('button', { class: 'btn btn-ghost', type: 'button', hidden: true }, 'Abbrechen');
        /** Loads one tax property into the editor, or resets it for creation. */
        const setEditing = (property) => {
            editingID = property?.id || 0;
            name.value = property?.name || '';
            address.value = property?.address || '';
            postalCode.value = property?.postal_code || '';
            eawz.value = property?.eawz || '';
            garageChecks.forEach((item) => { item.cb.checked = !!property?.garage_ids?.some((id) => Number(id) === Number(item.cb.value)); });
            submit.textContent = editingID ? 'Steuerobjekt speichern' : 'Steuerobjekt anlegen';
            cancel.hidden = !editingID;
        };
        cancel.addEventListener('click', () => setEditing(null));
        const objectList = el('div', { class: 'tax-ledger' }, ...rep.properties.map((p) => el('div', { class: 'tax-ledger-row' },
            el('div', {}, el('b', {}, p.name), el('small', {}, [p.address, p.garages].filter(Boolean).join(' · ') || 'Noch keine Adresse/Halle zugeordnet')),
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => setEditing(p) }, taxWritesEnabled(rep) ? 'Bearbeiten' : 'Details ansehen'))));
        objects.append(objectList);
        const objectForm = el('form', { class: 'tax-form-grid' }, taxField('Name', name), taxField('Lageadresse', address),
            taxField('Postleitzahl', postalCode), taxField('Einheitswert-Aktenzeichen', eawz),
            el('fieldset', { class: 'tax-garages' }, el('legend', {}, 'Hallenbereiche'), ...garageChecks.map((x) => x.node)));
        objectForm.append(el('div', { class: 'btn-row' }, submit, cancel));
        objectForm.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                const payload = { name: name.value, address: address.value, postal_code: postalCode.value, eawz: eawz.value,
                    garage_ids: garageChecks.filter((x) => x.cb.checked).map((x) => Number(x.cb.value)) };
                if (editingID) await api.put('/tax/properties/' + editingID, payload);
                else await api.post('/tax/properties', payload);
                toast(editingID ? 'Steuerobjekt gespeichert' : 'Steuerobjekt angelegt', 'success'); render();
            } catch (err) { toast(err.message, 'error'); }
        });
        objects.append(taxFormPreview(rep, objectForm)); wrap.append(objects);

        const settings = el('details', { class: 'card tax-details' }, el('summary', {}, 'Steuereinstellungen'));
        const limit = el('input', { type: 'number', min: 1, step: '0.01', value: rep.settings.small_business_limit });
        const warning = el('input', { type: 'number', min: 1, max: 100, step: 1, value: rep.settings.warning_percent });
        const opted = el('input', { type: 'checkbox' }); opted.checked = !!rep.settings.vat_opted_in;
        const form = el('form', { class: 'tax-form-grid' }, taxField('Kleinunternehmer-Grenze', limit), taxField('Warnung ab %', warning),
            el('label', { class: 'switch' }, opted, el('span', { class: 'track' }), el('span', {}, 'Zur Umsatzsteuer optiert')));
        const save = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Einstellungen speichern'); form.append(save);
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            try {
                await api.put('/tax/settings', { small_business_limit: Number(limit.value), warning_percent: Number(warning.value), vat_opted_in: opted.checked });
                toast('Einstellungen gespeichert', 'success'); render();
            } catch (err) { toast(err.message, 'error'); }
        });
        settings.append(taxFormPreview(rep, form)); wrap.append(settings);
        return wrap;
    }

    // Full tax-book workspace.
    routes.taxyear = async (page) => {
        if (!canTax()) { page.innerHTML = ''; page.append(emptyState('lock', 'Nur für Administratoren und die Buchhaltung.')); return; }
        const nowYear = new Date().getFullYear();
        if (taxYear == null) taxYear = nowYear - 1;
        const [rep, garages] = await Promise.all([api.get('/reports/tax-year?year=' + taxYear), api.get('/garages')]);
        page.innerHTML = '';
        // Dieselbe Komponente wie auf der Uebersicht. Die Liste beginnt ein Jahr vor dem
        // gewaehlten (hoechstens zehn zurueck), damit ‹ wie bisher bis 2000 weiterfuehrt.
        const firstTaxYear = Math.max(2000, Math.min(taxYear - 1, nowYear - 9));
        const taxYears = []; for (let y = firstTaxYear; y <= nowYear; y++) taxYears.push(y);
        const yearSel = yearPicker({ years: taxYears, year: taxYear, label: 'Steuerjahr', cls: 'tax-year',
            onChange: async (year) => { taxYear = year; await render(); } });
        page.append(el('div', { class: 'page-head' }, el('h2', {}, 'Steuerjahr'), el('div', { class: 'page-head-actions' }, yearSel)));
        page.append(taxAccessNotice(rep));

        const income = taxRule ? rep.total_with_rule : rep.total_by_date;
        const surplus = taxRule ? rep.surplus_with_rule : rep.surplus;
        // Hallenblick: die drei Zahlen als Rechnung. Gerechnet hat der Server
        // (Überschuss = Einnahmen − Werbungskosten − AfA); die Zeichen dazwischen
        // erklären nur, wie sie zusammenhängen.
        const op = (sign, word) => el('span', { class: 'fig-op' }, el('span', { 'aria-hidden': 'true' }, sign), el('span', { class: 'sr-only' }, word));
        const total = stat(eur(surplus), 'Überschuss ' + rep.year);
        total.classList.add('tax-eq-total');
        page.append(el('div', { class: 'stat-grid tax-eq' }, stat(eur(income), taxRule ? 'Einnahmen · ungeprüfte Simulation' : 'Einnahmen nach Zuflussdatum'),
            op('−', 'minus'), stat(eur(rep.expense_total + rep.depreciation_total), 'Werbungskosten inkl. AfA'), op('=', 'ergibt'), total));

        const lock = el('button', { class: 'btn ' + (rep.locked ? 'btn-ghost' : 'btn-primary') + ' btn-sm', disabled: !taxWritesEnabled(rep) }, rep.locked ? 'Jahr entsperren' : 'Jahr abschließen');
        lock.addEventListener('click', async () => {
            // Solange eine Zahlung des Jahres noch zu buchen ist, schließt der Server es nicht ab. Dann gar nicht erst
            // fragen, und danach neu laden: Womöglich ist sie inzwischen gebucht.
            const unbooked = rep.locked ? 0 : (rep.prepaid_open || []).length;
            if (unbooked) {
                if (await confirmDialog('Jahr noch nicht abschließbar', (unbooked === 1 ? 'Eine im Voraus bezahlte Periode ist' : unbooked + ' im Voraus bezahlte Perioden sind')
                    + ' noch nicht gebucht. Parkrr bucht jede Zahlung von selbst, sobald ihre Periode vorbei ist, und sieht dafür stündlich nach. Danach lässt sich das Jahr abschließen.',
                'Verstanden', { tone: 'neutral', single: true })) render();
                return;
            }
            const title = rep.locked ? 'Steuerjahr entsperren?' : 'Steuerjahr abschließen?';
            const message = rep.locked ? 'Danach sind wieder Änderungen an Buchungen und Zuflussdaten möglich.'
                : 'Buchungen, Belege, AfA und Zuflussdaten dieses Jahres werden gegen Änderungen gesperrt.';
            if (!await confirmDialog(title, message, rep.locked ? 'Entsperren' : 'Abschließen', { tone: 'neutral' })) return;
            try {
                if (rep.locked) await api.del('/tax/years/' + rep.year + '/lock');
                else await api.post('/tax/years/' + rep.year + '/lock', {});
                toast(rep.locked ? 'Steuerjahr entsperrt' : 'Steuerjahr abgeschlossen', 'success'); render();
            } catch (err) { toast(err.message, 'error'); if (err.status === 409) render(); }
        });
        page.append(el('div', { class: 'tax-toolbar' },
            el('span', { class: 'badge ' + (rep.locked ? 'badge-ok' : '') }, rep.locked ? 'Abgeschlossen' : taxWritesEnabled(rep) ? 'In Bearbeitung' : 'Offen · nur lesend'), lock,
            el('span', { class: 'card-meta' }, 'Keine Steuerberatung · Werte vor Abgabe prüfen.')));
        const prepaidNotice = taxPrepaidNotice(rep);
        if (prepaidNotice) page.append(prepaidNotice);

        // Cash receipts are not a verified VAT-turnover basis. No misleading
        // threshold gauge or automatic tax-status decision from this ledger.
        const limitCard = el('div', { class: 'card tax-limit' },
            el('div', { class: 'tax-limit-head' }, el('h3', {}, 'Kleinunternehmer · Umsatzprüfung'), el('b', {}, 'Nicht geprüft')),
            el('div', { class: 'card-meta' }, eur(rep.total_by_date) + ' erfasste Zahlungseingänge · kein Nachweis der Umsatzgrenze'),
            el('p', { class: 'card-meta' }, 'Leistungsumsätze, weitere unternehmerische Umsätze und das Vorjahr müssen gesondert geprüft werden. Parkrr ändert daraus weder Steuersatz noch bestehende Beträge.'));
        const [{ createTaxReview }, { createTaxImport }] = await Promise.all([loadRouteModule(loadTaxReview), loadRouteModule(loadTaxImport)]);
        page.append(limitCard, createTaxReview(rep, { el, field: taxField, api, eur }),
            createTaxImport(rep, { el, field: taxField, api, eur }));

        const ruleCheck = el('input', { type: 'checkbox', id: 'tax_rule_full' }); ruleCheck.checked = taxRule;
        ruleCheck.addEventListener('change', () => { taxRule = ruleCheck.checked; render(); });
        const shifted = rep.shifted_in.length + rep.shifted_out.length;
        page.append(el('details', { class: 'card tax-details' }, el('summary', {}, '15-Tage-Regel' + (shifted ? ' · ' + shifted + ' Prüfposten' : '')),
            el('label', { class: 'switch' }, ruleCheck, el('span', { class: 'track' }),
                el('span', {}, 'Unbestätigte Jahreswechsel-Zuordnung simulieren')),
            el('p', { class: 'card-meta' }, 'Nur eine Prüfsimulation für Einnahmen, keine bestätigte Steuerzuordnung. Fälligkeit und Regelmäßigkeit sind nicht geprüft; Ausgaben werden nicht umgeordnet. Abschlusskorrekturen gesondert bestätigen.'),
            shifted ? taxShiftList(rep) : el('div', { class: 'card-meta' }, 'Keine betroffene Zahlung.')));

        const monthCard = el('div', { class: 'chart-card' }, el('h3', {}, 'Einnahmen pro Monat · ' + rep.year));
        monthCard.append(chartBars(rep.by_month, MONTHS, 'Einnahmen pro Monat', false)); page.append(monthCard);
        page.append(el('div', { class: 'tax-grid' },
            el('div', { class: 'card' }, el('h3', {}, 'Nach Art'), taxRows(rep.by_kind, rep.total_by_date)),
            el('div', { class: 'card' }, el('h3', {}, 'Nach Zahlungsart'), taxRows(rep.by_method, rep.total_by_date))));

        if (rep.property_summaries.length) {
            const grid = el('div', { class: 'tax-grid' });
            rep.property_summaries.forEach((item) => grid.append(el('div', { class: 'card tax-property-summary' }, el('h3', {}, item.name),
                item.address ? el('div', { class: 'card-meta' }, item.address) : null,
                el('dl', { class: 'tax-kv' }, el('dt', {}, 'Einnahmen'), el('dd', {}, eur(taxRule ? item.income_with_rule : item.income_by_date)),
                    el('dt', {}, 'Werbungskosten'), el('dd', {}, eur(item.expenses)), el('dt', {}, 'AfA'), el('dd', {}, eur(item.depreciation)),
                    el('dt', {}, 'Überschuss'), el('dd', { class: 'strong' }, eur(taxRule ? item.surplus_with_rule : item.surplus))))));
            page.append(el('section', { class: 'tax-section' }, el('h3', {}, rep.property_summaries.length > 1 ? 'Ergebnis je Steuerobjekt' : 'Steuerobjekt'), grid));
        }

        if (rep.review_payments.length) {
            const reviewTitle = rep.properties.length > 1 ? 'Zuflussdaten & Objekte prüfen' : 'Zuflussdaten prüfen';
            const review = el('details', { class: 'card tax-details' }, el('summary', {}, reviewTitle + ' · ' + rep.review_payments.length));
            review.append(el('p', { class: 'card-meta' }, 'Die steuerliche Zuordnung wird separat gespeichert; die unveränderliche Zahlung bleibt bestehen.'));
            const list = el('div', { class: 'tax-ledger' });
            rep.review_payments.forEach((payment) => {
                const date = el('input', { type: 'date', 'aria-label': 'Zuflussdatum · ' + payment.person, value: String(payment.paid_on).slice(0, 10), disabled: !taxWritesEnabled(rep) || rep.locked || !payment.slider });
                const prop = taxPropertySelect(rep, payment.property_id, { 'aria-label': 'Steuerobjekt · ' + payment.person, disabled: !taxWritesEnabled(rep) || rep.locked || rep.properties.length === 1 });
                const save = el('button', { class: 'btn btn-ghost btn-sm', disabled: !taxWritesEnabled(rep) || rep.locked }, 'Speichern');
                save.addEventListener('click', async () => {
                    try { await api.put('/tax/payments/' + payment.id, { received_on: date.value, property_id: Number(prop.value) }); toast('Steuerzuordnung gespeichert', 'success'); render(); }
                    catch (err) { toast(err.message, 'error'); }
                });
                list.append(el('div', { class: 'tax-ledger-row' }, el('div', {}, el('b', {}, payment.person),
                    el('small', {}, eur(payment.amount) + ' · Buchung ' + fmtDate(payment.booked_on))), date,
                    rep.properties.length > 1 ? prop : null, save));
            });
            review.append(list); page.append(review);
        }

        page.append(taxExpenseBook(rep), taxRecurringBook(rep), taxAssetBook(rep));

        const e1b = el('div', { class: 'card' }, el('h3', {}, 'E1b-Vorschau'));
        rep.property_summaries.forEach((property) => {
            if (rep.property_summaries.length > 1) e1b.append(el('h4', {}, property.name));
            e1b.append(taxRows(rep.e1b.filter((item) => item.property_id === property.id)
                .map((item) => ({ label: 'Kennzahl ' + item.code + ' · ' + item.label,
                    amount: taxRule && item.code === '9460' ? property.income_with_rule : item.amount })), Math.max(1, income)));
        });
        e1b.append(el('p', { class: 'card-meta' }, 'Zuordnung nach dem amtlichen E1b-Schema; Sonderfälle und Verteilungen bitte fachlich prüfen.'));
        page.append(e1b, taxManagement(rep, garages));

        const q = '?year=' + rep.year + (taxRule ? '&rule=1' : '');
        page.append(el('div', { class: 'chart-card' }, el('h3', {}, 'Für den Steuerberater'),
            el('div', { class: 'muted tax-export-note' }, 'Einnahmen, Werbungskosten, AfA, E1b-Vorschau und Belege für Vermietung und Verpachtung.'),
            el('div', { class: 'btn-row tax-export-actions' },
                el('a', { class: 'btn btn-primary btn-sm', href: '/api/reports/tax-year.zip' + q, download: '' }, icon('download', 15), ' Komplettes Exportpaket (ZIP)'),
                el('a', { class: 'btn btn-ghost btn-sm', href: '/api/reports/tax-year.pdf' + q, download: '' }, icon('receipt', 15), ' Jahresübersicht (PDF)'),
                el('a', { class: 'btn btn-ghost btn-sm', href: '/api/reports/tax-year.csv' + q, download: '' }, icon('download', 15), ' Einnahmen (CSV)'))));
    };

    routes.billing = async (page) => {
        if (!isAdmin()) { page.innerHTML = ''; page.append(emptyState('lock', 'Nur für Administratoren.')); return; }
        const s = (await api.get('/billing/settings')) || {};
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' },
            el('button', { class: 'back-btn', onclick: () => navigate('dashboard'), 'aria-label': 'Zurück' }, '‹'),
            el('h2', { style: 'margin:0' }, 'Rechnungs-Einstellungen')));

        const field = (label, input, help) => {
            const helpId = input.id + '-help';
            if (help) input.setAttribute('aria-describedby', helpId);
            return el('div', { class: 'bill-field' }, el('label', { for: input.id }, label), input,
                help ? el('div', { class: 'card-meta', id: helpId }, help) : null);
        };
        const inp = (name, val, attrs = {}) => el('input', Object.assign({ id: 'bs_' + name, value: val ?? '' }, attrs));

        const seller = el('div', { class: 'card' }, el('h3', {}, 'Aussteller'),
            field('Name / Firma', inp('seller_name', s.seller_name)),
            field('Adresse', el('textarea', { id: 'bs_seller_address', rows: '2' }, s.seller_address || '')),
            field('UID-Nummer (ATU…)', inp('seller_uid', s.seller_uid), 'Pflicht bei USt-Ausweis.'));

        const klCheck = el('input', { type: 'checkbox', id: 'bs_klein' });
        klCheck.checked = s.kleinunternehmer !== false;
        const rateSel = el('select', { id: 'bs_rate' },
            ...[20, 13, 10].map((r) => { const o = el('option', { value: String(r) }, r + ' %'); if (Number(s.ust_rate) === r) o.selected = true; return o; }));
        const rateWrap = field('USt-Satz', rateSel, 'Österreich: 20 % (Regelsatz, u. a. Einstellplatz), 13 %, 10 %.');
        const applyKl = () => { rateWrap.style.display = klCheck.checked ? 'none' : ''; };
        klCheck.addEventListener('change', applyKl);
        const tax = el('div', { class: 'card' }, el('h3', {}, 'Steuer'),
            el('label', { class: 'switch' }, klCheck, el('span', { class: 'track' }), el('span', {}, 'Kleinunternehmer (§ 6 Abs 1 Z 27 UStG – keine USt)')),
            rateWrap);
        applyKl();

        const numbering = el('div', { class: 'card' }, el('h3', {}, 'Nummerierung & Zahlung'), el('div', { class: 'billing-fields' },
            field('Rechnungsnr.-Präfix', inp('prefix', s.invoice_prefix, { placeholder: '2026-' })),
            field('Nächste Nummer', inp('next_no', s.next_invoice_no ?? 1, { type: 'number', min: '1' }), 'Kann nur vorwärts gesetzt werden.'),
            field('Stellen (Nullen)', inp('pad', s.number_pad ?? 4, { type: 'number', min: '1', max: '10' })),
            field('Zahlungsziel (Tage)', inp('terms', s.payment_terms_days ?? 14, { type: 'number', min: '0' }))));
        const banking = el('div', { class: 'card' }, el('h3', {}, 'Bankverbindung & Fußnote'),
            el('div', { class: 'billing-fields' }, field('IBAN', inp('iban', s.iban)), field('BIC', inp('bic', s.bic))),
            field('Fußnote', el('textarea', { id: 'bs_footer', rows: '2' }, s.footer_note || '')));

        const saveBtn = el('button', { class: 'btn btn-primary', type: 'submit' }, 'Einstellungen speichern');
        const feedback = el('p', { class: 'save-feedback', role: 'status', 'aria-live': 'polite' });
        const form = el('form', { class: 'billing-form' });
        form.addEventListener('submit', async (e) => {
            e.preventDefault();
            if (saveBtn.disabled) return;
            const val = (id) => (document.getElementById(id) || {}).value;
            const payload = {
                seller_name: val('bs_seller_name'), seller_address: val('bs_seller_address'), seller_uid: val('bs_seller_uid'),
                kleinunternehmer: klCheck.checked, ust_rate: Number(rateSel.value),
                invoice_prefix: val('bs_prefix'), next_invoice_no: Number(val('bs_next_no')) || 1,
                number_pad: Number(val('bs_pad')) || 4, payment_terms_days: Number(val('bs_terms')) || 0,
                iban: val('bs_iban'), bic: val('bs_bic'), footer_note: val('bs_footer'),
            };
            saveBtn.disabled = true;
            saveBtn.textContent = 'Speichert …'; feedback.textContent = '';
            try { await api.post('/billing/settings', payload); feedback.textContent = 'Einstellungen gespeichert.'; toast('Gespeichert', 'success'); }
            catch (err) { feedback.textContent = 'Nicht gespeichert: ' + err.message; toast(err.message, 'error'); }
            finally { saveBtn.disabled = false; saveBtn.textContent = 'Einstellungen speichern'; }
        });
        form.append(el('div', { class: 'billing-grid' }, el('div', { class: 'billing-col' }, seller, tax), el('div', { class: 'billing-col' }, numbering, banking)),
            el('div', { class: 'form-savebar' }, saveBtn, feedback));
        page.append(form);
        page.append(await mailAutomationCard());
    };

    // Steht statt einer Einstellung, die nicht geladen werden konnte. Mit leeren Werten gezeigt, schriebe
    // „Speichern“ die über die echten. Eine Anfrage zur Zeit: Käme danach noch eine zweite Antwort,
    // überschriebe sie, was inzwischen geändert ist.
    function notLoaded(what, retry) {
        const again = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async () => {
            again.disabled = true;
            try { await retry(); } finally { again.disabled = false; }
        } }, 'Erneut versuchen');
        return el('div', { class: 'load-notice', role: 'status' }, el('span', {}, what + ' Ändern geht erst, wenn sie da ist.'), again);
    }

    // Mail-Automatik (Ausbau 19 und 20): beides aus, bis es bewusst eingeschaltet wird.
    async function mailAutomationCard() {
        let m;
        try { m = await api.get('/mail-automation'); }
        catch (e) {
            const card = el('section', { class: 'card mail-automation', 'aria-labelledby': 'ma-title' }, el('h3', { id: 'ma-title' }, 'Mail-Automatik'),
                notLoaded('Die Einstellung konnte nicht geladen werden.', async () => card.replaceWith(await mailAutomationCard())));
            return card;
        }
        const send = el('input', { type: 'checkbox', id: 'ma_send' }); send.checked = !!m.auto_send_invoices;
        const dun = el('input', { type: 'checkbox', id: 'ma_dunning' }); dun.checked = !!m.auto_dunning;
        const days = el('input', { type: 'number', id: 'ma_days', min: '3', max: '90', value: m.dunning_days || 14, 'aria-describedby': 'ma_days_help' });
        // Eigene Klasse: .save-feedback gehört dem Formular darüber (eine Statuszeile je Seite).
        const endDays = el('input', { type: 'number', id: 'ma_end', min: '0', max: '60', value: m.end_reminder_days || 0, 'aria-describedby': 'ma_end_help' });
        const fb = el('p', { class: 'mail-feedback', role: 'status', 'aria-live': 'polite' });
        const btn = el('button', { class: 'btn btn-primary', type: 'button' }, 'Mail-Automatik speichern');
        btn.addEventListener('click', async () => {
            btn.disabled = true; fb.textContent = '';
            try {
                await api.put('/mail-automation', { auto_send_invoices: send.checked, auto_dunning: dun.checked, dunning_days: Number(days.value) || 14, end_reminder_days: Math.max(0, Number(endDays.value) || 0) });
                fb.textContent = 'Gespeichert.'; toast('Mail-Automatik gespeichert', 'success');
            } catch (e) { fb.textContent = 'Nicht gespeichert: ' + e.message; toast(e.message, 'error'); }
            finally { btn.disabled = false; }
        });
        return el('section', { class: 'card mail-automation', 'aria-labelledby': 'ma-title' },
            el('h3', { id: 'ma-title' }, 'Mail-Automatik'),
            el('p', { class: 'card-meta' }, state.capabilities.mail ? 'Mails gehen über eine Warteschlange und werden bei Störungen wiederholt.' : 'E-Mail ist nicht eingerichtet: Einstellungen werden gespeichert, verschickt wird erst mit SMTP.'),
            el('label', { class: 'switch' }, send, el('span', { class: 'track' }), el('span', {}, 'Rechnungen aus dem automatischen Lauf per Mail senden')),
            el('label', { class: 'switch' }, dun, el('span', { class: 'track' }), el('span', {}, 'Automatisch mahnen (Zahlungserinnerung, 1. und 2. Mahnung)')),
            el('div', { class: 'bill-field' }, el('label', { for: 'ma_days' }, 'Tage bis zur nächsten Stufe'), days,
                el('div', { class: 'card-meta', id: 'ma_days_help' }, 'Ab Fälligkeit bzw. ab der letzten Mahnung. Die Stufe zählt erst, wenn die Mail zugestellt ist. Personen lassen sich einzeln ausnehmen.')),
            el('div', { class: 'bill-field' }, el('label', { for: 'ma_end' }, 'Erinnerung vor Vertragsende (Tage)'), endDays,
                el('div', { class: 'card-meta', id: 'ma_end_help' }, '0 = aus. Kunden bekommen so viele Tage vor dem Ende eine Mail: verlängern oder Abholtermin vereinbaren, beides auch über das Portal.')),
            el('div', { class: 'form-savebar' }, btn, fb));
    }

    // ================= VEHICLES =================
    // Bulk-Aktionen für Gefährte (Hundert 54): mehrere auf einmal abholen oder
    // stornieren — Saisonende heißt sonst dreißigmal derselbe Klickpfad. Der Bulk
    // ruft je Gefährt DENSELBEN Status-Endpunkt wie der Einzelweg (gleiche Regeln:
    // Enddatum, Archivierung, Historie) und meldet das ECHTE Ergebnis (ok/fehl).
    const bulkSel = new Set();
    let bulkMode = false;
    let vehFiltersOpen = false; // Telefon: Filtergruppe der Gefährte-Liste aufgeklappt

    function bulkBar() {
        const bar = el('div', { class: 'bulk-bar', hidden: !bulkMode });
        const count = el('b', {}, '0');
        const run = async (status, label) => {
            const ids = Array.from(bulkSel).filter((id) => !leaving.has('/vehicles/' + id)); // was gerade gelöscht wird, steht nicht mehr da
            if (!ids.length) { toast('Nichts ausgewählt', 'error'); return; }
            if (!await confirmDialog(label + '?', ids.length + ' Gefährt(e) werden ' + (status === 'collected' ? 'als abgeholt (heute) markiert' : 'storniert') + '. Jeder Wechsel folgt denselben Regeln wie der Einzelweg.', label, { tone: status === 'collected' ? 'neutral' : 'danger' })) return;
            // Der Einzelweg schickt IMMER ein Datum. Ohne eines nimmt der Server den
            // Zweig `end_date = COALESCE(end_date, CURRENT_DATE)` und lässt ein bereits
            // eingetragenes — womöglich weit künftiges — Abholdatum stehen: das Gefährt
            // galt als abgeholt, die Miete lief weiter, und der Dialog hatte "(heute)"
            // zugesagt. Beim Stornieren bleibt es beim Serververhalten: dort verspricht
            // der Dialog kein Datum, und ein zurückgezogenes Enddatum kann an einer
            // bereits fakturierten Periode scheitern.
            const body = { status, note: 'Bulk-Aktion' };
            if (status === 'collected') body.date = today();
            let ok = 0, firstErr = '';
            const failedIds = [];
            for (const id of ids) {
                try { await api.post('/vehicles/' + id + '/status', body); ok++; }
                catch (e) { failedIds.push(id); if (!firstErr) firstErr = e.message || ''; }
            }
            // Nur das Erledigte aus der Auswahl nehmen. Vorher wurde sie vollständig
            // geleert, und nach "5 erledigt · 3 fehlgeschlagen" musste der Betreiber die
            // drei von Hand wiederfinden. Bleibt etwas offen, bleibt auch der Modus an.
            bulkSel.clear();
            failedIds.forEach((id) => bulkSel.add(id));
            bulkMode = failedIds.length > 0;
            const fail = failedIds.length;
            toast(fail ? ok + ' erledigt · ' + fail + ' fehlgeschlagen' + (firstErr ? ' (' + firstErr + ')' : '') : ok + ' erledigt', fail ? 'warn' : 'success');
            render();
        };
        bar.append(
            el('span', {}, count, ' ausgewählt'),
            el('button', { class: 'btn btn-primary btn-sm', onclick: () => run('collected', 'Abholen') }, 'Als abgeholt markieren'),
            el('button', { class: 'btn btn-ghost btn-sm', onclick: () => run('cancelled', 'Stornieren') }, 'Stornieren'),
            el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { bulkSel.clear(); bulkMode = false; render(); } }, 'Abbrechen'));
        bar._sync = () => { count.textContent = String(bulkSel.size); bar.hidden = !bulkMode; };
        return bar;
    }

    // Umhüllt eine Gefährt-Karte mit einer Auswahl-Checkbox, wenn der Bulk aktiv ist.
    function bulkWrap(card, v, bar) {
        if (!bulkMode) return card;
        const cb = el('input', { type: 'checkbox', class: 'bulk-cb', 'aria-label': (v.label || v.category_name || 'Gefährt') + ' auswählen' });
        cb.checked = bulkSel.has(v.id);
        cb.addEventListener('change', () => { if (cb.checked) bulkSel.add(v.id); else bulkSel.delete(v.id); if (bar && bar._sync) bar._sync(); });
        // Klicks auf die Checkbox dürfen nicht zur Detailseite springen.
        cb.addEventListener('click', (e) => e.stopPropagation());
        return el('div', { class: 'bulk-wrap', ...entryOf('/vehicles/' + v.id) }, cb, card);
    }

    // Saisonwechsel (Ausbau 21): abgeholte Gefährte der letzten zwölf Monate in einem
    // Zug erneut einstellen. Jede Zeile läuft über „Erneut einstellen“ (eigener Eintrag
    // im Protokoll, Fotos mitkopiert); bereits wieder eingestellte fehlen in der Liste.
    async function seasonRolloverDialog(vehicles) {
        const t = today();
        const yearAgo = addDaysYmd(t, -365);
        // Ohne Kennzeichen und Bezeichnung zählt der Tarif: Sonst gälten alle namenlosen einer Person als eines.
        const key = (v) => String(v.person_id) + '|' + (norm(v.license_plate || '') || norm(v.label || '') || 'tarif ' + v.category_id);
        const restored = new Set(vehicles.filter((v) => v.status !== 'cancelled' && !(v.status === 'collected')).map(key));
        const candidates = vehicles.filter((v) => v.status === 'collected' && v.end_date && v.end_date.slice(0, 10) >= yearAgo && !restored.has(key(v)));
        if (!candidates.length) { toast('Keine abgeholten Gefährte der letzten zwölf Monate, die noch nicht wieder eingestellt sind'); return; }
        const now = new Date();
        const defStart = (now.getMonth() >= 10 ? now.getFullYear() + 1 : now.getFullYear()) + '-11-01';
        const catPrice = (v) => { const c = state.categories.find((x) => x.id === v.category_id); return c ? (v.billing_period === 'yearly' ? c.default_yearly_cost : c.default_monthly_cost) : null; };
        jobModal('Saisonwechsel', 'Einstellen', (body) => {
            const startIn = el('input', { type: 'date', id: 'sr_start', value: defStart });
            const tariff = el('input', { type: 'checkbox', id: 'sr_tariff' });
            const reserve = el('input', { type: 'checkbox', id: 'sr_reserve', checked: defStart > t });
            startIn.addEventListener('change', () => { reserve.checked = startIn.value > today(); });
            body.append(el('div', { class: 'sr-opts' },
                el('label', { for: 'sr_start' }, 'Neuer Beginn', startIn),
                el('label', { class: 'switch' }, tariff, el('span', { class: 'track' }), el('span', {}, 'Aktueller Tarif statt Vorjahrespreis')),
                el('label', { class: 'switch' }, reserve, el('span', { class: 'track' }), el('span', {}, 'Als Reservierung bis zum Beginn'))));
            const boxes = new Map();
            const list = el('div', { class: 'remind-list' });
            candidates.forEach((v) => {
                const cb = el('input', { type: 'checkbox', id: 'sr_' + v.id, checked: true });
                boxes.set(v.id, cb);
                const now$ = eur(v.effective_rate), cat$ = catPrice(v);
                list.append(el('label', { class: 'remind-row', for: 'sr_' + v.id }, cb,
                    el('span', {}, el('strong', {}, esc(vehicleTitle(v)) + ' · ' + esc(v.person_name || '')),
                        el('span', { class: 'card-meta' }, 'abgeholt ' + fmtDate(v.end_date) + ' · bisher ' + now$
                            + (cat$ != null && Math.abs(cat$ - v.effective_rate) > 0.005 ? ', Tarif heute ' + eur(cat$) : '')))));
            });
            body.append(list);
            return async (say) => {
                const ids = [...boxes].filter(([, cb]) => cb.checked).map(([id]) => id);
                if (!ids.length || !startIn.value) { say('Gefährte und Beginn wählen.'); return null; }
                let ok = 0; const failed = [];
                for (const id of ids) {
                    say('Stelle ' + (ok + failed.length + 1) + ' von ' + ids.length + ' ein …');
                    try { await api.post('/vehicles/' + id + '/duplicate', { start_date: startIn.value, current_tariff: tariff.checked, reserve: reserve.checked }); ok++; }
                    catch (e) { failed.push({ name: esc(vehicleTitle(candidates.find((v) => v.id === id) || {}) || 'Gefährt'), error: e.message }); }
                }
                return { text: ok + ' von ' + ids.length + ' eingestellt.', failed };
            };
        });
    }

    // Gleiche Regel wie GET /api/vehicles/incomplete: nur aktive Gefährte zählen.
    function vehicleMissing(v, cs) {
        if (v.archived || !(v.status === 'stored' || v.status === 'reserved')) return cs.missing === 'power' && cs.powerIds && cs.powerIds.has(v.id);
        if (cs.missing === 'dims') return v.length_m == null || v.width_m == null;
        if (cs.missing === 'plate') return !String(v.license_plate || '').trim();
        if (cs.missing === 'power') return !!(cs.powerIds && cs.powerIds.has(v.id));
        return true;
    }

    // ================= WARTELISTE (Ausbau 31) =================
    function waitlistForm(existing) {
        const cats = state.categories.filter((c) => !c.archived);
        return formModal({
            title: existing ? 'Wartelisten-Eintrag bearbeiten' : 'Auf die Warteliste',
            fields: [
                { name: 'name', label: 'Name', required: true, value: existing?.name },
                { name: 'email', label: 'E-Mail', type: 'email', value: existing?.email },
                { name: 'phone', label: 'Telefon', value: existing?.phone },
                { name: 'category_id', label: 'Tarif / Typ', type: 'select', value: existing?.category_id ?? '', options: [{ value: '', label: 'noch offen' }].concat(cats.map((c) => ({ value: c.id, label: c.name }))) },
                { name: 'wanted_from', label: 'Gewünscht ab', type: 'date', value: existing?.wanted_from ? existing.wanted_from.slice(0, 10) : '' },
                { name: 'wanted_until', label: 'Gewünscht bis', type: 'date', value: existing?.wanted_until ? existing.wanted_until.slice(0, 10) : '' },
                { name: 'length_m', label: 'Länge (m)', type: 'number', step: '0.01', min: 0, value: existing?.length_m ?? '' },
                { name: 'width_m', label: 'Breite (m)', type: 'number', step: '0.01', min: 0, value: existing?.width_m ?? '' },
                { name: 'note', label: 'Notiz', type: 'textarea', value: existing?.note },
                { name: 'consent', label: 'Einwilligung liegt vor: Kontaktdaten dürfen für die Warteliste ein Jahr gespeichert werden', type: 'checkbox', value: existing ? !!existing.consent : false },
            ],
            save: async (d) => {
                const num = (v) => (v === '' || v == null ? null : Number(v));
                const payload = { name: d.name, email: d.email, phone: d.phone, category_id: d.category_id ? Number(d.category_id) : null,
                    wanted_from: d.wanted_from || null, wanted_until: d.wanted_until || null, length_m: num(d.length_m), width_m: num(d.width_m),
                    note: d.note, consent: !!d.consent, status: existing?.status || 'offen' };
                // The loaded version: a conversion made meanwhile must not be undone by this form.
                if (existing) await api.put('/waitlist/' + existing.id, { ...payload, expected_updated_at: existing.updated_at });
                else await api.post('/waitlist', payload);
                toast('Warteliste gespeichert', 'success'); render();
            },
        });
    }
    routes.waitlist = async (page) => {
        if (!canManage()) { page.innerHTML = ''; page.append(emptyState('lock', 'Nur für Bearbeiter.')); return; }
        await refreshLookups();
        const items = (await api.get('/waitlist')) || [];
        const STATUS = { offen: ['offen', 'badge-reserved'], uebernommen: ['übernommen', 'badge-stored'], abgesagt: ['abgesagt', 'badge-ended'] };
        mountList(page, {
            stateKey: 'waitlist', title: 'Warteliste', emptyIcon: 'users', items,
            onAdd: () => waitlistForm(), addLabel: '+ Eintrag', firstLabel: '+ Erster Eintrag',
            firstText: 'Niemand wartet. Ist die Halle voll, notierst du Anfragen hier statt auf einem Zettel; wer zuerst fragt, steht oben.',
            searchText: (e) => norm([e.name, e.email, e.phone, e.category_name, e.note].join(' ')),
            sorts: [{ label: 'Wer zuerst fragte', cmp: (a, b) => (a.status === 'offen' ? 0 : 1) - (b.status === 'offen' ? 0 : 1) || String(a.created_at).localeCompare(String(b.created_at)) }],
            render: (e) => {
                const [label, cls] = STATUS[e.status] || [e.status, ''];
                const wish = [e.category_name, e.wanted_from ? 'ab ' + fmtDate(e.wanted_from) : '', e.wanted_until ? 'bis ' + fmtDate(e.wanted_until) : '',
                    e.length_m ? e.length_m + ' × ' + (e.width_m || '?') + ' m' : ''].filter(Boolean).join(' · ');
                return el('div', { class: 'card' },
                    el('div', { class: 'card-row' },
                        el('div', { style: 'flex:1' }, el('h3', {}, esc(e.name), ' ', el('span', { class: 'badge ' + cls }, label)),
                            el('div', { class: 'card-meta' }, [e.email, e.phone].filter(Boolean).join(' · ')),
                            wish ? el('div', { class: 'card-meta' }, esc(wish)) : null,
                            el('div', { class: 'card-meta' }, 'eingetragen ' + fmtDate(e.created_at) + (e.note ? ' · ' + esc(e.note) : ''))),
                        el('div', { class: 'card-actions' },
                            e.status === 'offen' ? el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: async () => {
                                const here = openingHere();
                                try {
                                    const res = await api.post('/waitlist/' + e.id + '/convert', {});
                                    await refreshLookups();
                                    toast('Person angelegt', 'success');
                                    if (!here()) return;
                                    navigate('persons/' + res.person_id);
                                    setTimeout(() => location.hash === '#/persons/' + res.person_id && vehicleForm(null, res.person_id, { person_name: e.name, category_id: e.category_id || undefined, start_date: e.wanted_from ? e.wanted_from.slice(0, 10) : undefined }), 400);
                                } catch (err) { toast(err.message, 'error'); }
                            } }, 'Übernehmen') : null,
                            e.person_id ? el('a', { class: 'btn btn-ghost btn-sm', href: '#/persons/' + e.person_id }, 'Person') : null,
                            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': e.name + ' bearbeiten', onclick: () => waitlistForm(e) }, icon('edit')),
                            e.status === 'offen' ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async () => {
                                // Nur die Felder, die der Server kennt (unbekannte lehnt er ab).
                                const body = { name: e.name, email: e.email, phone: e.phone, category_id: e.category_id, length_m: e.length_m, width_m: e.width_m,
                                    wanted_from: e.wanted_from ? e.wanted_from.slice(0, 10) : null, wanted_until: e.wanted_until ? e.wanted_until.slice(0, 10) : null,
                                    note: e.note, consent: e.consent, status: 'abgesagt', expected_updated_at: e.updated_at };
                                try { await api.put('/waitlist/' + e.id, body); toast('Abgesagt', 'success'); render(); }
                                catch (err) { toast(err.message, 'error'); }
                            } }, 'Absagen') : null,
                            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': e.name + ' löschen', onclick: async () => {
                                if (!await confirmDialog('Eintrag löschen?', e.name + ' wird von der Warteliste gelöscht.', 'Löschen')) return;
                                try { await api.del('/waitlist/' + e.id); toast('Gelöscht', 'success'); render(); } catch (err) { toast(err.message, 'error'); }
                            } }, icon('trash')))));
            },
        });
    };

    // ================= SERVICEAUFGABEN (Ausbau 25) =================
    const SERVICE_SCOPE = { vehicle: 'Ein Gefährt', category: 'Ein Tarif', all: 'Alle eingelagerten', power: 'Alle mit Ladebedarf' };
    async function serviceTaskForm(existing, preset) {
        const here = openingHere();
        await refreshLookups();
        const vehicles = ((await api.get('/vehicles')) || []).filter((v) => !v.archived);
        const cats = state.categories.filter((c) => !c.archived), svcs = state.services.filter((x) => !x.archived);
        const t = existing || preset || {};
        if (!here()) return;
        return formModal({
            title: existing ? 'Serviceaufgabe bearbeiten' : 'Neue Serviceaufgabe',
            fields: [
                { name: 'title', label: 'Aufgabe', required: true, value: t.title || '', placeholder: 'z. B. Reifendruck prüfen' },
                { name: 'scope', label: 'Gilt für', type: 'select', value: t.scope || 'all', options: Object.entries(SERVICE_SCOPE).map(([value, label]) => ({ value, label })) },
                { name: 'vehicle_id', label: 'Gefährt', type: 'select', value: t.vehicle_id ?? '', options: [{ value: '', label: 'bitte wählen' }].concat(vehicles.map((v) => ({ value: v.id, label: vehicleTitle(v) + (v.person_name ? ' · ' + v.person_name : '') }))) },
                { name: 'category_id', label: 'Tarif', type: 'select', value: t.category_id ?? '', options: [{ value: '', label: 'bitte wählen' }].concat(cats.map((c) => ({ value: c.id, label: c.name }))) },
                { name: 'interval_days', label: 'Alle … Tage', type: 'number', min: 1, step: '1', required: true, value: t.interval_days || 30 },
                { name: 'service_type_id', label: 'Abrechnen als Leistung', type: 'select', value: t.service_type_id ?? '', options: [{ value: '', label: 'nicht abrechnen' }].concat(svcs.map((x) => ({ value: x.id, label: x.name + ' · ' + eur(x.default_amount) }))) },
                { name: 'note', label: 'Notiz', type: 'textarea', value: t.note || '' },
                { name: 'active', label: 'Aktiv (wird fällig)', type: 'checkbox', value: existing ? !!existing.active : true },
            ],
            onRender: (body) => {
                const scope = body.querySelector('#f_scope');
                const sync = () => {
                    body.querySelector('#f_vehicle_id').closest('.form-field').hidden = scope.value !== 'vehicle';
                    body.querySelector('#f_category_id').closest('.form-field').hidden = scope.value !== 'category';
                };
                scope.addEventListener('change', sync);
                sync();
            },
            save: async (d) => {
                const payload = { title: d.title, scope: d.scope,
                    vehicle_id: d.scope === 'vehicle' && d.vehicle_id ? Number(d.vehicle_id) : null,
                    category_id: d.scope === 'category' && d.category_id ? Number(d.category_id) : null,
                    interval_days: Number(d.interval_days), service_type_id: d.service_type_id ? Number(d.service_type_id) : null,
                    note: d.note || '', active: !!d.active };
                if (existing) await api.put('/service-tasks/' + existing.id, payload); else await api.post('/service-tasks', payload);
                toast('Serviceaufgabe gespeichert', 'success');
                render();
            },
        });
    }
    async function completeService(d, bill) {
        try {
            const res = await api.post('/service-tasks/' + d.task_id + '/done', { vehicle_id: d.vehicle_id, bill });
            await render();
            toastAction(d.title + ' erledigt' + (res.charge_id ? ' · Position angelegt' : ''), 'Rückgängig', async () => {
                try {
                    await api.del('/service-task-log/' + res.id);
                    toast('Zurückgenommen');
                } catch (err) { toast(err.message, 'error'); }
                render();
            }, 8000);
        } catch (err) { toast(err.message, 'error'); }
    }
    routes.service = async (page) => {
        const [due, tasks] = await Promise.all([api.get('/service-tasks/due?days=7'), api.get('/service-tasks')]);
        page.innerHTML = '';
        page.append(el('div', { class: 'page-head' }, el('h2', {}, 'Serviceaufgaben'),
            canManage() ? el('button', { class: 'btn btn-primary btn-sm btn-add', type: 'button', 'aria-keyshortcuts': 'N', onclick: () => serviceTaskForm() }, '+ Aufgabe') : null));
        page.append(el('p', { class: 'route-intro' }, 'Wiederkehrende Arbeiten an eingelagerten Gefährten. Fällig nach Intervall je Gefährt, erledigt mit einem Tipp. Hängt eine Leistung daran, entsteht auf Wunsch die Zusatzkosten-Position.'));
        if (due.power_without_task > 0 && canManage()) {
            page.append(el('div', { class: 'card svc-suggest', role: 'note' },
                el('p', {}, due.power_without_task + (due.power_without_task === 1 ? ' eingelagertes Gefährt hat' : ' eingelagerte Gefährte haben') + ' Ladebedarf, aber keine Ladeaufgabe.'),
                el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => serviceTaskForm(null, { title: 'Erhaltungsladung prüfen', scope: 'power', interval_days: 30 }) }, '„Erhaltungsladung prüfen“ anlegen')));
        }
        const todayYmd = today();
        const dueCard = el('div', { class: 'card' }, el('h3', {}, 'Fällig in den nächsten 7 Tagen'));
        if (!due.items.length) dueCard.append(el('p', { class: 'muted' }, 'Nichts fällig.'));
        due.items.forEach((d) => {
            const ymd = String(d.due_on).slice(0, 10);
            const days = Math.round((new Date(ymd + 'T00:00:00') - new Date(todayYmd + 'T00:00:00')) / 86400000);
            const when = days < 0 ? 'seit ' + (-days) + (days === -1 ? ' Tag' : ' Tagen') + ' fällig' : days === 0 ? 'heute fällig' : 'fällig am ' + fmtDate(ymd);
            dueCard.append(el('div', { class: 'svc-row' + (days < 0 ? ' is-overdue' : '') },
                el('div', { class: 'svc-main' }, el('strong', {}, d.title),
                    el('div', { class: 'card-meta' }, el('a', { href: '#/vehicle/' + d.vehicle_id }, d.vehicle_label),
                        (d.hall_name ? ' · ' + d.hall_name : '') + ' · ' + when + (d.last_done ? ' · zuletzt ' + fmtDate(d.last_done) : ''))),
                canHall() ? el('div', { class: 'card-actions' },
                    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': d.title + ' für ' + d.vehicle_label + ' erledigt', onclick: () => completeService(d, false) }, icon('check', 14), ' Erledigt'),
                    canManage() && d.service_type_id && d.service_amount != null
                        ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Erledigt + ' + eur(d.service_amount) + ' abrechnen: ' + d.title + ' für ' + d.vehicle_label, onclick: () => completeService(d, true) }, 'Erledigt + ' + eur(d.service_amount))
                        : null) : null));
        });
        page.append(dueCard);
        const listCard = el('div', { class: 'card' }, el('h3', {}, 'Aufgaben'));
        if (!tasks.length) listCard.append(el('p', { class: 'muted' }, 'Noch keine Aufgaben. Zum Beispiel: Batterie laden alle 30 Tage, Reifendruck alle 60 Tage, lüften alle 14 Tage.'));
        tasks.forEach((t) => {
            const scope = t.scope === 'vehicle' ? (t.vehicle_label || 'Gefährt') : t.scope === 'category' ? 'Tarif ' + (t.category_name || '') : SERVICE_SCOPE[t.scope];
            listCard.append(el('div', { class: 'svc-row' + (t.active ? '' : ' is-inactive') },
                el('div', { class: 'svc-main' }, el('strong', {}, t.title), t.active ? null : el('span', { class: 'badge badge-ended', style: 'margin-left:.4rem' }, 'pausiert'),
                    el('div', { class: 'card-meta' }, scope + ' · alle ' + t.interval_days + ' Tage' + (t.service_name ? ' · ' + t.service_name + (t.service_amount != null ? ' ' + eur(t.service_amount) : '') : ''))),
                canManage() ? el('div', { class: 'card-actions' },
                    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': t.title + ' bearbeiten', onclick: () => serviceTaskForm(t) }, icon('edit')),
                    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': t.title + ' löschen', onclick: async () => {
                        if (!await confirmDialog('Aufgabe löschen?', '„' + t.title + '“ und ihre Erledigungen werden gelöscht. Abgerechnete Positionen bleiben.', 'Löschen')) return;
                        try { await api.del('/service-tasks/' + t.id); toast('Gelöscht', 'success'); render(); } catch (err) { toast(err.message, 'error'); }
                    } }, icon('trash'))) : null));
        });
        page.append(listCard);
    };

    // ================= SCHLÜSSELBUCH (Ausbau 34) =================
    async function allHalls() {
        const garages = (await api.get('/garages')) || [];
        const lists = await Promise.all(garages.map((g) => api.get('/garages/' + g.id + '/halls')
            .then((hs) => (hs || []).map((hl) => ({ id: hl.id, name: (garages.length > 1 ? g.name + ' · ' : '') + hl.name })))));
        return lists.flat();
    }
    async function accessMediumForm(existing) {
        const here = openingHere();
        let halls;
        try { halls = await allHalls(); }
        catch (err) { toast(err.message || 'Hallen konnten nicht geladen werden.', 'error'); return; }
        if (existing?.hall_id && !halls.some((hall) => hall.id === existing.hall_id)) {
            halls.push({ id: existing.hall_id, name: existing.hall_name || ('Halle #' + existing.hall_id) });
        }
        if (!here()) return;
        return formModal({
            title: existing ? 'Zugangsmittel bearbeiten' : 'Neues Zugangsmittel',
            fields: [
                { name: 'kind', label: 'Art', type: 'select', value: existing?.kind || 'handsender', options: Object.entries(ACCESS_KIND_LABEL).map(([value, label]) => ({ value, label })) },
                { name: 'label', label: 'Nummer oder Bezeichnung', required: true, value: existing?.label || '', placeholder: 'z. B. 7', help: 'Bei Codes nur die Bezeichnung („Tor Nord“), nie den Code selbst.' },
                { name: 'hall_id', label: 'Halle', type: 'select', value: existing?.hall_id ?? '', options: [{ value: '', label: 'alle / keine bestimmte' }].concat(halls.map((hl) => ({ value: hl.id, label: hl.name }))) },
                { name: 'note', label: 'Notiz', type: 'textarea', value: existing?.note || '' },
                { name: 'retired', label: 'Ausgemustert (verloren oder ersetzt)', type: 'checkbox', value: !!existing?.retired },
            ],
            save: async (d) => {
                const payload = { kind: d.kind, label: d.label, hall_id: d.hall_id ? Number(d.hall_id) : null, note: d.note || '', retired: !!d.retired };
                if (existing) await api.put('/access-media/' + existing.id, payload); else await api.post('/access-media', payload);
                toast('Gespeichert', 'success');
                render();
            },
        });
    }
    async function issueAccessMedium(m) {
        const here = openingHere();
        await refreshLookups();
        const persons = (state.persons || []).filter((x) => !x.anonymized)
            .sort((a, b) => personName(a).localeCompare(personName(b), 'de'));
        if (!here()) return;
        return formModal({
            title: (ACCESS_KIND_LABEL[m.kind] || m.kind) + ' ' + m.label + ' ausgeben', submitLabel: 'Ausgeben',
            fields: [
                { name: 'person_id', label: 'An', type: 'select', required: true, value: '', options: [{ value: '', label: 'Person wählen' }].concat(persons.map((x) => ({ value: x.id, label: personName(x) }))) },
                { name: 'issued_on', label: 'Ausgegeben am', type: 'date', value: today(), quickDate: true },
                { name: 'note', label: 'Notiz', type: 'textarea' },
            ],
            save: async (d) => {
                if (!d.person_id) throw new Error('Bitte eine Person wählen');
                await api.post('/access-media/' + m.id + '/issue', { person_id: Number(d.person_id), issued_on: d.issued_on || null, note: d.note || '' });
                toast('Ausgegeben', 'success');
                render();
            },
        });
    }
    async function returnAccessMedium(m) {
        const d = await formModal({
            title: (ACCESS_KIND_LABEL[m.kind] || m.kind) + ' ' + m.label + ' zurücknehmen', submitLabel: 'Zurücknehmen',
            fields: [{ name: 'returned_on', label: 'Zurück am', type: 'date', value: today(), quickDate: true }],
        });
        if (!d) return;
        // loan_id: zurückgenommen wird die Ausgabe, die diese Zeile zeigte, nicht eine
        // spätere desselben Mittels.
        try { await api.post('/access-media/' + m.id + '/return', { returned_on: d.returned_on || null, ...(m.loan_id ? { loan_id: m.loan_id } : {}) }); toast('Zurückgenommen', 'success'); render(); }
        catch (err) { toast(err.message, 'error'); }
    }
    async function accessMediumHistory(m) {
        const here = openingHere();
        const loans = (await api.get('/access-media/' + m.id + '/loans')) || [];
        const list = loans.length
            ? el('ul', { class: 'timeline' }, ...loans.map((l) => el('li', {},
                el('div', {}, el('a', { href: '#/person/' + l.person_id }, l.person_name || 'Person')),
                el('div', { class: 't-time' }, fmtDate(l.issued_on) + ' – ' + (l.returned_on ? fmtDate(l.returned_on) : 'heute') + (l.note ? ' · ' + l.note : '')))))
            : el('p', { class: 'muted' }, 'Noch nie ausgegeben.');
        if (!here()) return;
        await formModal({ title: 'Verlauf · ' + (ACCESS_KIND_LABEL[m.kind] || m.kind) + ' ' + m.label, submitLabel: 'Schließen', fields: [],
            onRender: (body) => { body.append(list); $('#modal-cancel').style.display = 'none'; } });
    }
    routes.keys = async (page) => {
        const items = (await api.get('/access-media')) || [];
        mountList(page, {
            stateKey: 'keys', title: 'Schlüsselbuch', emptyIcon: 'key', items,
            onAdd: canManage() ? () => accessMediumForm() : null, addLabel: '+ Zugangsmittel', firstLabel: '+ Erstes Zugangsmittel',
            firstText: 'Hier steht, wer welchen Schlüssel, Handsender oder welche Karte für die Halle hat. Bei Codes nur die Bezeichnung eintragen, nie den Code.',
            searchText: (m) => norm([ACCESS_KIND_LABEL[m.kind], m.label, m.hall_name, m.person_name, m.note].join(' ')),
            sorts: [{ label: 'Art und Nummer', cmp: (a, b) => (Number(a.retired) - Number(b.retired)) || a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label, 'de', { numeric: true }) },
                { label: 'Ausgegebene zuerst', cmp: (a, b) => (a.loan_id ? 0 : 1) - (b.loan_id ? 0 : 1) || a.label.localeCompare(b.label, 'de', { numeric: true }) }],
            render: (m) => {
                const name = (ACCESS_KIND_LABEL[m.kind] || m.kind) + ' ' + m.label;
                const status = m.retired ? el('span', { class: 'badge badge-ended' }, 'ausgemustert')
                    : m.loan_id ? el('span', { class: 'badge badge-reserved' }, 'ausgegeben') : el('span', { class: 'badge badge-stored' }, 'frei');
                return el('div', { class: 'card' },
                    el('div', { class: 'card-row key-row' },
                        el('div', { class: 'svc-main' }, el('h3', {}, name, ' ', status),
                            m.loan_id ? el('div', { class: 'card-meta' }, 'bei ', el('a', { href: '#/person/' + m.person_id }, m.person_name || 'Person'), ' seit ' + fmtDate(m.issued_on)) : null,
                            (m.hall_name || m.note) ? el('div', { class: 'card-meta' }, [m.hall_name, m.note].filter(Boolean).join(' · ')) : null),
                        el('div', { class: 'card-actions' },
                            canHall() && !m.retired && !m.loan_id ? el('button', { class: 'btn btn-primary btn-sm', type: 'button', 'aria-label': name + ' ausgeben', onclick: () => issueAccessMedium(m) }, 'Ausgeben') : null,
                            canHall() && m.loan_id ? el('button', { class: 'btn btn-primary btn-sm', type: 'button', 'aria-label': name + ' zurücknehmen', onclick: () => returnAccessMedium(m) }, 'Zurücknehmen') : null,
                            m.loan_count ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': name + ': Verlauf', onclick: () => accessMediumHistory(m) }, 'Verlauf') : null,
                            canManage() ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': name + ' bearbeiten', onclick: () => accessMediumForm(m) }, icon('edit')) : null,
                            canManage() && !m.loan_count ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': name + ' löschen', onclick: async () => {
                                if (!await confirmDialog('Zugangsmittel löschen?', name + ' wird gelöscht.', 'Löschen')) return;
                                try { await api.del('/access-media/' + m.id); toast('Gelöscht', 'success'); render(); } catch (err) { toast(err.message, 'error'); }
                            } }, icon('trash')) : null)));
            },
        });
    };

    // ================= KONTOAUSZUG (Ausbau 27) =================
    routes.bank = async (page, _id, query = new URLSearchParams()) => {
        const status = ['offen', 'zugeordnet', 'ignoriert'].includes(query.get('status')) ? query.get('status') : 'offen';
        const data = await api.get('/bank-transactions?status=' + status);
        page.innerHTML = '';
        const fileIn = el('input', { type: 'file', accept: '.xml,application/xml,text/xml', style: 'display:none' });
        fileIn.addEventListener('change', async () => {
            const f = fileIn.files && fileIn.files[0]; fileIn.value = '';
            if (!f) return;
            const fd = new FormData(); fd.append('file', f);
            try { const r = await api.upload('/bank-import', fd); toast(r.imported + ' neue Gutschriften' + (r.duplicates ? ', ' + r.duplicates + ' schon vorhanden' : '') + (r.skipped ? ', ' + r.skipped + ' übersprungen' : ''), 'success'); render(); }
            catch (e) { toast(e.message, 'error'); }
        });
        page.append(el('div', { class: 'page-head' }, el('h2', {}, 'Kontoauszug'),
            canManage() ? el('button', { class: 'btn btn-primary btn-sm btn-add', type: 'button', onclick: () => fileIn.click() }, icon('upload'), ' camt.053 einlesen') : null, fileIn));
        page.append(el('p', { class: 'route-intro' }, 'Gutschriften aus dem Online-Banking (camt.053). Parkrr schlägt die Rechnung vor, gebucht wird erst mit „Zuordnen“ – über denselben Weg wie eine erfasste Zahlung. Derselbe Auszug zweimal legt nichts doppelt an.'));
        page.append(el('div', { class: 'segments', role: 'group', 'aria-label': 'Status' },
            ...[['offen', 'Offen'], ['zugeordnet', 'Zugeordnet'], ['ignoriert', 'Ignoriert']].map(([k, l]) => el('button', {
                type: 'button', class: status === k ? 'active' : '', 'aria-pressed': String(status === k), onclick: () => updateRouteQuery({ status: k === 'offen' ? null : k }) }, l))));
        const list = el('div', { class: 'bank-list' });
        if (!data.items.length) list.append(emptyState('ledger', status === 'offen' ? 'Keine offenen Gutschriften. Lade einen Auszug im Format camt.053 hoch.' : 'Nichts in dieser Ansicht.'));
        const assignDialog = async (t) => {
            const here = openingHere();
            await refreshLookups();
            const persons = (state.persons || []).filter((x) => !x.anonymized).sort((a, b) => personName(a).localeCompare(personName(b), 'de'));
            if (!here()) return;
            return formModal({
                title: 'Gutschrift zuordnen · ' + eur(t.amount), submitLabel: 'Zuordnen',
                fields: [
                    { name: 'invoice_id', label: 'Offene Rechnung', type: 'select', value: t.suggestion ? t.suggestion.invoice_id : '', options: [{ value: '', label: '– keine –' }].concat(data.open_invoices.map((o) => ({ value: o.invoice_id, label: o.number + ' · ' + o.person_name + ' · offen ' + eur(o.open_amount) }))) },
                    { name: 'person_id', label: 'oder als Guthaben bei', type: 'select', value: '', options: [{ value: '', label: '– keine –' }].concat(persons.map((x) => ({ value: x.id, label: personName(x) }))) },
                ],
                save: async (d) => {
                    if (!!d.invoice_id === !!d.person_id) throw new Error('Entweder eine Rechnung oder eine Person wählen');
                    await api.post('/bank-transactions/' + t.id + '/assign', d.invoice_id ? { invoice_id: Number(d.invoice_id) } : { person_id: Number(d.person_id) });
                    toast('Zugeordnet und als Zahlung gebucht', 'success'); render();
                },
            });
        };
        data.items.forEach((t) => {
            const sg = t.suggestion;
            const row = el('div', { class: 'card bank-row' },
                el('div', { class: 'card-row key-row' },
                    el('div', { class: 'svc-main' },
                        el('strong', {}, eur(t.amount), ' ', el('span', { class: 'muted' }, '· ' + fmtDate(t.booked_on) + (t.name ? ' · ' + t.name : ''))),
                        t.remittance ? el('div', { class: 'card-meta' }, t.remittance) : null,
                        sg ? el('div', { class: 'bank-sugg' + (sg.strong ? ' is-strong' : '') }, 'Vorschlag: Rechnung ' + sg.number + ' · ' + sg.person_name + ' (offen ' + eur(sg.open_amount) + ') – ' + sg.reason) : null,
                        t.status === 'zugeordnet' && t.person_id ? el('div', { class: 'card-meta' }, el('a', { href: '#/person/' + t.person_id }, 'Zur Person')) : null),
                    canManage() ? el('div', { class: 'card-actions' },
                        t.status === 'offen' && sg ? el('button', { class: 'btn btn-primary btn-sm', type: 'button', 'aria-label': eur(t.amount) + ' der Rechnung ' + sg.number + ' zuordnen', onclick: async () => {
                            try { await api.post('/bank-transactions/' + t.id + '/assign', { invoice_id: sg.invoice_id }); toast('Zugeordnet und als Zahlung gebucht', 'success'); render(); }
                            catch (e) { toast(e.message, 'error'); }
                        } }, 'Zuordnen') : null,
                        t.status === 'offen' ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => assignDialog(t) }, sg ? 'Andere …' : 'Zuordnen …') : null,
                        t.status === 'offen' ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async () => {
                            try { await api.post('/bank-transactions/' + t.id + '/ignore', { ignored: true }); toast('Ignoriert', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
                        } }, 'Ignorieren') : null,
                        t.status === 'ignoriert' ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async () => {
                            try { await api.post('/bank-transactions/' + t.id + '/ignore', { ignored: false }); render(); } catch (e) { toast(e.message, 'error'); }
                        } }, 'Wieder öffnen') : null) : null));
            list.append(row);
        });
        page.append(list);
    };

    routes.vehicles = async (page, _id, query = new URLSearchParams()) => {
        await refreshLookups();
        const vehicles = await api.get('/vehicles');
        const vehicleListState = listState.get('vehicles') || {};
        vehicleListState.controlState = vehicleListState.controlState || {};
        vehicleListState.controlState.status = query.get('status') || '';
        vehicleListState.controlState.person = query.get('person') || '';
        vehicleListState.controlState.showArchived = query.get('archived') === '1';
        vehicleListState.controlState.activeOnly = query.get('active') === '1';
        vehicleListState.controlState.unplacedOnly = query.get('unplaced') === '1';
        vehicleListState.controlState.endingDays = Number(query.get('ending')) || 0;
        // Fehlende Angaben aus der Heute-Liste (Ausbau 13 und 8). "power" braucht die
        // Planer-Geometrie und kommt deshalb als Liste vom Server.
        const missing = ['dims', 'plate', 'power'].includes(query.get('missing')) ? query.get('missing') : '';
        vehicleListState.controlState.missing = missing;
        vehicleListState.controlState.powerIds = null;
        if (missing === 'power') {
            try { vehicleListState.controlState.powerIds = new Set(((await api.get('/vehicles/incomplete')).power_missing || []).map((x) => x.vehicle_id)); }
            catch (e) { vehicleListState.controlState.powerIds = new Set(); toast('Strom-Prüfung konnte nicht geladen werden', 'error'); }
        }
        listState.set('vehicles', vehicleListState);
        // Die Leiste MUSS vor mountList entstehen: mountList zeichnet die Liste noch im
        // selben Zug (refresh() laeuft synchron), und die Rueckrufe unten greifen auf
        // bulkBarEl zu. Wurde sie erst danach erzeugt, blieb der Zaehler der Leiste bei
        // "0 ausgewaehlt", und der Betreiber startete eine Massenaktion mit einer Zahl,
        // die er auf dem Bildschirm nicht pruefen konnte.
        const bulkBarEl = canManage() ? bulkBar() : null;
        mountList(page, {
            stateKey: 'vehicles', // fester Schluessel, unabhaengig vom Anzeigetitel
            title: 'Gefährte', emptyIcon: 'car', emptyText: 'Keine Gefährte in dieser Ansicht.', sourcePath: '/vehicles',
            density: true,
            views: { base: 'vehicles', system: [
                { name: 'Aktiv, ohne Platz', q: 'active=1&unplaced=1' },
                { name: 'Reserviert', q: 'status=reserved' },
                { name: 'Endet in 30 Tagen', q: 'ending=30' },
            ] },
            onAdd: canManage() ? () => vehicleForm() : null, addLabel: '+ Gefährt', firstLabel: '+ Erstes Gefährt',
            firstText: 'Noch keine Gefährte. Ein neues Gefährt steht danach hier und im Planer unter „Nicht platziert“.',
            items: vehicles,
            searchText: (v) => norm([v.label, v.license_plate, v.category_name, v.person_name].join(' ')),
            sorts: [
                { label: 'Neueste zuerst', cmp: (a, b) => new Date(b.start_date) - new Date(a.start_date) },
                { label: 'Bezeichnung', cmp: (a, b) => norm(a.label || a.license_plate).localeCompare(norm(b.label || b.license_plate)) },
                seesMoney() && { label: 'Kosten absteigend', cmp: (a, b) => b.accrued_cost - a.accrued_cost },
            ].filter(Boolean),
            controls: (refresh, cs) => {
                // Nur VORbelegen, nicht zuruecksetzen: der Filterzustand ueberlebt ein
                // render() (siehe mountList), und ihn hier blind zu leeren machte genau
                // das wieder zunichte. Die Bedienelemente werden entsprechend aus cs
                // vorbelegt, sonst zeigte die Leiste "Alle Status", waehrend gefiltert ist.
                if (cs.status == null) cs.status = '';
                if (cs.person == null) cs.person = '';
                if (cs.showArchived == null) cs.showArchived = false;
                // Einen Personenfilter, zu dem es keine Person mehr gibt, fallen lassen.
                // Er ueberlebt jetzt die ganze Sitzung, waehrend state.persons bei jedem
                // Aufbau neu geholt wird: wurde die Person geloescht oder anonymisiert
                // (oder faellt sie aus der geladenen Seite), traegt KEINE Option mehr
                // `selected`, der Browser zeigt die erste — "Alle Personen" —, und
                // extraFilter filtert trotzdem weiter auf die alte id. Die Liste stand
                // dann leer da unter einer Leiste, die "kein Filter" behauptete, und der
                // naheliegende Ausweg half nicht: "Alle Personen" erneut zu waehlen loest
                // kein change-Ereignis aus, weil es bereits ausgewaehlt DARGESTELLT wird.
                if (cs.person && !state.persons.some((p) => String(p.id) === cs.person)) cs.person = '';
                const stSel = el('select', { 'aria-label': 'Status filtern' }, el('option', { value: '' }, 'Alle Status'),
                    ...['stored', 'reserved', 'collected', 'cancelled'].map((s) => el('option', { value: s, selected: s === cs.status }, STATUS_LABEL[s])));
                stSel.addEventListener('change', () => updateRouteQuery({ status: stSel.value }));
                const peSel = el('select', { 'aria-label': 'Person filtern' }, el('option', { value: '' }, 'Alle Personen'),
                    ...state.persons.map((p) => el('option', { value: p.id, selected: String(p.id) === cs.person }, personName(p))));
                peSel.addEventListener('change', () => updateRouteQuery({ person: peSel.value }));
                // Mehrfachauswahl (Hundert 54): schaltet die Checkbox-Hülle der Karten an.
                // Gedrückt = gefüllt, wie "Nur aktiv" & Co. daneben; `.active` war ungestaltet.
                const bulkBtn = canManage() ? el('button', { class: 'btn btn-sm ' + (bulkMode ? 'btn-primary' : 'btn-ghost'), type: 'button', 'aria-pressed': String(bulkMode) }, 'Mehrfachauswahl') : null;
                // Nur die Liste neu zeichnen, nicht die ganze Seite — und dabei die
                // Seitenzahl behalten (keepPage): das Umschalten der Mehrfachauswahl
                // aendert die Darstellung, nicht die Menge, und warf den Betreiber
                // sonst von Seite 4 zurueck auf Seite 1.
                if (bulkBtn) bulkBtn.addEventListener('click', () => {
                    bulkMode = !bulkMode;
                    if (!bulkMode) bulkSel.clear();
                    bulkBtn.classList.toggle('btn-primary', bulkMode);
                    bulkBtn.classList.toggle('btn-ghost', !bulkMode);
                    bulkBtn.setAttribute('aria-pressed', String(bulkMode));
                    if (bulkBarEl) bulkBarEl._sync();
                    refresh(true);
                });
                const arChk = el('input', { type: 'checkbox' });
                arChk.checked = !!cs.showArchived;
                arChk.addEventListener('change', () => updateRouteQuery({ archived: arChk.checked ? 1 : null }));
                const arLabel = el('label', { class: 'toggle-inline' }, arChk, el('span', {}, 'Archiv'));
                const activeBtn = el('button', { class: 'btn btn-sm ' + (cs.activeOnly ? 'btn-primary' : 'btn-ghost'), type: 'button',
                    'aria-pressed': String(!!cs.activeOnly), onclick: () => updateRouteQuery({ active: cs.activeOnly ? null : 1 }) }, 'Nur aktiv');
                const unplacedBtn = el('button', { class: 'btn btn-sm ' + (cs.unplacedOnly ? 'btn-primary' : 'btn-ghost'), type: 'button',
                    'aria-pressed': String(!!cs.unplacedOnly), onclick: () => updateRouteQuery({ unplaced: cs.unplacedOnly ? null : 1 }) }, 'Ohne Platz');
                const endingBtn = el('button', { class: 'btn btn-sm ' + (cs.endingDays ? 'btn-primary' : 'btn-ghost'), type: 'button',
                    'aria-pressed': String(!!cs.endingDays), onclick: () => updateRouteQuery({ ending: cs.endingDays ? null : 30 }) }, 'Endet bald');
                // Telefon: neun Bedienelemente füllten über die Hälfte des ersten Bildschirms.
                // Die Filter liegen dort hinter "Filter (n)"; am Desktop löst sich die Gruppe
                // per display:contents auf und alles steht wie bisher in der Leiste. Der
                // Offen-Zustand überlebt das Neuzeichnen nach jedem Filterwechsel.
                const MISSING_LABEL = { dims: 'Ohne Maße', plate: 'Ohne Kennzeichen', power: 'Ladebedarf ohne Strom' };
                const missingBtn = cs.missing ? el('button', { class: 'btn btn-sm btn-primary', type: 'button', 'aria-pressed': 'true',
                    title: 'Filter aufheben', onclick: () => updateRouteQuery({ missing: null }) }, MISSING_LABEL[cs.missing] + ' ×') : null;
                const active = [cs.status, cs.person, cs.activeOnly, cs.unplacedOnly, cs.endingDays, cs.showArchived, cs.missing].filter(Boolean).length;
                const group = el('div', { class: 'filter-group' + (vehFiltersOpen ? ' open' : ''), id: 'veh-filters', role: 'group', 'aria-label': 'Filter' },
                    stSel, peSel, activeBtn, unplacedBtn, endingBtn, missingBtn, arLabel);
                const filterBtn = el('button', { class: 'btn btn-ghost btn-sm filter-toggle', type: 'button', 'aria-expanded': String(vehFiltersOpen), 'aria-controls': 'veh-filters' },
                    'Filter', el('span', { class: 'filter-count' + (active ? ' on' : ''), 'aria-label': active + ' aktiv' }, String(active)));
                filterBtn.addEventListener('click', () => {
                    vehFiltersOpen = !vehFiltersOpen;
                    group.classList.toggle('open', vehFiltersOpen);
                    filterBtn.setAttribute('aria-expanded', String(vehFiltersOpen));
                });
                const importBtn = canManage() ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button',
                    title: 'Gefährte aus CSV importieren', onclick: () => importCsvDialog('vehicles') }, icon('upload'), ' Import') : null;
                const seasonBtn = canManage() ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button',
                    title: 'Abgeholte Gefährte der letzten Saison erneut einstellen', onclick: () => seasonRolloverDialog(vehicles) }, icon('redo'), ' Saisonwechsel') : null;
                return [filterBtn, group, bulkBtn, importBtn, seasonBtn];
            },
            // Hide archived (closed) vehicles unless the Archiv toggle is on.
            extraFilter: (v, cs) => (cs.showArchived || !v.archived) &&
                (!cs.status || v.status === cs.status) && (!cs.person || String(v.person_id) === cs.person) &&
                (!cs.activeOnly || (!v.archived && (v.status === 'stored' || v.status === 'reserved'))) &&
                (!cs.unplacedOnly || (!v.archived && !v.spot_id)) &&
                (!cs.endingDays || (v.status !== 'collected' && v.status !== 'cancelled' && v.end_date && v.end_date.slice(0, 10) >= today() && v.end_date.slice(0, 10) <= addDaysYmd(today(), cs.endingDays))) &&
                (!cs.missing || vehicleMissing(v, cs)),
            // Was der Filter ausblendet, faellt aus der Auswahl. bulkSel lebte als
            // Modulzustand neben der Liste und wurde nie abgeglichen: wer auf Seite 1
            // zwoelf Gefaehrte anhakte, weiterblaetterte und dann nach Person filterte,
            // stornierte anschliessend elf Zeilen, die er nicht mehr sehen konnte.
            onFiltered: (items) => {
                if (!bulkSel.size) return;
                const visible = new Set(items.map((v) => v.id));
                let dropped = false;
                bulkSel.forEach((id) => { if (!visible.has(id)) { bulkSel.delete(id); dropped = true; } });
                if (dropped && bulkBarEl) bulkBarEl._sync();
            },
            render: (v) => bulkWrap(vehicleCard(v, { linkable: !bulkMode }), v, bulkBarEl),
        });
        if (bulkBarEl) {
            page.append(bulkBarEl);
            bulkBarEl._sync();
        }
    };

    // coverage summarises a vehicle's flat-rate state for display:
    //  - covered: ever covered by a Pauschale (drives which amount is "owed")
    //  - active:  a Pauschale covers it today (drives the "in Pauschale" label)
    //  - owed:    amount owed per vehicle (uncovered remainder, or full accrued)
    //  - settled: covered and nothing owed per vehicle -> billed via the Pauschale
    // Hallenblick: Miete je Monat eines Gefährts aus /vehicles/{id}/months. Abgeschlossene
    // Monate in Petrol, der laufende in Kupfer, der Rest des Jahres (Prognose für
    // eingelagerte, Szenario für reservierte Gefährte) als hellere Stufe dahinter. Die
    // Zeilen ergeben zusammen genau den Betrag „Aufgelaufen“; nichts wird hier gerechnet
    // außer der Balkenlänge (Tage des Monats).
    function vehicleMonthsBlock(data, vc) {
        const box = el('section', { class: 'vmonths', 'aria-label': 'Miete je Monat' }, el('h4', { class: 'vm-h' }, 'Miete je Monat'));
        if (!data || data.failed) {
            box.append(el('p', { class: 'card-meta' }, 'Die Monatswerte konnten nicht geladen werden. Der Betrag „Aufgelaufen“ oben bleibt gültig.'));
            return box;
        }
        if (vc.covered || data.flat_rate) {
            box.append(el('p', { class: 'card-meta' }, 'Abgerechnet über die Pauschale der Person; eigene Monatswerte entfallen.'));
            return box;
        }
        const ymd = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d); };
        const dayCount = (a, b) => Math.round((b - a) / 86400000) + 1;
        const rows = (data.months || []).map((m) => ({ ...m, restCost: 0, restDays: 0 }));
        const rest = data.rest;
        if (rest) (rest.months || []).forEach((rm) => {
            const [y, mo] = rm.month.split('-').map(Number);
            const first = Date.UTC(y, mo - 1, 1), last = Date.UTC(y, mo, 0);
            let row = rows.find((x) => x.month === rm.month);
            if (!row) { row = { month: rm.month, days: 0, days_in_month: new Date(last).getUTCDate(), cost: 0, restCost: 0, restDays: 0 }; rows.push(row); }
            row.restCost = rm.cost;
            row.restDays = Math.max(0, dayCount(Math.max(first, ymd(rest.from)), Math.min(last, ymd(rest.until))));
        });
        if (!rows.length) {
            box.append(el('p', { class: 'card-meta' }, 'Noch keine Miete aufgelaufen.'));
            return box;
        }
        rows.sort((a, b) => a.month.localeCompare(b.month));
        const restKind = rest && rest.kind === 'reservation' ? 'res' : 'fc';
        const restLabel = restKind === 'res' ? 'Szenario ab Ankunft' : 'Prognose';
        const restUntil = rest ? (rest.until.slice(5, 10) === '12-31' ? '31.12.' : fmtDate(rest.until)) : '';
        const kinds = new Set();
        const monthRow = (r) => {
            const [y, mo] = r.month.split('-').map(Number), dim = r.days_in_month || new Date(Date.UTC(y, mo, 0)).getUTCDate();
            const bar = el('span', { class: 'vm-bar', 'aria-hidden': 'true' });
            if (r.days) { kinds.add(r.running ? 'now' : 'done'); bar.append(el('i', { class: r.running ? 'vm-now' : 'vm-done', style: 'flex-basis:' + Math.min(100, r.days / dim * 100).toFixed(2) + '%' })); }
            if (r.restCost) { kinds.add(restKind); bar.append(el('i', { class: 'vm-' + restKind, style: 'flex-basis:' + Math.min(100, Math.max(r.restDays, 1) / dim * 100).toFixed(2) + '%' })); }
            const notes = [];
            if (r.days) notes.push(r.days >= dim ? 'ganzer Monat' : r.days + ' von ' + dim + ' Tagen');
            if (r.running) notes.push('läuft, noch nicht abgeschlossen');
            if (r.restCost) notes.push(restLabel + ' bis ' + restUntil + ': ' + (restKind === 'fc' ? '+' : '') + eur(r.restCost));
            return el('li', { class: 'vm-row' },
                el('span', { class: 'vm-m' }, MONTH_NAMES[mo - 1], el('small', {}, String(y))), bar,
                el('b', { class: 'vm-v' }, r.days ? eur(r.cost) : '–', r.days ? null : el('span', { class: 'sr-only' }, 'noch nichts aufgelaufen')),
                el('span', { class: 'vm-d' }, notes.join(' · ')));
        };
        // Die jüngsten sechs aufgelaufenen Monate offen, ältere eingeklappt (eine
        // Jahresmiete seit Jahren hätte sonst Dutzende Zeilen). Monate, die nur Prognose
        // oder Szenario tragen, stehen immer offen dahinter: der laufende Monat und die
        // kommenden landen nie unter „Frühere Monate“.
        const accruedRows = rows.filter((r) => r.days || !r.restCost), aheadRows = rows.filter((r) => !r.days && r.restCost);
        const recent = accruedRows.slice(-6).concat(aheadRows), older = accruedRows.slice(0, -6);
        if (older.length) {
            const det = el('details', { class: 'vm-older' }, el('summary', {}, 'Frühere Monate (' + older.length + ')'));
            det.append(el('ul', { class: 'vm-rows' }, ...older.map(monthRow)));
            box.append(det);
        }
        box.append(el('ul', { class: 'vm-rows' }, ...recent.map(monthRow)));
        const LEG = [['done', 'abgeschlossen'], ['now', 'laufender Monat'], ['fc', 'Prognose'], ['res', 'Szenario ab Ankunft']];
        if (kinds.size > 1) box.append(el('p', { class: 'vm-legend' }, ...LEG.filter(([k]) => kinds.has(k))
            .map(([k, label]) => el('span', {}, el('i', { class: 'vm-key vm-' + k, 'aria-hidden': 'true' }), label))));
        box.append(el('p', { class: 'card-meta vm-note' }, 'Die Monate ergeben zusammen den Betrag „Aufgelaufen“. Verrechnet wird ein Monat erst nach seinem Abschluss.'));
        return box;
    }
    // Hallenblick: Hallenminiatur auf der dunklen Planfläche. Umriss und Plätze kommen in
    // derselben Form aus /occupancy (alle Hallen, ein Abruf) und aus /halls/{id}/plan
    // (eine Halle): Fahrzeuge gefüllt, leere Plätze als Umriss, ein Gefährt (own)
    // hervorgehoben. Gerechnet wird nur der Maßstab. Ohne Grundriss keine Miniatur, statt
    // eine erfundene Rechteckhalle zu zeigen.
    function planMini(geometry, spots, { width = 120, height = 72, pad = 3, own = null, cls = '' } = {}) {
        const geo = asObj(geometry);
        if (!(Array.isArray(geo.floor) && geo.floor.length >= 3) && !(Number(geo.Wm) > 0 && Number(geo.Hm) > 0)) return null;
        const Wm = num(geo.Wm, 14), Hm = num(geo.Hm, 9);
        const floor = Array.isArray(geo.floor) && geo.floor.length >= 3 ? geo.floor.map((p) => [num(p[0], 0), num(p[1], 0)]) : gpShape(geo.shape || 'rect', Wm, Hm);
        const xs = floor.map((p) => p[0]), ys = floor.map((p) => p[1]);
        const x0 = Math.min(...xs), y0 = Math.min(...ys), w = (Math.max(...xs) - x0) || 1, h = (Math.max(...ys) - y0) || 1;
        const k = Math.min((width - 2 * pad) / w, (height - 2 * pad) / h), ox = (width - w * k) / 2, oy = (height - h * k) / 2;
        const pt = ([x, y]) => (ox + (x - x0) * k).toFixed(1) + ',' + (oy + (y - y0) * k).toFixed(1);
        const svg = svgEl('svg', { class: 'plan-mini' + (cls ? ' ' + cls : ''), viewBox: '0 0 ' + width + ' ' + height, 'aria-hidden': 'true', focusable: 'false' });
        svg.append(svgEl('polygon', { class: 'plan-mini-floor', points: floor.map(pt).join(' ') }));
        let mine = null;
        for (const s of spots || []) {
            const g = asObj(s.geometry);
            const b = { x: num(g.x, 1), y: num(g.y, 1), w: num(g.w, s.length_m || catFoot(s.vehicle_type)[0]), h: num(g.h, s.width_m || catFoot(s.vehicle_type)[1]), rot: num(g.rot, 0) };
            if (own != null && s.vehicle_id === own) { mine = b; continue; }
            svg.append(svgEl('polygon', { class: s.vehicle_id != null ? 'plan-mini-veh' : 'plan-mini-free', points: quad(b).map(pt).join(' ') }));
        }
        if (mine) svg.append(svgEl('polygon', { class: 'plan-mini-veh is-own', points: quad(mine).map(pt).join(' ') }));
        svg.dataset.own = mine ? '1' : '0';
        return svg;
    }
    // Ein /occupancy-Abruf je Seitenaufbau für alle Miniaturen der Seite; ein Fehler
    // lässt nur die Miniaturen weg.
    let occupancyRead = null;
    const occupancyData = () => occupancyRead || (occupancyRead = api.get('/occupancy').catch(() => null));
    const occupancyHall = (occ, hallId) => (occ && Array.isArray(occ.halls) ? occ.halls.find((hl) => hl.hall_id === hallId) : null) || null;
    // Hallenblick: der Standort als kleiner Grundriss — die Halle, alle platzierten
    // Gefährte gedämpft, dieses hervorgehoben, als Weg in den Planer. Aus
    // /halls/{id}/plan wie die Hallenminiaturen der Stellplätze; gerechnet wird hier nur
    // der Maßstab. Die Planfläche bleibt in beiden Themen dunkel (Blaupause).
    function vehicleSpotMini(v) {
        if (!v.hall_id) return null;
        const name = v.hall_name || 'Halle';
        const frame = el('span', { class: 'veh-spot-frame', role: 'img', 'aria-label': 'Grundriss ' + name + ' wird geladen' });
        const link = el('a', { class: 'veh-spot', href: '#/hall/' + v.hall_id }, frame,
            el('span', { class: 'veh-spot-txt' }, el('b', {}, name), el('span', {}, 'im Planer öffnen')));
        api.get('/halls/' + v.hall_id + '/plan').then((plan) => {
            if (!plan || !plan.hall) throw new Error('kein Plan');
            const spots = (plan.spots || []).filter((s) => s.vehicle_id != null);
            const svg = planMini(plan.hall.geometry, spots, { width: 240, height: 140, pad: 6, own: v.id, cls: 'veh-spot-plan' });
            if (!svg) throw new Error('kein Grundriss');
            frame.replaceChildren(svg);
            frame.setAttribute('aria-label', 'Grundriss ' + name + ': ' + spots.length + (spots.length === 1 ? ' Gefährt' : ' Gefährte') + ' platziert'
                + (svg.dataset.own === '1' ? ', ' + vehicleTitle(v) + ' hervorgehoben' : ''));
        }).catch((err) => {
            if (err && err.status === 401) return;
            frame.setAttribute('aria-label', 'Grundriss ' + name + ' nicht geladen');
        });
        return link;
    }
    // Maße als Kennzahlenstreifen: eigene Messung, sonst die Standardmaße des Tarifs
    // (gedämpft, „nicht gemessen“), sonst ein Hinweis, wo man sie einträgt.
    function vehicleDimsCard(v) {
        const cat = catById(v.category_id) || {};
        const own = [v.length_m, v.width_m, v.height_m, v.weight_t];
        const std = [cat.default_length_m, cat.default_width_m, cat.default_height_m, cat.default_weight_t];
        const measured = own.some((x) => x != null);
        const vals = measured ? own : std;
        const card = el('div', { class: 'card veh-dims' }, el('div', { class: 'blk-h' }, el('h3', {}, 'Maße'),
            measured ? null : el('span', { class: 'badge-amber' }, 'nicht gemessen')));
        if (!vals.some((x) => x != null)) {
            card.append(el('p', { class: 'card-meta' }, 'Noch keine Maße. In der Hallenansicht oder unter „Bearbeiten“ eintragen; der Tarif hat keine Standardmaße.'));
            return card;
        }
        const num = (x, digits) => x == null ? '–' : Number(x).toLocaleString('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits });
        card.append(el('dl', { class: 'specs' + (measured ? '' : ' is-std') },
            ...[['Länge', vals[0], 1, ' m'], ['Breite', vals[1], 1, ' m'], ['Höhe', vals[2], 1, ' m'], ['Gewicht', vals[3], 2, ' t']]
                .map(([label, x, d, unit]) => el('div', {}, el('dt', {}, label), el('dd', {}, x == null ? '–' : num(x, d) + unit)))));
        if (!measured) card.append(el('p', { class: 'card-meta' }, 'Bis zum Nachmessen rechnet der Planer mit den Standardmaßen des Tarifs ' + (v.category_name || '') + '.'));
        return card;
    }
    function coverage(v) {
        const covered = !!v.flat_rate_covered;
        const active = !!v.flat_rate_active;
        const owed = covered ? (Number(v.uncovered_cost) || 0) : (Number(v.accrued_cost) || 0);
        return { covered, active, owed, settled: covered && owed <= 0.005 };
    }

    // Custom planner-icon library: upload PNG/JPEG top-view icons with a name/tag, list
    // and delete them. Uploaded icons become selectable per vehicle (planner_symbol =
    // 'custom:<id>'). Returns after the dialog closes so callers can refresh their selects.
    // Er gehört zur Seite und geht mit ihr wie eine Rückfrage. Offen ist er sofort, nicht erst mit der Liste:
    // Bis die da ist, kann schon eine andere Seite stehen.
    async function plannerIconsDialog() {
        const dlg = el('dialog', { class: 'iconmodal', 'aria-labelledby': 'iconmodal-title' }), leave = () => dlg.close();
        const body = el('div', {});
        let editId = null, editName = ''; // when set, the top form renames / replaces that icon
        // Ist der Dialog schon zu, nennt der Hinweis ihn.
        const failed = (err, otherwise) => { if (!err.said) toast((dlg.open ? '' : 'Planer-Icons: ') + failText(err, otherwise), 'error'); };
        const render = async () => {
            body.innerHTML = '';
            body.append(el('h3', { id: 'iconmodal-title' }, 'Planer-Icons verwalten'));
            body.append(el('p', { class: 'muted', style: 'font-size:var(--text-sm);margin:.1rem 0 .6rem' }, editId ? 'Bearbeiten: Name ändern und/oder neue Datei wählen — die ID (und damit alle Zuordnungen) bleibt erhalten.' : 'Eigene Draufsicht-Icons (PNG/JPEG) hochladen und benennen. Danach pro Gefährt unter „Planer-Symbol" wählbar.'));
            const nameIn = el('input', { class: 'iconname', 'aria-label': 'Name des Icons', placeholder: 'Name / Tag, z. B. Pferdeanhänger', value: editId ? editName : '' });
            const fileIn = el('input', { type: 'file', 'aria-label': 'Bilddatei (PNG oder JPEG)', accept: 'image/png,image/jpeg' });
            const submit = el('button', {
                class: 'btn btn-primary btn-sm', onclick: async () => {
                    const nm = nameIn.value.trim();
                    if (editId) {
                        if (!nm && !fileIn.files[0]) { toast('Name oder Datei ändern', 'error'); return; }
                        const fd = new FormData(); if (nm) fd.append('name', nm); if (fileIn.files[0]) fd.append('file', fileIn.files[0]);
                        try { await api.upload('/planner-icons/' + editId, fd, 'PUT'); toast('Icon aktualisiert', 'success'); if (fileIn.files[0]) { iconReplaced.set(String(editId), Date.now()); if (reloadsInPlace()) routeReload.fn(); } editId = null; await render(); }
                        catch (err) { failed(err, 'Speichern fehlgeschlagen'); }
                    } else {
                        if (!nm || !fileIn.files[0]) { toast('Name und Datei nötig', 'error'); return; }
                        const fd = new FormData(); fd.append('name', nm); fd.append('file', fileIn.files[0]);
                        try { await api.upload('/planner-icons', fd); toast('Icon hochgeladen', 'success'); await render(); }
                        catch (err) { failed(err, 'Upload fehlgeschlagen'); }
                    }
                }
            }, editId ? 'Speichern' : 'Hochladen');
            const row = el('div', { class: 'iconup' }, nameIn, fileIn, submit);
            if (editId) row.append(el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { editId = null; render(); } }, 'Abbrechen'));
            const grid = el('div', { class: 'icongrid' }, el('div', { class: 'muted' }, 'Wird geladen …'));
            // Built-in category icons (read-only): always available per vehicle under
            // „Planer-Symbol", not stored in the DB and therefore not editable/deletable.
            const bgrid = el('div', { class: 'icongrid' });
            Object.entries(CATICON).forEach(([cat, slug]) => bgrid.append(el('div', { class: 'iconcell builtin' },
                el('img', { src: CATICON_BASE + slug + '.png', alt: cat }),
                el('span', { title: cat }, cat))));
            body.append(row, grid, el('h4', { class: 'iconh4' }, 'Eingebaute Icons'),
                el('p', { class: 'muted', style: 'font-size:var(--text-sm);margin:0 0 .5rem' }, 'Immer verfügbar, pro Gefährt unter „Planer-Symbol" wählbar. Nicht löschbar.'),
                bgrid, el('button', { class: 'btn btn-ghost btn-sm', style: 'margin-top:.7rem', onclick: leave }, 'Schließen'));
            let icons = [], none = 'Noch keine eigenen Icons.';
            try { icons = await api.get('/planner-icons'); } catch (e) { none = 'Die eigenen Icons konnten nicht geladen werden.'; }
            grid.replaceChildren();
            if (!icons.length) grid.append(el('div', { class: 'muted' }, none));
            // Gelöscht wird erst mit dem Ende des Hinweises, oft nach dem Schließen: Ein offener Plan
            // liest sich dann neu und bietet das Symbol nicht mehr an.
            icons.forEach((ic) => grid.append(el('div', { class: 'iconcell' + (editId === ic.id ? ' editing' : ''), ...entryOf('/planner-icons/' + ic.id) },
                el('img', { src: ownIconURL(ic.id), alt: ic.name }),
                el('span', { title: ic.name }, ic.name),
                el('button', { class: 'btn btn-ghost btn-sm iconedit', title: 'Umbenennen / Bild ersetzen', 'aria-label': ic.name + ' umbenennen oder Bild ersetzen', onclick: () => { editId = ic.id; editName = ic.name; render(); } }, icon('edit', 14)),
                el('button', { class: 'btn btn-ghost btn-sm icondel', title: 'Löschen', onclick: () => deleteWithUndo('Icon löschen?', `„${ic.name}" wird entfernt. Fahrzeuge, die es nutzen, fallen aufs Kategorie-Symbol zurück.`, '/planner-icons/' + ic.id, () => { if (editId === ic.id) editId = null; render(); if (reloadsInPlace()) routeReload.fn(); }) }, icon('close', 14)))));
        };
        dlg.append(body); document.body.append(dlg);
        const closed = new Promise((res) => dlg.addEventListener('close', () => { openQuestions.delete(leave); dlg.remove(); res(); }, { once: true }));
        render();
        dlg.showModal();
        openQuestions.add(leave);
        await closed;
    }

    // Standort-Chip: quick link Gefährt → its Stellplatz in the planner (or a muted
    // "not placed"). Click focuses the spot on the plan (pendingSpotFocus + navigate).
    function vehLocationChip(v, { compact = false } = {}) {
        if (v.spot_id && v.hall_id) {
            const go = (e) => { e.stopPropagation(); pendingSpotFocus = v.spot_id; navigate('hall/' + v.hall_id); };
            const title = v.hall_name ? 'Im Plan zeigen: Halle „' + v.hall_name + '"' : 'Im Plan zeigen';
            if (compact) {
                const btn = el('button', { class: 'veh-loc veh-loc-ic', title, 'aria-label': title, onclick: go }, icon('pin', 20));
                // Hallenblick: statt der Nadel ein Ausschnitt der Halle mit diesem Gefährt.
                occupancyData().then((occ) => {
                    const hall = occupancyHall(occ, v.hall_id);
                    const mini = hall && btn.isConnected !== false ? planMini(hall.geometry, hall.spots, { width: 48, height: 30, pad: 2, own: v.id, cls: 'loc-mini' }) : null;
                    if (mini && mini.dataset.own === '1') { btn.replaceChildren(mini); btn.classList.add('has-mini'); }
                });
                return btn;
            }
            return el('button', { class: 'veh-loc', title: 'Im Plan anzeigen', onclick: go },
                el('span', {}, '📍 ' + (v.hall_name ? 'Halle „' + v.hall_name + '"' : 'im Plan')),
                el('span', { class: 'veh-loc-go' }, 'Im Plan zeigen →'));
        }
        if (compact) return el('span', { class: 'veh-loc veh-loc-ic empty', role: 'img', title: 'Nicht platziert', 'aria-label': 'Nicht platziert' }, icon('pin', 20));
        // Detailseite: wer planen darf, bekommt statt des Hinweises den Weg dorthin.
        if (canPlace(v)) return el('button', { class: 'veh-loc veh-loc-place', type: 'button', onclick: (e) => { e.stopPropagation(); placeInPlan(v); } },
            el('span', {}, '○ Nicht platziert'), el('span', { class: 'veh-loc-go' }, 'Im Plan platzieren →'));
        return el('span', { class: 'veh-loc empty' }, '○ Nicht platziert');
    }
    // Platzierbar = steht in der Planer-Palette (/vehicles/unassigned: ohne Platz, nicht
    // archiviert) und der Benutzer darf planen.
    const canPlace = (v) => canHall() && !v.spot_id && !v.archived;
    // Welche Halle? Ohne Rueckfrage die zuletzt geoeffnete, sonst die erste
    // (Betreiberentscheid 15.10.2026); gewechselt wird im Planer. Keine Halle: zu den
    // Stellplaetzen, dort entsteht die erste.
    async function pickHall() {
        const garages = await api.get('/garages');
        const lists = await Promise.all(garages.filter((g) => g.hall_count).map((g) => api.get('/garages/' + g.id + '/halls')));
        const halls = lists.flat();
        if (!halls.length) { toast('Noch keine Halle angelegt. Unter Stellplätze zuerst eine Halle anlegen.', 'error'); navigate('garages'); return null; }
        let last = null;
        try { last = Number(localStorage.getItem('parkrr-last-hall')); } catch (e) { /* storage blocked */ }
        return (halls.find((hl) => hl.id === last) || halls[0]).id;
    }
    // Oeffnet den Planer; mit v steht das Gefaehrt dort schon bereit (Fläche antippen).
    // hallId: in dieser Halle, sonst in der zuletzt geöffneten.
    async function placeInPlan(v, hallId) {
        if (hallId == null) {
            try { hallId = await pickHall(); } catch (e) { toast(e.message, 'error'); return; }
            if (hallId == null) return;
        }
        pendingArmVehicle = v ? v.id : null;
        navigate('hall/' + hallId);
    }
    // Kennzeichen als kleines Schild: im Hof ist es die Identität eines Fahrzeugs. Nur
    // wenn es nicht ohnehin schon der Titel ist (vehicleTitle fällt darauf zurück).
    const plateChip = (v) => (v.license_plate && v.label
        ? el('span', { class: 'plate' }, el('span', { class: 'sr-only' }, 'Kennzeichen '), el('span', {}, v.license_plate))
        : null);
    function vehicleCard(v, { linkable = true, chargeInfo = null } = {}) {
        const title = vehicleTitle(v);
        const rateUnit = v.billing_period === 'yearly' ? '/Jahr' : '/Monat';
        const c = coverage(v);
        // Show "über Pauschale" only when nothing is owed per vehicle. Once a
        // Pauschale ends, per-vehicle billing resumes, so the rate + the owed
        // remainder are shown again (an expired Pauschale is no longer "aktiv").
        const period = `seit ${fmtDate(v.start_date)}` + (v.end_date ? ` bis ${fmtDate(v.end_date)}` : '');
        const rateLine = !seesMoney() ? period : c.settled ? ('über Pauschale · ' + period) : (`${eur(v.effective_rate)}${rateUnit} · ` + period);
        let accruedLine = null;
        if (!seesMoney()) accruedLine = null;
        else if (c.settled) accruedLine = el('div', { class: 'card-meta', style: 'margin-top:.3rem' }, 'Abrechnung über Pauschale');
        else accruedLine = el('div', { class: 'card-meta', style: 'color:var(--text);font-weight:600;margin-top:.3rem' },
            (c.covered ? 'Aufgelaufen (Rest): ' : 'Aufgelaufen: ') + eur(c.owed));
        const main = el('div', { style: 'flex:1;' + (linkable ? 'cursor:pointer' : ''), onclick: linkable ? () => navigate('vehicles/' + v.id) : null },
            el('h3', {}, esc(title)),
            plateChip(v),
            el('div', { class: 'card-meta' }, el('span', { class: 'badge badge-cat' }, esc(v.category_name)), ' ', esc(v.person_name),
                v.photo_count ? el('span', { class: 'muted' }, '  ', icon('camera', 13), ' ' + v.photo_count) : null),
            el('div', { class: 'card-meta veh-rate' }, rateLine),
            accruedLine);
        // Bound extra costs attributed to this Gefährt (also shown when nested under
        // a Pauschale), so the total picture is visible without opening the detail.
        if (chargeInfo && chargeInfo.sum > 0.005) {
            main.append(el('div', { class: 'card-meta', style: 'margin-top:.2rem;color:var(--accent-text);font-weight:600' },
                'Zusatzkosten: ' + eur(chargeInfo.sum) + (chargeInfo.count > 1 ? ' · ' + chargeInfo.count + ' Pos.' : '')));
        }
        // "Nicht platziert" war eine Nadel ohne Funktion (role=img). Wer planen darf,
        // bekommt den Weg: Halle oeffnen, das Gefaehrt steht dort schon bereit.
        if (canPlace(v)) main.append(el('button', { class: 'btn-sect veh-place', type: 'button',
            onclick: (e) => { e.stopPropagation(); placeInPlan(v); } }, icon('pin', 15), ' Im Plan platzieren'));
        const actions = el('div', { class: 'card-actions stack' },
            // Archived vehicles are read-only, so no inline edit; delete stays for
            // genuine mistakes.
            el('div', { class: 'card-actbtns' },
                // Übergabe dort, wo man vor dem Gefährt steht: bisher nur auf der
                // Detailseite, also Karte öffnen, scrollen, „+ Protokoll“.
                canHall() && !v.archived && el('button', { class: 'btn btn-ghost btn-sm', title: 'Übergabeprotokoll für ' + title, 'aria-label': 'Übergabeprotokoll für ' + title, onclick: () => handoverForm(v.id, v) }, icon('key')),
                canManage() && !v.archived && el('button', { class: 'btn btn-ghost btn-sm', title: title + ' bearbeiten', 'aria-label': title + ' bearbeiten', onclick: () => vehicleForm(v) }, icon('edit')),
                canManage() && el('button', { class: 'btn btn-ghost btn-sm', title: title + ' löschen', 'aria-label': title + ' löschen', onclick: () => delVehicle(v) }, icon('trash'))),
            // Standort as a compact pin icon under the edit/delete buttons — keeps the card
            // no taller than necessary; the hall name is in its tooltip/aria-label.
            canPlace(v) ? null : vehLocationChip(v, { compact: true }));
        return el('div', { class: 'card' + (v.archived ? ' is-archived' : ''), ...entryOf('/vehicles/' + v.id) },
            el('div', { class: 'card-row' }, main, actions),
            vehicleControls(v));
    }

    // Slider-based quick controls: status + payment, shown on card and detail.
    // When the vehicle is covered by a flat-rate agreement an "in Pauschale" hint
    // is shown; the payment slider still marks the uncovered portion as paid.
    // ---- Ruhezeit („Kurz weg“) ----
    // Ein eingelagertes Gefährt ist ein paar Wochen unterwegs und kommt zurück. Der
    // Status bleibt „eingelagert“; Miete und gebundene Nebenkosten ruhen (der Server
    // rechnet). Offen ist eine Ruhezeit, bis jemand „Ist zurück“ tippt.
    const addDaysYmd = (ymd, n) => { const d = new Date(ymd + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const openPause = (v) => (v.pauses || []).find((p) => !p.ended) || null;
    const pauseFrom = (p) => String(p.from).slice(0, 10);
    const pausePlanned = (p) => (p && p.planned ? String(p.planned).slice(0, 10) : null);
    function pauseLabel(p) {
        const planned = pausePlanned(p), ret = planned ? addDaysYmd(planned, 1) : null;
        if (pauseFrom(p) > today()) return 'Kurz weg ab ' + fmtDate(pauseFrom(p)) + (ret ? ', zurück ' + fmtDate(ret) : '');
        return 'Unterwegs' + (ret ? ', Rückkehr ' + fmtDate(ret) : ', Rückkehr offen');
    }
    // Wer „Kurz weg“ einträgt und für welches Gefährt: was der Server annimmt. Auch die
    // Hallenansicht fragt hier.
    const mayPause = (v) => canManage() && v.status === 'stored' && !v.archived;
    function pauseControls(v) {
        const p = openPause(v);
        if (!p) return mayPause(v)
            ? [el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Kurz weg: ' + vehicleTitle(v), onclick: () => pauseSheet(v) }, 'Kurz weg …')] : [];
        const nodes = [el('span', { class: 'badge badge-away', title: p.hold_spot ? 'Platz bleibt reserviert' : 'Platz freigegeben' }, pauseLabel(p))];
        const name = vehicleTitle(v);
        // Ausbauplan O6: die Rückkehr sieht, wer in der Halle steht. Eintragen, verlängern
        // und „Doch abgeholt“ bleiben im Büro, weil sie die Miete anhalten oder beenden.
        if (isHall() && pauseFrom(p) <= today()) nodes.push(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': name + ' ist zurück', onclick: () => pauseReturn(v, p) }, 'Ist zurück'));
        if (!canManage()) return nodes;
        if (pauseFrom(p) > today()) {
            nodes.push(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Ruhezeit von ' + name + ' absagen', onclick: () => pauseCancel(v, p) }, 'Absagen'));
            return nodes;
        }
        nodes.push(
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': name + ' ist zurück', onclick: () => pauseReturn(v, p) }, 'Ist zurück'),
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Rückkehr von ' + name + ' eine Woche später', onclick: () => pauseExtend(p) }, '+1 Woche'),
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': name + ' doch abgeholt', onclick: () => pauseCollect(v, p) }, 'Doch abgeholt'));
        return nodes;
    }
    function pauseSheet(v) {
        const preview = el('p', { class: 'pause-preview', role: 'status', 'aria-live': 'polite' });
        return formModal({
            title: 'Kurz weg · ' + vehicleTitle(v), submitLabel: 'Eintragen',
            fields: [
                { name: 'from', label: 'Ab', type: 'date', value: today(), quickDate: true },
                { name: 'ret', label: 'Rückkehr', type: 'select', value: '14', options: [
                    { value: '7', label: 'in 1 Woche' }, { value: '14', label: 'in 2 Wochen' }, { value: '21', label: 'in 3 Wochen' },
                    { value: 'date', label: 'Datum wählen' }, { value: 'open', label: 'offen' }] },
                { name: 'back_on', label: 'Zurück am', type: 'date', value: '' },
                { name: 'hold', label: 'Platz', type: 'select', value: 'hold', options: [{ value: 'hold', label: 'halten (reserviert)' }, { value: 'free', label: 'freigeben' }] },
                { name: 'note', label: 'Notiz', type: 'textarea', placeholder: 'z. B. Wintercamping' },
            ],
            onRender: (body) => {
                const from = body.querySelector('#f_from'), ret = body.querySelector('#f_ret'), backOn = body.querySelector('#f_back_on'), hold = body.querySelector('#f_hold');
                body.querySelector('.form-grid').after(preview);
                let seq = 0;
                const sync = async () => {
                    backOn.closest('.form-field').hidden = ret.value !== 'date';
                    const future = from.value > today();
                    hold.querySelector('option[value="free"]').disabled = future;
                    if (future && hold.value === 'free') hold.value = 'hold';
                    const until = pauseUntil(from.value, ret.value, backOn.value);
                    const my = ++seq;
                    if (!from.value) { preview.textContent = ''; return; }
                    if (!until) { preview.textContent = ret.value === 'open' ? 'Miete und gebundene Nebenkosten ruhen, bis du „Ist zurück“ tippst.' : ''; return; }
                    try {
                        const pv = await api.get('/vehicles/' + v.id + '/pause-preview?from=' + from.value + '&until=' + until);
                        if (my !== seq) return;
                        preview.textContent = pv.flat_rate
                            ? 'Unter einer Pauschale bleibt der Preis; die Ruhezeit wird nur vermerkt.'
                            : pv.days + (pv.days === 1 ? ' Ruhetag' : ' Ruhetage') + ': ' + eur(pv.saved) + ' Miete ruhen. Gebundene Nebenkosten ruhen mit.';
                    } catch (e) { if (my === seq) preview.textContent = ''; }
                };
                [from, ret, backOn, hold].forEach((x) => { x.addEventListener('change', sync); x.addEventListener('input', sync); });
                sync();
            },
            save: async (d) => {
                const until = pauseUntil(d.from, d.ret, d.back_on);
                if (d.ret === 'date' && !until) throw new Error('Rückkehrtag wählen (nach dem Abholtag)');
                await api.post('/vehicles/' + v.id + '/pause', { from: d.from || null, until: until || null, hold_spot: d.hold !== 'free', note: d.note || '' });
                toast('Kurz weg eingetragen', 'success');
                render();
            },
        });
    }
    // Letzter Ruhetag: der Tag vor der Rückkehr (der Rückkehrtag ist wieder Miettag).
    function pauseUntil(from, ret, backOn) {
        if (!from || ret === 'open') return null;
        if (ret === 'date') return backOn && backOn > from ? addDaysYmd(backOn, -1) : null;
        return addDaysYmd(from, Number(ret) - 1);
    }
    async function pauseReturn(v, p) {
        try {
            const r = await api.post('/vehicle-pauses/' + p.id + '/return', {});
            toast(r.removed ? 'Am selben Tag zurück – keine Ruhetage' : 'Zurück' + (r.paid_through ? ' · bezahlt bis ' + fmtDate(String(r.paid_through).slice(0, 10)) : ''), 'success');
            await render();
            offerPlace(v, r);
        } catch (e) { toast(e.message, 'error'); }
    }
    // Die Ruhezeit ist vorbei oder gelöscht (r: die Antwort darauf), aber das Gefährt steht nicht wieder auf
    // dem Platz, den es dafür freigegeben hatte. Hat es inzwischen einen anderen, ist nichts mehr zu tun. Ein
    // älterer Server nennt bei „Ist zurück“ keinen Grund: dort war es meist der belegte Platz.
    function offerPlace(v, r) {
        if (!r || r.relinked || !r.prev_spot_id || r.relink_refused === 'elsewhere') return;
        toastAction(r.relink_refused === 'resized' ? 'Die Maße haben sich geändert, bitte neu einstellen' : 'Der alte Platz ist belegt',
            'Im Plan platzieren', () => placeInPlan(v, r.prev_hall_id), 8000);
    }
    async function pauseExtend(p) {
        const until = addDaysYmd(pausePlanned(p) || addDaysYmd(today(), -1), 7);
        try { await api.put('/vehicle-pauses/' + p.id, { until }); toast('Rückkehr ' + fmtDate(addDaysYmd(until, 1)), 'success'); render(); }
        catch (e) { toast(e.message, 'error'); }
    }
    async function pauseCollect(v, p) {
        if (!await confirmDialog('Doch abgeholt?', 'Aus der Ruhezeit wird ein normales Abholen am ' + fmtDate(pauseFrom(p)) + '. Die Ruhezeit entfällt.', 'Abgeholt', { tone: 'neutral' })) return;
        try { await api.post('/vehicle-pauses/' + p.id + '/collect', {}); toast('Als abgeholt eingetragen', 'success'); render(); }
        catch (e) { toast(e.message, 'error'); }
    }
    async function pauseCancel(v, p) {
        if (!await confirmDialog('Ruhezeit löschen?', 'Die geplante Ruhezeit ab ' + fmtDate(pauseFrom(p)) + ' wird gelöscht.', 'Löschen')) return;
        try {
            const r = await api.del('/vehicle-pauses/' + p.id);
            toast('Gelöscht', 'success');
            await render();
            offerPlace(v, r);
        } catch (e) { toast(e.message, 'error'); }
    }

    function vehicleControls(v) {
        const wrap = el('div', { class: 'controls-row' });
        // Hallendienst (Ausbau 35): nur der Status, keine Zahlungsschieber.
        if (!seesMoney()) {
            wrap.append(statusBadge(v.status));
            // Unterwegs-Badge, für den Hallendienst mit „Ist zurück“ (Ausbauplan O6).
            if (openPause(v)) wrap.append(...pauseControls(v));
            return wrap;
        }
        const c = coverage(v);
        const pauschaleBadge = (label, title) => el('span', { class: 'badge badge-cat', title }, label);
        // An invoiced vehicle settles via its invoice, not the per-vehicle slider:
        // "fakturiert" while a covering invoice is still open, "bezahlt · Rechnung"
        // once all covering invoices are paid.
        const invoiceBadge = () => v.invoice_open
            ? el('span', { class: 'badge badge-collected', title: 'Fakturiert – über die Rechnung begleichen' }, 'fakturiert')
            : el('span', { class: 'badge badge-active', title: 'Über eine bezahlte Rechnung beglichen' }, 'bezahlt · Rechnung');
        // Archived (closed) vehicles are read-only: show the settled state as
        // badges and offer a one-tap reactivate instead of the live sliders.
        if (v.archived) {
            wrap.append(statusBadge(v.status));
            // Nothing owed per vehicle => billed via the Pauschale; otherwise show
            // the per-vehicle paid state.
            if (c.settled) {
                wrap.append(pauschaleBadge('über Pauschale abgerechnet', 'Zahlung erfolgt über die Pauschale'));
            } else if (v.invoiced) {
                wrap.append(invoiceBadge());
            } else {
                wrap.append(el('span', { class: 'badge ' + (v.paid ? 'badge-active' : 'badge-ended') }, v.paid ? 'bezahlt' : 'offen'));
                if (c.active) wrap.append(pauschaleBadge('in Pauschale', 'Teilweise über eine Pauschale abgerechnet'));
            }
            if (canManage()) {
                // "Erneut einstellen" is safe on archived vehicles: it creates a new
                // vehicle and never mutates this (read-only) record.
                wrap.append(el('button', { class: 'btn btn-ghost btn-sm', onclick: () => duplicateVehicle(v) }, icon('redo'), ' Erneut einstellen'));
                wrap.append(el('button', { class: 'btn btn-ghost btn-sm', onclick: () => reactivateVehicle(v) }, icon('undo'), ' Reaktivieren'));
            }
            return wrap;
        }
        // Status stays editable even when covered — it is the physical lifecycle
        // (reserved/stored/collected), independent of billing.
        wrap.append(statusSlider(v));
        if (canBill()) {
            if (c.settled) {
                // Nothing owed per vehicle; payment belongs to the Pauschale.
                wrap.append(pauschaleBadge('über Pauschale abgerechnet', 'Zahlung erfolgt über die Pauschale'));
            } else if (v.invoiced) {
                // Settled via its invoice, not the slider — show the invoice state.
                wrap.append(invoiceBadge());
            } else {
                // A remainder is owed (e.g. the Pauschale has ended, or covers only
                // part of the period) — settle it with the per-vehicle slider.
                wrap.append(paidSlider(v));
                if (c.active) wrap.append(pauschaleBadge('in Pauschale', 'Teilweise über eine Pauschale abgerechnet – der Slider betrifft nur den Restbetrag'));
            }
        } else if (c.active || c.settled) {
            wrap.append(pauschaleBadge('in Pauschale', 'Über eine Pauschale abgerechnet'));
        }
        if (!v.archived) wrap.append(...pauseControls(v));
        if (canManage() && v.status === 'collected') {
            wrap.append(el('button', { class: 'btn btn-ghost btn-sm', onclick: () => duplicateVehicle(v) }, icon('redo'), ' Erneut einstellen'));
        }
        return wrap;
    }
    async function reactivateVehicle(v) {
        try { await api.post('/vehicles/' + v.id + '/reactivate'); toast('Reaktiviert', 'success'); render(); }
        catch (e) { toast(e.message, 'error'); render(); }
    }

    // ---- flat-rate agreements (Pauschale-Einträge) ----
    // Share of the accrued amount that is settled (full periods + fixed partials,
    // or the master paid flag). Returns the pieces the card needs: accrued, paid,
    // still-open, fraction, and whether it's fully done.
    function agreementPaid(a) {
        const accrued = Number(a.accrued) || 0;
        let paidAcc;
        if (a.paid) {
            paidAcc = accrued;
        } else {
            paidAcc = 0;
            const costs = a.period_costs || {};
            const counted = new Set();
            // Whole periods paid via the per-period toggle, then those settled through
            // a fully-paid Rechnung (invoice_paid_periods) — both count at full cost.
            for (const k of (a.paid_periods || [])) { paidAcc += Number(costs[k]) || 0; counted.add(k); }
            for (const k of (a.invoice_paid_periods || [])) {
                if (counted.has(k)) continue;
                paidAcc += Number(costs[k]) || 0; counted.add(k);
            }
            const fixed = a.paid_fixed || {};
            for (const k in fixed) {
                if (counted.has(k)) continue; // whole period already counted
                const c = Number(costs[k]) || 0;
                paidAcc += c > 0 ? Math.min(Number(fixed[k]) || 0, c) : (Number(fixed[k]) || 0);
            }
        }
        paidAcc = Math.min(paidAcc, accrued);
        const frac = accrued > 0.005 ? Math.max(0, Math.min(1, paidAcc / accrued)) : (a.paid ? 1 : 0);
        return {
            accrued, paidAcc, frac,
            open: Math.max(0, accrued - paidAcc),
            done: accrued > 0.005 ? paidAcc >= accrued - 0.005 : true,
        };
    }
    // Payment-progress bar for a Pauschale: a gradient fill + a % marker, and a
    // caption that leads with what's still open — or a calm "vollständig bezahlt"
    // once it's settled. Hidden until something has accrued.
    function agreementProgress(a) {
        const pd = agreementPaid(a);
        if (pd.accrued <= 0.005) return null;
        const pct = Math.round(pd.frac * 100);
        const fill = el('div', { class: 'bar-fill' + (pd.frac > 0 ? '' : ' is-zero') });
        requestAnimationFrame(() => { fill.style.width = (pd.frac * 100) + '%'; });
        const cap = pd.done
            ? el('div', { class: 'ag-progress-cap is-done' }, '✓ vollständig bezahlt')
            : el('div', { class: 'ag-progress-cap' },
                el('span', { class: 'off' }, eur(pd.open) + ' offen'), ' · ' + pct + ' % bezahlt');
        return el('div', { class: 'ag-progress' },
            el('div', { class: 'ag-progress-row' },
                el('div', { class: 'bar-track ag-bar' }, fill),
                el('span', { class: 'ag-pct' + (pd.done ? ' is-done' : '') }, pct + ' %')),
            cap);
    }
    // One-tap settle: mark the whole Pauschale paid, with an Undo. Only offered on
    // a fully-open Pauschale, so Undo (paid=false) can't wipe partial per-period
    // payments (the master flag clears them server-side).
    async function agreementMarkAllPaid(a) {
        try {
            await api.post('/agreements/' + a.id + '/paid', { paid: true });
            // Re-render first, then raise the Undo toast last so the re-render
            // can't steal attention from it; keep it up long enough to notice.
            await render();
            toastAction('Als bezahlt markiert', 'Rückgängig', async () => {
                try { await api.post('/agreements/' + a.id + '/paid', { paid: false }); render(); }
                catch (e) { toast(e.message, 'error'); }
            }, 8000);
        } catch (e) { toast(e.message, 'error'); render(); }
    }
    function agreementRow(personId, a, vehicles, chargeByVeh = {}) {
        const unit = a.period === 'yearly' ? '/Jahr' : '/Monat';
        // Payment state is carried by the progress bar + caption (and the amount
        // turns amber only while something is open), so no separate status badge
        // here — only the coverage badge (+ a "beendet" tag for expired ones).
        const pd = agreementPaid(a);
        const isEnded = a.end_date && a.end_date.slice(0, 10) <= today();
        const nCov = (a.vehicle_ids && a.vehicle_ids.length) ? a.vehicle_ids.length + ' Gefährte' : 'alle Gefährte';
        // Terms only: rate + span (+ note). The covered vehicles live in the
        // "N Gefährte" badge and the "Gefährte" section, so they're not repeated
        // here. Open-ended reads "seit <start>" rather than "<start> – offen".
        const config = eur(a.amount) + unit + ' · '
            + (a.end_date ? fmtDate(a.start_date) + ' – ' + fmtDate(a.end_date) : 'seit ' + fmtDate(a.start_date))
            + (a.note ? ' · ' + esc(a.note) : '');
        // A one-tap "als bezahlt" is only safe (Undo-lossless) when nothing has
        // been paid yet, so offer it just for a fully-open Pauschale.
        const canQuickSettle = canBill() && pd.accrued > 0.005 && pd.paidAcc <= 0.005;
        const row = el('div', { class: 'card', style: 'margin-top:.5rem' });
        row.append(el('div', { class: 'card-row' },
            el('div', { class: 'ag-body' },
                el('div', { class: 'ag-status-row' },
                    el('span', { class: 'badge badge-cat' }, nCov),
                    isEnded ? el('span', { class: 'badge ag-ended-tag' }, 'beendet ' + fmtDate(a.end_date)) : null),
                el('div', { class: 'ag-accrued' + (pd.done ? '' : ' is-open') },
                    eur(a.accrued), el('span', { class: 'unit' }, ' aufgelaufen')),
                agreementProgress(a),
                el('div', { class: 'card-meta' }, config)),
            canBill() ? el('div', { class: 'card-actions' },
                canQuickSettle ? el('button', { class: 'btn btn-ghost btn-sm ag-check', title: 'Ganze Pauschale als bezahlt markieren', 'aria-label': 'Pauschale als bezahlt markieren', onclick: () => agreementMarkAllPaid(a) }, icon('check')) : null,
                el('button', { class: 'btn btn-ghost btn-sm', title: 'Pauschale ab ' + fmtDate(a.start_date) + ' bearbeiten', 'aria-label': 'Pauschale ab ' + fmtDate(a.start_date) + ' bearbeiten', onclick: () => agreementForm(personId, vehicles, a) }, icon('edit')),
                el('button', { class: 'btn btn-ghost btn-sm', title: 'Pauschale ab ' + fmtDate(a.start_date) + ' löschen', 'aria-label': 'Pauschale ab ' + fmtDate(a.start_date) + ' löschen', onclick: () => delAgreement(a) }, icon('trash'))) : null));
        // Readers already see the status via the ag-status-row chip above; only
        // billers get the interactive payment controls.
        if (canBill()) row.append(agreementPayments(a));
        // Subordinate vehicles nested under the Pauschale (they no longer appear in
        // the separate Gefährte list). Empty vehicle_ids = covers all vehicles.
        const sub = (a.vehicle_ids && a.vehicle_ids.length)
            ? vehicles.filter((v) => a.vehicle_ids.includes(v.id))
            : vehicles;
        if (sub.length) {
            const det = persistDetails('ag-veh-' + a.id, 'archive-section', 'Gefährte (' + sub.length + ')', false);
            sub.forEach((v) => det.append(vehicleCard(v, { linkable: true, chargeInfo: chargeByVeh[v.id] })));
            row.append(det);
        }
        return row;
    }
    // Payment controls for an agreement: a master "Alle" slider (bezahlt = all
    // paid, offen = none) plus a collapsible per-period list (per year for yearly
    // agreements, per month for monthly ones) so single periods can be settled.
    function agreementPayments(a) {
        // Master "Alle Zeiträume" slider (bezahlt = all paid, offen = none).
        const master = el('div', { class: 'controls-row' },
            el('span', { class: 'muted', style: 'font-size:var(--text-base)' }, 'Alle Zeiträume'), agreementPaidSlider(a));
        const periods = agreementPeriods(a);
        // Nothing has accrued yet: only the master toggle is relevant, show it bare.
        if (!periods.length) return master;
        // Key of the period that is currently running (still accruing), so it can
        // be marked "läuft" — here "bezahlt" means the whole period is prepaid.
        const curKey = a.period === 'yearly' ? today().slice(0, 4) : today().slice(0, 7);
        // Fold both the master toggle and the per-period list into one collapsed
        // section, so the card at rest shows status (badge/bar) but no controls.
        const det = persistDetails('ag-pay-' + a.id, 'period-payments', 'Zahlungen verwalten (' + periods.length + ')', false);
        det.append(master);
        const box = el('div', { class: 'period-list' });
        for (const p of periods) {
            const amt = a.period_costs ? a.period_costs[p.key] : null;
            const running = p.key === curKey;
            const fx = periodFixed(a, p.key);
            box.append(el('div', { class: 'period-row' },
                el('span', { class: 'period-label' }, p.label,
                    amt != null ? el('span', { class: 'period-amt' }, ' · ' + eur(amt)) : null,
                    running ? el('span', { class: 'period-amt', title: '„bezahlt": ganze Periode im Voraus – oder Teilbetrag wählen' }, ' · läuft') : null,
                    fx != null ? el('span', { class: 'period-amt', title: 'Teilbetrag bezahlt – Rest offen' }, ' · Teil ' + eur(fx)) : null),
                periodPayControl(a, p.key, () => agreementPeriodSlider(a, p.key, running, amt))));
        }
        det.append(box);
        return det;
    }
    // agreementPeriods lists the elapsed sub-periods, newest first. The keys come
    // straight from the backend (period_costs, keyed "YYYY" / "YYYY-MM") — the
    // single source of truth for which periods exist — so the client can never
    // render a payable period the server doesn't bill (e.g. the excluded month
    // when an agreement ends exactly on a month's first day).
    function agreementPeriods(a) {
        const keys = Object.keys(a.period_costs || {});
        keys.sort().reverse(); // zero-padded keys: lexicographic = chronological
        return keys.map((k) => ({
            key: k,
            label: a.period === 'yearly' ? k : MONTH_NAMES[Number(k.slice(5)) - 1] + ' ' + k.slice(0, 4),
        }));
    }
    const periodFixed = (a, key) => (a.paid_fixed && a.paid_fixed[key] != null) ? a.paid_fixed[key] : null;
    // Von einer bezahlten Rechnung gedeckt: bezahlt, aber nur über die Rechnung zu ändern.
    // Ein Regler würde hier „offen“ zeigen und beim Antippen abgewiesen (409).
    const periodPayControl = (a, key, slider) => (a.invoice_paid_periods || []).includes(key)
        ? el('span', { class: 'badge badge-active', title: 'Über eine bezahlte Rechnung beglichen' }, 'bezahlt · Rechnung')
        : slider();
    const periodPaid = (a, key) => !!a.paid || (a.paid_periods || []).includes(key) || periodFixed(a, key) != null;
    // Nebenkosten: `paid` ist abgeleitet (alle ABGESCHLOSSENEN Perioden bezahlt) und
    // gilt nie für die laufende Periode — pro Periode zählen nur die eigenen Schlüssel.
    const recurringPeriodPaid = (rc, key) => (rc.paid_periods || []).includes(key) || periodFixed(rc, key) != null;
    // For a still-running period, ask whether "bezahlt" means the whole period was
    // prepaid or only a fixed Teilbetrag. Returns { amount } (null = whole) or null.
    async function periodPayDialog(label, defAmt, current) {
        const mode = current ? current.mode : 'full';
        const amtVal = current && current.mode === 'partial' ? current.amount : (defAmt != null ? defAmt : '');
        // BEWUSST OHNE save (Hundert UX-51): der Dialog ermittelt nur, WAS gebucht
        // werden soll; gebucht wird beim Aufrufer. Es gibt hier nichts, das scheitern
        // und den Dialog offen halten könnte.
        const data = await formModal({
            title: 'Zahlung ' + label,
            submitLabel: 'Speichern',
            fields: [
                { name: 'mode', label: 'Art der Zahlung', type: 'select', value: mode,
                    options: [{ value: 'full', label: 'Ganze Pauschale (im Voraus)' }, { value: 'partial', label: 'Teilbetrag' }] },
                { name: 'amount', label: 'Teilbetrag (€)', type: 'number', step: '0.01', min: 0, value: amtVal,
                    help: 'Nur bei „Teilbetrag": bereits fälliger Betrag. Der Rest des Zeitraums bleibt offen.' },
            ],
        });
        if (!data) return null;
        if (data.mode === 'partial') return { amount: data.amount === '' ? 0 : Number(data.amount) };
        return { amount: null };
    }
    function agreementPeriodSlider(a, key, running, defAmt) {
        const paid = periodPaid(a, key);
        const seg = el('div', { class: 'seg-mini pay', role: 'radiogroup', 'aria-label': 'Zahlstatus ' + key });
        const post = async (val, amount) => {
            try {
                const body = { period_key: key, paid: val };
                if (val && amount != null) body.amount = amount;
                await api.post('/agreements/' + a.id + '/period-paid', body);
                toast(val ? 'bezahlt' : 'offen', 'success'); render();
            } catch (err) { toast(err.message, 'error'); render(); }
        };
        const onPaid = async (e) => {
            markActive(e.currentTarget);
            const fixed = periodFixed(a, key);
            // Offer / adjust whole-vs-Teilbetrag on a running period, or on any
            // period that already carries a fixed Teilbetrag (so it can be edited).
            if (running || fixed != null) {
                const current = fixed != null ? { mode: 'partial', amount: fixed } : (paid ? { mode: 'full' } : null);
                const choice = await periodPayDialog(key, defAmt, current);
                if (!choice) { render(); return; } // cancelled -> reset optimistic state
                // A partial of 0/blank is not a payment — revert instead of sending
                // an empty Teilbetrag the server rejects (mirrors the recurring slider).
                if (choice.amount != null && !(choice.amount > 0)) { render(); return; }
                await post(true, choice.amount);
                return;
            }
            await post(true, null);
        };
        seg.append(el('button', { class: !paid ? 'active open' : '', type: 'button', role: 'radio', 'aria-checked': String(!paid), onclick: (e) => { markActive(e.currentTarget); post(false, null); } }, 'offen'));
        seg.append(el('button', { class: paid ? 'active done' : '', type: 'button', role: 'radio', 'aria-checked': String(paid), onclick: onPaid }, 'bezahlt'));
        return segThumb(seg);
    }
    function agreementPaidSlider(a) {
        const seg = el('div', { class: 'seg-mini pay', role: 'radiogroup', 'aria-label': 'Zahlstatus Pauschale' });
        const setPaid = async (val, e) => {
            markActive(e.currentTarget);
            try { await api.post('/agreements/' + a.id + '/paid', { paid: val }); toast(val ? 'bezahlt' : 'offen', 'success'); render(); }
            catch (err) { toast(err.message, 'error'); render(); }
        };
        seg.append(el('button', { class: (!a.paid ? 'active open' : ''), type: 'button', role: 'radio', 'aria-checked': String(!a.paid), onclick: (e) => setPaid(false, e) }, 'offen'));
        seg.append(el('button', { class: (a.paid ? 'active done' : ''), type: 'button', role: 'radio', 'aria-checked': String(a.paid), onclick: (e) => setPaid(true, e) }, 'bezahlt'));
        return segThumb(seg);
    }

    // ---- Recurring extra costs (Wiederkehrende Nebenkosten) ----
    // A recurring charge shares the Pauschale's period/paid shape, so it reuses the
    // generic period helpers (agreementPeriods / periodFixed / periodPaid / dialog).
    function recurringRow(personId, rc) {
        const unit = rc.period === 'yearly' ? '/Jahr' : '/Monat';
        // A bound charge is settled via its Gefährt/Pauschale (read-only here); a
        // free one keeps its own per-period payment controls.
        const bound = rc.vehicle_id != null;
        const partial = !rc.paid && (((rc.paid_periods && rc.paid_periods.length)) || (rc.paid_fixed && Object.keys(rc.paid_fixed).length));
        let stLabel, stCls;
        if (bound) {
            stLabel = (rc.settled ? 'bezahlt' : 'offen') + ' · über ' + esc(rc.vehicle_label || 'Gefährt');
            stCls = rc.settled ? 'badge-active' : 'badge-ended';
        } else {
            stLabel = rc.paid ? 'Bezahlt' : partial ? 'Teilweise bezahlt' : 'Offen';
            stCls = rc.paid ? 'badge-active' : partial ? 'badge-cat' : 'badge-ended';
        }
        const open = bound ? !rc.settled : !rc.paid;
        const config = eur(rc.amount) + unit + ' · ' + fmtDate(rc.start_date) + (rc.end_date ? ' – ' + fmtDate(rc.end_date) : ' – offen');
        const row = el('div', { class: 'card', style: 'margin-top:.5rem', ...entryOf('/recurring/' + rc.id) });
        row.append(el('div', { class: 'card-row' },
            el('div', { style: 'flex:1' },
                el('div', { class: 'ag-status-row' }, el('span', { class: 'badge ' + stCls }, stLabel)),
                el('div', {}, el('strong', {}, esc(rc.description))),
                el('div', { class: 'ag-accrued' + (open ? ' is-open' : '') }, eur(rc.accrued), el('span', { class: 'unit' }, ' aufgelaufen')),
                el('div', { class: 'card-meta' }, config)),
            canBill() ? el('div', { class: 'card-actions' },
                el('button', { class: 'btn btn-ghost btn-sm', title: rc.description + ' bearbeiten', 'aria-label': rc.description + ' bearbeiten', onclick: () => recurringForm(personId, rc) }, icon('edit')),
                el('button', { class: 'btn btn-ghost btn-sm', title: rc.description + ' löschen', 'aria-label': rc.description + ' löschen', onclick: () => delRecurring(rc) }, icon('trash'))) : null));
        // Bound charges follow the Gefährt/Pauschale — no own payment sliders.
        if (canBill() && !bound) row.append(recurringPayments(rc));
        return row;
    }
    function recurringPayments(rc) {
        const wrap = el('div', {});
        wrap.append(el('div', { class: 'controls-row' },
            el('span', { class: 'muted', style: 'font-size:var(--text-base)' }, 'Alle Zeiträume'), recurringPaidSlider(rc)));
        const periods = agreementPeriods(rc);
        const curKey = rc.period === 'yearly' ? today().slice(0, 4) : today().slice(0, 7);
        if (periods.length) {
            const det = persistDetails('rec-pay-' + rc.id, 'period-payments', 'Zahlung je Zeitraum (' + periods.length + ')', false);
            const box = el('div', { class: 'period-list' });
            for (const p of periods) {
                const amt = rc.period_costs ? rc.period_costs[p.key] : null;
                const running = p.key === curKey;
                const fx = periodFixed(rc, p.key);
                box.append(el('div', { class: 'period-row' },
                    el('span', { class: 'period-label' }, p.label,
                        amt != null ? el('span', { class: 'period-amt' }, ' · ' + eur(amt)) : null,
                        running ? el('span', { class: 'period-amt', title: '„bezahlt": ganze Periode im Voraus – oder Teilbetrag wählen' }, ' · läuft') : null,
                        fx != null ? el('span', { class: 'period-amt', title: 'Teilbetrag bezahlt – Rest offen' }, ' · Teil ' + eur(fx)) : null),
                    periodPayControl(rc, p.key, () => recurringPeriodSlider(rc, p.key, running, amt))));
            }
            det.append(box);
            wrap.append(det);
        }
        return wrap;
    }
    function recurringPaidSlider(rc) {
        const seg = el('div', { class: 'seg-mini pay', role: 'radiogroup', 'aria-label': 'Zahlstatus wiederkehrende Kosten' });
        const setPaid = async (val, e) => {
            markActive(e.currentTarget);
            try { await api.post('/recurring/' + rc.id + '/paid', { paid: val }); toast(val ? 'bezahlt' : 'offen', 'success'); render(); }
            catch (err) { toast(err.message, 'error'); render(); }
        };
        seg.append(el('button', { class: (!rc.paid ? 'active open' : ''), type: 'button', role: 'radio', 'aria-checked': String(!rc.paid), onclick: (e) => setPaid(false, e) }, 'offen'));
        seg.append(el('button', { class: (rc.paid ? 'active done' : ''), type: 'button', role: 'radio', 'aria-checked': String(rc.paid), onclick: (e) => setPaid(true, e) }, 'bezahlt'));
        return segThumb(seg);
    }
    function recurringPeriodSlider(rc, key, running, defAmt) {
        const paid = recurringPeriodPaid(rc, key);
        const seg = el('div', { class: 'seg-mini pay', role: 'radiogroup', 'aria-label': 'Zahlstatus ' + key });
        const post = async (val, amount) => {
            try {
                const body = { period_key: key, paid: val };
                if (val && amount != null) body.amount = amount;
                await api.post('/recurring/' + rc.id + '/period-paid', body);
                toast(val ? 'bezahlt' : 'offen', 'success'); render();
            } catch (err) { toast(err.message, 'error'); render(); }
        };
        const onPaid = async (e) => {
            markActive(e.currentTarget);
            const fixed = periodFixed(rc, key);
            if (running || fixed != null) {
                const current = fixed != null ? { mode: 'partial', amount: fixed } : (paid ? { mode: 'full' } : null);
                const choice = await periodPayDialog(key, defAmt, current);
                if (!choice) { render(); return; }
                // A partial payment of 0/blank is not a payment — revert instead of
                // submitting an empty Teilbetrag.
                if (choice.amount != null && !(choice.amount > 0)) { render(); return; }
                await post(true, choice.amount);
                return;
            }
            await post(true, null);
        };
        seg.append(el('button', { class: !paid ? 'active open' : '', type: 'button', role: 'radio', 'aria-checked': String(!paid), onclick: (e) => { markActive(e.currentTarget); post(false, null); } }, 'offen'));
        seg.append(el('button', { class: paid ? 'active done' : '', type: 'button', role: 'radio', 'aria-checked': String(paid), onclick: onPaid }, 'bezahlt'));
        return segThumb(seg);
    }
    async function recurringForm(personId, existing) {
        const here = openingHere();
        // Bindable vehicles: active + not archived, plus the charge's own bound one
        // so editing a charge on an archived vehicle keeps the binding.
        let vs = [];
        let vehLoadFailed = false;
        try { vs = await api.get('/vehicles?person_id=' + personId); } catch { vehLoadFailed = true; }
        const vehOpts = [{ value: '', label: '— frei (direkt bezahlbar) —' }];
        if (vehLoadFailed && existing?.vehicle_id != null) {
            // List unavailable: keep the current binding selectable so saving
            // unrelated edits never silently unbinds the charge.
            vehOpts.push({ value: existing.vehicle_id, label: (existing.vehicle_label || 'Aktuelles Gefährt') + ' · Liste nicht geladen' });
        } else {
            vehOpts.push(...vs.filter((v) => !v.archived || v.id === existing?.vehicle_id).map((v) => ({ value: v.id, label: vehicleTitle(v) + (v.archived ? ' · archiviert' : '') })));
        }
        if (!here()) return;
        await formModal({
            title: existing ? 'Wiederkehrende Kosten bearbeiten' : 'Neue wiederkehrende Kosten',
            submitLabel: 'Speichern',
            fields: [
                { name: 'description', label: 'Bezeichnung', required: true, value: existing?.description, wide: true },
                { name: 'amount', label: 'Betrag (€)', type: 'number', step: '0.01', min: 0, required: true, value: existing?.amount ?? '' },
                { name: 'period', label: 'Abrechnung', type: 'select', value: existing?.period || 'monthly', options: [{ value: 'monthly', label: 'monatlich' }, { value: 'yearly', label: 'jährlich' }] },
                { name: 'start_date', label: 'Gültig ab', type: 'date', required: true, quickDate: true, value: existing?.start_date ? existing.start_date.slice(0, 10) : today() },
                { name: 'end_date', label: 'Gültig bis (optional)', type: 'date', optional: 'Weitere Angaben', value: existing?.end_date ? existing.end_date.slice(0, 10) : '', help: 'Leer = laufend. Läuft je Zeitraum auf und ist je Zeitraum bezahlbar.' },
                { name: 'vehicle_id', label: 'Zuordnung (optional)', type: 'select', value: existing?.vehicle_id ?? '', options: vehOpts, optional: 'Weitere Angaben', help: 'An ein Gefährt binden → erscheint dort, Bezahlt läuft über Gefährt/Pauschale. Sonst frei markierbar.' },
            ],
            onRender: body => enhanceChargeFields(body, 'period'),
            save: async (data) => {
                const payload = {
                    description: data.description, amount: Number(data.amount), period: data.period,
                    start_date: data.start_date, end_date: data.end_date === '' ? null : data.end_date,
                    vehicle_id: data.vehicle_id ? Number(data.vehicle_id) : null,
                };
                if (existing) await api.put('/recurring/' + existing.id, payload);
                else await api.post('/persons/' + personId + '/recurring', payload);
                toast('Wiederkehrende Kosten gespeichert', 'success'); render();
            },
        });
    }
    function delRecurring(rc) {
        deleteWithUndo('Wiederkehrende Kosten löschen?', `„${rc.description}“ wird entfernt.`,
            '/recurring/' + rc.id, () => render());
    }
    async function delAgreement(a) {
        const count = (a.vehicle_ids || []).length;
        let deleteVehicles = false;
        if (count > 0) {
            const choice = await agreementDeleteChoice(count);
            if (!choice) return; // cancelled
            deleteVehicles = choice === 'delete';
        } else if (!await confirmDialog('Pauschale löschen?', 'Der Pauschaleintrag wird entfernt.', 'Löschen')) {
            return;
        }
        try {
            await api.del('/agreements/' + a.id + (deleteVehicles ? '?delete_vehicles=true' : ''));
            toast(deleteVehicles ? 'Pauschale und Gefährte gelöscht' : 'Pauschale gelöscht', 'success'); render();
        } catch (e) { toast(e.message, 'error'); }
    }
    // Ask what to do with a Pauschale's bound vehicles on delete: keep them (they
    // become individually billed) or delete them too. Resolves 'keep' | 'delete' | null.
    // Eine Rückfrage mit eigenem Dialog: Auch sie gilt nur in der Sitzung, in der sie gestellt wurde.
    async function agreementDeleteChoice(count) {
        const g = (one, many) => (count === 1 ? one : many);
        const title = 'Pauschale löschen?', holds = askedNow(title);
        const choice = await new Promise((resolve) => {
            let leave = null;
            const finish = (v) => { openQuestions.delete(leave); resolve(v); }; // es zählt die erste Antwort
            contentModal(title, (body, close) => {
                leave = close; openQuestions.add(leave); // sie geht mit der Seite wie jede Rückfrage
                body.append(el('p', { class: 'danger-note' }, icon('alert', 16),
                    el('span', {}, `Der Pauschaleintrag wird entfernt. ${count} ${g('Gefährt ist', 'Gefährte sind')} zugeordnet.`)));
                const keep = el('button', { class: 'btn btn-ghost btn-block', style: 'margin-top:.7rem' }, 'Nur Pauschale löschen · Gefährte behalten');
                const del = el('button', { class: 'btn btn-danger btn-block', style: 'margin-top:.5rem' }, `Pauschale und ${count} ${g('Gefährt', 'Gefährte')} löschen`);
                keep.addEventListener('click', () => { finish('keep'); close(); });
                del.addEventListener('click', () => { finish('delete'); close(); });
                body.append(keep, del);
            }, { closeLabel: 'Abbrechen', onClose: () => finish(null) });
        });
        return choice && await holds() ? choice : null;
    }
    // Unified Pauschale dialog: edit the agreement terms AND manage its
    // subordinate vehicles (add new from a Tarif, bind an existing one, edit
    // type/label/plate, remove) in one place. Bound vehicles have no own price —
    // they are billed via the Pauschale — so a row only needs Tarif/Bezeichnung/
    // Kennzeichen. An empty list means the Pauschale covers all of the person's
    // vehicles.
    async function agreementForm(personId, vehicles, existing) {
        const rows = []; // { id|null, cat, label, plate, node }
        const boundInitially = (existing && existing.vehicle_ids) || [];
        // Eine Pauschale über ALLE Gefährte bleibt das auch, wenn nur neue dazukommen.
        const coversAll = !!existing && !boundInitially.length;
        let listBox, emptyNote, existSel;

        // Vehicles that can still be bound: active, not archived, not already a row
        // here, and not already covered by another Pauschale.
        const bindable = () => vehicles.filter((v) => !v.archived
            && (v.status === 'stored' || v.status === 'reserved')
            && !v.flat_rate_covered
            && !rows.some((r) => r.id === v.id));

        const refreshControls = () => {
            if (emptyNote) emptyNote.hidden = coversAll ? rows.some((r) => r.id) : rows.length > 0;
            if (!existSel) return;
            const opts = bindable();
            existSel.innerHTML = '';
            existSel.append(el('option', { value: '' }, opts.length ? '+ vorhandenes Gefährt …' : 'keine weiteren Gefährte'));
            for (const v of opts) existSel.append(el('option', { value: v.id }, vehicleTitle(v)));
            existSel.disabled = !opts.length;
        };

        const addRow = (v) => {
            // A brand-new row needs an active tariff; existing bound vehicles keep
            // their own (possibly archived) one. Block a new row with no active tariff
            // rather than rendering an empty, unsubmittable selector.
            if (!v && !state.categories.some((c) => !c.archived)) {
                toast('Kein aktiver Tarif – zuerst einen reaktivieren oder anlegen', 'error');
                return;
            }
            const cat = el('select', { 'aria-label': 'Tarif des Gefährts' }, ...state.categories.filter((c) => !c.archived || (v && c.id === v.category_id)).map((c) => el('option', { value: c.id }, c.name)));
            if (v && v.category_id) for (const o of cat.options) if (Number(o.value) === v.category_id) o.selected = true;
            const label = el('input', { type: 'text', placeholder: 'Bezeichnung', 'aria-label': 'Bezeichnung des Gefährts', value: (v && v.label) || '' });
            const plate = el('input', { type: 'text', placeholder: 'Kennzeichen', 'aria-label': 'Kennzeichen des Gefährts', value: (v && v.license_plate) || '' });
            const entry = { id: v ? v.id : null, cat, label, plate };
            entry.node = el('div', { class: 'new-vehicle-row' }, cat, label, plate,
                el('button', { type: 'button', class: 'btn btn-ghost btn-sm', title: 'Entfernen',
                    onclick: () => { entry.node.remove(); const i = rows.indexOf(entry); if (i >= 0) rows.splice(i, 1); refreshControls(); } }, icon('close', 14)));
            rows.push(entry);
            listBox.append(entry.node);
            refreshControls();
        };

        const data = await formModal({
            title: existing ? 'Pauschale bearbeiten' : 'Neue Pauschale',
            submitLabel: 'Speichern',
            fields: [
                { name: 'amount', label: 'Betrag (€)', type: 'number', step: '0.01', min: 0.01, required: true, value: existing?.amount ?? '' },
                { name: 'period', label: 'Zeitraum', type: 'select', value: existing?.period || 'monthly', options: [{ value: 'monthly', label: 'pro Monat' }, { value: 'yearly', label: 'pro Jahr' }] },
                { name: 'start_date', label: 'Gültig ab', type: 'date', required: true, value: existing?.start_date ? existing.start_date.slice(0, 10) : today() },
                { name: 'end_date', label: 'Gültig bis (optional)', type: 'date', value: existing?.end_date ? existing.end_date.slice(0, 10) : '', help: 'Leer = laufend. Läuft die Pauschale aus, werden die Gefährte automatisch archiviert.' },
                { name: 'note', label: 'Notiz (optional)', value: existing?.note, wide: true, optional: 'Notiz hinzufügen' },
            ],
            onRender: (body) => {
                segmentedField(body, 'period', [{ v: 'monthly', l: 'pro Monat' }, { v: 'yearly', l: 'pro Jahr' }]);
                if (!state.categories.length) { body.append(el('div', { class: 'card-meta' }, 'Zuerst einen Tarif anlegen.')); return; }
                body.append(el('label', {}, 'Gefährte dieser Pauschale'));
                listBox = el('div', { class: 'new-vehicles' });
                body.append(listBox);
                emptyNote = el('div', { class: 'card-meta' }, coversAll
                    ? 'Die Pauschale deckt alle Gefährte der Person, auch neu angelegte.'
                    : 'Keine bestimmten Gefährte – die Pauschale deckt dann alle Gefährte der Person.');
                body.append(emptyNote);
                const controls = el('div', { class: 'controls-row' });
                controls.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => addRow(null) }, '+ Neues Gefährt'));
                existSel = el('select', { 'aria-label': 'Vorhandenes Gefährt zuordnen' });
                existSel.addEventListener('change', () => { const id = Number(existSel.value); if (id) { const v = vehicles.find((x) => x.id === id); if (v) addRow(v); } });
                controls.append(existSel);
                body.append(controls);
                body.append(el('div', { class: 'card-meta' }, 'Neue Gefährte werden aus dem Tarif angelegt; alle gelisteten Gefährte werden über diese Pauschale abgerechnet.'));
                // Prefill the already-bound vehicles as editable rows.
                for (const vid of boundInitially) addRow(vehicles.find((x) => x.id === vid) || { id: vid, category_id: state.categories[0].id });
                refreshControls();
            },
            // Save inside the modal so a server rejection (409/400) keeps the dialog
            // open with an inline error instead of closing and losing the operator's
            // input (incl. newly-added vehicle rows) — matching the other forms.
            save: async (data) => {
                const vehicleIDs = [];
                const newVehicles = [];
                const editVehicles = [];
                for (const r of rows) {
                    const catId = Number(r.cat.value);
                    if (!catId) continue;
                    const label = r.label.value.trim();
                    const plate = r.plate.value.trim();
                    if (r.id) { vehicleIDs.push(r.id); editVehicles.push({ id: r.id, category_id: catId, label, license_plate: plate }); }
                    else newVehicles.push({ category_id: catId, label, license_plate: plate });
                }
                const payload = {
                    amount: data.amount === '' ? null : Number(data.amount),
                    period: data.period,
                    start_date: data.start_date,
                    end_date: data.end_date === '' ? null : data.end_date,
                    note: data.note,
                    vehicle_ids: vehicleIDs,
                    new_vehicles: newVehicles,
                    edit_vehicles: editVehicles,
                };
                if (existing) await api.put('/agreements/' + existing.id, payload);
                else await api.post('/persons/' + personId + '/agreements', payload);
            },
        });
        if (!data) return; // cancelled
        toast('Pauschale gespeichert', 'success');
        render();
    }

    // Sliding thumb for seg-mini sliders: a coloured pill that glides to the
    // active segment instead of the colour jumping between buttons. The thumb
    // carries the colour (via the active button's status class); buttons only
    // switch their text colour.
    const THUMB_CLASSES = ['st-reserved', 'st-stored', 'st-collected', 'st-cancelled', 'open', 'done'];
    function moveThumb(seg) {
        const th = seg.querySelector('.seg-thumb');
        if (!th) return;
        const act = seg.querySelector('button.active');
        if (!act || !act.offsetWidth) { th.style.opacity = '0'; return; }
        th.style.opacity = '1';
        th.style.transform = 'translateX(' + act.offsetLeft + 'px)';
        th.style.width = act.offsetWidth + 'px';
        th.className = 'seg-thumb ' + THUMB_CLASSES.filter((c) => act.classList.contains(c)).join(' ');
    }
    // Position the thumb without animating — used when a slider first becomes
    // measurable (initial render, or a <details> section opening), so nothing
    // visibly slides into place.
    function placeThumb(seg) {
        const th = seg.querySelector('.seg-thumb');
        if (!th) return;
        th.style.transition = 'none';
        moveThumb(seg);
        void th.offsetWidth;
        th.style.transition = '';
    }
    // Roving tabindex: a radiogroup is a single tab stop, so only the active
    // option is Tab-reachable; arrow keys move between options. Keeps at least
    // one enabled button tabbable even when the active one is disabled.
    function segRoving(seg) {
        const btns = Array.from(seg.querySelectorAll('button'));
        const enabled = btns.filter((b) => !b.disabled);
        if (!enabled.length) return;
        const stop = enabled.find((b) => b.classList.contains('active')) || enabled[0];
        btns.forEach((b) => { b.tabIndex = b === stop ? 0 : -1; });
    }
    function onSegKeydown(e) {
        const dir = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1
            : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1
            : e.key === 'Home' ? 'first' : e.key === 'End' ? 'last' : 0;
        if (!dir) return;
        const list = Array.from(e.currentTarget.querySelectorAll('button')).filter((b) => !b.disabled);
        const i = list.indexOf(document.activeElement);
        if (i < 0 || list.length < 2) return;
        e.preventDefault();
        const j = dir === 'first' ? 0 : dir === 'last' ? list.length - 1
            : (i + dir + list.length) % list.length;
        // Move focus only; Space/Enter activates via the button's own onclick, so
        // arrowing through statuses doesn't fire an API call per keypress.
        list[j].focus();
    }
    function segThumb(seg) {
        seg.prepend(el('span', { class: 'seg-thumb', 'aria-hidden': 'true' }));
        segRoving(seg);
        seg.addEventListener('keydown', onSegKeydown);
        // Position once the slider is laid out (offsetWidth is 0 before).
        requestAnimationFrame(() => placeThumb(seg));
        return seg;
    }
    let thumbResizeFrame = 0;
    window.addEventListener('resize', () => {
        if (thumbResizeFrame) return;
        thumbResizeFrame = requestAnimationFrame(() => {
            thumbResizeFrame = 0;
            $$('.seg-mini').forEach(moveThumb);
        });
    });

    const STATUS_FLOW = ['reserved', 'stored', 'collected'];
    function statusSlider(v) {
        if (!canManage()) return statusBadge(v.status);
        // Mit Namen: zehn Karten hiessen fuer Screenreader sonst alle "Lagerstatus".
        const seg = el('div', { class: 'seg-mini', role: 'radiogroup', 'aria-label': 'Lagerstatus · ' + vehicleTitle(v) });
        for (const s of STATUS_FLOW) {
            const on = v.status === s;
            seg.append(el('button', {
                class: 'st-' + s + (on ? ' active' : ''), type: 'button',
                role: 'radio', 'aria-checked': String(on), 'aria-label': 'Status: ' + STATUS_LABEL[s],
                onclick: (e) => { if (v.status !== s) { markActive(e.currentTarget); changeStatus(v, s, { silent: true }); } },
            }, STATUS_LABEL[s]));
        }
        if (v.status === 'cancelled') {
            seg.prepend(el('button', { class: 'st-cancelled active', type: 'button', role: 'radio', 'aria-checked': 'true', disabled: true }, STATUS_LABEL.cancelled));
        }
        return segThumb(seg);
    }
    function paidSlider(v) {
        const seg = el('div', { class: 'seg-mini pay', role: 'radiogroup', 'aria-label': 'Zahlstatus · ' + vehicleTitle(v) });
        seg.append(el('button', { class: (!v.paid ? 'active open' : ''), type: 'button', role: 'radio', 'aria-checked': String(!v.paid), 'aria-label': 'Zahlung offen',
            onclick: (e) => { markActive(e.currentTarget); markPaid(v, false); } }, 'offen'));
        seg.append(el('button', { class: (v.paid ? 'active done' : ''), type: 'button', role: 'radio', 'aria-checked': String(v.paid), 'aria-label': 'Bezahlt',
            onclick: (e) => { markActive(e.currentTarget); markPaid(v, true); } }, 'bezahlt'));
        return segThumb(seg);
    }
    // Optimistic feedback: instantly reflect the picked segment before the API returns.
    function markActive(btn) {
        for (const sib of btn.parentElement.children) {
            if (sib.tagName !== 'BUTTON') continue;
            sib.classList.toggle('active', sib === btn);
            if (sib.hasAttribute('aria-checked')) sib.setAttribute('aria-checked', String(sib === btn));
        }
        moveThumb(btn.parentElement);
        segRoving(btn.parentElement); // keep the single tab stop on the new selection
    }
    // Ein Fehlgriff auf der Zahlungs-Pille war bisher endgueltig: ein Ein-Tipp-Schreib-
    // vorgang, eine 3-Sekunden-Meldung, kein Weg zurueck — waehrend DIESELBE Geste auf
    // einer Pauschale (agreementMarkAllPaid) ein Rueckgaengig bekam. Beide landen im
    // fortschreibenden Pruefpfad, also bekommen beide dasselbe Netz.
    async function markPaid(v, paid) {
        if (v.paid === paid) return;
        const prev = v.paid;
        try {
            await api.post('/vehicles/' + v.id + '/paid', { paid });
            // Erst neu zeichnen, dann die Meldung: so kann das Neuzeichnen ihr nicht
            // die Aufmerksamkeit stehlen (gleiche Reihenfolge wie bei der Pauschale).
            await render();
            toastAction(paid ? 'Als bezahlt markiert' : 'Als offen markiert', 'Rückgängig', async () => {
                try { await api.post('/vehicles/' + v.id + '/paid', { paid: prev }); render(); }
                catch (e) { toast(e.message, 'error'); }
            }, 8000);
        } catch (e) { toast(e.message, 'error'); render(); }
    }
    async function duplicateVehicle(v) {
        // save statt "sammeln, schliessen, absenden": scheitert der Aufruf, bleibt der
        // Dialog samt eingegebenem Datum offen und zeigt den Grund an der Stelle an,
        // an der man ihn beheben kann (Hundert UX-51).
        let created = null;
        await formModal({
            title: 'Erneut einstellen',
            submitLabel: 'Einstellen',
            fields: [{ name: 'start_date', label: 'Neues Einstelldatum', type: 'date', required: true, value: today(),
                help: 'Typ, Kennzeichen, Preis und Fotos werden übernommen.' }],
            save: async (d) => { created = await api.post('/vehicles/' + v.id + '/duplicate', { start_date: d.start_date }); },
        });
        if (!created) return;
        toast('Erneut eingestellt', 'success');
        navigate('vehicles/' + created.id);
    }

    function parseYMDUTC(value) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value || '');
        return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : null;
    }

    // Mirrors models.prorate: each touched calendar month/year is charged by its
    // actual number of days, with every partial period rounded to cents.
    function vehicleRentalTotal(rateValue, period, startValue, endValue) {
        if (String(rateValue ?? '').trim() === '') return null;
        const rate = Number(rateValue);
        const from = parseYMDUTC(startValue);
        const endInclusive = parseYMDUTC(endValue);
        if (!Number.isFinite(rate) || rate < 0 || !from || !endInclusive || endInclusive < from) return null;
        const to = new Date(endInclusive); to.setUTCDate(to.getUTCDate() + 1);
        const cents = Math.round(rate * 100);
        let total = 0;
        let cursor = period === 'yearly'
            ? new Date(Date.UTC(from.getUTCFullYear(), 0, 1))
            : new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
        while (cursor < to) {
            const next = period === 'yearly'
                ? new Date(Date.UTC(cursor.getUTCFullYear() + 1, 0, 1))
                : new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
            const sliceStart = from > cursor ? from : cursor;
            const sliceEnd = to < next ? to : next;
            const usedDays = Math.round((sliceEnd - sliceStart) / 86400000);
            const periodDays = Math.round((next - cursor) / 86400000);
            if (usedDays > 0) total += Math.round(cents * usedDays / periodDays);
            cursor = next;
        }
        return total / 100;
    }

    function addCalendarMonths(date, months) {
        const result = new Date(date);
        const day = result.getDate();
        result.setDate(1);
        result.setMonth(result.getMonth() + months);
        const last = new Date(result.getFullYear(), result.getMonth() + 1, 0).getDate();
        result.setDate(Math.min(day, last));
        return result;
    }

    // Auswahlliste mit Suche, statt <input list> + <datalist>. Das native datalist filtert
    // beim Öffnen nach dem Text im Feld: steht „Anhänger“ darin, zeigt der Browser nur noch
    // die Anhänger, die übrigen Tarife erst nach dem Löschen. Hier zeigt das Öffnen immer
    // alle Einträge (der gewählte ist markiert); gefiltert wird erst, wenn jemand tippt.
    // Muster: WAI-ARIA-Combobox mit Listbox. options() liefert { value, label, meta, badge };
    // onPick bekommt den gewählten Eintrag, danach feuert 'change' am Feld.
    // freeText: das Feld nimmt auch eigenen Text. Beim Tippen ist dann kein Treffer
    // vorgewählt; Enter übernimmt nur einen per Pfeiltaste gewählten Eintrag und
    // schickt sonst wie gewohnt das Formular ab.
    function comboBox(input, { options, onPick, listLabel, freeText = false }) {
        const listId = input.id + '-list';
        const wrap = el('div', { class: 'combo' });
        input.replaceWith(wrap);
        input.type = 'text';
        input.removeAttribute('list');
        Object.entries({ role: 'combobox', autocomplete: 'off', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': listId })
            .forEach(([k, v]) => input.setAttribute(k, v));
        const list = el('ul', { class: 'combo-list', id: listId, role: 'listbox', 'aria-label': listLabel, hidden: true });
        const clear = el('button', { class: 'combo-btn combo-clear', type: 'button', tabindex: '-1', 'aria-label': 'Eingabe leeren', hidden: true }, icon('close', 14));
        const toggle = el('button', { class: 'combo-btn combo-toggle', type: 'button', tabindex: '-1', 'aria-label': listLabel + ' anzeigen' }, icon('chevron', 16));
        wrap.append(input, el('span', { class: 'combo-btns' }, clear, toggle), list);

        let typed = false, shown = [], active = -1;
        const isOpen = () => !list.hidden;
        const syncClear = () => { clear.hidden = !input.value; };
        // Treffer im Namen hervorheben, ohne innerHTML.
        const highlight = (text, query) => {
            const wanted = norm(query);
            if (!wanted) return [text];
            // from[k]: aus welchem Zeichen des Textes das k-te gesuchte stammt; ein „ß“ wird zu zweien.
            const chars = [...text], from = [];
            let folded = '';
            chars.forEach((c, i) => { const n = norm(c); for (let k = 0; k < n.length; k++) from.push(i); folded += n; });
            const at = folded.indexOf(wanted);
            if (at < 0) return [text];
            const a = from[at], b = from[at + wanted.length - 1] + 1;
            return [chars.slice(0, a).join(''), el('mark', {}, chars.slice(a, b).join('')), chars.slice(b).join('')];
        };
        const setActive = (i) => {
            active = i;
            list.querySelectorAll('[role="option"]').forEach((node, n) => node.classList.toggle('is-active', n === i));
            const node = i >= 0 ? list.querySelector('#' + listId + '-' + i) : null;
            if (node) { input.setAttribute('aria-activedescendant', node.id); node.scrollIntoView({ block: 'nearest' }); }
            else input.removeAttribute('aria-activedescendant');
        };
        const render = () => {
            const query = typed ? input.value.trim() : '';
            shown = options().filter((o) => !query || norm(o.label + ' ' + (o.meta || '')).includes(norm(query)));
            list.replaceChildren();
            shown.forEach((o, i) => {
                const selected = o.label === input.value;
                list.append(el('li', { id: listId + '-' + i, role: 'option', 'aria-selected': String(selected), class: 'combo-option',
                    onmousedown: (e) => e.preventDefault(), onclick: () => pick(o) },
                    el('span', { class: 'combo-label' }, el('span', {}, ...highlight(o.label, query)), o.badge ? el('span', { class: 'combo-badge' }, o.badge) : null),
                    o.meta ? el('span', { class: 'combo-meta' }, o.meta) : null,
                    el('span', { class: 'combo-check', 'aria-hidden': 'true' }, selected ? icon('check', 16) : null)));
            });
            if (!shown.length) list.append(el('li', { class: 'combo-empty', role: 'option', 'aria-disabled': 'true' }, 'Kein Treffer'));
            const current = shown.findIndex((o) => o.label === input.value);
            setActive(query ? (shown.length && !freeText ? 0 : -1) : current);
        };
        // Im Dialog scrollt .modal-body: reicht der Platz darunter nicht, klappt die Liste
        // nach oben, und ihre Höhe richtet sich nach dem sichtbaren Raum.
        const place = () => {
            const box = wrap.getBoundingClientRect();
            const scroller = wrap.closest('.modal-body')?.getBoundingClientRect();
            const bottom = Math.min(innerHeight, scroller ? scroller.bottom : innerHeight);
            const top = Math.max(0, scroller ? scroller.top : 0);
            const below = bottom - box.bottom - 8, above = box.top - top - 8;
            const up = below < 220 && above > below;
            wrap.classList.toggle('combo-up', up);
            list.style.maxHeight = Math.max(140, Math.min(320, up ? above : below)) + 'px';
        };
        const open = (showAll) => {
            if (showAll) typed = false;
            render();
            if (!isOpen()) {
                list.hidden = false; wrap.classList.add('is-open'); input.setAttribute('aria-expanded', 'true');
                document.addEventListener('pointerdown', outside, true);
            }
            place();
            if (active >= 0) list.querySelector('#' + listId + '-' + active)?.scrollIntoView({ block: 'nearest' });
        };
        const close = () => {
            if (!isOpen()) return;
            list.hidden = true; wrap.classList.remove('is-open', 'combo-up'); input.setAttribute('aria-expanded', 'false');
            input.removeAttribute('aria-activedescendant');
            document.removeEventListener('pointerdown', outside, true);
        };
        const outside = (e) => { if (!wrap.contains(e.target)) close(); };
        const pick = (o) => {
            input.value = o.label; typed = false; syncClear(); close();
            onPick?.(o);
            input.dispatchEvent(new Event('change', { bubbles: true }));
        };

        input.addEventListener('input', () => { typed = true; syncClear(); open(false); });
        input.addEventListener('click', () => (isOpen() ? close() : open(true)));
        input.addEventListener('blur', close);
        input.addEventListener('keydown', (e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                if (!isOpen()) { open(true); return; }
                if (!shown.length) return;
                const step = e.key === 'ArrowDown' ? 1 : -1;
                setActive(active < 0 ? (step > 0 ? 0 : shown.length - 1) : (active + step + shown.length) % shown.length);
            } else if (e.key === 'Enter' && isOpen()) {
                if (active >= 0 && shown[active]) { e.preventDefault(); pick(shown[active]); return; }
                if (!freeText) e.preventDefault();
                close();
            } else if (e.key === 'Escape' && isOpen()) {
                // Nur die Liste schließen, nicht den Dialog.
                e.preventDefault(); e.stopPropagation(); close();
            } else if (e.key === 'Tab') close();
        });
        toggle.addEventListener('mousedown', (e) => e.preventDefault());
        // Der Pfeil zeigt immer die ganze Liste; ist sie schon ungefiltert offen, schließt er sie.
        toggle.addEventListener('click', () => { input.focus(); if (isOpen() && !typed) close(); else open(true); });
        clear.addEventListener('mousedown', (e) => e.preventDefault());
        clear.addEventListener('click', () => {
            input.value = ''; input.focus();
            input.dispatchEvent(new Event('input', { bubbles: true }));
        });
        syncClear();
        return { refresh: syncClear };
    }

    function enhanceVehicleBookingFields(body, categories, existing, catDefault) {
        const dlg = $('#modal');
        dlg.classList.add('modal-booking');
        const categorySelect = body.querySelector('#f_category_id');
        const categoryField = categorySelect.closest('.form-field');
        const personField = body.querySelector('#f_person_id').closest('.form-field');
        const start = body.querySelector('#f_start_date');
        const end = body.querySelector('#f_end_date');
        const period = body.querySelector('#f_billing_period');
        const rate = body.querySelector('#f_rate');

        // UX: searchable tariff/type input replaces the dense select while the
        // original select remains the single submitted source of truth.
        categoryField.hidden = true;
        const categoryError = el('div', { class: 'field-error', id: 'err_category_lookup', role: 'alert', hidden: true });
        const categoryInput = el('input', {
            id: 'vehicle-category-search', name: 'category_lookup',
            required: true, 'aria-required': 'true',
            'aria-describedby': 'err_category_lookup help_category_lookup', placeholder: 'Tarif oder Fahrzeugtyp suchen',
        });
        const selectedCategory = categories.find((c) => String(c.id) === String(categorySelect.value));
        categoryInput.value = selectedCategory?.name || '';
        const categoryHelp = el('div', { class: 'card-meta', id: 'help_category_lookup' });
        const categoryLookup = el('div', { class: 'form-field vehicle-category-field' },
            el('label', { for: categoryInput.id }, 'Tarif / Typ', el('span', { 'aria-hidden': 'true' }, ' *')),
            categoryInput, categoryError, categoryHelp);
        personField.after(categoryLookup);
        let pickedCategory = null;
        comboBox(categoryInput, {
            listLabel: 'Tarife',
            options: () => categories.map((c) => ({ value: c.id, label: c.name, badge: c.archived ? 'archiviert' : '',
                meta: `${eur(c.default_monthly_cost)} / Monat · ${eur(c.default_yearly_cost)} / Jahr` })),
            // Aus der Liste gewählt zählt der Tarif selbst, auch wenn zwei gleich heißen.
            onPick: (o) => { pickedCategory = String(o.value); },
        });

        let manualRate = !!existing; // existing locked rates must never be overwritten
        const syncRate = () => { if (!manualRate) rate.value = catDefault(categorySelect.value, period.value); };
        const findCategory = (query) => {
            const picked = pickedCategory && categories.find((c) => String(c.id) === pickedCategory && c.name === query);
            if (picked) return { match: picked, ambiguous: false };
            const exact = categories.find((c) => c.name === query);
            if (exact) return { match: exact, ambiguous: false };
            const folded = categories.filter((c) => c.name.toLocaleLowerCase('de') === query.toLocaleLowerCase('de'));
            return { match: folded.length === 1 ? folded[0] : null, ambiguous: folded.length > 1 };
        };
        const syncCategory = (revealError = false) => {
            const query = categoryInput.value.trim();
            const { match, ambiguous } = findCategory(query);
            const message = match ? '' : ambiguous
                ? 'Mehrere Tarife haben diesen Namen. Bitte die genaue Schreibweise aus der Liste wählen.'
                : 'Bitte einen Tarif oder Typ aus der Vorschlagsliste wählen.';
            categoryInput.setCustomValidity(message);
            categoryError.textContent = revealError ? categoryInput.validationMessage : '';
            categoryError.hidden = !revealError || categoryInput.validity.valid;
            categoryHelp.textContent = match?.archived
                ? 'Archivierter Tarif · Für dieses bestehende Gefährt weiterhin gültig; Preis und Abrechnung bleiben anpassbar.'
                : 'Tarif suchen · Preis individuell anpassbar.';
            if (match && String(categorySelect.value) !== String(match.id)) {
                categorySelect.value = String(match.id);
                categorySelect.dispatchEvent(new Event('change', { bubbles: true }));
            }
        };
        // Keep partial search text quiet while typing. Native validation still
        // blocks submission; the alert appears only after committing/leaving it.
        categoryInput.addEventListener('input', () => syncCategory(false));
        categoryInput.addEventListener('change', () => syncCategory(true));
        categoryInput.addEventListener('blur', () => syncCategory(true));

        // UX: dates, quick ranges and their financial consequence form one unit.
        const shortcuts = el('div', { class: 'date-shortcuts vehicle-date-shortcuts', role: 'group', 'aria-label': 'Buchungszeitraum schnell festlegen' });
        const preset = (label, action) => shortcuts.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: action }, label));
        const dispatchDate = (input) => {
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
        };
        preset('Ab heute', () => {
            start.value = today();
            if (end.value && end.value < start.value) end.value = '';
            dispatchDate(start); dispatchDate(end);
        });
        preset('Ab nächstem Ersten', () => {
            const now = new Date(); const first = new Date(now.getFullYear(), now.getMonth() + 1, 1);
            start.value = localYMD(first);
            if (end.value && end.value < start.value) end.value = '';
            dispatchDate(start); dispatchDate(end);
        });
        const setDuration = (months) => {
            const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(start.value || '');
            const base = parts ? new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3])) : new Date();
            const until = addCalendarMonths(base, months); until.setDate(until.getDate() - 1);
            if (!start.value) start.value = localYMD(base);
            end.value = localYMD(until);
            dispatchDate(start); dispatchDate(end);
        };
        preset('1 Monat', () => setDuration(1));
        preset('1 Jahr', () => setDuration(12));

        const totalLabel = el('span', { class: 'vehicle-cost-label' });
        const total = el('output', {
            id: 'vehicle-rental-total', for: 'f_start_date f_end_date f_billing_period f_rate', 'aria-live': 'polite',
        });
        const totalMeta = el('span', { class: 'card-meta' });
        const summary = el('div', { class: 'vehicle-cost-summary' }, totalLabel, total, totalMeta);
        const heading = el('div', { class: 'vehicle-booking-head' },
            el('h3', { id: 'vehicle-booking-heading' }, 'Zeitraum & Kosten'), shortcuts);
        const bookingGrid = el('div', { class: 'vehicle-booking-grid' });
        const booking = el('section', { class: 'vehicle-booking form-field-wide', 'aria-labelledby': heading.firstChild.id }, heading, bookingGrid);
        const startField = start.closest('.form-field');
        const endField = end.closest('.form-field');
        const periodField = period.closest('.form-field');
        const rateField = rate.closest('.form-field');
        startField.before(booking);
        bookingGrid.append(startField, endField, periodField, rateField, summary);

        const updateTotal = () => {
            end.min = start.value;
            const invalidRange = !!(start.value && end.value && end.value < start.value);
            end.setCustomValidity(invalidRange ? 'Das Abholdatum darf nicht vor dem Einstelldatum liegen.' : '');
            if (invalidRange) {
                totalLabel.textContent = 'Zeitraum prüfen'; total.value = '–'; totalMeta.textContent = end.validationMessage; return;
            }
            const rateText = rate.value.trim();
            const parsedRate = Number(rateText);
            if (!rateText || !Number.isFinite(parsedRate) || parsedRate < 0) {
                totalLabel.textContent = 'Preis ergänzen'; total.value = '–';
                totalMeta.textContent = 'Für die Kostenberechnung fehlt ein gültiger Preis.'; return;
            }
            const value = vehicleRentalTotal(rate.value, period.value, start.value, end.value);
            if (!end.value) {
                totalLabel.textContent = 'Laufender Tarif'; total.value = eur(parsedRate);
                totalMeta.textContent = period.value === 'yearly' ? 'pro Jahr · Ende offen' : 'pro Monat · Ende offen';
                return;
            }
            totalLabel.textContent = 'Voraussichtliche Gesamtkosten';
            total.value = value == null ? '–' : eur(value);
            const from = parseYMDUTC(start.value); const until = parseYMDUTC(end.value);
            const days = from && until ? Math.round((until - from) / 86400000) + 1 : 0;
            totalMeta.textContent = value == null ? 'Bitte Zeitraum und Preis prüfen.'
                : `${days} ${days === 1 ? 'Tag' : 'Tage'} · anteilig nach Kalender${period.value === 'yearly' ? 'jahren' : 'monaten'}`;
        };
        rate.addEventListener('input', () => { manualRate = true; updateTotal(); });
        categorySelect.addEventListener('change', () => { syncRate(); updateTotal(); });
        period.addEventListener('change', () => { syncRate(); updateTotal(); });
        for (const input of [start, end]) {
            input.addEventListener('input', updateTotal);
            input.addEventListener('change', updateTotal);
        }
        syncCategory(); updateTotal();
    }

    async function vehicleForm(existing, presetPerson, preset = null, personLabel = '') {
        const here = openingHere();
        if (!state.persons.length) { toast('Zuerst eine Person anlegen', 'error'); return; }
        if (!state.categories.length) { toast('Zuerst einen Tarif anlegen', 'error'); return; }
        // The price is seeded from the Tarif but then locked onto the vehicle, so
        // a later Tarif change never re-prices it.
        const catDefault = (cid, period) => { const c = state.categories.find((x) => x.id === Number(cid)); return c ? (period === 'yearly' ? c.default_yearly_cost : c.default_monthly_cost) : 0; };
        const initCat = existing?.category_id ?? preset?.category_id ?? state.categories[0].id;
        const initPeriod = existing?.billing_period || preset?.billing_period || 'monthly';
        // Legacy rows can still carry rate=0 as "not backfilled". The API's
        // effective_rate is what operators have actually been billed and keeps
        // a harmless note-only edit from accidentally turning them into free rows.
        const initRate = existing
            ? (Number(existing.rate) !== 0
                ? existing.rate
                : (existing.effective_rate ?? existing.rate ?? catDefault(initCat, initPeriod)))
            : (preset?.rate ?? catDefault(initCat, initPeriod));
        const symbols = await symbolOptions().catch(() => withSymbol(SYMBOLS, existing?.planner_symbol));
        if (!here()) return;
        await formModal({
            title: existing ? 'Gefährt bearbeiten' : 'Neues Gefährt',
            fields: [
                { name: 'person_id', label: 'Person', type: 'select', required: true, value: existing?.person_id ?? presetPerson ?? '', selectedLabel: existing?.person_name || preset?.person_name || personLabel, options: state.persons.map((p) => ({ value: p.id, label: personName(p) })) },
                { name: 'category_id', label: 'Tarif / Typ', type: 'select', required: true, value: initCat, options: state.categories.filter((c) => !c.archived || c.id === initCat).map((c) => ({ value: c.id, label: `${c.name} (${eur(c.default_monthly_cost)}/M, ${eur(c.default_yearly_cost)}/J)` + (c.archived ? ' · archiviert' : '') })) },
                // Kennzeichen sichtbar ohne Aufklappen: beim Einstellen im Hof ist es das,
                // was man vom Fahrzeug abliest. Die Bezeichnung bleibt optional.
                { name: 'license_plate', label: 'Kennzeichen', value: existing?.license_plate, placeholder: 'z. B. W 12345 K' },
                { name: 'label', label: 'Bezeichnung', value: existing?.label, placeholder: 'z. B. Wohnwagen Hobby', optional: 'Fahrzeugdetails' },
                { name: 'start_date', label: 'Einstelldatum', type: 'date', required: true, value: existing?.start_date ? existing.start_date.slice(0, 10) : (preset?.start_date || today()) },
                { name: 'end_date', label: 'Abholdatum (optional)', type: 'date', value: existing?.end_date ? existing.end_date.slice(0, 10) : (preset?.end_date || ''), help: 'Leer lassen für laufende Miete.' },
                { name: 'billing_period', label: 'Abrechnung', type: 'select', value: initPeriod, options: [{ value: 'monthly', label: 'monatlich' }, { value: 'yearly', label: 'jährlich' }] },
                { name: 'rate', label: 'Preis (€)', type: 'number', step: '0.01', min: 0, required: true, value: initRate, help: 'Fest vereinbart; bleibt bei Tarifänderungen erhalten.' },
                { name: 'notes', label: 'Notizen', type: 'textarea', value: existing?.notes, optional: 'Notizen & Planer-Details' },
                { name: 'needs_power', label: 'Ladebedarf (Strom) — E-Fahrzeug / Kühlung', type: 'checkbox', value: !!existing?.needs_power, optional: 'Notizen & Planer-Details' },
                { name: 'planner_symbol', label: 'Planer-Symbol', type: 'select', value: existing?.planner_symbol || '', optional: 'Notizen & Planer-Details', wide: true, help: 'Standard: automatisch aus dem Tarif/Typ. Eigene Icons lassen sich in der Hallenansicht unter „Icons“ verwalten.', options: symbols },
            ],
            onRender: (body) => {
                segmentedField(body, 'billing_period', [{ v: 'monthly', l: 'monatlich' }, { v: 'yearly', l: 'jährlich' }]);
                enhanceVehicleBookingFields(body, state.categories.filter((c) => !c.archived || c.id === initCat), existing, catDefault);
                attachDuplicateWarning(body, {
                    path: '/vehicles/duplicates', fields: ['license_plate'],
                    params: () => ({ license_plate: body.querySelector('#f_license_plate')?.value, exclude: existing?.id }),
                });
            },
            save: async (data) => {
                const payload = {
                    person_id: Number(data.person_id), category_id: Number(data.category_id),
                    label: data.label, license_plate: data.license_plate, notes: data.notes, billing_period: data.billing_period,
                    rate: data.rate === '' ? null : Number(data.rate),
                    start_date: data.start_date,
                    // Abholdatum (end_date) is editable here so it can be corrected
                    // retroactively; status/reservation stay slider-managed.
                    // Nur aus dem Schnellpreis (preset) mit Beginn in der Zukunft: als Reservierung.
                    // Das normale Formular legt wie bisher eingelagert an.
                    status: existing?.status || (preset && data.start_date > today() ? 'reserved' : 'stored'),
                    end_date: data.end_date === '' ? null : data.end_date,
                    reserved_from: existing?.reserved_from ? existing.reserved_from.slice(0, 10) : (!existing && preset && data.start_date > today() ? data.start_date : null),
                    reserved_until: existing?.reserved_until ? existing.reserved_until.slice(0, 10) : null,
                    needs_power: !!data.needs_power,
                    planner_symbol: data.planner_symbol || null,
                };
                if (existing) await api.put('/vehicles/' + existing.id, payload);
                else await api.post('/vehicles', payload);
                toast('Gefährt gespeichert', 'success'); render();
            },
        });
    }
    async function delVehicle(v) {
        // Bezeichnung allein reicht nicht, wenn zwei „Hymer“ nebeneinander stehen:
        // Kennzeichen und Person gehören in die Rückfrage.
        const more = [v.label ? v.license_plate : '', v.person_name].filter(Boolean).join(' · ');
        const who = `„${v.label || v.license_plate || v.category_name}“` + (more ? ' (' + more + ')' : '');
        // Die Rückfrage nennt eine Person; der Server prüft, dass sie es noch ist.
        const expect = v.person_id ? { expect_person_id: v.person_id } : undefined;
        const here = location.hash;
        const seq = renderSeq;
        const check = await deleteCheck('/vehicles/' + v.id, expect || {});
        if (check === 'busy') return;
        const sameView = () => seq === renderSeq; // auch noch, wenn die Rückfrage warten musste
        if (!sameView()) return; // Ansicht verlassen oder neu aufgebaut: keine Rückfrage mehr
        if (check && !check.deletable) {
            await deleteBlocked('Gefährt kann nicht gelöscht werden', who, check.reason || 'Der Server lehnt das Löschen ab.', sameView);
            return;
        }
        deleteWithUndo('Gefährt löschen?', who + ' wird gelöscht.',
            '/vehicles/' + v.id, () => { if (location.hash === here) render(); }, { valid: sameView, body: expect });
    }

    // ---------- VEHICLE DETAIL ----------
    routes.vehicle = async (page, id) => {
        await refreshLookups();
        const [v, photos, history, handovers, rateChanges, contract] = await Promise.all([
            api.get('/vehicles/' + id).catch((err) => { if (err.status === 404) return null; throw err; }), api.get('/vehicles/' + id + '/photos'), api.get('/vehicles/' + id + '/history'),
            api.get('/vehicles/' + id + '/handovers').catch(() => null),
            seesMoney() ? api.get('/vehicles/' + id + '/rate-changes').catch(() => []) : [],
            api.get('/contract-template').catch(() => null),
        ]);
        if (!v) { page.innerHTML = ''; page.append(emptyState('car', 'Gefährt nicht gefunden.')); return; }
        const vc = coverage(v);
        // Extra costs bound to this Gefährt (one-off + recurring), shown here so the
        // full picture lives at the Gefährt, not only on the person page. A failed
        // fetch propagates to the route's error handling rather than silently
        // rendering an empty (and misleading) "no extra costs" state.
        const [pCharges, pRecurring, months] = seesMoney() ? await Promise.all([
            api.get('/charges?person_id=' + v.person_id),
            api.get('/persons/' + v.person_id + '/recurring'),
            // Monatswerte sind Ergänzung: ein Fehler zeigt einen Hinweis statt einer
            // leeren Liste, die wie „keine Miete“ aussähe.
            api.get('/vehicles/' + v.id + '/months').catch((err) => { if (err.status === 401) throw err; return { failed: true }; }),
        ]) : [[], [], null];
        const vCharges = pCharges.filter((c) => c.vehicle_id === v.id);
        const vRecurring = pRecurring.filter((rc) => rc.vehicle_id === v.id);
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' },
            el('button', { class: 'back-btn', onclick: () => navigate('vehicles'), 'aria-label': 'Zurück' }, '‹'),
            el('h2', { style: 'margin:0;flex:1' }, esc(vehicleTitle(v))),
            (canManage() && !v.archived)
                ? el('button', { class: 'btn btn-primary btn-sm', onclick: () => vehicleForm(v) }, icon('edit'), ' Bearbeiten')
                : null,
            el('a', { class: 'btn btn-ghost btn-sm', href: '/api/vehicles/' + v.id + '/label', target: '_blank', rel: 'noopener', title: 'Druck-Label mit QR-Code' }, '🖶 Label'),
            seesMoney() && contract && contract.template ? el('a', { class: 'btn btn-ghost btn-sm', href: '/api/vehicles/' + v.id + '/contract.pdf', target: '_blank', rel: 'noopener', title: 'Einstellvertrag (Version ' + contract.template.version + ') zum Unterschreiben' }, 'Vertrag') : null,
            statusBadge(v.status)));

        // Hallenblick: die Gefährt-Seite führt mit dem Geld — Leitzahl „Aufgelaufen“,
        // daneben die Zusatzkosten —, darunter die Stammdaten als Kennzahlenstreifen und die
        // Miete je Monat aus /vehicles/{id}/months, derselben Rechnung wie accrued_cost.
        const record = el('div', { class: 'card veh-record' });
        if (seesMoney()) {
            let chargeSum = 0;
            vCharges.forEach((c) => { chargeSum += Number(c.total) || 0; });
            vRecurring.forEach((rc) => { chargeSum += Number(rc.accrued) || 0; });
            const nCharges = vCharges.length + vRecurring.length;
            const running = months && !months.failed ? (months.months || []).find((m) => m.running) : null;
            const leadNote = vc.settled ? 'Abrechnung über die Pauschale'
                : running ? 'davon ' + eur(running.cost) + ' im laufenden Monat'
                    : v.end_date ? 'bis ' + fmtDate(v.end_date) : '';
            record.append(el('h3', {}, 'Kosten'), el('div', { class: 'dfigs' },
                el('div', { class: 'dfig dfig-lead' },
                    el('p', { class: 'dfig-l' }, vc.covered ? 'Aufgelaufen (Rest)' : 'Miete aufgelaufen'),
                    el('p', { class: 'dfig-v', title: vc.settled ? 'Abrechnung über Pauschale' : null }, vc.settled ? 'über Pauschale' : eur(vc.owed)),
                    leadNote ? el('p', { class: 'dfig-n' }, leadNote) : null),
                el('div', { class: 'dfig' },
                    el('p', { class: 'dfig-l' }, 'Zusatzkosten'),
                    el('p', { class: 'dfig-v' }, eur(chargeSum)),
                    el('p', { class: 'dfig-n' }, nCharges ? nCharges + ' Posten, getrennt verrechnet' : 'keine gebucht'))));
        } else record.append(el('h3', {}, 'Stammdaten'));
        const facts = el('dl', { class: 'facts' });
        const fact = (label, value) => facts.append(el('div', {}, el('dt', {}, label), el('dd', {}, value)));
        fact('Person', el('a', { href: '#/persons/' + v.person_id }, esc(v.person_name)));
        fact('Typ / Tarif', esc(v.category_name));
        fact('Kennzeichen', esc(v.license_plate || '–'));
        if (seesMoney()) fact('Preis', eur(v.effective_rate) + (v.billing_period === 'yearly' ? ' /Jahr' : ' /Monat'));
        fact('Zeitraum', fmtDate(v.start_date) + (v.end_date ? ' – ' + fmtDate(v.end_date) : ' – offen'));
        fact('Standort', vehLocationChip(v));
        if (v.reserved_from) fact('Reservierung', fmtDate(v.reserved_from) + (v.reserved_until ? ' – ' + fmtDate(v.reserved_until) : ' – offen'));
        if (seesMoney() && vc.covered) fact('Pauschale', vc.active ? 'aktiv abgedeckt' : 'beendet');
        record.append(facts);
        const spotMini = vehicleSpotMini(v);
        if (spotMini) record.append(spotMini);
        if (v.notes) record.append(el('p', { class: 'card-meta veh-notes' }, esc(v.notes)));
        if (seesMoney()) record.append(vehicleMonthsBlock(months, vc));
        page.append(record);
        page.append(vehicleDimsCard(v));

        // Wertsicherung (Ausbau 29): Preisänderungen ab einem Periodenbeginn. Eine noch
        // nicht geltende lässt sich zurücknehmen; eine geltende nicht mehr.
        if ((rateChanges || []).length) {
            const rc = el('div', { class: 'card' }, el('h3', {}, 'Preisänderungen'));
            const todayYmd = today();
            rateChanges.forEach((c) => {
                const from = String(c.effective_from).slice(0, 10), future = from > todayYmd;
                rc.append(el('div', { class: 'balance' },
                    el('span', {}, 'ab ' + fmtDate(from) + ': ' + eur(c.rate) + ' (bisher ' + eur(c.previous_rate) + ')',
                        c.reason ? el('span', { class: 'card-meta', style: 'display:block' }, c.reason) : null),
                    future && canManage() ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Preisänderung ab ' + fmtDate(from) + ' zurücknehmen', onclick: async () => {
                        if (!await confirmDialog('Preisänderung zurücknehmen?', 'Ab ' + fmtDate(from) + ' gilt dann wieder ' + eur(c.previous_rate) + '.', 'Zurücknehmen')) return;
                        try { await api.del('/vehicle-rate-changes/' + c.id); toast('Zurückgenommen', 'success'); render(); } catch (e) { toast(e.message, 'error'); }
                    } }, 'Zurücknehmen') : null));
            });
            page.append(rc);
        }

        // Bound extra costs, with a subtotal — kept separate from the rent
        // "Aufgelaufen" above (they are billed on top, exactly like on the person page).
        if (vCharges.length || vRecurring.length) {
            let sub = 0;
            vCharges.forEach((c) => { sub += Number(c.total) || 0; });
            vRecurring.forEach((rc) => { sub += Number(rc.accrued) || 0; });
            const zk = el('div', { class: 'card' }, el('h3', {}, 'Zusatzkosten'));
            vRecurring.forEach((rc) => zk.append(recurringRow(v.person_id, rc)));
            if (vCharges.length) zk.append(financeList(vCharges));
            zk.append(el('div', { class: 'balance', style: 'margin-top:.6rem;border-top:1px dashed var(--border);padding-top:.6rem' },
                el('strong', {}, 'Zusatzkosten aufgelaufen'),
                el('strong', { class: 'amt', style: 'color:var(--accent-text)' }, eur(sub))));
            page.append(zk);
        }

        if (v.archived) {
            page.append(el('div', { class: 'card is-archived' },
                el('h3', {}, 'Archiviert'),
                el('p', { class: 'muted' }, 'Dieses Gefährt ist abgeschlossen und schreibgeschützt. Zum Bearbeiten zuerst reaktivieren.'),
                vehicleControls(v)));
        } else {
            // status & payment sliders
            if (canManage() || canBill()) {
                const ctrl = el('div', { class: 'card' }, el('h3', {}, 'Status & Zahlung'), vehicleControls(v));
                if (canManage() && v.status !== 'cancelled') {
                    ctrl.append(el('button', { class: 'btn btn-ghost btn-sm', style: 'margin-top:.7rem', onclick: () => changeStatus(v, 'cancelled') }, icon('close', 14), ' Stornieren'));
                }
                page.append(ctrl);
            } else if (isHall() && openPause(v)) {
                // Ausbauplan O6: unterwegs; „Ist zurück“ tippt der Hallendienst hier.
                page.append(el('div', { class: 'card' }, el('h3', {}, 'Unterwegs'), el('div', { class: 'controls-row' }, ...pauseControls(v))));
            }
        }

        // photos
        const photoCard = el('div', { class: 'card' });
        const ph = el('div', { class: 'page-head' }, el('h3', {}, 'Fotos'));
        if (canHall()) {
            // Fortschrittsbalken (role=progressbar) neben den Knöpfen; sichtbar nur
            // während eines Uploads.
            const prog = el('span', { class: 'upl-progress', role: 'progressbar', 'aria-label': 'Foto-Upload', 'aria-valuemin': '0', 'aria-valuemax': '100', hidden: true }, el('i', {}));
            const fileInput = el('input', { type: 'file', accept: 'image/jpeg,image/png', style: 'display:none' });
            fileInput.addEventListener('change', () => uploadPhoto(id, fileInput.files[0], prog));
            // Camera capture: on mobile the `capture` hint opens the rear camera
            // directly; on desktop it falls back to the normal file picker. Keep the
            // JPEG/PNG restriction the backend enforces (avoids HEIC/WEBP rejects).
            const camInput = el('input', { type: 'file', accept: 'image/jpeg,image/png', capture: 'environment', style: 'display:none' });
            camInput.addEventListener('change', () => uploadPhoto(id, camInput.files[0], prog));
            // Als Gruppe: drei lose Kinder in einem space-between-Kopf schoben "+ Foto"
            // in die Mitte zwischen Titel und Kamera-Knopf.
            ph.append(el('div', { class: 'page-head-actions' },
                prog,
                el('button', { class: 'btn-sect', onclick: () => fileInput.click() }, '+ Foto'),
                el('button', { class: 'btn-sect', title: 'Mit Kamera aufnehmen', onclick: () => camInput.click() }, icon('camera'), ' Kamera')),
                fileInput, camInput);
        }
        photoCard.append(ph);
        if (!photos.length) photoCard.append(el('p', { class: 'muted' }, 'Keine Fotos.'));
        else {
            const grid = el('div', { class: 'photo-grid' });
            // Reihenfolge + Titelbild (Hundert 58): ‹/› tauschen mit dem Nachbarn,
            // ★ macht zum Titelbild (Position 0 — der Planer zeigt genau dieses).
            // Der Client schickt immer die VOLLSTÄNDIGE id-Liste; der Server wendet
            // sie in einer Transaktion an.
            const reorder = async (from, to) => {
                const ids = photos.map((x) => x.id);
                const [moved] = ids.splice(from, 1);
                ids.splice(to, 0, moved);
                try { await api.put('/vehicles/' + id + '/photos/order', { ids }); render(); }
                catch (e) { toast(e.message, 'error'); }
            };
            photos.forEach((p, i) => {
                const img = el('img', { src: '/api/photos/' + p.id, alt: esc(p.filename), loading: 'lazy', onclick: () => lightbox(p.id) });
                const thumb = el('div', { class: 'photo-thumb' + (i === 0 ? ' is-title' : ''), ...entryOf('/photos/' + p.id) }, img);
                if (i === 0) thumb.append(el('span', { class: 'title-badge', title: 'Titelbild — erscheint im Garagenplaner' }, '★'));
                if (canHall()) {
                    thumb.append(el('button', { class: 'del', title: (p.filename || 'Foto') + ' löschen', 'aria-label': (p.filename || 'Foto') + ' löschen', onclick: () => delPhoto(p) }, icon('close', 12)));
                    const ord = el('div', { class: 'photo-order' });
                    if (i > 0) ord.append(el('button', { class: 'ord', title: 'Nach vorn', 'aria-label': 'Foto nach vorn schieben', onclick: () => reorder(i, i - 1) }, '‹'));
                    if (i > 0) ord.append(el('button', { class: 'ord', title: 'Als Titelbild', 'aria-label': 'Als Titelbild festlegen', onclick: () => reorder(i, 0) }, '★'));
                    if (i < photos.length - 1) ord.append(el('button', { class: 'ord', title: 'Nach hinten', 'aria-label': 'Foto nach hinten schieben', onclick: () => reorder(i, i + 1) }, '›'));
                    thumb.append(ord);
                }
                grid.append(thumb);
            });
            photoCard.append(grid);
        }
        page.append(photoCard);

        // Übergabeprotokolle (Zustand + Unterschrift bei Ein-/Auslagerung)
        const hoCard = el('div', { class: 'card' });
        const hoHead = el('div', { class: 'page-head' }, el('h3', {}, 'Übergabeprotokolle'));
        if (canHall()) hoHead.append(el('button', { class: 'btn-sect', onclick: () => handoverForm(id, v) }, '+ Protokoll'));
        hoCard.append(hoHead);
        if (handovers === null) hoCard.append(el('p', { class: 'muted' }, 'Protokolle konnten nicht geladen werden.'));
        else if (!handovers.length) hoCard.append(el('p', { class: 'muted' }, 'Noch keine Protokolle.'));
        else {
            handovers.forEach((ho) => {
                const dirLbl = ho.direction === 'auslagerung' ? 'Auslagerung' : 'Einlagerung';
                const row = el('div', { class: 'pay-row card', ...entryOf('/handovers/' + ho.id) },
                    el('div', { class: 'pay-main' },
                        el('div', { class: 'pay-method' }, dirLbl,
                            ho.has_signature ? el('span', { class: 'badge badge-active', style: 'margin-left:.4rem' }, 'signiert') : null),
                        el('div', { class: 'pay-date' }, fmtDateTime(ho.created_at)
                            + (ho.signer_name ? ' · ' + esc(ho.signer_name) : '')
                            + (ho.created_by ? ' · ' + esc(ho.created_by) : ''))),
                    el('div', { class: 'card-actions' },
                        el('a', { class: 'btn btn-ghost btn-sm', href: '/api/handovers/' + ho.id + '/pdf', target: '_blank', rel: 'noopener' }, icon('receipt', 14), ' PDF'),
                        // Nur Admins: das Löschen eines Übergabeprotokolls ist seit der
                        // Unveränderlichkeit (Migration 051) admin-only. Mit canManage()
                        // bekam ein Bearbeiter den Knopf angeboten, das Löschen wurde
                        // optimistisch angezeigt — und schlug 4,5 Sekunden später mit 403
                        // fehl, wonach die Zeile wieder auftauchte.
                        isAdmin() ? el('button', { class: 'btn btn-ghost btn-sm', title: 'Protokoll löschen', 'aria-label': 'Protokoll löschen', onclick: () => delHandover(ho) }, icon('trash', 14)) : null));
                if (ho.notes) row.querySelector('.pay-main').append(el('div', { class: 'inv-bills' }, esc(ho.notes)));
                // Ausbau 24: Schäden als Liste, Zustandsfotos als Streifen (Tipp = groß).
                if ((ho.damages || []).length) row.querySelector('.pay-main').append(el('ul', { class: 'ho-dlist' },
                    ...ho.damages.map((d) => el('li', {}, [d.area, d.note].filter(Boolean).join(': ')))));
                if ((ho.photos || []).length || (ho.photos_open && canHall())) {
                    const strip = el('div', { class: 'ho-strip' });
                    (ho.photos || []).forEach((ph) => strip.append(el('button', { type: 'button', class: 'ho-strip-ph', 'aria-label': (HANDOVER_VIEW_LABEL[ph.view] || 'Foto') + ' groß ansehen', onclick: () => lightbox(ph.id) },
                        el('img', { src: '/api/photos/' + ph.id, alt: '', loading: 'lazy' }), el('span', {}, HANDOVER_VIEW_LABEL[ph.view] || ph.view))));
                    if (ho.photos_open && canHall()) strip.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', title: 'Bis 24 Stunden nach dem Protokoll', onclick: () => handoverPhotoAdd(ho) }, '+ Foto'));
                    row.querySelector('.pay-main').append(strip);
                }
                hoCard.append(row);
            });
        }
        page.append(hoCard);

        // history timeline
        if (history.length) {
            const hc = el('div', { class: 'card' }, el('h3', {}, 'Verlauf'));
            const ul = el('ul', { class: 'timeline' });
            for (const h of history) {
                ul.append(el('li', {},
                    el('div', {}, (h.old_status ? STATUS_LABEL[h.old_status] + ' → ' : '') + (STATUS_LABEL[h.new_status] || h.new_status) + (h.note ? ' — ' + esc(h.note) : '')),
                    el('div', { class: 't-time' }, fmtDateTime(h.created_at) + (h.changed_by ? ' · ' + esc(h.changed_by) : ''))));
            }
            hc.append(ul); page.append(hc);
        }

        // Anhänge (Hundert 57) — z. B. der Typenschein-Scan direkt beim Gefährt.
        page.append(attachmentsCard('/vehicles/' + id));

        // Stellplatz-Verlauf (Hundert 79): wo dieses Gefährt stand, mit Zeiträumen —
        // gespeist vom Belegungs-Trigger, der jeden Umplatzierungsweg sieht.
        // Nachgeladen, damit die Seite nicht auf die Historie wartet.
        {
            const shCard = el('div', { class: 'card' }, el('h3', {}, 'Stellplatz-Verlauf'));
            page.append(shCard);
            api.get('/vehicles/' + id + '/spot-history').then((entries) => {
                if (!entries || !entries.length) { shCard.append(el('p', { class: 'muted' }, 'Noch nie platziert.')); return; }
                const ul = el('ul', { class: 'timeline' });
                entries.forEach((e2) => ul.append(el('li', {},
                    el('div', {}, esc(e2.spot_label || ('Platz #' + e2.spot_id))),
                    el('div', { class: 't-time' }, new Date(e2.started_at).toLocaleDateString('de-DE')
                        + ' – ' + (e2.ended_at ? new Date(e2.ended_at).toLocaleDateString('de-DE') : 'heute')))));
                shCard.append(ul);
            }).catch(() => shCard.append(el('p', { class: 'muted' }, 'Verlauf konnte nicht geladen werden.')));
        }
    };

    async function changeStatus(v, s, opts = {}) {
        let note = '', date;
        // Hat ein Dialog den Schreibvorgang schon bestaetigt, braucht es danach kein
        // Rueckgaengig; die stillen Schieber-Tipps (reserviert <-> eingelagert) sind
        // dagegen genau die ungesicherten Ein-Tipp-Schreibvorgaenge und bekommen eins.
        let asked = false;
        const prev = v.status;
        if (s === 'collected') {
            // Always ask for the pickup date (default today, editable) so older
            // pickups can be back-dated instead of always using the current date.
            const d = await formModal({
                title: STATUS_LABEL[s], submitLabel: 'Bestätigen', fields: [
                    { name: 'date', label: 'Abholdatum', type: 'date', value: (v.end_date || today()).slice(0, 10) },
                    { name: 'note', label: 'Notiz (optional)', type: 'textarea' },
                ],
            });
            if (!d) { render(); return; } // reset optimistic slider state
            note = d.note; date = d.date; asked = true;
        } else if (!opts.silent && s === 'cancelled') {
            const d = await formModal({ title: STATUS_LABEL[s], submitLabel: 'Bestätigen', fields: [{ name: 'note', label: 'Notiz (optional)', type: 'textarea' }] });
            if (!d) { render(); return; } note = d.note; asked = true;
        }
        try {
            await api.post('/vehicles/' + v.id + '/status', { status: s, note, date });
            await render();
            if (asked) { toast('Status: ' + STATUS_LABEL[s], 'success'); return; }
            toastAction('Status: ' + STATUS_LABEL[s], 'Rückgängig', async () => {
                try { await api.post('/vehicles/' + v.id + '/status', { status: prev }); render(); }
                catch (e) { toast(e.message, 'error'); }
            }, 8000);
        } catch (e) { toast(e.message, 'error'); render(); } // roll back the optimistic slider on a rejected write
    }
    // Client-seitiges Verkleinern vor dem Hochladen (Hundert 50): ein 12-MP-Handyfoto
    // misst 4–8 MB und läuft am Land gegen den 8-MB-Deckel und die Geduld. 2000 px
    // längste Kante reichen für Zustandsfotos vollauf; der Server kodiert ohnehin neu
    // (Metadaten weg), Qualität entscheidet also die kleinere der beiden Stufen.
    // PNG wird dabei zu JPEG: Fahrzeugfotos sind Fotos, keine Screenshots.
    // Schlägt das Dekodieren fehl (exotische Datei), geht das ORIGINAL hoch — der
    // Server bleibt der Wächter, das Verkleinern ist nur Beschleunigung.
    async function downscalePhoto(file, maxDim = 2000, quality = 0.85) {
        if (!/^image\/(jpeg|png)$/.test(file.type)) return file;
        try {
            const bmp = await createImageBitmap(file);
            const scale = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
            if (scale >= 1 && file.size <= 1_500_000) { bmp.close(); return file; }
            const w = Math.max(1, Math.round(bmp.width * scale)), h = Math.max(1, Math.round(bmp.height * scale));
            const canvas = document.createElement('canvas');
            canvas.width = w; canvas.height = h;
            canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
            bmp.close();
            const blob = await new Promise((res) => canvas.toBlob(res, 'image/jpeg', quality));
            if (!blob || blob.size >= file.size) return file; // kleiner ist der einzige Zweck
            return new File([blob], (file.name || 'foto').replace(/\.png$/i, '.jpg'), { type: 'image/jpeg' });
        } catch (e) { return file; }
    }

    // XHR statt fetch: nur XMLHttpRequest liefert Upload-FORTSCHRITT (Hundert 50) —
    // auf einer Hof-Verbindung ist der Unterschied zwischen "lädt seit 20 Sekunden"
    // und "78 %" der Unterschied zwischen Abbruch und Geduld.
    async function uploadWithProgress(path, fd, onProgress) {
        const token = await sessionToken(path), sequence = ++reqSeq;
        return new Promise((resolve, reject) => {
            // Kein Vorab-Nein bei navigator.onLine === false: die Angabe irrt in beide
            // Richtungen. Der Versuch entscheidet; scheitert er, sagt es der error-Zweig.
            const xhr = new XMLHttpRequest();
            xhr.open('POST', '/api' + path);
            xhr.setRequestHeader('X-CSRF-Token', token);
            xhr.upload.addEventListener('progress', (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); });
            // Die Antwort ist eine wie jede andere, auch eine Ablehnung.
            xhr.addEventListener('load', () => resolve(handle({ status: xhr.status, ok: xhr.status >= 200 && xhr.status < 300,
                headers: { get: (name) => xhr.getResponseHeader(name) }, json: async () => JSON.parse(xhr.responseText) }, path, sequence, { write: true, token })));
            xhr.addEventListener('error', () => { setServerDown(true); reject(new Error('Netzwerkfehler beim Hochladen – bitte erneut versuchen.')); });
            xhr.send(fd);
        });
    }

    async function uploadPhoto(vehicleId, file, progressEl) {
        if (!file) return;
        const bar = progressEl && progressEl.querySelector('i');
        const show = (frac, label) => {
            if (!progressEl) return;
            progressEl.hidden = false;
            if (bar) bar.style.width = Math.round(frac * 100) + '%';
            progressEl.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
            if (label) progressEl.title = label;
        };
        try {
            show(0, 'Verkleinere …');
            const slim = await downscalePhoto(file);
            const fd = new FormData(); fd.append('photo', slim, slim.name || file.name);
            await uploadWithProgress('/vehicles/' + vehicleId + '/photos', fd, (f) => show(f));
            toast('Foto hochgeladen', 'success'); render();
        } catch (e) { toast(e.message, 'error'); if (progressEl) progressEl.hidden = true; }
    }
    function delPhoto(p) {
        deleteWithUndo('Foto löschen?', 'Das Foto wird dauerhaft entfernt — das Original lässt sich nicht wiederherstellen.', '/photos/' + p.id, () => render());
    }
    function delHandover(ho) {
        // deleteWithUndo (Hundert UX-52): ein unterschriebener Beleg ist das Letzte,
        // das ein Fehlklick unwiederbringlich entfernen sollte.
        deleteWithUndo('Protokoll löschen?', 'Das Übergabeprotokoll wird dauerhaft entfernt.',
            '/handovers/' + ho.id, () => render());
    }
    // Übergabeprotokoll form: direction + condition notes + signer + a drawn signature.
    // Ausbau 24/34: Schäden als Liste, Zustandsfotos je Ansicht (bei der Abholung neben
    // denen der Einlagerung) und die Rücknahme noch ausgegebener Zugangsmittel.
    const HANDOVER_VIEWS = [['vorne', 'Vorne'], ['hinten', 'Hinten'], ['links', 'Links'], ['rechts', 'Rechts'], ['innen', 'Innenraum'], ['km', 'Kilometerstand'], ['schaden', 'Schaden']];
    const HANDOVER_VIEW_LABEL = Object.fromEntries(HANDOVER_VIEWS);
    const ACCESS_KIND_LABEL = { schluessel: 'Schlüssel', handsender: 'Handsender', karte: 'Karte', code: 'Code' };
    // rerender: false für Aufrufer, deren Ansicht ein Neuaufbau zurücksetzen würde
    // (die Hallenansicht verlöre Auswahl und Zoom).
    // still: fragt der Aufrufer, ob das Gefährt noch das ausgewählte ist. In der Hallenansicht
    // wechselt die Auswahl, ohne dass die Seite neu aufgebaut wird; ein Formular, das
    // für A angefordert wurde, darf nicht über B aufgehen.
    async function handoverForm(vehicleId, vehicle, { rerender = true, still = null } = {}) {
        let sigData = () => '';
        // Karte und Hallenansicht kennen die Person nur aus einer Liste, die schon älter sein
        // kann. Das Protokoll wird unter der HEUTIGEN Person des Gefährts abgelegt, also
        // zählt sie: frisch geholt, und beim Speichern prüft der Server sie noch einmal.
        const seq = renderSeq; // die Ansicht, aus der das Protokoll geöffnet wurde
        const here = () => seq === renderSeq && (!still || still());
        const fresh = await api.get('/vehicles/' + vehicleId).catch(() => null);
        // Ohne das Gefährt kein Formular: es könnte weder sagen, wofür unterschrieben
        // wird, noch sicher sein, für wen gespeichert würde.
        if (!fresh || !fresh.id) {
            if (here()) toast('Das Gefährt ließ sich nicht laden – bitte erneut versuchen.', 'error');
            return;
        }
        // Auch der Hinweis unten gehört zu dem Gefährt, für das geöffnet wurde: nicht über eine
        // andere Ansicht oder Auswahl legen. Muss er auf eine offene Rückfrage warten, gilt das
        // erst recht, wenn er drankommt (valid).
        if (!here()) return;
        const ownerId = (fresh && fresh.person_id) || (vehicle && vehicle.person_id) || null;
        // Zeigt die Ansicht noch eine andere Person als der Server, wird nicht still
        // umgeschwenkt: wer gleich unterschreibt, soll wissen, in wessen Akte. Erst die
        // Ansicht neu laden, dann bewusst neu öffnen.
        if (fresh && fresh.person_id && vehicle && vehicle.person_id && fresh.person_id !== vehicle.person_id) {
            await confirmDialog('Gefährt gehört inzwischen einer anderen Person',
                'Die Ansicht ist nicht mehr aktuell' + (fresh.person_name ? ': ' + (fresh.label ? '„' + fresh.label + '“' : 'das Gefährt') + ' ist jetzt „' + fresh.person_name + '“ zugeordnet' : '')
                + '. Bitte die Ansicht neu laden und das Übergabeprotokoll danach erneut öffnen.',
                'Verstanden', { tone: 'neutral', single: true, valid: here });
            // Neu aufgebaut wird nur die Ansicht, aus der geöffnet wurde, und nur, wenn sie
            // noch offen ist. Die Hallenansicht (rerender: false) bleibt stehen und lädt
            // ihren Plan selbst neu, damit Auswahl und Zoom bleiben.
            if (rerender && seq === renderSeq) render();
            return;
        }
        const [templates, previous, loans, deposits] = await Promise.all([
            api.get('/handover-templates').catch(() => []),
            api.get('/vehicles/' + vehicleId + '/handovers').catch(() => []),
            ownerId ? api.get('/persons/' + ownerId + '/access-media').catch(() => []) : Promise.resolve([]),
            ownerId && seesMoney() ? api.get('/persons/' + ownerId + '/deposits').catch(() => null) : Promise.resolve(null),
        ]);
        // Das Laden hat gedauert. Ist die Ansicht inzwischen eine andere oder steht schon
        // ein anderes Formular offen, wird dieses nicht mehr darübergelegt.
        if (!here() || $('#modal').open) return;
        // Wer unterschreibt, sieht, wofür: Gefährt und Person stehen im Formular.
        const about = fresh || vehicle || {};
        const forWhom = [about.label, about.license_plate, about.person_name].filter(Boolean).join(' · ');
        const lastIn = (previous || []).find((h) => h.direction === 'einlagerung'); // neueste zuerst
        const photos = new Map(); // Ansicht -> Dateien, hochgeladen erst nach dem Speichern
        let damageRows = null, returnBoxes = [];
        await formModal({
            title: 'Übergabeprotokoll',
            submitLabel: 'Speichern',
            fields: [
                { name: 'direction', label: 'Art', type: 'select', value: 'einlagerung',
                    options: [{ value: 'einlagerung', label: 'Einlagerung (Übernahme)' }, { value: 'auslagerung', label: 'Auslagerung (Rückgabe)' }] },
                { name: 'template_id', label: 'Vorlage (optional)', type: 'select', value: '',
                    options: [{ value: '', label: 'Keine Vorlage' }].concat((templates || []).map((template) => ({ value: template.id, label: template.name }))) },
                { name: 'notes', label: 'Zustand / Anmerkungen', type: 'textarea', placeholder: 'z. B. Tank halb voll, Schlüssel 2 Stück …' },
                { name: 'signer_name', label: 'Name (Unterschrift)', type: 'text', placeholder: 'Name der unterschreibenden Person' },
            ],
            onRender: (body) => {
                if (forWhom) body.prepend(el('p', { class: 'ho-for' }, 'Für ', el('strong', {}, forWhom)));
                segmentedField(body, 'direction', [{ v: 'einlagerung', l: 'Einlagerung' }, { v: 'auslagerung', l: 'Auslagerung' }]);
                const direction = body.querySelector('#f_direction');
                const templateSelect = body.querySelector('#f_template_id');
                const notes = body.querySelector('#f_notes');
                const renderTemplateOptions = () => {
                    const selected = templateSelect.value;
                    const available = (templates || []).filter((template) => template.applies_to === 'beide' || template.applies_to === direction.value);
                    templateSelect.replaceChildren(el('option', { value: '' }, 'Keine Vorlage'),
                        ...available.map((template) => el('option', { value: template.id }, template.name)));
                    if (available.some((template) => String(template.id) === selected)) templateSelect.value = selected;
                };
                direction.addEventListener('change', renderTemplateOptions);
                templateSelect.addEventListener('change', () => {
                    const template = (templates || []).find((candidate) => String(candidate.id) === templateSelect.value);
                    if (!template) return;
                    notes.value = notes.value.trim() ? notes.value.trimEnd() + '\n\n' + template.content : template.content;
                    notes.dispatchEvent(new Event('input', { bubbles: true }));
                    notes.focus();
                });
                renderTemplateOptions();
                body.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm template-manage-link', onclick: () => {
                    $('#modal-cancel').click();
                    navigate('handover-templates');
                } }, 'Übergabevorlagen verwalten'));

                // Schäden: Ort und Beschreibung je Zeile statt Freitext.
                const prevDmg = el('div', { class: 'ho-prev' });
                damageRows = el('div', { class: 'ho-damages' });
                const addDamage = () => {
                    const n = damageRows.children.length + 1;
                    const row = el('div', { class: 'ho-damage' },
                        el('input', { type: 'text', class: 'ho-d-area', maxlength: '60', placeholder: 'Ort, z. B. vorne links', 'aria-label': 'Schaden ' + n + ': Ort' }),
                        el('input', { type: 'text', class: 'ho-d-note', maxlength: '300', placeholder: 'z. B. Kratzer 10 cm', 'aria-label': 'Schaden ' + n + ': Beschreibung' }));
                    row.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'aria-label': 'Schaden ' + n + ' entfernen', onclick: () => row.remove() }, icon('close', 14)));
                    damageRows.append(row);
                    row.querySelector('input').focus();
                };
                body.append(el('fieldset', { class: 'ho-sec' }, el('legend', {}, 'Schäden'), prevDmg, damageRows,
                    el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: addDamage }, '+ Schaden')));

                // Zustandsfotos je Ansicht; „Schaden“ nimmt mehrere.
                const hint = el('p', { class: 'card-meta' });
                const grid = el('div', { class: 'ho-photos' });
                HANDOVER_VIEWS.forEach(([view, label]) => {
                    const thumbs = el('div', { class: 'ho-thumbs' });
                    const ref = el('div', { class: 'ho-ref' });
                    const input = el('input', { type: 'file', accept: 'image/jpeg,image/png', capture: 'environment', style: 'display:none' });
                    if (view === 'schaden') input.multiple = true;
                    const pick = el('button', { type: 'button', class: 'btn btn-ghost btn-sm ho-pick', 'aria-label': 'Foto ' + label }, icon('camera', 14), ' ' + label);
                    const renderThumbs = () => {
                        thumbs.textContent = '';
                        (photos.get(view) || []).forEach((file, i) => {
                            const url = URL.createObjectURL(file);
                            const img = el('img', { src: url, alt: label + ' neu' });
                            img.addEventListener('load', () => URL.revokeObjectURL(url), { once: true });
                            thumbs.append(el('div', { class: 'ho-thumb' }, img, el('button', { type: 'button', class: 'ho-thumb-del', 'aria-label': label + ': Foto ' + (i + 1) + ' entfernen', onclick: () => {
                                photos.set(view, (photos.get(view) || []).filter((_, j) => j !== i)); renderThumbs();
                            } }, icon('close', 12))));
                        });
                        pick.classList.toggle('has-photo', (photos.get(view) || []).length > 0);
                    };
                    pick.addEventListener('click', () => input.click());
                    input.addEventListener('change', () => {
                        const files = Array.from(input.files || []);
                        if (files.length) photos.set(view, view === 'schaden' ? (photos.get(view) || []).concat(files) : files.slice(0, 1));
                        input.value = '';
                        renderThumbs();
                    });
                    const slot = el('div', { class: 'ho-slot' }, pick, ref, thumbs, input);
                    slot.dataset.view = view;
                    grid.append(slot);
                });
                body.append(el('fieldset', { class: 'ho-sec' }, el('legend', {}, 'Zustandsfotos'), hint, grid));

                // Zugangsmittel (Ausbau 34): was die Person noch hat, mit Rücknahme beim Speichern.
                if ((loans || []).length) {
                    const keys = el('fieldset', { class: 'ho-sec ho-keys' }, el('legend', {}, 'Zugangsmittel noch ausgegeben'));
                    returnBoxes = loans.map((l) => {
                        const cb = el('input', { type: 'checkbox' });
                        cb.dataset.mid = l.medium_id;
                        if (l.id) cb.dataset.loan = l.id; // genau diese Ausgabe, nicht eine spätere
                        keys.append(el('label', { class: 'ho-key' }, cb, el('span', {},
                            (ACCESS_KIND_LABEL[l.kind] || l.kind) + ' ' + l.label + ' (seit ' + fmtDate(l.issued_on) + ') · zurückgenommen')));
                        return cb;
                    });
                    body.append(keys);
                }

                // Kaution (Ausbau 32): bei der Rückgabe an die offene Kaution erinnern.
                const depNote = el('p', { class: 'ho-deposit', role: 'note', hidden: true },
                    'Kaution offen: ' + eur(deposits ? deposits.balance : 0) + ' – auf der Personenseite zurückzahlen oder einbehalten.');
                if (deposits && deposits.balance > 0.005) body.append(depNote);
                const syncDirection = () => {
                    depNote.hidden = direction.value !== 'auslagerung';
                    const out = direction.value === 'auslagerung' && lastIn;
                    prevDmg.textContent = '';
                    if (out && (lastIn.damages || []).length) prevDmg.append(
                        el('p', { class: 'card-meta' }, 'Bei der Einlagerung am ' + fmtDate(lastIn.created_at) + ' vermerkt:'),
                        el('ul', { class: 'ho-dlist' }, ...lastIn.damages.map((d) => el('li', {}, [d.area, d.note].filter(Boolean).join(': ')))));
                    grid.querySelectorAll('.ho-slot').forEach((slot) => {
                        const ref = slot.querySelector('.ho-ref');
                        ref.textContent = '';
                        const before = out && (lastIn.photos || []).find((ph) => ph.view === slot.dataset.view);
                        if (before) ref.append(el('img', { src: '/api/photos/' + before.id, alt: 'Einlagerung: ' + HANDOVER_VIEW_LABEL[slot.dataset.view], loading: 'lazy' }),
                            el('span', { class: 'ho-ref-cap' }, 'Einlagerung'));
                    });
                    hint.textContent = out && (lastIn.photos || []).length
                        ? 'Neben jeder Ansicht steht das Foto der Einlagerung zum Vergleich.'
                        : 'Je Ansicht ein Foto, „Schaden“ nimmt mehrere. Hochgeladen wird nach dem Speichern.';
                };
                direction.addEventListener('change', syncDirection);
                syncDirection();

                const wrap = el('div', { class: 'field' }, el('label', {}, 'Unterschrift'));
                const canvas = el('canvas', { width: 500, height: 180,
                    style: 'width:100%;height:180px;touch-action:none;border:1px solid var(--border);border-radius:8px;background:#fff;display:block' });
                const ctx = canvas.getContext('2d');
                ctx.lineWidth = 2.4; ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.strokeStyle = '#111';
                let drawing = false, dirty = false, lx = 0, ly = 0;
                const at = (e) => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) * (canvas.width / r.width), y: (e.clientY - r.top) * (canvas.height / r.height) }; };
                canvas.addEventListener('pointerdown', (e) => { drawing = true; dirty = true; const p = at(e); lx = p.x; ly = p.y; try { canvas.setPointerCapture(e.pointerId); } catch (_) {} });
                canvas.addEventListener('pointermove', (e) => { if (!drawing) return; const p = at(e); ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(p.x, p.y); ctx.stroke(); lx = p.x; ly = p.y; });
                const stop = () => { drawing = false; };
                canvas.addEventListener('pointerup', stop);
                canvas.addEventListener('pointercancel', stop);
                // No pointerleave: pointer capture keeps the stroke going outside the
                // canvas until the pointer is released/cancelled.
                const clearBtn = el('button', { type: 'button', class: 'btn btn-ghost btn-sm', style: 'margin-top:.4rem',
                    onclick: () => { ctx.clearRect(0, 0, canvas.width, canvas.height); dirty = false; } }, 'Unterschrift löschen');
                wrap.append(canvas, clearBtn);
                body.append(wrap);
                sigData = () => (dirty ? canvas.toDataURL('image/png') : '');
            },
            save: async (d) => {
                const damages = damageRows ? Array.from(damageRows.querySelectorAll('.ho-damage'))
                    .map((row) => ({ area: row.querySelector('.ho-d-area').value.trim(), note: row.querySelector('.ho-d-note').value.trim() }))
                    .filter((x) => x.area || x.note) : [];
                const ho = await api.post('/vehicles/' + vehicleId + '/handovers', {
                    direction: d.direction, notes: d.notes || '', signer_name: d.signer_name || '', signature: sigData(), damages,
                    ...(ownerId ? { expect_person_id: ownerId } : {}),
                });
                // Fotos erst nach dem Protokoll: sie hängen an ihm. Ein Fehlschlag kostet das
                // Protokoll nicht; nachreichen geht 24 Stunden lang an der Protokollzeile.
                const queue = [];
                photos.forEach((files, view) => files.forEach((file) => queue.push([view, file])));
                let failed = 0;
                for (const [view, file] of queue) {
                    try {
                        const slim = await downscalePhoto(file);
                        const fd = new FormData(); fd.append('view', view); fd.append('photo', slim, slim.name || file.name);
                        await uploadWithProgress('/handovers/' + ho.id + '/photos', fd);
                    } catch (e) { failed++; }
                }
                let keyFailed = 0, keyStale = 0;
                for (const cb of returnBoxes.filter((c) => c.checked)) {
                    try { await api.post('/access-media/' + cb.dataset.mid + '/return', cb.dataset.loan ? { loan_id: Number(cb.dataset.loan) } : {}); }
                    // 409: genau diese Ausgabe ist nicht mehr offen (inzwischen zurückgenommen
                    // oder neu ausgegeben). Da ist nichts nachzuholen, schon gar nicht an der
                    // Ausgabe, die jetzt im Schlüsselbuch steht.
                    catch (e) { if (e && e.status === 409) keyStale++; else keyFailed++; }
                }
                if (failed) toast(failed + (failed === 1 ? ' Foto' : ' Fotos') + ' nicht hochgeladen – an der Protokollzeile innerhalb von 24 Stunden nachreichen', 'warn');
                else toast('Protokoll gespeichert' + (queue.length ? ' · ' + queue.length + (queue.length === 1 ? ' Foto' : ' Fotos') : ''), 'success');
                if (keyFailed) toast('Zugangsmittel nicht zurückgenommen – im Schlüsselbuch nachholen', 'warn');
                if (keyStale) toast('Ein Zugangsmittel war nicht mehr an diese Person ausgegeben und wurde nicht zurückgenommen. Im Schlüsselbuch steht der aktuelle Stand.', 'warn');
                if (rerender) render();
            },
        });
    }
    // Foto zu einem Protokoll nachreichen (bis 24 Stunden danach).
    function handoverPhotoAdd(ho) {
        let fileIn = null;
        return formModal({
            title: 'Foto zum Protokoll', submitLabel: 'Hochladen',
            fields: [{ name: 'view', label: 'Ansicht', type: 'select', value: 'schaden', options: HANDOVER_VIEWS.map(([value, label]) => ({ value, label })) }],
            onRender: (body) => {
                fileIn = el('input', { type: 'file', id: 'f_ho_photo', accept: 'image/jpeg,image/png', capture: 'environment' });
                body.querySelector('.form-grid').append(el('div', { class: 'form-field form-field-wide' }, el('label', { for: 'f_ho_photo' }, 'Foto'), fileIn));
            },
            save: async (d) => {
                const file = fileIn && fileIn.files && fileIn.files[0];
                if (!file) throw new Error('Bitte ein Foto wählen');
                const slim = await downscalePhoto(file);
                const fd = new FormData(); fd.append('view', d.view); fd.append('photo', slim, slim.name || file.name);
                await uploadWithProgress('/handovers/' + ho.id + '/photos', fd);
                toast('Foto ergänzt', 'success');
                render();
            },
        });
    }

    // Einstellvertrag (Ausbau 30): versionierte Vorlage mit Platzhaltern. Speichern legt
    // eine neue Version an; frühere Annahmen bleiben an ihrer Version.
    const CONTRACT_SAMPLE = 'Einstellvertrag\n\nZwischen {{betreiber}}, {{betreiber_anschrift}} (Betreiber)\nund {{name}}, {{anschrift}} (Einsteller)\n\n'
        + '1. Gegenstand: Einstellung von {{gefaehrt}}, Kennzeichen {{kennzeichen}}, in {{halle}} (Stellplatz {{stellplatz}}).\n'
        + '2. Laufzeit: ab {{beginn}} bis {{ende}}.\n'
        + '3. Entgelt: {{preis}} € ({{abrechnung}}) laut Tarif {{tarif}}. Der Preis ist an den Verbraucherpreisindex gebunden.\n'
        + '4. Hausordnung: Zutritt nur zu den vereinbarten Zeiten. Fahrzeuge werden ohne Betriebsstoffe im Innenraum und mit abgeklemmter Batterie eingestellt, sofern kein Strom vereinbart ist.\n'
        + '5. Haftung: Der Betreiber haftet nur für Vorsatz und grobe Fahrlässigkeit.\n\nStand: {{datum}}';
    function contractTemplateCard() {
        const card = el('div', { class: 'card contract-template' }, el('h3', {}, 'Einstellvertrag'));
        const meta = el('p', { class: 'card-meta' }, 'Lädt …');
        const title = el('input', { type: 'text', id: 'ct_title', maxlength: '120' });
        const body = el('textarea', { id: 'ct_body', rows: '10' });
        const fb = el('p', { class: 'mail-feedback', role: 'status' });
        card.append(meta,
            el('div', { class: 'form-field' }, el('label', { for: 'ct_title' }, 'Titel'), title),
            el('div', { class: 'form-field' }, el('label', { for: 'ct_body' }, 'Text'), body),
            el('p', { class: 'card-meta ct-placeholders' }),
            el('div', { class: 'card-actions' },
                el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { body.value = CONTRACT_SAMPLE; if (!title.value) title.value = 'Einstellvertrag'; body.focus(); } }, 'Muster einfügen'),
                el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: async () => {
                    fb.textContent = '';
                    try { const c = await api.post('/contract-template', { title: title.value, body: body.value }); fb.textContent = 'Version ' + c.version + ' gespeichert.'; meta.textContent = 'Aktuell: Version ' + c.version + '. Kunden nehmen im Kundenzugang die jeweils aktuelle Version an.'; }
                    catch (e) { fb.textContent = e.message; }
                } }, 'Als neue Version speichern')),
            fb);
        api.get('/contract-template').then((res) => {
            card.querySelector('.ct-placeholders').textContent = 'Platzhalter: ' + (res.placeholders || []).map((k) => '{{' + k + '}}').join(' ');
            if (res.template) { title.value = res.template.title; body.value = res.template.body; meta.textContent = 'Aktuell: Version ' + res.template.version + '. Kunden nehmen im Kundenzugang die jeweils aktuelle Version an.'; }
            else meta.textContent = 'Noch keine Vorlage. Ohne Vorlage zeigt der Kundenzugang keinen Vertrag.';
        }).catch(() => { meta.textContent = 'Vorlage konnte nicht geladen werden.'; });
        return card;
    }

    routes['handover-templates'] = async (page) => {
        const templates = await api.get('/handover-templates');
        page.innerHTML = '';
        page.append(el('div', { class: 'page-head' },
            el('div', {}, el('button', { class: 'back-btn', type: 'button', onclick: () => navigate('settings'), 'aria-label': 'Zurück zu Einstellungen' }, '‹'),
                el('h2', { style: 'display:inline;margin-left:.65rem' }, 'Übergabevorlagen')),
            canManage() ? el('button', { class: 'btn btn-primary btn-sm btn-add', type: 'button', onclick: () => handoverTemplateForm() }, '+ Vorlage') : null));
        page.append(el('p', { class: 'route-intro' }, 'Textbausteine und Checklisten für Ein- und Auslagerungen. Eingefügter Text bleibt im Protokoll vollständig bearbeitbar.'));
        if (!templates.length) {
            const empty = emptyState('receipt', 'Noch keine Übergabevorlagen. Eine Vorlage füllt die Checkliste einer Ein- oder Auslagerung vor.');
            if (canManage()) empty.append(el('div', {}, el('button', { class: 'btn btn-primary', type: 'button', style: 'margin-top:1rem', onclick: () => handoverTemplateForm() }, '+ Erste Vorlage')));
            page.append(empty);
            return;
        }
        const list = el('div', { class: 'template-list' });
        templates.forEach((template) => list.append(el('article', { class: 'card template-row' },
            el('div', { class: 'template-copy' }, el('h3', {}, template.name),
                el('span', { class: 'badge badge-cat' }, template.applies_to === 'beide' ? 'Ein- & Auslagerung' : template.applies_to),
                el('pre', {}, template.content)),
            canManage() ? el('div', { class: 'card-actions' },
                el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => handoverTemplateForm(template) }, 'Bearbeiten'),
                el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => deleteHandoverTemplate(template) }, 'Löschen')) : null)));
        page.append(list);
    };

    async function handoverTemplateForm(existing) {
        await formModal({
            title: existing ? 'Übergabevorlage bearbeiten' : 'Neue Übergabevorlage',
            fields: [
                { name: 'name', label: 'Name', required: true, value: existing?.name, placeholder: 'z. B. Standard-Einlagerung' },
                { name: 'applies_to', label: 'Verwendbar für', type: 'select', value: existing?.applies_to || 'beide', options: [
                    { value: 'beide', label: 'Ein- und Auslagerung' }, { value: 'einlagerung', label: 'Nur Einlagerung' }, { value: 'auslagerung', label: 'Nur Auslagerung' },
                ] },
                { name: 'content', label: 'Text / Checkliste', type: 'textarea', required: true, value: existing?.content,
                    placeholder: '☐ Schlüssel übernommen\n☐ Zustand dokumentiert', help: 'Tipp: „☐“ kennzeichnet eine prüfbare Zeile. Der Text kann im Protokoll danach angepasst werden.' },
            ],
            save: async (data) => {
                const payload = { name: data.name, applies_to: data.applies_to, content: data.content };
                if (existing) await api.put('/handover-templates/' + existing.id, payload);
                else await api.post('/handover-templates', payload);
                toast('Übergabevorlage gespeichert', 'success');
                render();
            },
        });
    }

    async function deleteHandoverTemplate(template) {
        if (!await confirmDialog('Übergabevorlage löschen?', '„' + template.name + '“ wird dauerhaft entfernt. Bereits erstellte Protokolle bleiben unverändert.', 'Löschen')) return;
        try {
            await api.del('/handover-templates/' + template.id);
            toast('Übergabevorlage gelöscht', 'success');
            render();
        } catch (error) {
            toast(error?.message || 'Löschen fehlgeschlagen. Bitte erneut versuchen.', 'error');
        }
    }
    function lightbox(photoId) {
        const dlg = el('dialog', { class: 'lightbox' }, el('img', { src: '/api/photos/' + photoId, alt: '' }));
        dlg.addEventListener('click', () => dlg.close());
        dlg.addEventListener('close', () => dlg.remove());
        document.body.append(dlg); dlg.showModal();
    }

    // ================= EXTRA CHARGES =================
    // Mehrfachauswahl wie bei den Gefaehrten: Saisonende hiess sonst zwanzigmal dieselbe
    // Pille. Auswaehlbar sind freie, nicht fakturierte Posten — genau die, deren
    // Zahlstatus die Pille der Karte setzt —, offen wie bezahlt. Gebundene folgen ihrem
    // Gefaehrt, fakturierte ihrer Rechnung.
    const chargeSel = new Set();
    let chargeBulkMode = false;
    const chargeBulkable = (c) => c.vehicle_id == null && !c.invoiced;
    function chargeBulkBar(charges) {
        const bar = el('div', { class: 'bulk-bar', hidden: !chargeBulkMode });
        const count = el('b', {}, '0');
        const byId = new Map(charges.map((c) => [c.id, c]));
        const run = async (paid) => {
            const ids = Array.from(chargeSel);
            if (!ids.length) { toast('Nichts ausgewählt', 'error'); return; }
            // Nur, was sich wirklich aendert; ein schon bezahlter Posten bleibt unberuehrt.
            const todo = ids.filter((id) => !!(byId.get(id) || {}).paid !== paid);
            if (!todo.length) { toast(paid ? 'Die gewählten Posten sind schon als bezahlt markiert' : 'Die gewählten Posten sind schon offen'); return; }
            const done = [], failed = [];
            let firstErr = '';
            for (const id of todo) {
                try { await api.post('/charges/' + id + '/paid', { paid }); done.push(id); }
                catch (e) { failed.push(id); if (!firstErr) firstErr = e.message || ''; }
            }
            // Wie bei den Gefaehrten: nur das Erledigte verlaesst die Auswahl.
            chargeSel.clear();
            failed.forEach((id) => chargeSel.add(id));
            chargeBulkMode = failed.length > 0;
            render();
            const msg = done.length + (paid ? ' als bezahlt markiert' : ' als offen markiert') + (failed.length ? ' · ' + failed.length + ' fehlgeschlagen' + (firstErr ? ' (' + firstErr + ')' : '') : '');
            if (!done.length) { toast(msg, 'error'); return; }
            // Eine Markierung, kein Geldeingang — also umkehrbar wie die Pille selbst.
            toastAction(msg, 'Rückgängig', async () => {
                let back = 0;
                for (const id of done) { try { await api.post('/charges/' + id + '/paid', { paid: !paid }); back++; } catch (e) { /* unten gezaehlt */ } }
                toast(back === done.length ? 'Zurückgenommen' : back + ' von ' + done.length + ' zurückgenommen', back === done.length ? 'success' : 'warn');
                render();
            });
        };
        bar.append(el('span', {}, count, ' ausgewählt'),
            el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => run(true) }, 'Als bezahlt markieren'),
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => run(false) }, 'Als offen markieren'),
            el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => { chargeSel.clear(); chargeBulkMode = false; render(); } }, 'Abbrechen'));
        bar._sync = () => { count.textContent = String(chargeSel.size); bar.hidden = !chargeBulkMode; };
        return bar;
    }
    function chargeBulkWrap(c, bar) {
        // Nicht auswaehlbare Zeilen behalten die Einrueckung, damit die Spalte ruhig bleibt.
        if (!chargeBulkable(c)) return el('div', { class: 'bulk-wrap' }, el('span', { class: 'bulk-cb-gap', 'aria-hidden': 'true' }), financeRow(c));
        const cb = el('input', { type: 'checkbox', class: 'bulk-cb', 'aria-label': (c.description || 'Zusatzkosten') + ' · ' + (c.person_name || '') + ' auswählen' });
        cb.checked = chargeSel.has(c.id);
        cb.addEventListener('change', () => { if (cb.checked) chargeSel.add(c.id); else chargeSel.delete(c.id); if (bar) bar._sync(); });
        return el('div', { class: 'bulk-wrap' }, cb, financeRow(c));
    }
    routes.finance = async (page) => {
        await refreshLookups();
        const charges = await api.get('/charges');
        const bulkBarEl = canBill() && charges.some(chargeBulkable) ? chargeBulkBar(charges) : null;
        if (!bulkBarEl) { chargeBulkMode = false; chargeSel.clear(); }
        mountList(page, {
            stateKey: 'charges', // fester Schluessel, unabhaengig vom Anzeigetitel
            title: 'Zusatzkosten', emptyIcon: 'receipt', emptyText: 'Keine Zusatzkosten erfasst.', sourcePath: '/charges',
            onAdd: canBill() ? () => chargeForm() : null, addLabel: '+ Position', firstLabel: '+ Erste Position',
            items: charges,
            searchText: (c) => norm([c.person_name, c.description].join(' ')),
            sorts: [{ label: 'Neueste zuerst', cmp: (a, b) => new Date(b.charged_on) - new Date(a.charged_on) }, { label: 'Betrag', cmp: (a, b) => b.total - a.total }],
            controls: (refresh, cs) => {
                const person = el('select', { 'aria-label': 'Person filtern' }, el('option', { value: '' }, 'Alle Personen'),
                    ...state.persons.map(p => el('option', { value: p.id, selected: String(p.id) === cs.person }, personName(p))));
                if (cs.person && !state.persons.some(p => String(p.id) === cs.person)) cs.person = '';
                person.addEventListener('change', () => { cs.person = person.value; refresh(); });
                const status = el('select', { 'aria-label': 'Zahlstatus filtern' },
                    ...[['', 'Alle Zahlstatus'], ['open', 'Offen'], ['paid', 'Bezahlt']].map(([value, label]) => el('option', { value, selected: value === cs.status }, label)));
                status.addEventListener('change', () => { cs.status = status.value; refresh(); });
                const bulkBtn = bulkBarEl ? el('button', { class: 'btn btn-sm ' + (chargeBulkMode ? 'btn-primary' : 'btn-ghost'), type: 'button', 'aria-pressed': String(chargeBulkMode) }, 'Mehrfachauswahl') : null;
                if (bulkBtn) bulkBtn.addEventListener('click', () => {
                    chargeBulkMode = !chargeBulkMode;
                    if (!chargeBulkMode) chargeSel.clear();
                    bulkBtn.classList.toggle('btn-primary', chargeBulkMode);
                    bulkBtn.classList.toggle('btn-ghost', !chargeBulkMode);
                    bulkBtn.setAttribute('aria-pressed', String(chargeBulkMode));
                    bulkBarEl._sync();
                    refresh(true);
                });
                return [person, status, bulkBtn];
            },
            extraFilter: (c, cs) => (!cs.person || String(c.person_id) === cs.person) &&
                (!cs.status || chargeIsPaid(c) === (cs.status === 'paid')),
            // Was der Filter ausblendet, faellt aus der Auswahl (wie bei den Gefaehrten).
            onFiltered: (items) => {
                if (!chargeSel.size) return;
                const visible = new Set(items.map((c) => c.id));
                let dropped = false;
                chargeSel.forEach((id) => { if (!visible.has(id)) { chargeSel.delete(id); dropped = true; } });
                if (dropped && bulkBarEl) bulkBarEl._sync();
            },
            render: (c) => (chargeBulkMode && bulkBarEl ? chargeBulkWrap(c, bulkBarEl) : financeRow(c)),
        });
        if (bulkBarEl) { page.append(bulkBarEl); bulkBarEl._sync(); }
        const head = page.querySelector(':scope > .page-head');
        if (head && charges.length) {
            const paid = charges.filter(chargeIsPaid).length, open = charges.length - paid;
            head.after(listBand('Zusatzkosten nach Zahlstatus',
                [el('b', {}, String(open)), ' offen · ' + charges.length + (charges.length === 1 ? ' Position' : ' Positionen')], [
                    { n: open, label: 'offen', cls: 'sb-res', key: 'key-open', bar: true, always: true },
                    { n: paid, label: 'bezahlt', cls: 'sb-ok', key: 'key-paid', bar: true, always: true }]));
        }
    };

    function financeList(items) {
        if (!items.length) return el('p', { class: 'muted' }, 'Keine Positionen.');
        const wrap = el('div', {});
        items.forEach((it) => wrap.append(financeRow(it)));
        return wrap;
    }
    function chargeIsPaid(it) {
        // Once invoiced, settlement belongs to the invoice for every charge,
        // including standalone extras. Raw paid flags are no longer authoritative.
        if (it.invoiced) return !it.invoice_open;
        return !!it.paid || (it.vehicle_id != null && !!it.vehicle_paid);
    }
    function financeRow(it) {
        const bound = it.vehicle_id != null;
        // A bound charge is settled by its vehicle's slider (vehicle_paid), its
        // covering Pauschale slider (which sets the charge's own paid flag), or a
        // fully-paid Rechnung (invoiced && !invoice_open — PayInvoices settles the
        // invoice, not the raw flag). Honour all three, else a paid extra lingers
        // as "offen".
        const paidEff = chargeIsPaid(it);
        const title = it.description ? esc(it.description) : 'Zusatzkosten';
        const metaBits = [esc(it.person_name), fmtDate(it.charged_on)];
        if (it.quantity !== 1) metaBits.push(`${it.quantity}×${eur(it.amount)}`);
        if (it.note) metaBits.push(esc(it.note));
        // Paid status sits under the details on the left: a bound charge follows
        // its vehicle (read-only badge); a free charge gets its offen/bezahlt
        // slider. Keeping it left of the amount keeps the right rail slim.
        let statusEl;
        if (it.invoiced) {
            // Billed on a Rechnung: mirror the vehicle's derived status exactly —
            // "fakturiert" while a covering invoice is open, "bezahlt · Rechnung" once
            // all are paid.
            statusEl = it.invoice_open
                ? el('span', { class: 'badge badge-collected', title: 'Fakturiert – über die Rechnung begleichen' }, 'fakturiert')
                : el('span', { class: 'badge badge-active', title: 'Über eine bezahlte Rechnung beglichen' }, 'bezahlt · Rechnung');
        } else if (bound) statusEl = el('span', { class: 'badge ' + (paidEff ? 'badge-active' : 'badge-ended'), title: 'über ' + esc(it.vehicle_label || 'Gefährt') }, (paidEff ? 'bezahlt' : 'offen') + ' · Gefährt');
        else if (canBill()) statusEl = chargePaidSlider(it);
        else statusEl = el('span', { class: 'badge ' + (paidEff ? 'badge-active' : 'badge-ended') }, paidEff ? 'bezahlt' : 'offen');
        // Right rail: just the amount and (for billers) the row actions.
        const side = el('div', { class: 'row-side' },
            el('div', { class: 'charge-amt' }, eur(it.total)));
        if (canBill()) side.append(el('div', { class: 'card-actions' },
            el('button', { class: 'btn btn-ghost btn-sm', title: (it.description || 'Position') + ' bearbeiten', 'aria-label': (it.description || 'Position') + ' bearbeiten', onclick: () => chargeForm(it.person_id, it) }, icon('edit')),
            el('button', { class: 'btn btn-ghost btn-sm', title: (it.description || 'Position') + ' löschen', 'aria-label': (it.description || 'Position') + ' löschen', onclick: () => delFinance(it) }, icon('trash'))));
        return el('div', { class: 'card charge-card ' + (paidEff ? 'is-paid' : 'is-open'), ...entryOf('/charges/' + it.id) },
            el('div', { class: 'charge-row' },
                el('span', { class: 'charge-ic', 'aria-hidden': 'true' }, icon('receipt', 20)),
                el('div', { class: 'charge-main' },
                    el('h3', {}, title),
                    el('div', { class: 'card-meta' }, metaBits.join(' · ')),
                    el('div', { class: 'charge-status' }, statusEl)),
                side));
    }
    function chargePaidSlider(it) {
        const seg = el('div', { class: 'seg-mini pay', role: 'radiogroup', 'aria-label': 'Zahlstatus · ' + (it.description || 'Zusatzkosten') });
        seg.append(el('button', { class: (!it.paid ? 'active open' : ''), type: 'button', role: 'radio', 'aria-checked': String(!it.paid), 'aria-label': 'Zahlung offen',
            onclick: (e) => { markActive(e.currentTarget); setChargePaid(it, false); } }, 'offen'));
        seg.append(el('button', { class: (it.paid ? 'active done' : ''), type: 'button', role: 'radio', 'aria-checked': String(it.paid), 'aria-label': 'Bezahlt',
            onclick: (e) => { markActive(e.currentTarget); setChargePaid(it, true); } }, 'bezahlt'));
        return segThumb(seg);
    }
    // Serialize rapid offen/bezahlt clicks: record the latest wanted state and,
    // if no save is in flight, drain toward it — so a click during an in-flight
    // request is never dropped and the server ends on the user's final choice.
    async function setChargePaid(it, paid) {
        it._want = paid;
        if (it._saving) return;
        it._saving = true;
        try {
            while (it._want !== !!it.paid) {
                const want = it._want;
                await api.post('/charges/' + it.id + '/paid', { paid: want });
                it.paid = want;
            }
            toast(it.paid ? 'Als bezahlt markiert' : 'Als offen markiert', 'success');
        } catch (e) { toast(e.message, 'error'); }
        it._saving = false;
        render();
    }
    function delFinance(it) {
        deleteWithUndo('Position löschen?', 'Der Eintrag wird entfernt.',
            '/charges/' + it.id, () => render());
    }

    // Turn a formModal <select name=field> into a Parkrr segmented pill (the tab
    // style) that drives the hidden select — so formModal still reads the value
    // and any change-listeners on the select keep firing. opts: [{ v, l }].
    function segmentedField(body, name, opts) {
        const sel = body.querySelector('#f_' + name);
        if (!sel) return;
        // Announce the visible, localized label ("Abrechnung"/"Zeitraum"), not the
        // internal field name, to screen readers.
        const lbl = body.querySelector('label[for="f_' + name + '"]');
        const ariaLabel = (lbl && lbl.textContent.trim()) || name;
        sel.style.display = 'none';
        const seg = el('div', { class: 'segments', role: 'group', 'aria-label': ariaLabel, style: 'margin-bottom:0' });
        const btns = [];
        opts.forEach((o) => {
            const b = el('button', {
                type: 'button', class: sel.value === o.v ? 'active' : '', 'aria-pressed': String(sel.value === o.v),
                onclick: () => {
                    sel.value = o.v;
                    btns.forEach((x) => { const on = x === b; x.classList.toggle('active', on); x.setAttribute('aria-pressed', String(on)); });
                    sel.dispatchEvent(new Event('change'));
                },
            }, o.l);
            btns.push(b); seg.append(b);
        });
        sel.after(seg);
    }

    // Match the existing save contract: an empty/zero one-off quantity means one;
    // recurring amounts never multiply a previously entered one-off quantity.
    function chargeFormTotal(amount, quantity, period) {
        if (String(amount).trim() === '') return null;
        const total = Number(amount) * (period === 'once' ? Number(quantity) || 1 : 1);
        return Number.isFinite(total) && Number.isSafeInteger(Math.round(total * 100)) ? total : null;
    }

    function enhanceChargeFields(body, periodName) {
        const amount = body.querySelector('#f_amount');
        const quantity = body.querySelector('#f_quantity');
        const period = body.querySelector('#f_' + periodName);
        const start = body.querySelector('#f_start_date');
        const end = body.querySelector('#f_end_date');
        const inputs = el('div', { class: 'form-cost-inputs' });
        const label = el('span', { class: 'card-meta' });
        const total = el('output', { id: 'charge-total', for: [amount, quantity, period].filter(Boolean).map(node => node.id).join(' '), 'aria-live': 'polite' });
        const row = el('div', { class: 'form-cost-row form-field-wide' }, inputs,
            el('div', { class: 'form-total' }, label, total));
        const amountField = amount.closest('.form-field');
        amountField.before(row);
        inputs.append(amountField);
        if (quantity) inputs.append(quantity.closest('.form-field'));
        const update = () => {
            const once = period.value === 'once';
            const value = chargeFormTotal(amount.value, quantity?.value, period.value);
            inputs.classList.toggle('form-cost-single', !once || !quantity);
            label.textContent = once ? 'Gesamtbetrag' : period.value === 'monthly' ? 'Betrag pro Monat' : 'Betrag pro Jahr';
            total.value = value == null ? '–' : eur(value);
            amount.setCustomValidity(amount.value !== '' && value == null ? 'Betrag oder Menge ist zu groß. Bitte kleinere Werte verwenden.' : '');
            // Native date constraints also reveal/focus an invalid collapsed field.
            end.min = start.value;
        };
        for (const node of [amount, quantity, period, start, end].filter(Boolean)) {
            node.addEventListener('input', update);
            node.addEventListener('change', update);
        }
        update();
        return update;
    }

    async function chargeForm(presetPerson, existing, personLabel = '') {
        const here = openingHere();
        if (!state.persons.length) { toast('Zuerst eine Person anlegen', 'error'); return; }
        const services = state.services.filter((s) => !s.archived);
        const initPerson = existing?.person_id ?? presetPerson ?? '';
        // Bindable vehicles: active + not archived, plus the charge's own bound one
        // (keepId) so editing a charge on an archived vehicle keeps the binding.
        const vehOpts = async (pid, keepId) => {
            let vs = [];
            try { if (pid) vs = await api.get('/vehicles?person_id=' + pid); }
            catch {
                // Editing unrelated fields must not silently remove an existing
                // binding when the optional vehicle list is temporarily unavailable.
                if (keepId != null) return [{ value: keepId, label: (existing?.vehicle_label || 'Aktuelles Gefährt') + ' · Liste nicht geladen' }];
            }
            return [{ value: '', label: '— frei (direkt bezahlbar) —' },
                ...vs.filter((v) => !v.archived || v.id === keepId).map((v) => ({ value: v.id, label: vehicleTitle(v) + (v.archived ? ' · archiviert' : '') }))];
        };
        const initVehOpts = await vehOpts(initPerson, existing?.vehicle_id);
        // Anlegen ist nicht idempotent: ein Schlüssel pro Dialog, damit ein erneutes
        // Speichern nach verlorener Antwort keine zweite Position erzeugt. Nur für
        // POST — Bearbeiten (PUT) ist ohnehin wiederholbar.
        const createKey = { 'Idempotency-Key': idempotencyKey() };
        if (!here()) return;
        await formModal({
            title: existing ? 'Zusatzkosten bearbeiten' : 'Neue Zusatzkosten',
            fields: [
                { name: 'person_id', label: 'Person', type: 'select', required: true, value: initPerson, selectedLabel: existing?.person_name || personLabel, options: state.persons.map((p) => ({ value: p.id, label: personName(p) })) },
                { name: 'billing', label: 'Abrechnung', type: 'select', value: 'once', options: [{ value: 'once', label: 'einmalig' }, { value: 'monthly', label: 'monatlich' }, { value: 'yearly', label: 'jährlich' }] },
                { name: 'description', label: 'Bezeichnung', required: true, value: existing?.description ?? '', wide: true, placeholder: 'Leistung suchen oder frei eingeben', help: services.length ? 'Katalogvorschlag wählen: Der Preis wird übernommen und bleibt änderbar.' : null },
                { name: 'amount', label: 'Betrag (€)', type: 'number', step: '0.01', required: true, value: existing?.amount ?? '', compact: true },
                { name: 'quantity', label: 'Menge', type: 'number', step: '0.5', value: existing?.quantity ?? '1', compact: true },
                { name: 'charged_on', label: 'Datum', type: 'date', quickDate: true, value: existing?.charged_on ? existing.charged_on.slice(0, 10) : today() },
                { name: 'start_date', label: 'Gültig ab', type: 'date', quickDate: true, value: today() },
                { name: 'end_date', label: 'Gültig bis (optional)', type: 'date', value: '', optional: 'Weitere Angaben', help: 'Leer = laufend. Läuft je Zeitraum auf und ist je Zeitraum bezahlbar.' },
                { name: 'vehicle_id', label: 'Zuordnung (optional)', type: 'select', value: existing?.vehicle_id ?? '', options: initVehOpts, optional: 'Weitere Angaben', help: 'An ein Gefährt binden → erscheint dort, Bezahlt läuft über Gefährt/Pauschale. Sonst frei markierbar.' },
            ],
            onRender: (body) => {
                // Billing mode toggles which fields apply: once → Menge/Datum/Zuordnung;
                // monthly/yearly → Gültig ab/bis (recurring, accrues per period).
                const setShown = (name, show) => {
                    const inp = body.querySelector('#f_' + name);
                    if (inp) { inp.closest('.form-field').hidden = !show; inp.disabled = !show; }
                };
                const applyMode = (mode) => {
                    const once = mode === 'once';
                    // Zuordnung gilt für alle Abrechnungsarten (einmalig wie wiederkehrend).
                    setShown('quantity', once); setShown('charged_on', once); setShown('vehicle_id', true);
                    setShown('start_date', !once); setShown('end_date', !once);
                    body.querySelector('#f_end_date').dispatchEvent(new Event('change', { bubbles: true }));
                };
                const billing = body.querySelector('#f_billing');
                billing.addEventListener('change', () => applyMode(billing.value));
                // Present the billing type as a Parkrr segmented pill driving the
                // hidden select. Only for new positions — when editing a one-off the
                // type is fixed and the field stays hidden.
                if (!existing) {
                    segmentedField(body, 'billing', [{ v: 'once', l: 'einmalig' }, { v: 'monthly', l: 'monatlich' }, { v: 'yearly', l: 'jährlich' }]);
                }
                if (existing) { billing.value = 'once'; setShown('billing', false); } // editing a one-off: type fixed
                applyMode(billing.value);

                const desc = body.querySelector('#f_description');
                const amt = body.querySelector('#f_amount');
                // Katalog und freie Eingabe in einem Feld: aus der Liste gewählt übernimmt
                // Name und Betrag, beides bleibt danach frei änderbar. Gespeichert wird
                // keine Dienst-Nummer, nur Beschreibung und Betrag.
                const updateTotal = enhanceChargeFields(body, 'billing');
                comboBox(desc, {
                    listLabel: 'Dienste', freeText: true,
                    options: () => services.map((s) => ({ value: s.id, label: s.name, meta: eur(s.default_amount) })),
                    onPick: (o) => {
                        const s = services.find((x) => x.id === o.value);
                        if (!s) return;
                        desc.value = s.name; amt.value = s.default_amount;
                        for (const [node, errId] of [[desc, 'err_description'], [amt, 'err_amount']]) {
                            node.removeAttribute('aria-invalid');
                            const e = body.querySelector('#' + errId); if (e) e.hidden = true;
                        }
                        updateTotal();
                    },
                });
                // Switching person reloads the bindable vehicles. A request token
                // guards against an earlier (slower) response overwriting a newer one.
                const per = body.querySelector('#f_person_id');
                const veh = body.querySelector('#f_vehicle_id');
                let vehReq = 0;
                per.addEventListener('change', async () => {
                    const my = ++vehReq;
                    veh.disabled = true; veh.innerHTML = '';
                    veh.append(el('option', { value: '' }, 'lädt …'));
                    // Back on the charge's original person, keep its (maybe archived) bound vehicle.
                    const keepId = String(per.value) === String(existing?.person_id) ? existing?.vehicle_id : null;
                    const opts = await vehOpts(per.value, keepId);
                    if (my !== vehReq) return; // superseded by a newer change
                    veh.innerHTML = '';
                    for (const o of opts) veh.append(el('option', { value: o.value, selected: keepId != null && String(o.value) === String(keepId) }, o.label));
                    veh.disabled = false;
                    veh.dispatchEvent(new Event('change', { bubbles: true }));
                });
            },
            save: async (data) => {
                const personID = Number(data.person_id);
                if (existing || data.billing === 'once') {
                    // One-off charge: same payload whether creating or editing.
                    const payload = {
                        person_id: personID, description: data.description, amount: Number(data.amount),
                        quantity: Number(data.quantity) || 1, charged_on: data.charged_on,
                        vehicle_id: data.vehicle_id ? Number(data.vehicle_id) : null,
                    };
                    if (existing) await api.put('/charges/' + existing.id, payload);
                    else await api.post('/charges', payload, createKey);
                } else {
                    // Recurring: monthly/yearly, accrues per period; optionally bound to
                    // a Gefährt (then settled via the Gefährt/Pauschale, like one-offs).
                    await api.post('/persons/' + personID + '/recurring', {
                        description: data.description, amount: Number(data.amount), period: data.billing,
                        start_date: data.start_date, end_date: data.end_date === '' ? null : data.end_date,
                        vehicle_id: data.vehicle_id ? Number(data.vehicle_id) : null,
                    }, createKey);
                }
                toast('Zusatzkosten gespeichert', 'success'); render();
            },
        });
    }

    // ================= TARIFFS (categories + services) =================
    let tariffTab = 'categories';
    // Schnellpreis (Ausbau 14): "Was kostet ein Wohnwagen von November bis März?" Rechnet
    // mit vehicleRentalTotal, also exakt wie die Abrechnung (jeder Monat mit seiner
    // echten Länge, Teilmonate auf den Cent). Keine zweite Preislogik.
    let quickPrice = null;
    function rentalBreakdown(rate, period, start, endIncl) {
        const from = parseYMDUTC(start), last = parseYMDUTC(endIncl);
        if (!from || !last || last < from) return null;
        const to = new Date(last); to.setUTCDate(to.getUTCDate() + 1);
        let full = 0, partialDays = 0;
        let cur = period === 'yearly' ? new Date(Date.UTC(from.getUTCFullYear(), 0, 1)) : new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), 1));
        while (cur < to) {
            const next = period === 'yearly' ? new Date(Date.UTC(cur.getUTCFullYear() + 1, 0, 1)) : new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
            const used = Math.round(((to < next ? to : next) - (from > cur ? from : cur)) / 86400000);
            if (used === Math.round((next - cur) / 86400000)) full++; else if (used > 0) partialDays += used;
            cur = next;
        }
        return { total: vehicleRentalTotal(rate, period, start, endIncl), full, partialDays, days: Math.round((to - from) / 86400000) };
    }
    function quickPriceCard() {
        const cats = state.categories.filter((c) => !c.archived);
        if (!cats.length) return null;
        if (!quickPrice || !cats.some((c) => c.id === quickPrice.cat)) {
            const y = new Date().getFullYear();
            quickPrice = { cat: cats[0].id, period: 'monthly', from: y + '-11-01', to: (y + 1) + '-03-31' };
        }
        const q = quickPrice;
        const det = persistDetails('quick-price', 'card quick-price', el('span', { class: 'fold-sum' }, foldChev(),
            el('span', { class: 'fold-title' }, 'Schnellpreis'), el('span', { class: 'fold-meta' }, 'für eine Anfrage am Telefon')), false, { remember: true });
        const out = el('div', { class: 'quick-price-out', role: 'status', 'aria-live': 'polite' });
        const catSel = el('select', { id: 'qp-cat' }, ...cats.map((c) => el('option', { value: c.id, selected: c.id === q.cat }, c.name)));
        const perSel = el('select', { id: 'qp-period' }, el('option', { value: 'monthly', selected: q.period === 'monthly' }, 'monatlich'), el('option', { value: 'yearly', selected: q.period === 'yearly' }, 'jährlich'));
        const fromIn = el('input', { id: 'qp-from', type: 'date', value: q.from });
        const toIn = el('input', { id: 'qp-to', type: 'date', value: q.to });
        const field = (id, label, input) => el('label', { class: 'quick-price-field', for: id }, el('span', {}, label), input);
        const draw = () => {
            q.cat = Number(catSel.value); q.period = perSel.value; q.from = fromIn.value; q.to = toIn.value;
            const c = cats.find((x) => x.id === q.cat);
            const rate = q.period === 'yearly' ? c.default_yearly_cost : c.default_monthly_cost;
            const b = rentalBreakdown(rate, q.period, q.from, q.to);
            out.innerHTML = '';
            if (!b) { out.append(el('p', { class: 'card-meta' }, 'Bitte einen gültigen Zeitraum wählen (bis nicht vor von).')); return; }
            const unit = q.period === 'yearly' ? 'Jahr' : 'Monat';
            const parts = [];
            if (b.full) parts.push(b.full + ' ' + (q.period === 'yearly' ? (b.full === 1 ? 'volles Jahr' : 'volle Jahre') : (b.full === 1 ? 'voller Monat' : 'volle Monate')));
            if (b.partialDays) parts.push(b.partialDays + (b.partialDays === 1 ? ' Tag' : ' Tage') + ' anteilig');
            out.append(el('div', { class: 'quick-price-total' }, eur(b.total)),
                el('p', { class: 'card-meta' }, c.name + ', ' + eur(rate) + ' je ' + unit + ' · ' + b.days + ' Tage: ' + parts.join(', ') + '.'));
            if (canManage()) out.append(el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => vehicleForm(null, null,
                { category_id: q.cat, billing_period: q.period, start_date: q.from, end_date: q.to, rate }) }, icon('plus', 14), ' Als Gefährt anlegen'));
        };
        [catSel, perSel, fromIn, toIn].forEach((n) => n.addEventListener('change', draw));
        det.append(el('div', { class: 'quick-price-grid' }, field('qp-cat', 'Tarif', catSel), field('qp-period', 'Abrechnung', perSel), field('qp-from', 'Von', fromIn), field('qp-to', 'Bis einschließlich', toIn)), out);
        draw();
        return det;
    }

    // Wertsicherung nach VPI (Ausbau 29): Indexwerte eintragen, je Tarif Basis und
    // Schwelle, Vorschau mit alt → neu je Gefährt, Anpassen ab der nächsten Periode.
    function indexationCard() {
        const card = el('details', { class: 'card indexation-card' }, el('summary', {}, el('strong', {}, 'Wertsicherung (VPI)'),
            el('span', { class: 'muted' }, ' · Preise an den Verbraucherpreisindex binden')));
        const body = el('div', { class: 'idx-body' });
        card.append(body);
        let loaded = false;
        card.addEventListener('toggle', () => { if (card.open && !loaded) { loaded = true; load(); } });
        const monthLabel = (m) => { const d = new Date(m); return String(d.getUTCMonth() + 1).padStart(2, '0') + '/' + d.getUTCFullYear(); };
        async function load() {
            body.textContent = '';
            let cpi = [], settings = { categories: [] };
            try { [cpi, settings] = await Promise.all([api.get('/cpi'), api.get('/indexation')]); }
            catch (e) { body.append(el('p', { class: 'form-error' }, e.message)); return; }
            const manage = canManage();
            body.append(el('p', { class: 'card-meta' }, 'Die Indexwerte (VPI 2020, Statistik Austria) trägst du selbst ein. Angepasst wird nur ab dem Beginn der nächsten Periode, nie rückwirkend.'));
            // Indexwerte
            const cpiSec = el('section', { class: 'idx-sec' }, el('h3', {}, 'Indexwerte'));
            if (manage) {
                const m = el('input', { type: 'month', 'aria-label': 'Monat' });
                const v = el('input', { type: 'number', step: '0.01', min: '0', 'aria-label': 'Indexwert', placeholder: 'z. B. 126,6' });
                cpiSec.append(el('div', { class: 'idx-row' }, m, v, el('button', { class: 'btn btn-sm', type: 'button', onclick: async () => {
                    if (!m.value || !v.value) { toast('Monat und Wert angeben', 'warn'); return; }
                    try { await api.put('/cpi', { month: m.value, value: Number(v.value) }); toast('Indexwert gespeichert', 'success'); load(); }
                    catch (e) { toast(e.message, 'error'); }
                } }, 'Speichern')));
            }
            if (!cpi.length) cpiSec.append(el('p', { class: 'muted' }, 'Noch keine Indexwerte.'));
            else cpiSec.append(el('div', { class: 'idx-cpi' }, ...cpi.slice(0, 18).map((c) => el('span', { class: 'idx-chip' }, monthLabel(c.month) + ': ' + String(c.value).replace('.', ','),
                manage ? el('button', { type: 'button', class: 'idx-chip-del', 'aria-label': 'Indexwert ' + monthLabel(c.month) + ' löschen', onclick: async () => {
                    if (!await confirmDialog('Indexwert löschen?', 'Der Wert für ' + monthLabel(c.month) + ' wird gelöscht.', 'Löschen')) return;
                    try { await api.del('/cpi/' + new Date(c.month).toISOString().slice(0, 7)); load(); } catch (e) { toast(e.message, 'error'); }
                } }, icon('close', 11)) : null))));
            body.append(cpiSec);
            // Je Tarif
            const catSec = el('section', { class: 'idx-sec' }, el('h3', {}, 'Tarife'));
            settings.categories.forEach((c) => {
                const bm = el('input', { type: 'month', value: c.base_month || '', 'aria-label': c.name + ': Basismonat', disabled: !manage });
                const th = el('input', { type: 'number', step: '0.1', min: '0', max: '50', value: c.threshold, 'aria-label': c.name + ': Schwelle in Prozent', disabled: !manage });
                catSec.append(el('div', { class: 'idx-row' }, el('span', { class: 'idx-name' }, c.name), el('label', {}, 'Basis ', bm), el('label', {}, 'Schwelle % ', th),
                    manage ? el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': c.name + ': Wertsicherung speichern', onclick: async () => {
                        try { await api.put('/categories/' + c.id + '/indexation', { base_month: bm.value || null, threshold: Number(th.value) || 0 }); toast('Gespeichert', 'success'); }
                        catch (e) { toast(e.message, 'error'); }
                    } }, 'Speichern') : null));
            });
            body.append(catSec);
            // Vorschau
            const pSec = el('section', { class: 'idx-sec' }, el('h3', {}, 'Vorschau'));
            const pick = el('select', { 'aria-label': 'Indexmonat für die Anpassung' }, ...cpi.map((c) => el('option', { value: new Date(c.month).toISOString().slice(0, 7) }, monthLabel(c.month))));
            const out = el('div', { class: 'idx-preview', 'aria-live': 'polite' });
            pSec.append(el('div', { class: 'idx-row' }, pick, el('button', { class: 'btn btn-sm', type: 'button', disabled: !cpi.length, onclick: () => preview(pick.value, out) }, 'Vorschau')), out);
            body.append(pSec);
        }
        async function preview(month, out) {
            out.textContent = '';
            let plan;
            try { plan = await api.get('/indexation/preview?month=' + month); }
            catch (e) { out.append(el('p', { class: 'form-error' }, e.message)); return; }
            const picks = [];
            plan.categories.forEach((c) => {
                const head = el('div', { class: 'idx-cat-head' }, el('strong', {}, c.name),
                    c.change_pct != null ? el('span', { class: 'muted' }, ' · ' + (c.change_pct > 0 ? '+' : '') + String(c.change_pct).replace('.', ',') + ' % seit ' + monthLabel(c.base_month) + ' (Schwelle ' + String(c.threshold).replace('.', ',') + ' %)') : null,
                    c.due ? el('span', { class: 'badge badge-reserved', style: 'margin-left:.4rem' }, 'fällig') : null);
                const box = el('div', { class: 'idx-cat' }, head);
                if (c.note) box.append(el('p', { class: 'muted' }, c.note));
                if (c.due && canManage()) {
                    const cb = el('input', { type: 'checkbox', checked: true }); cb.dataset.cat = c.category_id; picks.push(cb);
                    box.append(el('label', { class: 'ho-key' }, cb, el('span', {}, 'Anpassen · Tarifpreis für neue Verträge ' + eur(c.new_monthly) + ' /Monat')));
                }
                if (c.vehicles.length) box.append(el('div', { class: 'table-scroll' }, el('table', { class: 'idx-table' },
                    el('thead', {}, el('tr', {}, el('th', {}, 'Gefährt'), el('th', {}, 'Person'), el('th', {}, 'Bisher'), el('th', {}, 'Neu'), el('th', {}, 'Ab'))),
                    el('tbody', {}, ...c.vehicles.map((v) => el('tr', {}, el('td', {}, v.label), el('td', {}, v.person_name), el('td', { class: 'num' }, eur(v.old_rate)),
                        el('td', { class: 'num' }, eur(v.new_rate)), el('td', {}, fmtDate(v.effective_from))))))));
                if (c.skipped.length) box.append(el('p', { class: 'muted' }, 'Nicht angepasst: ' + c.skipped.map((x) => x.label + ' (' + x.reason + ')').join(', ')));
                out.append(box);
            });
            if (picks.length) {
                const notify = el('input', { type: 'checkbox' });
                out.append(el('label', { class: 'ho-key' }, notify, el('span', {}, 'Kundinnen und Kunden per Mail informieren')),
                    el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: async () => {
                        const ids = picks.filter((x) => x.checked).map((x) => Number(x.dataset.cat));
                        if (!ids.length) { toast('Keinen Tarif gewählt', 'warn'); return; }
                        if (!await confirmDialog('Preise anpassen?', 'Die neuen Preise gelten ab der nächsten Periode. Bis dahin lässt sich jede Änderung am Gefährt zurücknehmen.', 'Anpassen', { tone: 'neutral' })) return;
                        try { const r = await api.post('/indexation/apply', { month, category_ids: ids, notify: notify.checked });
                            toast(r.vehicles + (r.vehicles === 1 ? ' Gefährt' : ' Gefährte') + ' angepasst' + (r.mails ? ' · ' + r.mails + ' Mitteilungen' : ''), 'success'); preview(month, out); }
                        catch (e) { toast(e.message, 'error'); }
                    } }, 'Anpassen'));
            }
        }
        return card;
    }

    routes.tariffs = async (page) => {
        await refreshLookups();
        const isCat = tariffTab === 'categories';
        const manage = canManage();
        page.innerHTML = '';
        page.append(el('div', { class: 'page-head' }, el('h2', {}, 'Tarife & Dienste')));
        page.append(el('div', { class: 'segments', role: 'group', 'aria-label': 'Katalog wählen' },
            el('button', { type: 'button', class: isCat ? 'active' : '', 'aria-pressed': String(isCat), onclick: () => { tariffTab = 'categories'; render(); } }, 'Tarife (' + state.categories.length + ')'),
            el('button', { type: 'button', class: !isCat ? 'active' : '', 'aria-pressed': String(!isCat), onclick: () => { tariffTab = 'services'; render(); } }, 'Dienste (' + state.services.length + ')')));
        page.append(el('p', { class: 'muted', style: 'margin:.2rem 0 .7rem' },
            isCat ? 'Zentrale Gefährt-Typen mit Standardpreisen (beim Gefährt überschreibbar).'
                : 'Katalog für Zusatzleistungen (Strom, Reinigung …).'));
        if (isCat) { const qp = quickPriceCard(); if (qp) page.append(qp); }
        if (isCat) page.append(indexationCard());

        const list = el('div', {});
        // "Neuer Tarif/Dienst" opens a blank, already-expanded inline card at the top.
        if (manage) {
            const addBtn = el('button', { class: 'btn btn-primary btn-sm btn-add' },
                icon('plus', 15), isCat ? ' Neuer Tarif' : ' Neuer Dienst');
            addBtn.addEventListener('click', () => {
                // Keep at most one unsaved blank card, and clear the empty-state so
                // the new card doesn't sit next to "Noch keine …".
                const stale = list.querySelector('[data-new-card]'); if (stale) stale.remove();
                const empty = list.querySelector('.empty'); if (empty) empty.remove();
                cfgCloseAll(list);
                list.prepend(isCat ? categoryCard(null, true) : serviceCard(null, true));
            });
            page.querySelector('.page-head').append(addBtn);
        }
        const items = isCat ? state.categories : state.services;
        if (!items.length) list.append(emptyState(isCat ? 'tag' : 'receipt', isCat ? 'Noch keine Tarife.' : 'Noch keine Dienste.'));
        else if (isCat) items.forEach((c) => list.append(manage ? categoryCard(c) : cfgReadonly('tag', esc(c.name), catUse(c),
            el('span', { style: 'display:flex;align-items:center;gap:.5rem' },
                c.rates_synced ? el('span', { class: 'badge badge-cat', title: 'Jahr = Monat × 12' }, '×12') : null,
                catRate(c)))));
        else items.forEach((s) => list.append(manage ? serviceCard(s) : cfgReadonly('receipt', esc(s.name), null,
            el('span', { class: 'cfg-right' }, eur(s.default_amount)))));
        page.append(list);
    };
    // Read-only config row (readers): no toggle, no edit.
    function cfgReadonly(iconName, title, sub, right) {
        return el('div', { class: 'card cfg-card' }, el('div', { class: 'cfg-head' },
            el('span', { class: 'cfg-ic' }, icon(iconName, 18)),
            el('span', { class: 'cfg-main' }, el('span', { class: 'cfg-title' }, title),
                sub ? el('span', { class: 'cfg-sub' }, sub) : null),
            right || null));
    }
    // Single-open accordion: collapse every open config card in a list.
    function cfgCloseAll(list) {
        for (const h of list.querySelectorAll('.cfg-head[aria-expanded="true"]')) {
            h.setAttribute('aria-expanded', 'false');
            const p = h.parentElement.querySelector('.tf-panel');
            if (p) { p.classList.remove('open'); p.inert = true; }
        }
    }
    // Discard an unsaved draft card; if it was the last card, restore the
    // empty-state (never duplicating it while persisted cards remain).
    function cfgDiscardDraft(card, iconName, text) {
        const list = card.parentElement;
        card.remove();
        if (list && !list.querySelector('.cfg-card') && !list.querySelector('.empty')) {
            list.append(emptyState(iconName, text));
        }
    }
    // Wire a config card's header/panel: collapsed panel is inert; opening one
    // collapses its siblings (single-open); optionally opens immediately.
    function cfgDisclosure(card, head, panel, openNow) {
        panel.inert = !openNow;
        if (openNow) { head.setAttribute('aria-expanded', 'true'); panel.classList.add('open'); }
        head.addEventListener('click', () => {
            const open = head.getAttribute('aria-expanded') === 'true';
            if (!open) cfgCloseAll(card.parentElement);
            head.setAttribute('aria-expanded', String(!open));
            panel.classList.toggle('open', !open);
            panel.inert = open;
        });
    }
    // Hallenblick: die Tarifzeile nennt die Standardmaße, mit denen der Planer ein
    // ungemessenes Gefährt dieses Tarifs prüft; ohne Vorgabe bleibt es „Standardtarif“.
    function catDims(c) {
        const d = [c.default_length_m, c.default_width_m, c.default_height_m];
        if (d.some((x) => x == null)) return 'Standardtarif';
        const n = (x, f) => Number(x).toLocaleString('de-DE', { minimumFractionDigits: f, maximumFractionDigits: f });
        return 'Standardmaße ' + d.map((x) => n(x, 1)).join(' × ') + ' m' + (c.default_weight_t != null ? ' · ' + n(c.default_weight_t, 2) + ' t' : '');
    }
    // Hallenblick: dazu, wie viele Gefährte gerade auf dem Tarif stehen (reserviert und
    // eingelagert, ohne Archiv). Gezählt hat der Server (active_vehicles); fehlt das
    // Feld, bleibt es bei den Maßen.
    function catUse(c) {
        if (typeof c.active_vehicles !== 'number') return catDims(c);
        const n = c.active_vehicles;
        return catDims(c) + ' · ' + (n ? n + (n === 1 ? ' aktives Gefährt' : ' aktive Gefährte') : 'kein aktives Gefährt');
    }
    // Right-hand price for a Tarif card: monthly prominent, yearly muted below —
    // sits on the right like the Dienste amount, per the mockup.
    function catRate(c) {
        return el('span', { class: 'cfg-right cfg-rate' },
            el('span', { class: 'cfg-rate-m' }, eur(c.default_monthly_cost), el('span', { class: 'u' }, '/M')),
            el('span', { class: 'cfg-rate-y' }, eur(c.default_yearly_cost), el('span', { class: 'u' }, '/J')));
    }
    function categoryCard(c, openNow = false) {
        const pid = 'cat-panel-' + (c ? c.id : 'new');
        const head = el('button', { type: 'button', class: 'cfg-head tf-toggle', 'aria-expanded': 'false', 'aria-controls': pid },
            el('span', { class: 'cfg-ic' }, icon('tag', 18)),
            el('span', { class: 'cfg-main' },
                el('span', { class: 'cfg-title' }, c ? esc(c.name) : 'Neuer Tarif'),
                el('span', { class: 'cfg-sub' }, c ? catUse(c) : 'noch nicht gespeichert')),
            c && c.archived ? el('span', { class: 'badge badge-collected' }, 'Archiviert') : null,
            c && c.rates_synced ? el('span', { class: 'badge badge-cat', title: 'Jahr = Monat × 12' }, '×12') : null,
            c ? catRate(c) : null,
            el('span', { class: 'tf-chev', 'aria-hidden': 'true' }, icon('chevron', 18)));

        const nameCatId = 'catname-' + (c ? c.id : 'new');
        const nameI = el('input', { type: 'text', id: nameCatId, value: c ? c.name : '' });
        const syncI = el('input', { type: 'checkbox' }); if (c && c.rates_synced) syncI.checked = true;
        const monI = el('input', { type: 'number', step: '0.01', min: 0, value: c ? c.default_monthly_cost : 0 });
        const yearI = el('input', { type: 'number', step: '0.01', min: 0, value: c ? c.default_yearly_cost : 0 });
        const r2 = (n) => Math.round(n * 100) / 100;
        // "koppeln" on: editing one price auto-fills the other (Jahr = Monat × 12).
        monI.addEventListener('input', () => { if (syncI.checked) yearI.value = r2((parseFloat(monI.value) || 0) * 12); });
        yearI.addEventListener('input', () => { if (syncI.checked) monI.value = r2((parseFloat(yearI.value) || 0) / 12); });
        syncI.addEventListener('change', () => { if (syncI.checked) yearI.value = r2((parseFloat(monI.value) || 0) * 12); });
        const syncId = 'cat-sync-' + (c ? c.id : 'new');
        syncI.id = syncId;

        // Standardmaße (Hundert 80): erste Näherung für ungemessene Gefährte dieser
        // Kategorie im Garagenplaner. Leer = keine Vorgabe.
        const dimI = (val, label, max) => el('input', { type: 'number', step: '0.01', min: 0, max: String(max), value: val != null ? val : '', 'aria-label': label, placeholder: '–' });
        const dLenI = dimI(c && c.default_length_m, 'Standardlänge in Metern', 60);
        const dWidI = dimI(c && c.default_width_m, 'Standardbreite in Metern', 15);
        const dHgtI = dimI(c && c.default_height_m, 'Standardhöhe in Metern', 15);
        const dWgtI = dimI(c && c.default_weight_t, 'Standardgewicht in Tonnen', 200);
        const optNum = (i) => { const v = i.value.trim(); if (v === '') return null; const n = Number(v.replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : null; };

        const saveBtn = el('button', { class: 'btn btn-primary' }, icon('check', 15), ' Speichern');
        saveBtn.addEventListener('click', async () => {
            const name = nameI.value.trim();
            if (!name) { toast('Name ist erforderlich', 'error'); nameI.focus(); return; }
            saveBtn.disabled = true;
            const payload = { name, default_monthly_cost: Number(monI.value) || 0, default_yearly_cost: Number(yearI.value) || 0, rates_synced: syncI.checked,
                default_length_m: optNum(dLenI), default_width_m: optNum(dWidI), default_height_m: optNum(dHgtI), default_weight_t: optNum(dWgtI) };
            try {
                if (c) await api.put('/categories/' + c.id, payload); else await api.post('/categories', payload);
                toast('Tarif gespeichert', 'success'); render();
            } catch (e) { toast(e.message, 'error'); saveBtn.disabled = false; }
        });

        const saveRow = el('div', { class: 'cfg-save' }, saveBtn);
        const dimensions = el('details', { class: 'form-disclosure tariff-dimensions',
            open: [dLenI, dWidI, dHgtI, dWgtI].some(input => input.value !== '') },
            el('summary', {}, 'Standardmaße für den Planer'),
            el('div', { class: 'card-meta' }, 'Für Gefährte ohne eigene Messung. Leer = keine Vorgabe.'),
            el('div', { class: 'field-row' },
                el('label', {}, 'Länge (m)', dLenI), el('label', {}, 'Breite (m)', dWidI)),
            el('div', { class: 'field-row' },
                el('label', {}, 'Höhe (m)', dHgtI), el('label', {}, 'Gewicht (t)', dWgtI)));
        const inner = el('div', { class: 'cfg-panel-in' },
            el('label', { for: nameCatId }, 'Name'), nameI,
            el('label', { class: 'switch', for: syncId }, syncI, el('span', { class: 'track' }), el('span', {}, 'Monats-/Jahrespreis koppeln (Jahr = Monat × 12)')),
            el('div', { class: 'field-row', style: 'margin-top:.5rem' },
                el('label', {}, 'Preis / Monat (€)', monI),
                el('label', {}, 'Preis / Jahr (€)', yearI)),
            dimensions,
            saveRow);
        if (c) {
            inner.append(el('div', { class: 'cfg-actions2' }, c.archived
                ? el('button', { class: 'btn btn-ghost btn-sm', onclick: () => setCatArchived(c, false) }, icon('undo', 15), ' Reaktivieren')
                : el('button', { class: 'btn btn-ghost btn-sm', onclick: () => setCatArchived(c, true) }, icon('archive', 15), ' Archivieren')));
            inner.append(el('div', { class: 'tf-danger-label' }, icon('alert', 13), 'Gefahrenzone'));
            inner.append(el('div', { class: 'u-dz-actions' },
                el('button', { class: 'btn btn-danger btn-sm', onclick: () => delCategory(c) }, icon('trash', 15), ' Tarif löschen')));
        }
        const panel = el('div', { class: 'tf-panel', id: pid }, inner);
        const card = el('div', { class: 'card cfg-card' + (c && c.archived ? ' cfg-arch' : ''), ...(c ? entryOf('/categories/' + c.id) : {}) }, head, panel);
        // Unsaved blank card: mark it (single-instance) and let it be discarded.
        if (!c) { card.setAttribute('data-new-card', ''); saveRow.append(el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => cfgDiscardDraft(card, 'tag', 'Noch keine Tarife.') }, 'Abbrechen')); }
        cfgDisclosure(card, head, panel, openNow);
        if (openNow) setTimeout(() => nameI.focus(), 50);
        return card;
    }
    function delCategory(c) { deleteWithUndo('Tarif löschen?', `„${c.name}“ wird endgültig gelöscht. Das geht nur, wenn kein Gefährt den Tarif nutzt — sonst besser archivieren.`, '/categories/' + c.id, () => render()); }
    async function setCatArchived(c, archived) {
        try { await api.post('/categories/' + c.id + '/archived', { archived }); toast(archived ? 'Tarif archiviert' : 'Tarif reaktiviert', 'success'); render(); }
        catch (e) { toast(e.message, 'error'); }
    }
    function serviceCard(s, openNow = false) {
        const pid = 'svc-panel-' + (s ? s.id : 'new');
        const head = el('button', { type: 'button', class: 'cfg-head tf-toggle', 'aria-expanded': 'false', 'aria-controls': pid },
            el('span', { class: 'cfg-ic' }, icon('receipt', 18)),
            el('span', { class: 'cfg-main' }, el('span', { class: 'cfg-title' }, s ? esc(s.name) : 'Neuer Dienst')),
            s && s.archived ? el('span', { class: 'badge badge-collected' }, 'Archiviert') : null,
            el('span', { class: 'cfg-right' }, s ? eur(s.default_amount) : ''),
            el('span', { class: 'tf-chev', 'aria-hidden': 'true' }, icon('chevron', 18)));
        const nameI = el('input', { type: 'text', id: 'svcname-' + (s ? s.id : 'new'), value: s ? s.name : '' });
        const amtI = el('input', { type: 'number', step: '0.01', min: 0, value: s ? s.default_amount : 0 });
        const saveBtn = el('button', { class: 'btn btn-primary' }, icon('check', 15), ' Speichern');
        saveBtn.addEventListener('click', async () => {
            const name = nameI.value.trim();
            if (!name) { toast('Name ist erforderlich', 'error'); nameI.focus(); return; }
            saveBtn.disabled = true;
            const payload = { name, default_amount: Number(amtI.value) || 0 };
            try {
                if (s) await api.put('/services/' + s.id, payload); else await api.post('/services', payload);
                toast('Dienst gespeichert', 'success'); render();
            } catch (e) { toast(e.message, 'error'); saveBtn.disabled = false; }
        });
        const saveRow = el('div', { class: 'cfg-save' }, saveBtn);
        const inner = el('div', { class: 'cfg-panel-in' },
            el('label', { for: nameI.id }, 'Name'), nameI,
            el('label', {}, 'Standardpreis (€)'), amtI,
            saveRow);
        if (s) {
            inner.append(el('div', { class: 'cfg-actions2' }, s.archived
                ? el('button', { class: 'btn btn-ghost btn-sm', onclick: () => setSvcArchived(s, false) }, icon('undo', 15), ' Reaktivieren')
                : el('button', { class: 'btn btn-ghost btn-sm', onclick: () => setSvcArchived(s, true) }, icon('archive', 15), ' Archivieren')));
            inner.append(el('div', { class: 'tf-danger-label' }, icon('alert', 13), 'Gefahrenzone'));
            inner.append(el('div', { class: 'u-dz-actions' },
                el('button', { class: 'btn btn-danger btn-sm', onclick: () => delService(s) }, icon('trash', 15), ' Dienst löschen')));
        }
        const panel = el('div', { class: 'tf-panel', id: pid }, inner);
        const card = el('div', { class: 'card cfg-card' + (s && s.archived ? ' cfg-arch' : ''), ...(s ? entryOf('/services/' + s.id) : {}) }, head, panel);
        // Unsaved blank card: mark it (single-instance) and let it be discarded.
        if (!s) { card.setAttribute('data-new-card', ''); saveRow.append(el('button', { type: 'button', class: 'btn btn-ghost', onclick: () => cfgDiscardDraft(card, 'receipt', 'Noch keine Dienste.') }, 'Abbrechen')); }
        cfgDisclosure(card, head, panel, openNow);
        if (openNow) setTimeout(() => nameI.focus(), 50);
        return card;
    }
    async function setSvcArchived(s, archived) {
        try { await api.post('/services/' + s.id + '/archived', { archived }); toast(archived ? 'Dienst archiviert' : 'Dienst reaktiviert', 'success'); render(); }
        catch (e) { toast(e.message, 'error'); }
    }
    function delService(s) { deleteWithUndo('Dienst löschen?', `„${s.name}“ wird gelöscht. Schon gebuchte Posten behalten ihre Werte; nur neu buchen lässt sich der Dienst danach nicht mehr.`, '/services/' + s.id, () => render()); }

    // ================= USERS (admin) =================
    routes.users = async (page) => {
        if (!isAdmin()) { page.innerHTML = ''; page.append(emptyState('settings', 'Nur für Administratoren.')); return; }
        const users = await api.get('/users');
        mountList(page, {
            stateKey: 'users', // fester Schluessel, unabhaengig vom Anzeigetitel
            title: 'Benutzer', emptyIcon: 'users', emptyText: 'Keine Benutzer.',
            onAdd: () => userForm(), addLabel: '+ Benutzer', items: users,
            controls: (refresh, cs) => {
                const roles = el('select', { 'aria-label': 'Rolle filtern' }, el('option', { value: '' }, 'Alle Rollen'),
                    ...Object.entries(ROLE_LABEL).map(([value, label]) => el('option', { value, selected: value === cs.role }, label)));
                roles.addEventListener('change', () => { cs.role = roles.value; refresh(); });
                return [roles];
            },
            extraFilter: (u, cs) => !cs.role || u.role === cs.role,
            searchText: (u) => norm([u.username, u.email, ROLE_LABEL[u.role]].join(' ')),
            sorts: [{ label: 'Name A–Z', cmp: (a, b) => a.username.localeCompare(b.username) }],
            render: (u) => userCard(u),
        });
    };
    async function downloadBackup(btn) {
        const orig = btn.textContent;
        btn.disabled = true; btn.textContent = 'Sichere …';
        try {
            const res = await fetch('/api/backup', {
                method: 'POST',
                headers: { 'X-CSRF-Token': await sessionToken() },
                credentials: 'same-origin',
            });
            if (!res.ok) {
                let msg = 'Backup fehlgeschlagen';
                try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* non-JSON */ }
                throw new Error(msg);
            }
            // Eine Webseite statt dessen ist keine Sicherung (von wem sie ist: handle).
            if (!(res.headers.get('content-type') || '').includes('application/octet-stream')) throw unreachable();
            const blob = await res.blob();
            const cd = res.headers.get('Content-Disposition') || '';
            const m = cd.match(/filename="([^"]+)"/);
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = m ? m[1] : 'parkrr-backup.dump.enc';
            document.body.append(a); a.click(); a.remove();
            URL.revokeObjectURL(url);
            toast('Backup heruntergeladen', 'success');
        } catch (e) {
            toast(e.message, 'error');
        } finally {
            btn.disabled = false; btn.textContent = orig;
        }
    }
    const fmtBytes = (n) => { n = Number(n) || 0; const one = (x) => x.toLocaleString('de-DE', { minimumFractionDigits: 1, maximumFractionDigits: 1 }); if (n < 1024) return n + ' B'; if (n < 1048576) return one(n / 1024) + ' KB'; return one(n / 1048576) + ' MB'; };

    // ---------- BACKUP (admin) ----------
    // ---- cron helpers (client twins of internal/backup/cron.go) ----
    const CRON_DOW = ['Sonntag', 'Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag'];
    const pad2 = (n) => String(n).padStart(2, '0');
    function cronFieldSet(f, lo, hi) {
        const out = new Set();
        for (const part of String(f).split(',')) {
            let step = 1, range = part;
            const sl = part.indexOf('/');
            if (sl >= 0) { step = parseInt(part.slice(sl + 1), 10); range = part.slice(0, sl); if (!(step >= 1)) return null; }
            let a, b;
            if (range === '*') { a = lo; b = hi; }
            else if (range.indexOf('-') >= 0) { const q = range.split('-'); a = parseInt(q[0], 10); b = parseInt(q[1], 10); }
            else { a = parseInt(range, 10); b = (sl >= 0) ? hi : a; }
            if (!Number.isInteger(a) || !Number.isInteger(b) || a < lo || b > hi || a > b) return null;
            for (let v = a; v <= b; v += step) out.add(v);
        }
        return out.size ? out : null;
    }
    function cronParse(expr) {
        const p = String(expr).trim().split(/\s+/);
        if (p.length !== 5) return null;
        const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
        const sets = [];
        for (let i = 0; i < 5; i++) { const s = cronFieldSet(p[i], bounds[i][0], bounds[i][1]); if (!s) return null; sets.push(s); }
        // robfig's ParseStandard treats "*" and "*/n" alike for the day-of-month
        // vs day-of-week AND/OR decision — mirror that so the preview matches.
        const starBit = (f) => /^\*(\/\d+)?$/.test(f);
        return { sets, domStar: starBit(p[2]), dowStar: starBit(p[4]) };
    }
    function cronNext(expr, from) {
        const c = cronParse(expr); if (!c) return null;
        const [minS, hrS, domS, monS, dowS] = c.sets;
        const d = new Date(from.getTime()); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
        for (let i = 0; i < 527040; i++) { // ~366 days of minutes
            if (minS.has(d.getMinutes()) && hrS.has(d.getHours()) && monS.has(d.getMonth() + 1)) {
                const domM = domS.has(d.getDate()), dowM = dowS.has(d.getDay());
                const dayOK = (c.domStar && c.dowStar) ? true : (c.domStar ? dowM : (c.dowStar ? domM : (domM || dowM)));
                if (dayOK) return new Date(d.getTime());
            }
            d.setMinutes(d.getMinutes() + 1);
        }
        return null;
    }
    function cronNextRuns(expr, k) {
        const out = []; let t = new Date();
        for (let i = 0; i < k; i++) { const n = cronNext(expr, t); if (!n) break; out.push(n); t = n; }
        return out;
    }
    function describeCron(expr) {
        expr = String(expr || '').trim();
        if (!expr) return 'Aus — kein automatisches Backup.';
        const p = expr.split(/\s+/);
        if (p.length !== 5 || !cronParse(expr)) return 'Ungültiger Cron-Ausdruck.';
        const [mi, hr, dom, mon, dow] = p;
        const isNum = (s) => /^\d+$/.test(s);
        const at = () => pad2(+hr) + ':' + pad2(+mi);
        if (mi === '0' && /^\*\/\d+$/.test(hr) && dom === '*' && mon === '*' && dow === '*') return 'Alle ' + hr.slice(2) + ' Stunden.';
        if (isNum(mi) && isNum(hr)) {
            if (dom === '*' && mon === '*' && dow !== '*' && isNum(dow)) return 'Jeden ' + CRON_DOW[((+dow % 7) + 7) % 7] + ' um ' + at() + ' Uhr.';
            if (dom !== '*' && mon === '*' && dow === '*' && isNum(dom)) return 'Monatlich am ' + (+dom) + '. um ' + at() + ' Uhr.';
            if (dom === '*' && mon === '*' && dow === '*') return 'Täglich um ' + at() + ' Uhr.';
        }
        return 'Cron: ' + expr;
    }
    const fmtWhen = (iso) => iso ? new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '—';

    // Parse a saved cron into the editor form (mode + fields); unrecognised shapes
    // fall back to the raw "Cron" mode so any expression stays editable.
    function cronToForm(expr) {
        expr = String(expr || '').trim();
        const f = { on: !!expr, mode: 'daily', time: '03:00', hours: 6, dow: '0', raw: expr };
        if (!expr) return f;
        f.mode = 'cron';
        const p = expr.split(/\s+/);
        if (p.length === 5 && cronParse(expr)) {
            const [mi, hr, dom, mon, dow] = p; const isNum = (s) => /^\d+$/.test(s);
            if (mi === '0' && /^\*\/\d+$/.test(hr) && dom === '*' && mon === '*' && dow === '*') { f.mode = 'hours'; f.hours = +hr.slice(2); }
            else if (isNum(mi) && isNum(hr) && dom === '*' && mon === '*' && dow !== '*' && isNum(dow)) { f.mode = 'weekly'; f.dow = dow; f.time = pad2(+hr) + ':' + pad2(+mi); }
            else if (isNum(mi) && isNum(hr) && dom === '*' && mon === '*' && dow === '*') { f.mode = 'daily'; f.time = pad2(+hr) + ':' + pad2(+mi); }
        }
        return f;
    }
    function formToCron(f) {
        if (!f.on) return '';
        if (f.mode === 'daily') { const [h, m] = f.time.split(':'); return (+m) + ' ' + (+h) + ' * * *'; }
        if (f.mode === 'hours') { return '0 */' + f.hours + ' * * *'; }
        if (f.mode === 'weekly') { const [h, m] = f.time.split(':'); return (+m) + ' ' + (+h) + ' * * ' + f.dow; }
        return String(f.raw || '').trim();
    }

    // ---------- BACKUP tab (admin) ----------
    const CRON_MODES = [['daily', 'Täglich'], ['hours', 'Alle N Std.'], ['weekly', 'Wöchentlich'], ['cron', 'Cron']];
    // A per-target schedule editor (Volume or S3): mode tabs + fields, a live cron
    // string, a plain-language description, the next runs, and a retention count.
    function scheduleColumn(label, iconKey, expr, keep, keepDays, configured, note) {
        const f = cronToForm(expr);
        const keepIn = el('input', { type: 'number', min: '0', step: '1', value: String(keep ?? 0), 'aria-label': 'Behalten' });
        // Die Anzahl allein sagt nichts über den abgedeckten ZEITRAUM: wer "die
        // neuesten 7" behält und an einem Nachmittag sieben Läufe anstößt, hat danach
        // sieben Sicherungen von heute und keine von gestern. Diese Grenze wirkt nur
        // in eine Richtung — sie kann Aufbewahrung verlängern, nie verkürzen.
        const daysIn = el('input', { type: 'number', min: '0', max: '3650', step: '1', value: String(keepDays ?? 0), 'aria-label': 'Mindestalter in Tagen' });
        const controls = el('div', { class: 'sched-controls' });
        const cronOut = el('code', { class: 'sched-cron' });
        const descOut = el('div', { class: 'card-meta' });
        const runsOut = el('div', { class: 'sched-runs' });
        const tabsWrap = el('div', { class: 'seg-tabs', role: 'tablist', 'aria-label': label + ' Modus' });
        const bodyWrap = el('div', {});

        function renderRuns(cron) {
            runsOut.innerHTML = '';
            if (!cron) { runsOut.append(el('span', { class: 'card-meta' }, '—')); return; }
            const runs = cronNextRuns(cron, 3);
            if (!runs.length) { runsOut.append(el('span', { class: 'card-meta' }, 'Keine bevorstehenden Läufe.')); return; }
            runsOut.append(el('div', { class: 'card-meta', style: 'margin-bottom:.15rem' }, 'Nächste Läufe:'));
            for (const r of runs) runsOut.append(el('div', { class: 'sched-run' }, r.toLocaleString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })));
        }
        function refresh() {
            const cron = formToCron(f);
            cronOut.textContent = cron || '(aus)';
            descOut.textContent = describeCron(cron);
            renderRuns(cron);
        }
        function renderControls() {
            controls.innerHTML = '';
            if (!f.on) return;
            if (f.mode === 'weekly') {
                const sel = el('select', { 'aria-label': 'Wochentag' });
                CRON_DOW.forEach((d, i) => { const o = el('option', { value: String(i) }, d); if (String(i) === f.dow) o.selected = true; sel.append(o); });
                sel.addEventListener('change', () => { f.dow = sel.value; refresh(); });
                controls.append(el('label', { class: 'sched-lbl' }, 'Wochentag'), sel);
            }
            if (f.mode === 'daily' || f.mode === 'weekly') {
                const time = el('input', { type: 'time', value: f.time });
                time.addEventListener('input', () => { f.time = time.value || '03:00'; refresh(); });
                controls.append(el('label', { class: 'sched-lbl' }, 'Uhrzeit'), time);
            } else if (f.mode === 'hours') {
                const num = el('input', { type: 'number', min: '1', max: '24', value: String(f.hours) });
                num.addEventListener('input', () => { f.hours = Math.min(24, Math.max(1, +num.value || 1)); refresh(); });
                controls.append(el('label', { class: 'sched-lbl' }, 'Alle N Stunden'), num);
            } else {
                const raw = el('input', { type: 'text', value: f.raw || '', placeholder: '0 3 * * *', spellcheck: 'false', autocapitalize: 'off', autocomplete: 'off' });
                // Debounce: a hand-typed expression can be valid-but-unsatisfiable
                // (e.g. "0 0 30 2 *"), making the next-runs scan walk up to a year —
                // don't run it on every keystroke.
                let rawTimer;
                raw.addEventListener('input', () => { f.raw = raw.value; clearTimeout(rawTimer); rawTimer = setTimeout(refresh, 200); });
                controls.append(el('label', { class: 'sched-lbl' }, 'Cron (Min Std Tag Mon Wtag)'), raw);
            }
        }
        function renderTabs() {
            tabsWrap.innerHTML = '';
            for (const [m, lbl] of CRON_MODES) {
                const b = el('button', { type: 'button', role: 'tab', class: 'seg-tab' + (f.mode === m ? ' active' : ''), 'aria-selected': String(f.mode === m) }, lbl);
                b.addEventListener('click', () => { if (m === 'cron' && !f.raw) f.raw = formToCron({ ...f, mode: (f.mode === 'cron' ? 'daily' : f.mode) }); f.mode = m; renderTabs(); renderControls(); refresh(); });
                tabsWrap.append(b);
            }
        }
        const toggle = el('input', { type: 'checkbox' });
        toggle.checked = f.on;
        function applyOn() { bodyWrap.style.display = f.on ? '' : 'none'; refresh(); }
        toggle.addEventListener('change', () => { f.on = toggle.checked; applyOn(); });

        bodyWrap.append(tabsWrap, controls,
            el('div', { class: 'sched-preview' }, cronOut, descOut, runsOut),
            el('div', { class: 'sched-keep' }, el('label', { class: 'sched-lbl' }, 'Behalten (Anzahl · 0 = alle)'), keepIn),
            el('div', { class: 'sched-keep' }, el('label', { class: 'sched-lbl' }, 'Mindestens aufbewahren (Tage · 0 = ohne)'), daysIn));
        renderTabs(); renderControls(); refresh(); applyOn();

        const col = el('div', { class: 'sched-col' + (configured ? '' : ' is-off') },
            el('div', { class: 'sched-col-head' },
                el('span', { class: 'sched-col-title' }, icon(iconKey, 16), ' ', el('b', {}, label)),
                el('label', { class: 'sched-switch' }, toggle, el('span', {}, 'Automatisch'))));
        if (!configured && note) col.append(el('div', { class: 'card-meta', style: 'margin:.2rem 0 .4rem' }, note));
        col.append(bodyWrap);
        return {
            node: col,
            read: () => ({
                cron: formToCron(f),
                keep: Math.max(0, parseInt(keepIn.value, 10) || 0),
                keepDays: Math.min(3650, Math.max(0, parseInt(daysIn.value, 10) || 0)),
            }),
        };
    }
    function scheduleCard(st) {
        const s = st.settings || {};
        const volCol = scheduleColumn('Volume', 'archive', s.volume_cron || '', s.volume_keep ?? 14, s.volume_keep_days ?? 0, !!st.scheduled,
            'Kein Volume gemountet — setze PARKRR_BACKUP_DIR. Der Zeitplan lässt sich trotzdem speichern.');
        const s3Col = scheduleColumn('S3', 'box', s.s3_cron || '', s.s3_keep ?? 0, s.s3_keep_days ?? 0, !!st.s3,
            'Kein S3 konfiguriert — setze PARKRR_S3_* (Env). Der Zeitplan lässt sich trotzdem speichern.');
        const saveBtn = el('button', { class: 'btn btn-primary' }, 'Zeitplan speichern');
        const runBtn = el('button', { class: 'btn btn-ghost' }, 'Jetzt sichern');
        saveBtn.addEventListener('click', () => saveSchedule(volCol.read(), s3Col.read(), saveBtn));
        runBtn.addEventListener('click', () => runScheduledNow(runBtn));
        if (!(st.scheduled || st.s3)) runBtn.disabled = true;
        return el('div', { class: 'card', style: 'margin-top:1rem' },
            el('h3', {}, 'Zeitplan · Cron'),
            el('div', { class: 'card-meta', style: 'margin:.2rem 0 .7rem' }, 'Automatische verschlüsselte Sicherungen. Der Scheduler übernimmt Änderungen binnen einer Minute.'),
            el('div', { class: 'sched-grid' }, volCol.node, s3Col.node),
            el('div', { class: 'sched-actions' }, saveBtn, runBtn));
    }
    async function saveSchedule(vol, s3, btn) {
        const o = btn.textContent; btn.disabled = true; btn.textContent = 'Speichere …';
        try {
            await api.post('/backup/schedule', {
                volume_cron: vol.cron, volume_keep: vol.keep, volume_keep_days: vol.keepDays,
                s3_cron: s3.cron, s3_keep: s3.keep, s3_keep_days: s3.keepDays,
            });
            toast('Zeitplan gespeichert', 'success');
        } catch (e) { toast(e.message, 'error'); }
        btn.disabled = false; btn.textContent = o;
    }
    async function runScheduledNow(btn) {
        const o = btn.textContent; btn.disabled = true; btn.textContent = 'Sichere …';
        try {
            const r = await api.post('/backup/run');
            const partial = r && r.partial;
            toast(partial ? 'Teilweise gesichert (' + ((r.ran || []).join(', ')) + ')' : 'Sicherung erstellt', partial ? 'error' : 'success');
            render();
        } catch (e) { toast(e.message, 'error'); btn.disabled = false; btn.textContent = o; }
    }
    // Hallenblick: vier Fakten in einer Leiste statt vier gleich lauter Kacheln. Der
    // Punkt trägt den Zustand, der Text sagt ihn noch einmal (nicht nur Farbe).
    function backupStatRow(st) {
        const s = st.status || {};
        const fact = (label, value, dot) => el('div', {}, el('dt', {}, label),
            el('dd', {}, dot ? el('span', { class: 'fact-dot ' + dot, 'aria-hidden': 'true' }) : null, value));
        const failed = !s.last_volume_ok && !!s.last_volume_at;
        return el('dl', { class: 'facts backup-facts' },
            fact('Letztes Volume-Backup', fmtWhen(s.last_volume_at) + (failed ? ' · fehlgeschlagen' : ''), s.last_volume_ok ? 'dot-ok' : (failed ? 'dot-bad' : null)),
            fact('Größe', s.last_volume_size ? fmtBytes(s.last_volume_size) : '—'),
            fact('Archiv geprüft', fmtWhen(s.restore_tested_at), s.restore_tested_at ? 'dot-check' : null),
            fact('Schema-Stand', st.schema_version || '—'));
    }
    function backupFileRow(f, base, onRestore) {
        const row = el('div', { class: 'card-row', style: 'border-top:1px solid var(--border);padding:.45rem 0;align-items:center;gap:.4rem' },
            el('div', { style: 'flex:1;min-width:0' },
                el('div', { style: 'font-weight:600;font-size:var(--text-base);word-break:break-all' }, esc(f.name)),
                el('div', { class: 'card-meta' }, fmtDateTime(f.modified) + ' · ' + fmtBytes(f.size))),
            el('a', { class: 'btn btn-ghost btn-sm', href: base + encodeURIComponent(f.name), download: f.name }, 'Download'));
        if (onRestore) row.append(el('button', { class: 'btn btn-ghost btn-sm', onclick: onRestore }, 'Restore'));
        return row;
    }
    routes.backup = async (page) => {
        if (!isAdmin()) { page.innerHTML = ''; page.append(emptyState('lock', 'Nur für Administratoren.')); return; }
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' },
            el('button', { class: 'back-btn', onclick: () => navigate('dashboard') }, '‹'),
            el('h2', { style: 'margin:0' }, 'Backup')));
        let st = { enabled: false, scheduled: false, s3: false, browser_restore: false, dir: '', schema_version: '', settings: {}, status: {}, files: [], s3_files: [] };
        st = { ...st, ...await api.get('/backup/status') };
        st.files = st.files || []; st.s3_files = st.s3_files || [];

        if (!st.enabled) {
            page.append(el('div', { class: 'card' },
                el('h3', {}, 'Nicht aktiviert'),
                el('div', { class: 'card-meta', style: 'margin-top:.3rem' }, 'Setze die Umgebungsvariable PARKRR_BACKUP_KEY (AES-256-GCM-Schlüssel, getrennt vom Session-Secret), um Sicherungen zu erzeugen.')));
            if (st.browser_restore) page.append(backupRestoreCard());
            return;
        }

        // Stat row
        page.append(backupStatRow(st));

        // On-demand download
        page.append(el('div', { class: 'card', style: 'margin-top:1rem' },
            el('h3', {}, 'Sofort-Sicherung'),
            el('div', { class: 'card-meta', style: 'margin:.3rem 0 .7rem' }, 'Verschlüsselter Voll-Export (pg_dump · AES-256-GCM) als Download. Off-box aufbewahren (2. Platte / NAS).'),
            el('button', { class: 'btn btn-primary', onclick: (e) => downloadBackup(e.currentTarget) }, 'Sofort herunterladen')));

        // Schedule (cron)
        page.append(scheduleCard(st));

        // Volume file list
        const sched = el('div', {});
        if (!st.scheduled) {
            sched.append(el('div', { class: 'card-meta' }, 'Kein Volume gemountet. Setze PARKRR_BACKUP_DIR (schreibbares Volume) für lokale Sicherungen mit Rotation.'));
        } else if (!st.files.length) {
            sched.append(el('div', { class: 'card-meta' }, 'Verzeichnis: ' + esc(st.dir) + ' — noch keine Dateien.'));
        } else {
            sched.append(el('div', { class: 'card-meta', style: 'margin-bottom:.5rem' }, 'Verzeichnis: ' + esc(st.dir)));
            sched.append(collapsibleRows(st.files, (f) => backupFileRow(f, '/api/backup/file/')));
        }
        page.append(el('div', { class: 'card', style: 'margin-top:1rem' }, el('h3', {}, 'Volume-Backups'), sched));

        // S3 (off-site)
        const s3box = el('div', {});
        if (!st.s3) {
            s3box.append(el('div', { class: 'card-meta' }, 'Nicht konfiguriert. Setze PARKRR_S3_ENDPOINT / _BUCKET / _ACCESS_KEY / _SECRET_KEY (S3-kompatibel: AWS S3, Backblaze B2, Wasabi, MinIO).'));
        } else {
            s3box.append(el('div', { class: 'card-row', style: 'align-items:center;margin-bottom:.5rem' },
                el('div', { style: 'flex:1;min-width:0' }, el('div', { class: 'card-meta' }, 'Bucket: ' + esc(st.s3_bucket))),
                el('button', { class: 'btn btn-ghost btn-sm', onclick: (e) => testS3Connection(e.currentTarget) }, 'Verbindung testen'),
                el('button', { class: 'btn btn-primary btn-sm', onclick: (e) => uploadToS3(e.currentTarget) }, 'Jetzt in S3 sichern')));
            if (!st.s3_files.length) s3box.append(el('div', { class: 'card-meta' }, 'Noch keine Objekte im Bucket.'));
            else s3box.append(collapsibleRows(st.s3_files, (f) => backupFileRow(f, '/api/backup/s3/file/',
                st.browser_restore ? () => restoreFromS3(f.name) : null)));
        }
        page.append(el('div', { class: 'card', style: 'margin-top:1rem' }, el('h3', {}, 'S3-Sicherung (extern)'), s3box));

        page.append(st.browser_restore ? backupRestoreCard() : offlineRestoreCard());

        // Key & notes
        page.append(el('div', { class: 'card', style: 'margin-top:1rem' },
            el('h3', {}, 'Schlüssel & Hinweise'),
            el('ul', { class: 'card-meta', style: 'margin:.4rem 0 0;padding-left:1.1rem;line-height:1.6' },
                el('li', {}, 'Der Verschlüsselungs-Schlüssel wird als Umgebungsvariable ', el('b', {}, 'PARKRR_BACKUP_KEY'), ' gesetzt (getrennt vom Session-Secret), nie in der App gespeichert.'),
                el('li', {}, st.browser_restore
                    ? 'Browser-Restore hält alle Replikate automatisch an, prüft das Archiv und meldet alle Benutzer ab.'
                    : 'Zum Wiederherstellen alle Parkrr-Instanzen stoppen und den zur Datei passenden Schlüssel als PARKRR_BACKUP_KEY setzen.'),
                el('li', {}, '„Archiv geprüft" heißt: das zuletzt geschriebene Volume-Backup wurde entschlüsselt und sein Inhaltsverzeichnis gelesen (pg_restore --list).'),
                el('li', {}, 'Restore per Kommandozeile: ', el('code', {}, 'parkrr restore <datei.dump.enc>'), '. Alte und neue Archivformate bleiben lesbar.'))));
    };
    function offlineRestoreCard() {
        // Gefuehrte Checkliste statt "stoppen und parkrr restore ausfuehren": jeder Befehl
        // mit Kopierknopf, dazu der Handbuch-Abschnitt. Die Haekchen sind nur eine
        // Merkhilfe auf dieser Seite — gespeichert wird nichts.
        const steps = [
            [['Sicherung bereitlegen: Volume-Archive liegen schon unter ', el('code', {}, '/backups'), '; eine S3-Sicherung oben herunterladen und dorthin kopieren.']],
            [['Alle Parkrr-App-Instanzen stoppen. Der Restore verweigert, solange eine noch läuft:'], 'docker compose stop app'],
            [['Wiederherstellen und mit ', el('code', {}, 'RESTORE'), ' bestätigen (Dateiname anpassen):'], 'docker compose run --rm app restore /backups/<datei.dump.enc>'],
            [['Parkrr wieder starten. Alle Benutzer melden sich danach neu an:'], 'docker compose start app'],
        ];
        const list = el('ol', { class: 'restore-steps' });
        steps.forEach(([text, cmd], i) => {
            const id = 'restore-step-' + (i + 1);
            list.append(el('li', {}, el('input', { type: 'checkbox', id, class: 'restore-check' }),
                el('div', { class: 'restore-step' }, el('label', { for: id }, ...text), cmd ? copyCmd(cmd) : null)));
        });
        return el('div', { class: 'card restore-section', style: 'margin-top:1rem' },
            el('h3', {}, 'Wiederherstellen · offline'),
            el('div', { class: 'card-meta', style: 'margin:.3rem 0 .7rem;color:var(--accent-text);font-weight:600' },
                'Die Wiederherstellung im Browser wurde für diese Installation deaktiviert. Zum Aktivieren PARKRR_BROWSER_RESTORE=true setzen.'),
            list,
            helpLink('2. Backups: einrichten, prüfen, wiederherstellen', 'Handbuch: Wiederherstellen Schritt für Schritt'));
    }
    function backupRestoreCard() {
        const fileIn = el('input', { type: 'file', accept: '.enc', style: 'display:none' });
        const dropLabel = el('b', {}, 'Backup-Datei wählen oder hierher ziehen');
        const chipWrap = el('div', {});
        const drop = el('div', { class: 'bk-drop', role: 'button', tabindex: '0',
            'aria-label': 'Backup-Datei wählen oder hierher ziehen' },
        el('span', { class: 'bk-drop-ic', 'aria-hidden': 'true' }, icon('upload', 26)),
        dropLabel,
        el('span', { class: 'bk-drop-sub' }, '.dump.enc · verschlüsselt mit deinem PARKRR_BACKUP_KEY'));
        const showFile = () => {
            chipWrap.innerHTML = '';
            const f = fileIn.files[0];
            if (!f) return;
            chipWrap.append(el('span', { class: 'bk-filechip' },
                esc(f.name) + ' · ' + fmtBytes(f.size),
                el('button', { type: 'button', 'aria-label': 'Auswahl entfernen',
                    onclick: () => { fileIn.value = ''; fileIn.dispatchEvent(new Event('change')); } }, icon('close', 14))));
        };
        drop.addEventListener('click', () => fileIn.click());
        drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileIn.click(); } });
        drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-over'); });
        // dragleave feuert auch beim Übertritt auf ein KIND der Zone (Icon, Label)
        // und ließe die Markierung flackern — nur beim echten Verlassen abräumen.
        drop.addEventListener('dragleave', (e) => { if (!drop.contains(e.relatedTarget)) drop.classList.remove('is-over'); });
        drop.addEventListener('drop', (e) => {
            e.preventDefault(); drop.classList.remove('is-over');
            const f = e.dataTransfer.files[0];
            if (!f) return;
            // Der Dateidialog filtert über accept=".enc" — der Drop-Pfad muss
            // dieselbe Schranke ziehen, sonst wandert eine beliebige Datei in
            // die Validierung.
            if (!/\.enc$/i.test(f.name)) { toast('Bitte eine .enc-Backupdatei ablegen', 'error'); return; }
            fileIn.files = e.dataTransfer.files; fileIn.dispatchEvent(new Event('change'));
        });
        const keyIn = el('input', { id: 'restore-key', type: 'password', placeholder: 'Backup-Schlüssel', autocomplete: 'off' });
        const confirmIn = el('input', { id: 'restore-confirm', type: 'text', placeholder: 'Zuerst Backup validieren', autocomplete: 'off', disabled: true });
        const confirmLabel = el('label', { for: confirmIn.id }, 'Prüfsumme bestätigen');
        const result = el('div', { class: 'card-meta', role: 'status', 'aria-live': 'polite', style: 'margin:.5rem 0' });
        const restoreBtn = el('button', { class: 'btn btn-danger', disabled: true, onclick: (e) => restoreBackup(fileIn, keyIn, confirmIn, result, e.currentTarget) }, 'Wiederherstellen');
        const validateBtn = el('button', { class: 'btn btn-ghost', onclick: (e) => validateBackup(fileIn, keyIn, confirmIn, result, restoreBtn, e.currentTarget) }, 'Validieren');
        // Re-validation is required after any change, so the restore stays gated.
        // showFile hängt NUR am Datei-Input: am Schlüsselfeld würde jeder
        // Tastendruck den Chip abreißen und neu bauen (Fokus- und Screenreader-
        // Position inklusive), obwohl sich die Datei nicht geändert haben kann.
        const invalidate = () => {
            restoreBtn.disabled = true;
            delete restoreBtn.dataset.confirmation;
            confirmIn.value = '';
            confirmIn.disabled = true;
            confirmIn.placeholder = 'Zuerst Backup validieren';
            result.textContent = '';
        };
        fileIn.addEventListener('change', () => { invalidate(); showFile(); });
        keyIn.addEventListener('input', invalidate);
        return el('div', { class: 'card restore-section', style: 'margin-top:1rem' },
            el('h3', {}, 'Wiederherstellen'),
            el('div', { class: 'card-meta', style: 'margin:.3rem 0 .6rem;color:var(--accent-text);font-weight:600' },
                '⚠ Überschreibt die gesamte aktuelle Datenbank. Atomar (rollt bei Fehler komplett zurück). Erst validieren.'),
            fileIn, drop, chipWrap,
            el('label', { for: keyIn.id }, 'Schlüssel'), keyIn,
            el('div', { style: 'margin-top:.6rem' }, validateBtn),
            result,
            confirmLabel, confirmIn,
            el('div', { style: 'margin-top:.6rem' }, restoreBtn));
    }
    async function validateBackup(fileIn, keyIn, confirmIn, result, restoreBtn, validateBtn) {
        if (!fileIn.files[0]) { toast('Bitte eine Backup-Datei wählen', 'error'); return; }
        if (fileIn.files[0].size > 1024 * 1024 * 1024) { toast('Die Datei überschreitet das Browser-Limit von 1 GiB', 'error'); return; }
        if (!keyIn.value) { toast('Bitte den Schlüssel eingeben', 'error'); return; }
        const originalLabel = validateBtn.textContent;
        validateBtn.disabled = true;
        validateBtn.textContent = 'Validiere …';
        result.textContent = 'Prüfe …';
        const fd = new FormData(); fd.append('file', fileIn.files[0]); fd.append('key', keyIn.value);
        try {
            const res = await fetch('/api/backup/validate', { method: 'POST', headers: { 'X-CSRF-Token': await sessionToken() }, credentials: 'same-origin', body: fd });
            if (!res.ok) { const j = await res.json().catch(() => ({})); result.textContent = '✗ ' + (j.error || 'Ungültig'); restoreBtn.disabled = true; return; }
            const info = await res.json();
            restoreBtn.dataset.confirmation = info.confirmation;
            confirmIn.disabled = false;
            confirmIn.placeholder = info.confirmation;
            result.textContent = '✓ Gültiges Backup · erstellt ' + (info.created || '?') + ' · ' + info.entries
                + ' Objekte · zum Fortfahren „' + info.confirmation + '“ eingeben';
            restoreBtn.disabled = false;
        } catch (e) { result.textContent = '✗ ' + e.message; restoreBtn.disabled = true; }
        finally { validateBtn.disabled = false; validateBtn.textContent = originalLabel; }
    }
    async function restoreBackup(fileIn, keyIn, confirmIn, result, btn) {
        const expected = btn.dataset.confirmation || '';
        if (!expected || confirmIn.value.trim() !== expected) { toast('Bitte die angezeigte Prüfsummen-Bestätigung exakt eingeben', 'error'); return; }
        if (!await confirmDialog('Datenbank überschreiben?', 'Die gesamte aktuelle Datenbank wird durch das Backup ersetzt. Das lässt sich nicht rückgängig machen. Du wirst danach neu angemeldet.', 'Wiederherstellen')) return;
        const o = btn.textContent; btn.disabled = true; btn.textContent = 'Stelle wieder her …';
        const fd = new FormData(); fd.append('file', fileIn.files[0]); fd.append('key', keyIn.value); fd.append('confirm', expected);
        try {
            const res = await fetch('/api/backup/restore', { method: 'POST', headers: { 'X-CSRF-Token': await sessionToken() }, credentials: 'same-origin', body: fd });
            if (!res.ok) { const j = await res.json().catch(() => ({})); throw new Error(j.error || 'Restore fehlgeschlagen'); }
            const job = await res.json();
            await watchRestore(job, result);
        } catch (e) {
            toast(e.message === 'reauth_required'
                ? 'Bitte abmelden, neu anmelden und den Restore innerhalb von zehn Minuten erneut starten.'
                : e.message, 'error');
            btn.disabled = false; btn.textContent = o;
        }
    }
    async function watchRestore(job, statusNode) {
        const labels = {
            queued: 'Wiederherstellung wurde eingereiht …',
            draining: 'Anfragen und Hintergrundarbeiten werden sicher beendet …',
            restoring: 'Datenbank wird atomar wiederhergestellt …',
            migrating: 'Datenbankschema wird aktualisiert …',
            purging_sessions: 'Aktive Sitzungen werden widerrufen …',
            verifying: 'Wiederhergestellte Datenbank wird geprüft …',
            recovering: 'Unterbrochener Vorgang wird sicher aufgearbeitet …',
        };
        for (;;) {
            try {
                const res = await fetch('/api/restore/status/' + encodeURIComponent(job.id), {
                    credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' },
                });
                if (!res.ok) {
                    if (res.status === 429 || res.status >= 500) throw new Error('Status vorübergehend nicht erreichbar');
                    const body = await res.json().catch(() => ({}));
                    const statusError = new Error(body.error || 'Restore-Status nicht verfügbar');
                    statusError.fatal = true;
                    throw statusError;
                }
                const current = await res.json();
                statusNode.textContent = labels[current.phase] || ('Wiederherstellung: ' + current.phase);
                if (current.phase === 'complete') {
                    statusNode.textContent = '✓ Wiederherstellung abgeschlossen · Anmeldung wird neu geladen …';
                    toast('Wiederherstellung abgeschlossen — bitte neu anmelden', 'success');
                    setTimeout(() => location.reload(), 1200);
                    return;
                }
                if (current.phase === 'failed' || current.phase === 'cancelled') {
                    statusNode.textContent = '✗ ' + (current.error || 'Wiederherstellung fehlgeschlagen');
                    toast(current.error || 'Wiederherstellung fehlgeschlagen', 'error');
                    setTimeout(() => location.reload(), 2500);
                    return;
                }
            } catch (e) {
                if (e.fatal) throw e;
                statusNode.textContent = 'Verbindung unterbrochen — Status wird erneut abgefragt …';
            }
            await new Promise((resolve) => setTimeout(resolve, 1000));
        }
    }
    // Ein Gateway an Stelle des Servers nennt keinen Grund.
    const s3Failed = (e, otherwise) => { if (!e.said) toast(e.status && !e.data ? otherwise : failText(e), 'error'); };
    async function testS3Connection(btn) {
        const o = btn.textContent; btn.disabled = true; btn.textContent = 'Teste …';
        try {
            const { bucket } = await api.post('/backup/s3/test');
            toast('S3-Verbindung ok — Bucket „' + (bucket || '') + '" erreichbar', 'success');
        } catch (e) { s3Failed(e, 'S3-Verbindung fehlgeschlagen'); }
        finally { btn.disabled = false; btn.textContent = o; }
    }
    async function uploadToS3(btn) {
        const o = btn.textContent; btn.disabled = true; btn.textContent = 'Lade hoch …';
        try {
            await api.post('/backup/s3');
            toast('In S3 gesichert', 'success'); render();
        } catch (e) { s3Failed(e, 'S3-Upload fehlgeschlagen'); btn.disabled = false; btn.textContent = o; }
    }
    async function restoreFromS3(name) {
        const here = openingHere();
        let key = '';
        let validation = null;
        await formModal({
            title: 'S3-Sicherung validieren',
            submitLabel: 'Validieren',
            fields: [{ name: 'key', label: 'Backup-Schlüssel', type: 'password', required: true }],
            save: async (data) => {
                key = data.key;
                validation = await api.post('/backup/validate-s3', { name, key });
            },
        });
        if (!validation || !here()) return;

        let job = null;
        await formModal({
            title: 'S3-Sicherung wiederherstellen',
            submitLabel: 'Wiederherstellen',
            danger: 'Überschreibt die gesamte Datenbank. Alle aktiven Sitzungen werden danach widerrufen.',
            fields: [{
                name: 'confirm', label: 'Prüfsumme bestätigen', required: true,
                placeholder: validation.confirmation,
                help: 'Gültiges Backup vom ' + (validation.created || '?') + ' mit ' + validation.entries
                    + ' Objekten. Zum Fortfahren exakt „' + validation.confirmation + '“ eingeben.',
            }],
            save: async (data) => {
                if (data.confirm.trim() !== validation.confirmation) {
                    throw new Error('Die Bestätigung stimmt nicht mit der geprüften Sicherung überein');
                }
                try {
                    job = await api.post('/backup/restore-s3', {
                        name, key, confirm: validation.confirmation,
                    });
                } catch (e) {
                    if (e.message === 'reauth_required') {
                        throw new Error('Bitte abmelden, neu anmelden und den Restore innerhalb von zehn Minuten erneut starten.');
                    }
                    throw e;
                }
            },
        });
        if (!job) return;
        const status = el('div', { class: 'card restore-section', role: 'status', 'aria-live': 'polite' },
            'Wiederherstellung wird gestartet …');
        (document.querySelector('.screen-backup') || document.body).append(status);
        await watchRestore(job, status);
    }
    // Expandable user card: name + role/2FA badges in the header; the panel holds a
    // quick password reset, a full edit, and a clearly separated "Gefahrenzone" for
    // the destructive actions (2FA reset, delete) so they can't be mis-tapped.
    function userCard(u) {
        const pid = 'u-panel-' + u.id;
        const isSelf = u.id === state.user.id;
        const initial = (u.username || '?').trim().charAt(0).toUpperCase() || '?';
        const head = el('button', { type: 'button', class: 'u-head tf-toggle', 'aria-expanded': 'false', 'aria-controls': pid },
            el('span', { class: 'u-avatar', 'aria-hidden': 'true' }, initial),
            el('span', { class: 'u-namewrap' },
                // A <span> (not a heading): interactive <button> content may only be
                // phrasing content, so a heading here would be invalid HTML.
                el('span', { class: 'u-name' }, esc(u.username), ' ',
                    el('span', { class: 'badge badge-role' }, ROLE_LABEL[u.role] || u.role),
                    u.totp_enabled ? el('span', { class: 'badge badge-stored badge-ic', title: '2FA aktiv', 'aria-label': '2FA aktiv' }, icon('lock', 12), '2FA') : null,
                    // Gesperrte Konten müssen in der Liste sofort erkennbar sein — sonst
                    // sucht man den fehlenden Zugang beim Passwort statt beim Schalter.
                    u.disabled ? el('span', { class: 'badge badge-cancelled badge-ic', title: 'Zugang gesperrt', 'aria-label': 'Zugang gesperrt' }, icon('power', 12), 'Gesperrt') : null),
                el('span', { class: 'u-sub' }, esc(u.email) || 'keine E-Mail')),
            el('span', { class: 'tf-chev', 'aria-hidden': 'true' }, icon('chevron', 18)));

        // Inline quick password reset (keeps username/email/role untouched).
        const pw = el('input', { type: 'password', id: 'setpw-' + u.id, autocomplete: 'new-password' });
        const setBtn = el('button', { class: 'btn btn-primary' }, icon('key', 15), ' Setzen');
        setBtn.addEventListener('click', async () => {
            if (pw.value.length < 8) { toast('Passwort: mindestens 8 Zeichen', 'error'); pw.focus(); return; }
            setBtn.disabled = true;
            try {
                await api.put('/users/' + u.id, { username: u.username, email: u.email, role: u.role, password: pw.value });
                pw.value = ''; toast('Passwort gesetzt', 'success');
            } catch (e) { toast(e.message, 'error'); }
            setBtn.disabled = false;
        });

        const dz = el('div', { class: 'u-dz-actions' });
        if (u.totp_enabled) dz.append(el('button', { class: 'btn btn-ghost btn-sm', onclick: () => resetUserMfa(u) }, icon('unlock', 15), ' 2FA zurücksetzen'));
        // Sperren steht VOR dem Löschen: es ist die reversible Variante desselben
        // Ziels und erhält im Gegensatz zum Löschen die Urheberschaft auf Belegen.
        if (!isSelf) dz.append(el('button', { class: 'btn btn-ghost btn-sm', onclick: () => toggleUserDisabled(u) },
            icon('power', 15), u.disabled ? ' Zugang entsperren' : ' Zugang sperren'));
        if (!isSelf) dz.append(el('button', { class: 'btn btn-danger btn-sm', onclick: () => delUser(u) }, icon('trash', 15), ' Benutzer löschen'));
        const hasDanger = u.totp_enabled || !isSelf;

        const panel = el('div', { class: 'tf-panel', id: pid },
            el('div', { class: 'u-panel-inner' },
                el('label', { class: 'u-pw-label', for: 'setpw-' + u.id }, 'Neues Passwort'),
                el('div', { class: 'u-pw-row' }, el('div', { class: 'input-affix' }, pw, pwToggleBtn(pw)), setBtn),
                el('button', { class: 'btn btn-ghost btn-sm u-edit', onclick: () => userForm(u) }, icon('edit', 15), ' Name, E-Mail & Rolle'),
                hasDanger ? el('div', { class: 'tf-danger-label' }, icon('alert', 13), 'Gefahrenzone') : null,
                hasDanger ? dz : null));

        const card = el('div', { class: 'card u-card', ...entryOf('/users/' + u.id) }, head, panel);
        panel.inert = true; // collapsed panel: keep its controls out of the tab order
        head.addEventListener('click', () => {
            const open = head.getAttribute('aria-expanded') === 'true';
            head.setAttribute('aria-expanded', String(!open));
            panel.classList.toggle('open', !open);
            panel.inert = open;
        });
        return card;
    }
    // Sperren statt Löschen: ein Löschen nullt die Urheberschaft des Kontos auf
    // Rechnungen, Zahlungen, Stornos und Übergabeprotokollen (API-31).
    async function toggleUserDisabled(u) {
        const off = !u.disabled;
        if (off && !await confirmDialog('Zugang sperren?', `„${u.username}" kann sich danach nicht mehr anmelden; laufende Sitzungen enden sofort. Das Konto und seine Spur im Änderungsprotokoll bleiben erhalten.`, 'Sperren')) return;
        try {
            await api.put('/users/' + u.id, { username: u.username, email: u.email, role: u.role, disabled: off });
            toast(off ? 'Zugang gesperrt' : 'Zugang entsperrt', 'success');
            render();
        } catch (e) { toast(e.message, 'error'); }
    }
    async function resetUserMfa(u) {
        if (!await confirmDialog('2FA zurücksetzen?', `Für „${u.username}" werden TOTP deaktiviert, alle Passkeys und Recovery-Codes gelöscht und alle Sitzungen beendet. Im Passkey-only-Modus ist danach keine Anmeldung mit diesem Konto möglich.`, 'Zurücksetzen')) return;
        try { await api.post('/users/' + u.id + '/reset-2fa'); toast('2FA zurückgesetzt', 'success'); render(); }
        catch (e) { toast(e.message, 'error'); }
    }
    async function userForm(existing) {
        await formModal({
            title: existing ? 'Benutzer bearbeiten' : 'Neuer Benutzer',
            fields: [
                { name: 'username', label: 'Benutzername', required: !existing, value: existing?.username },
                { name: 'email', label: 'E-Mail', type: 'email', value: existing?.email },
                { name: 'password', label: existing ? 'Neues Passwort (optional)' : 'Passwort', type: 'password', required: !existing, minLength: 8, help: 'Mindestens 8 Zeichen.', optional: existing ? 'Passwort ändern' : null },
                { name: 'role', label: 'Rolle', type: 'select', value: existing?.role || 'editor', options: Object.entries(ROLE_LABEL).map(([v, l]) => ({ value: v, label: l })) },
            ],
            save: async (data) => {
                const payload = { username: data.username, email: data.email, role: data.role, password: data.password };
                existing ? await api.put('/users/' + existing.id, payload) : await api.post('/users', payload);
                toast('Benutzer gespeichert', 'success'); render();
            },
        });
    }
    function delUser(u) { deleteWithUndo('Benutzer löschen?', `„${u.username}“ wird gelöscht. Zugang, Sitzungen und Passkeys entfallen sofort; erstellte Rechnungen, Zahlungen und Protokolle bleiben erhalten, verlieren aber die Namenszuordnung.`, '/users/' + u.id, () => render()); }

    // ================= AUDIT (admin) =================
    const AUDIT_ACTIONS = { create: 'Erstellt', update: 'Geändert', delete: 'Gelöscht', login: 'Login', logout: 'Logout', revoke: 'Widerrufen', backup: 'Backup', backup_failed: 'Backup fehlgeschlagen', restore: 'Wiederherstellung', remind: 'Mahnung', import: 'Import', security: 'Sicherheit', export: 'Export' };
    // Muss die im Backend verwendeten entity-Werte abdecken, sonst lässt sich ein
    // Ereignis zwar protokollieren, aber im Filter nicht mehr auswählen.
    const AUDIT_ENTITIES = { mail_outbox: 'Mail', person: 'Person', vehicle: 'Gefährt', category: 'Tarif', service_type: 'Dienst', charge: 'Zusatzkosten', payment: 'Zahlung', invoice: 'Rechnung', billing: 'Rechnungs-Einstellungen', user: 'Benutzer', photo: 'Foto', passkey: 'Passkey', flatrate: 'Pauschale', recurring_charge: 'Wiederkehrende Kosten', spot: 'Stellplatz', hall: 'Halle', garage: 'Garage', handover: 'Übergabe', handover_template: 'Übergabevorlage', 'portal-link': 'Self-Service-Link', planner_icon: 'Planer-Symbol', wall_template: 'Wandvorlage', backup_settings: 'Backup-Einstellungen', system: 'System', audit_log: 'Audit-Log', service_task: 'Serviceaufgabe', service_task_log: 'Service erledigt', access_medium: 'Zugangsmittel', access_loan: 'Schlüsselausgabe', deposit: 'Kaution', bank_transaction: 'Kontobuchung', contract_template: 'Vertragsvorlage', contract_acceptance: 'Vertragsannahme', cpi: 'VPI', csv: 'CSV-Export', tax_export: 'Steuerunterlagen', backup: 'Sicherung' };

    function fmtAuditVal(x) {
        if (x === null || x === undefined || x === '') return '∅';
        if (typeof x === 'boolean') return x ? 'ja' : 'nein';
        if (typeof x === 'object') return JSON.stringify(x);
        return String(x);
    }
    function auditChangesEl(changes) {
        const box = el('div', { class: 'audit-changes' });
        for (const [field, v] of Object.entries(changes)) {
            box.append(el('div', { class: 'audit-change' },
                el('span', { class: 'audit-field' }, field),
                el('span', { class: 'audit-old' }, fmtAuditVal(v && v.old)),
                el('span', { class: 'audit-arrow' }, '→'),
                el('span', { class: 'audit-new' }, fmtAuditVal(v && v.new))));
        }
        return box;
    }
    function auditItem(a) {
        const head = `${AUDIT_ACTIONS[a.action] || a.action} · ${AUDIT_ENTITIES[a.entity] || a.entity}` + (a.summary ? ' — ' + a.summary : '');
        const li = el('li', {},
            el('div', {}, el('strong', {}, esc(a.username || 'System')), ' · ' + esc(head)),
            el('div', { class: 't-time' }, fmtDateTime(a.created_at)));
        if (a.changes && Object.keys(a.changes).length) li.append(auditChangesEl(a.changes));
        return li;
    }
    // E-Mail-Versandprotokoll (Hundert 86): "Hat der Kunde die Mahnung bekommen?"
    // hat eine Anlaufstelle — jeder Versuch, Erfolg wie Fehlschlag, mit Grund.
    async function showMailLog() {
        const here = openingHere();
        let entries = [], queue = [];
        try { [entries, queue] = await Promise.all([api.get('/mail-log'), api.get('/mail-outbox').catch(() => [])]); } catch (e) { toast(e.message, 'error'); return; }
        if (!here()) return;
        contentModal('E-Mail-Versand', (body, close) => {
            // Warteschlange (Ausbau 36): was noch wartet oder fehlgeschlagen ist, zuerst.
            const open = (queue || []).filter((m) => m.status !== 'sent' || m.needs_review);
            if (open.length) {
                body.append(el('h4', { style: 'margin:.2rem 0 .4rem' }, 'Warteschlange'));
                open.forEach((m) => body.append(el('div', { class: 'card' }, outboxRow(m))));
                body.append(el('h4', { style: 'margin:1rem 0 .4rem' }, 'Protokoll'));
            }
            if (!entries.length) { body.append(el('p', { class: 'muted' }, 'Noch kein Versand protokolliert.')); return; }
            // Sagen, wenn es mehr gibt als hier steht. Der Server liefert ohne Angabe die
            // neuesten 200 (pageParams in mail_log.go), dieses Fenster hat aber weder
            // Seitenblaetterung noch Hinweis — und das Betreiberhandbuch verspricht
            // "jeder Versuch mit SMTP-Diagnose". Ab Eintrag 201 stimmte das nicht mehr,
            // und zwar unsichtbar: wer den aeltesten Fehlversuch suchte, sah schlicht
            // ein Ende. Die Zahl liegt bereits vor — der Handler schickt X-Total-Count,
            // api.get legt sie in totalCounts ab; sie wurde nur nie angezeigt. Gleiche
            // Aussageform wie die Kuerzungszeile der Listen (mountList).
            const total = totalFor('/mail-log');
            if (Number.isFinite(total) && total > entries.length) {
                body.append(el('p', { class: 'muted' },
                    'Es werden die neuesten ' + entries.length + ' von ' + total + ' Versandversuchen angezeigt.'));
            }
            entries.forEach((m) => {
                body.append(el('div', { class: 'card pay-row' },
                    el('div', { class: 'pay-main' },
                        el('div', { class: 'pay-method' }, esc(m.subject), ' ',
                            m.ok ? el('span', { class: 'badge badge-stored' }, 'gesendet')
                                : el('span', { class: 'badge badge-cancelled', title: m.error || '' }, 'fehlgeschlagen')),
                        el('div', { class: 'pay-date' }, fmtDateTime(m.sent_at) + ' · an ' + esc(m.recipients)
                            + (m.error ? ' · ' + esc(m.error) : ''))))); 
            });
        });
    }

    routes.audit = async (page) => {
        if (!isAdmin()) { page.innerHTML = ''; page.append(emptyState('settings', 'Nur für Administratoren.')); return; }
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' }, el('button', { class: 'back-btn', onclick: () => navigate('dashboard') }, '‹'), el('h2', { style: 'margin:0;flex:1' }, 'Audit-Log'),
            // Revisionssicherer Export (Hundert 43): JSONL mit SHA-256-Hashkette —
            // jede Zeile versiegelt alle vorigen, prüfbar ohne Parkrr.
            el('a', { class: 'btn btn-ghost btn-sm', href: '/api/audit/export', download: '', title: 'Vollständiger Export mit SHA-256-Hashkette (JSONL)' }, icon('download', 15), ' Revisionsexport'),
            el('button', { class: 'btn btn-ghost btn-sm', onclick: () => showMailLog(), title: 'Jeder E-Mail-Versuch mit Empfänger, Betreff und Ausgang' }, icon('mail', 15), ' E-Mail-Versand')));

        const q = { text: '', action: '', entity: '', from: '', to: '', offset: 0, limit: 50 };
        const search = el('input', { type: 'search', placeholder: 'Suchen (Benutzer, Beschreibung)…', 'aria-label': 'Audit-Log durchsuchen' });
        const optionList = (map, allLabel) => [el('option', { value: '' }, allLabel), ...Object.entries(map).map(([v, l]) => el('option', { value: v }, l))];
        const actSel = el('select', { 'aria-label': 'Aktion filtern' }, ...optionList(AUDIT_ACTIONS, 'Alle Aktionen'));
        const entSel = el('select', { 'aria-label': 'Objekt filtern' }, ...optionList(AUDIT_ENTITIES, 'Alle Objekte'));
        const fromIn = el('input', { type: 'date', 'aria-label': 'Von-Datum', title: 'Von' });
        const toIn = el('input', { type: 'date', 'aria-label': 'Bis-Datum', title: 'Bis' });
        const advancedFilters = el('details', { class: 'form-disclosure audit-advanced' },
            el('summary', {}, 'Aktion, Objekt & Zeitraum filtern'),
            el('div', { class: 'audit-filter-row' }, actSel, entSel),
            el('div', { class: 'audit-filter-row' },
                el('label', {}, 'Von', fromIn), el('label', {}, 'Bis', toIn)));
        page.append(el('div', { class: 'card audit-filters' }, search, advancedFilters));

        // Aktive Filter als Chips (Audit-Befund 3): sobald die Filterkarte aus dem
        // Bild scrollt, war bisher unsichtbar, WAS gerade filtert. Jeder Chip räumt
        // per ✕ genau sein Steuerelement — derselbe Weg, den das Element selbst
        // gegangen wäre, keine zweite Filterlogik.
        const chipsBar = el('div', { class: 'audit-chips' });
        page.append(chipsBar);
        const renderChips = () => {
            chipsBar.innerHTML = '';
            // Das Label wandert unverändert ins aria-Label (das Freitext-Label
            // bringt seine Anführungszeichen selbst mit — nicht doppelt wickeln).
            // Nach dem Entfernen wandert der Fokus auf das zugehörige Filterfeld,
            // sonst fällt er mit dem zerstörten Knopf auf <body> zurück.
            const mk = (label, clear, focusEl) => el('span', { class: 'audit-chip' }, label,
                el('button', { type: 'button', 'aria-label': 'Filter ' + label + ' entfernen',
                    onclick: () => { clear(); revealFormField(focusEl); focusEl.focus(); } }, icon('close', 14)));
            if (q.text) chipsBar.append(mk('„' + q.text + '“', () => { search.value = ''; q.text = ''; apply(); }, search));
            if (q.action) chipsBar.append(mk('Aktion: ' + (AUDIT_ACTIONS[q.action] || q.action), () => { actSel.value = ''; q.action = ''; apply(); }, actSel));
            if (q.entity) chipsBar.append(mk('Objekt: ' + (AUDIT_ENTITIES[q.entity] || q.entity), () => { entSel.value = ''; q.entity = ''; apply(); }, entSel));
            if (q.from) chipsBar.append(mk('ab ' + fmtDate(q.from), () => { fromIn.value = ''; q.from = ''; apply(); }, fromIn));
            if (q.to) chipsBar.append(mk('bis ' + fmtDate(q.to), () => { toIn.value = ''; q.to = ''; apply(); }, toIn));
            chipsBar.hidden = !chipsBar.children.length;
        };
        const apply = () => { renderChips(); load(true); };

        const loadStatus = el('p', { class: 'list-summary', role: 'status', 'aria-live': 'polite' });
        page.append(loadStatus);
        const ul = el('ul', { class: 'timeline' });
        page.append(el('div', { class: 'card' }, ul));
        const moreBtn = el('button', { class: 'btn btn-ghost btn-block', onclick: () => load(false) }, 'Mehr laden');
        moreBtn.hidden = true;
        page.append(moreBtn);

        // Gruppenschlüssel ist der lokale KALENDERTAG, nicht das Anzeigelabel: das
        // Label trägt (im laufenden Jahr) kein Jahr, also wäre „Mo., 18. August"
        // 2025 und 2026 derselbe Schlüssel — Einträge verschiedener Jahre
        // verschmölzen unter einer Überschrift. „Gestern" über setDate statt
        // now − 86400s, sonst kippt das Label an den beiden DST-Tagen.
        const DAY_FMT = new Intl.DateTimeFormat('de-AT', { weekday: 'short', day: 'numeric', month: 'long' });
        const DAY_FMT_Y = new Intl.DateTimeFormat('de-AT', { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' });
        const dayKey = (d) => d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate();
        let lastDay = null;
        // Läuft eine ältere Antwort nach einem Filterwechsel ein, würde sie unter
        // die frische Liste gemischt (falsche Tagesköpfe, verschobenes offset) —
        // dieselbe Sequenznummer wie in der Befehlspalette macht sie wirkungslos.
        let loadSeq = 0;
        async function load(reset) {
            const seq = ++loadSeq;
            if (reset) { q.offset = 0; ul.innerHTML = ''; lastDay = null; }
            const p = new URLSearchParams({ limit: String(q.limit), offset: String(q.offset) });
            if (q.text) p.set('q', q.text);
            if (q.action) p.set('action', q.action);
            if (q.entity) p.set('entity', q.entity);
            if (q.from) p.set('from', q.from);
            if (q.to) p.set('to', q.to);
            let entries = [], loadErr = null;
            loadStatus.textContent = 'Änderungen werden geladen …';
            ul.setAttribute('aria-busy', 'true');
            moreBtn.disabled = true;
            try { entries = await api.get('/audit?' + p.toString()); }
            catch (e) { loadErr = e; }
            if (seq !== loadSeq) return;
            moreBtn.disabled = false; ul.setAttribute('aria-busy', 'false');
            // Ein Netz-/Serverfehler ist von "keine weiteren Einträge" unterscheidbar:
            // Fehler melden und den Knopf sichtbar lassen, damit ein Retry möglich
            // bleibt (Hundert UX-57). Vorher verschwand der Knopf kommentarlos.
            if (loadErr) {
                if (loadErr.status === 401) return; // handle() meldet ab, falls die Sitzung wirklich weg ist
                loadStatus.textContent = 'Änderungen konnten nicht geladen werden. Bitte erneut versuchen.';
                moreBtn.textContent = 'Erneut versuchen'; moreBtn.hidden = false;
                return;
            }
            entries = entries || [];
            moreBtn.textContent = 'Mehr laden';
            const now = new Date();
            const yest = new Date(now); yest.setDate(now.getDate() - 1);
            const heute = dayKey(now), gestern = dayKey(yest);
            for (const a of entries) {
                const d = new Date(a.created_at);
                const day = dayKey(d);
                if (day !== lastDay) {
                    lastDay = day;
                    const label = d.getFullYear() === now.getFullYear() ? DAY_FMT.format(d) : DAY_FMT_Y.format(d);
                    ul.append(el('li', { class: 't-day' }, day === heute ? 'Heute · ' + label : (day === gestern ? 'Gestern · ' + label : label)));
                }
                ul.append(auditItem(a));
            }
            q.offset += entries.length;
            loadStatus.textContent = q.offset ? q.offset + (q.offset === 1 ? ' Änderung geladen' : ' Änderungen geladen') : 'Keine Änderungen für diese Auswahl.';
            moreBtn.hidden = entries.length < q.limit;
            if (!ul.children.length) ul.append(el('li', { class: 'muted' }, 'Keine Einträge.'));
        }
        let t;
        search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { q.text = search.value.trim(); apply(); }, 300); });
        actSel.addEventListener('change', () => { q.action = actSel.value; apply(); });
        entSel.addEventListener('change', () => { q.entity = entSel.value; apply(); });
        fromIn.addEventListener('change', () => { q.from = fromIn.value; apply(); });
        toIn.addEventListener('change', () => { q.to = toIn.value; apply(); });
        renderChips();
        load(true);
    };

    // ================= SETTINGS (profile / 2FA / sessions) =================
    // Kalender-Abo (Ausbau 10): Abholungen, Einlagerungen und Abholwünsche im eigenen
    // Kalender. Die Adresse ist ein Schlüssel; sie wird nur einmal angezeigt.
    function calendarFeedCard() {
        const card = el('div', { class: 'card cal-feed' }, el('h3', {}, 'Kalender-Abo'));
        const body = el('div', {});
        card.append(el('p', { class: 'card-meta' }, 'Abholungen, Einlagerungen und Abholwünsche als Abo in Google, Apple oder Outlook. Ohne Namen und Beträge; nur Gefährt, Kennzeichen und Halle.'), body);
        const showUrl = (url) => {
            body.innerHTML = '';
            const input = el('input', { class: 'cal-feed-url', type: 'text', readonly: true, value: url, 'aria-label': 'Abo-Adresse' });
            body.append(el('div', { class: 'cal-feed-row' }, input,
                el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => copyToClipboard(url, 'Abo-Adresse kopiert') }, 'Kopieren')),
            el('p', { class: 'card-meta' }, 'Diese Adresse wird nur jetzt angezeigt. Wer sie kennt, sieht die Termine; bei Verlust einfach neu erzeugen. Ein Passwortwechsel und „Andere Sitzungen abmelden“ widerrufen sie.'));
            input.addEventListener('focus', () => input.select());
        };
        const draw = (st) => {
            body.innerHTML = '';
            const create = async (replace) => {
                if (replace && !await confirmDialog('Neue Abo-Adresse?', 'Die bisherige Adresse wird sofort ungültig. Kalender, die sie nutzen, bekommen keine Termine mehr.', 'Neu erzeugen', { tone: 'neutral' })) return;
                try { const res = await api.post('/calendar/feed'); showUrl(res.url); toast('Abo-Adresse erzeugt', 'success'); }
                catch (e) { toast(e.message || 'Abo konnte nicht erzeugt werden', 'error'); }
            };
            if (!st || !st.active) {
                body.append(el('button', { class: 'btn btn-ghost btn-block', type: 'button', onclick: () => create(false) }, 'Abo-Adresse erzeugen'));
                return;
            }
            body.append(el('div', { class: 'balance' }, el('span', {}, 'Aktiv seit'), el('span', {}, fmtDate(st.created_at))),
                el('div', { class: 'btn-row', style: 'flex-wrap:wrap;gap:.5rem;margin-top:.6rem' },
                    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => create(true) }, 'Neue Adresse'),
                    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async () => {
                        if (!await confirmDialog('Kalender-Abo widerrufen?', 'Die Abo-Adresse wird ungültig; Kalender zeigen danach keine Parkrr-Termine mehr.', 'Widerrufen')) return;
                        try { await api.del('/calendar/feed'); toast('Kalender-Abo widerrufen', 'success'); draw({ active: false }); }
                        catch (e) { toast(e.message || 'Widerrufen fehlgeschlagen', 'error'); }
                    } }, 'Widerrufen')));
        };
        body.append(el('p', { class: 'card-meta' }, 'Lädt …'));
        api.get('/calendar/feed').then(draw).catch(() => { body.innerHTML = ''; body.append(el('p', { class: 'card-meta' }, 'Status konnte nicht geladen werden.')); });
        return card;
    }

    // Abholzeitfenster (Ausbau 23): wöchentliche Fenster für Abholtermine im Portal.
    const WEEKDAYS = ['Montag', 'Dienstag', 'Mittwoch', 'Donnerstag', 'Freitag', 'Samstag', 'Sonntag'];
    const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    const toMin = (v) => { const [h, mm] = String(v || '').split(':').map(Number); return Number.isFinite(h) && Number.isFinite(mm) ? h * 60 + mm : NaN; };
    function pickupWindowsCard() {
        const card = el('div', { class: 'card pickup-windows' }, el('h3', {}, 'Abholzeitfenster'),
            el('p', { class: 'card-meta' }, 'Sind Fenster festgelegt, wählen Kunden im Portal einen freien Zeitpunkt statt nur eines Datums. Ohne Fenster bleibt es beim Wunschdatum.'));
        const list = el('div', { class: 'pw-list' });
        const fb = el('p', { class: 'mail-feedback', role: 'status', 'aria-live': 'polite' });
        let rows = [];
        const draw = () => {
            list.innerHTML = '';
            if (!rows.length) list.append(el('p', { class: 'muted' }, 'Noch keine Fenster.'));
            rows.forEach((w, i) => {
                const n = (k) => 'pw_' + i + '_' + k;
                const day = el('select', { id: n('day'), 'aria-label': 'Wochentag' }, ...WEEKDAYS.map((d, k) => el('option', { value: k + 1, selected: w.weekday === k + 1 }, d)));
                const from = el('input', { type: 'time', id: n('from'), value: hhmm(w.start_min), 'aria-label': 'Von' });
                const to = el('input', { type: 'time', id: n('to'), value: hhmm(w.end_min), 'aria-label': 'Bis' });
                const step = el('select', { id: n('step'), 'aria-label': 'Schritt' }, ...[15, 20, 30, 45, 60].map((m) => el('option', { value: m, selected: w.slot_min === m }, m + ' min')));
                const cap = el('input', { type: 'number', id: n('cap'), min: '1', max: '20', value: w.capacity, 'aria-label': 'Abholungen je Zeitpunkt' });
                day.onchange = () => { w.weekday = Number(day.value); };
                from.onchange = () => { w.start_min = toMin(from.value); };
                to.onchange = () => { w.end_min = toMin(to.value); };
                step.onchange = () => { w.slot_min = Number(step.value); };
                cap.onchange = () => { w.capacity = Number(cap.value) || 1; };
                list.append(el('div', { class: 'pw-row' }, day, from, el('span', { 'aria-hidden': 'true' }, 'bis'), to, step, cap,
                    el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-label': 'Fenster entfernen', onclick: () => { rows.splice(i, 1); draw(); } }, icon('trash', 15))));
            });
        };
        // Gespeichert wird die ganze Liste. Beide Knöpfe warten deshalb auf die vorhandenen Fenster.
        const add = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', disabled: true, onclick: () => { rows.push({ weekday: 6, start_min: 540, end_min: 720, slot_min: 30, capacity: 2 }); draw(); } }, '+ Fenster');
        const save = el('button', { class: 'btn btn-primary btn-sm', type: 'button', disabled: true }, 'Fenster speichern');
        save.addEventListener('click', async () => {
            save.disabled = true; fb.textContent = '';
            try { rows = (await api.put('/pickup-windows', rows)) || []; draw(); fb.textContent = 'Gespeichert.'; toast('Abholzeitfenster gespeichert', 'success'); }
            catch (e) { fb.textContent = 'Nicht gespeichert: ' + e.message; }
            finally { save.disabled = false; }
        });
        card.append(list, el('div', { class: 'btn-row', style: 'gap:.5rem;flex-wrap:wrap;margin-top:.5rem' }, add, save), fb);
        const load = async () => {
            try { rows = (await api.get('/pickup-windows')) || []; draw(); add.disabled = false; save.disabled = false; }
            catch (e) { list.replaceChildren(notLoaded('Die Liste konnte nicht geladen werden.', load)); }
        };
        load();
        return card;
    }

    routes.settings = async (page) => {
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' }, el('button', { class: 'back-btn', onclick: () => navigate('dashboard') }, '‹'), el('h2', { style: 'margin:0' }, 'Einstellungen')));

        const colA = el('div', { class: 'set-col' });
        const colB = el('div', { class: 'set-col' });
        page.append(el('div', { class: 'set-grid' }, colA, colB));

        // account
        colA.append(el('div', { class: 'card' }, el('h3', {}, 'Dein Konto'),
            el('div', { class: 'balance' }, el('span', {}, 'Angemeldet als'), el('strong', {}, esc(state.user.username))),
            el('div', { class: 'balance' }, el('span', {}, 'Rolle'), el('span', {}, ROLE_LABEL[state.user.role] || state.user.role)),
            el('button', { class: 'btn btn-ghost btn-block', style: 'margin-top:.7rem', onclick: changePasswordForm }, 'Passwort ändern')));

        // 2FA — header (icon + title + status badge), then body per state.
        const twoFA = el('div', { class: 'card tf' });
        const tfHead = (badge) => el('div', { class: 'tf-head' },
            el('span', { class: 'tf-head-ic' }, icon('lock', 22)),
            el('h3', {}, 'Zwei-Faktor'), badge);
        if (state.user.totp_enabled) {
            let remaining = null;
            try { remaining = (await api.get('/auth/2fa/backup-codes')).remaining; } catch { /* ignore */ }
            const low = remaining != null && remaining <= 2;
            twoFA.append(tfHead(el('span', { class: 'badge badge-stored tf-status' }, '✓ Aktiv')));
            twoFA.append(el('p', { class: 'tf-desc' }, 'Beim Anmelden brauchst du zusätzlich den 6-stelligen Code deiner Authenticator-App (oder einen Wiederherstellungscode).'));

            // Recovery-codes row: click to reveal the regenerate panel below
            const recToggle = el('button', { type: 'button', class: 'tf-item tf-toggle', 'aria-expanded': 'false', 'aria-controls': 'tf-regen-panel' },
                el('span', { class: 'tf-item-ic' }, icon('key', 18)),
                el('div', { class: 'tf-item-txt' },
                    el('div', { class: 'tf-item-title' }, 'Wiederherstellungscodes'),
                    el('div', { class: 'tf-item-sub' }, 'Ersatzcodes für den Notfall')),
                el('span', { class: 'badge ' + (low ? 'badge-ended' : 'badge-cat') },
                    remaining != null ? `${remaining} übrig` : '–'),
                el('span', { class: 'tf-chev', 'aria-hidden': 'true' }, icon('chevron', 18)));
            twoFA.append(recToggle);
            if (low) twoFA.append(el('p', { class: 'form-error', style: 'margin:.4rem 0 0' }, 'Wenige Codes übrig – bitte neu erstellen.'));

            // Collapsible regenerate panel: confirm password, then create new codes
            const regenPw = el('input', { id: 'tf-regen-pw', type: 'password', autocomplete: 'current-password' });
            const regenBtn = el('button', { class: 'btn btn-primary btn-block' }, 'Neue Codes erstellen');
            const regenPanel = el('div', { class: 'tf-panel', id: 'tf-regen-panel', role: 'region', 'aria-label': 'Neue Codes erstellen' },
                el('div', { class: 'tf-action' },
                    el('label', { class: 'tf-action-label', for: 'tf-regen-pw' }, 'Passwort bestätigen ', el('span', { class: 'req', 'aria-hidden': 'true' }, '*')),
                    el('div', { class: 'input-affix' }, regenPw, pwToggleBtn(regenPw)),
                    regenBtn));
            twoFA.append(regenPanel);
            regenPanel.inert = true; // collapsed panel: keep its controls out of the tab order
            let regenFocusTimer = null;
            recToggle.addEventListener('click', () => {
                const open = recToggle.getAttribute('aria-expanded') === 'true';
                recToggle.setAttribute('aria-expanded', String(!open));
                regenPanel.classList.toggle('open', !open);
                regenPanel.inert = open; // interactive only while expanded
                clearTimeout(regenFocusTimer);
                if (!open) regenFocusTimer = setTimeout(() => {
                    if (recToggle.getAttribute('aria-expanded') === 'true') regenPw.focus();
                }, 160);
            });
            regenBtn.addEventListener('click', async () => {
                if (!regenPw.value) { toast('Bitte Passwort eingeben', 'error'); regenPw.focus(); return; }
                regenBtn.disabled = true;
                try {
                    const res = await api.post('/auth/2fa/backup-codes/regenerate', { password: regenPw.value });
                    regenPw.value = '';
                    toast('Neue Recovery-Codes erstellt', 'success');
                    showBackupCodes(res.backup_codes || []);
                } catch (e) { toast(e.message, 'error'); regenBtn.disabled = false; }
            });

            // Danger zone
            twoFA.append(el('div', { class: 'tf-danger-label' }, icon('alert', 13), 'Gefahrenzone'));
            twoFA.append(el('button', { type: 'button', class: 'tf-danger-row', onclick: disable2FA },
                el('span', { class: 'tf-item-ic' }, icon('power', 18)),
                el('div', { class: 'tf-item-txt' },
                    el('div', { class: 'tf-item-title' }, '2FA deaktivieren'),
                    el('div', { class: 'tf-item-sub' }, 'Entfernt den zweiten Faktor von deinem Konto')),
                el('span', { class: 'tf-chev', 'aria-hidden': 'true' }, icon('chevron', 18))));
        } else {
            twoFA.append(tfHead(el('span', { class: 'badge badge-cat tf-status' }, 'Inaktiv')));
            twoFA.append(el('p', { class: 'tf-desc' }, 'Schütze dein Konto mit einer Authenticator-App: beim Anmelden ist dann zusätzlich ein 6-stelliger Code nötig.'));
            twoFA.append(el('button', { class: 'btn btn-primary btn-block', onclick: (e) => { const btn = e.currentTarget; btn.disabled = true; setup2FA().finally(() => { btn.disabled = false; }); } }, '2FA einrichten'));
        }
        colA.append(twoFA);

        // passkeys
        if (state.capabilities.passkeys && webauthnSupported()) {
            colB.append(passkeysCard());
        }

        // sessions
        const sessCard = el('div', { class: 'card' });
        sessCard.append(el('div', { class: 'page-head' }, el('h3', {}, 'Aktive Sitzungen'),
            el('button', { class: 'btn btn-ghost btn-sm', onclick: revokeOthers }, 'Andere abmelden')));
        const sessionBody = el('div', { role: 'status' }, 'Sitzungen werden geladen …');
        sessCard.append(sessionBody); colB.append(sessCard);
        let sessions;
        try { sessions = (await api.get('/auth/sessions')) || []; }
        catch (err) {
            if (err.status === 401) throw err; // Preserve the route's expired-session logout.
            sessionBody.replaceChildren(el('p', { class: 'muted' }, 'Sitzungen konnten nicht geladen werden.'),
                el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: () => render() }, 'Erneut versuchen'));
            sessions = null;
        }
        if (sessions) sessionBody.replaceChildren();
        if (sessions && !sessions.length) sessionBody.append(el('p', { class: 'muted' }, 'Keine Sitzungen verfügbar.'));
        for (const s of sessions || []) {
            sessionBody.append(el('div', { class: 'balance' },
                el('div', {}, el('div', {}, esc(shortUA(s.user_agent)), s.current ? el('span', { class: 'badge badge-stored', style: 'margin-left:.4rem' }, 'aktuell') : null),
                    el('div', { class: 't-time' }, (s.ip || '?') + ' · zuletzt ' + fmtDateTime(s.last_seen))),
                s.current ? null : el('button', { class: 'btn btn-ghost btn-sm', onclick: () => revokeSession(s.token) }, 'Abmelden')));
        }
        colB.append(calendarFeedCard());
        if (canManage()) colB.append(pickupWindowsCard());
        if (isAdmin()) colB.append(contractTemplateCard());
        if (canManage()) colB.append(el('div', { class: 'card template-links' }, el('h3', {}, 'Arbeitsvorlagen'),
            el('a', { href: '#/handover-templates' }, 'Übergabeprotokolle', el('span', { 'aria-hidden': 'true' }, '›'))));
        if (isAdmin()) {
            try {
                const readiness = await api.get('/admin/readiness');
                const checklist = readinessChecklist(readiness);
                if (checklist) colB.append(checklist);
            } catch (error) {
                colB.append(el('div', { class: 'load-notice', role: 'status' }, 'Betriebsbereitschaft konnte nicht geprüft werden.'));
            }
        }
        if (isAdmin()) colB.append(el('div', { class: 'card admin-links' }, el('h3', {}, 'Betrieb verwalten'),
            ...[['users', 'Benutzer'], ['billing', 'Rechnungs-Einstellungen'], ['backup', 'Backup'], ['audit', 'Audit-Log']]
                .map(([route, label]) => el('a', { href: '#/' + route }, label, el('span', { 'aria-hidden': 'true' }, '›')))));
    };
    function shortUA(ua) {
        if (!ua) return 'Unbekanntes Gerät';
        if (/iphone|ipad|ios/i.test(ua)) return 'iOS-Gerät';
        if (/android/i.test(ua)) return 'Android-Gerät';
        if (/edg/i.test(ua)) return 'Edge';
        if (/chrome/i.test(ua)) return 'Chrome';
        if (/firefox/i.test(ua)) return 'Firefox';
        if (/safari/i.test(ua)) return 'Safari';
        return ua.slice(0, 40);
    }
    async function changePasswordForm() {
        await formModal({
            title: 'Passwort ändern', submitLabel: 'Ändern',
            fields: [
                { name: 'current_password', label: 'Aktuelles Passwort', type: 'password', required: true },
                { name: 'new_password', label: 'Neues Passwort', type: 'password', required: true, minLength: 8, help: 'Mindestens 8 Zeichen. Ein Kalender-Abo wird dabei widerrufen und muss neu erzeugt werden.' },
                { name: 'confirm_password', label: 'Neues Passwort bestätigen', type: 'password', required: true },
            ],
            // Live-check that both new-password entries match; block submit on a
            // mismatch so a typo can't set an unknown password (lockout).
            onRender: (body) => {
                const np = body.querySelector('#f_new_password');
                const cp = body.querySelector('#f_confirm_password');
                const err = body.querySelector('#err_confirm_password');
                const check = () => {
                    const mismatch = cp.value.length > 0 && np.value !== cp.value;
                    if (err) { err.textContent = mismatch ? 'Passwörter stimmen nicht überein' : ''; err.hidden = !mismatch; }
                    cp.setAttribute('aria-invalid', mismatch ? 'true' : 'false');
                    $('#modal-submit').disabled = mismatch;
                };
                np.addEventListener('input', check);
                cp.addEventListener('input', check);
            },
            save: async (data) => {
                await api.post('/auth/change-password', { current_password: data.current_password, new_password: data.new_password });
                toast('Passwort geändert', 'success');
                // Der Wechsel widerruft das Kalender-Abo: die Karte neu laden, damit keine
                // ungültige Adresse mehr zum Kopieren dasteht.
                render();
            },
        });
    }
    async function setup2FA() {
        const here = openingHere();
        let info, codes = null, tried = false;
        // Eingeschaltet kann sie sein, ohne dass die Seite es weiß: in einem anderen Tab, oder die Antwort ging verloren.
        // Welcher Fehler dann kam, sagt darüber nichts: ein Gateway, das aufgab, ein zweiter Versuch ohne Netz.
        const recheck = async () => {
            let me;
            try { me = await api.get('/auth/me'); } catch { return; } // die Seite bleibt, wie sie ist
            if (!me.totp_enabled || !state.user || state.user.totp_enabled) return;
            state.user.totp_enabled = true; render();
            if (tried) toast('Zwei-Faktor ist aktiviert. Fehlen die Backup-Codes, bitte neue erstellen.', 'warn');
        };
        try { info = await api.post('/auth/2fa/setup'); }
        catch (e) { toast(e.message, 'error'); if (e.status === 409) recheck(); return; }
        // Mit save bleibt der Dialog bei einem falschen Code oder Passwort stehen, samt dem QR-Code: Den kennt die App
        // schon, ein neuer wäre dort ein zweiter Eintrag. Das Passwort verlangt der Server nur, wenn die Anmeldung
        // länger her ist, und erst dann ist das Feld da.
        let password;
        if (!here()) return;
        await formModal({
            title: '2FA einrichten', submitLabel: 'Aktivieren',
            fields: [{ name: 'code', label: '6-stelligen Code aus der App eingeben', placeholder: '123456', required: true, minLength: 6 },
                { name: 'password', label: 'Kontopasswort', type: 'password', required: true, help: 'Zur Sicherheit, weil die Anmeldung schon etwas her ist.' }],
            onRender: (body) => {
                const code = $('#f_code', body), label = $('label[for="f_code"]', body);
                code.inputMode = 'numeric'; code.autocomplete = 'one-time-code'; code.maxLength = 7; // „123 456“
                code.autofocus = matchMedia('(pointer: fine)').matches; // am Telefon schöbe die Tastatur den QR-Code aus dem Bild
                password = $('#f_password', body);
                password.autocomplete = 'current-password';
                password.disabled = password.closest('.form-field').hidden = true;
                $('.form-grid', body).before(
                    el('div', { class: 'setup-step' }, el('span', { class: 'step-n' }, '1'),
                        el('div', {}, el('div', {}, 'In der Authenticator-App scannen'),
                            el('div', { class: 'field-hint' }, 'oder das Secret manuell eintragen'))),
                    el('div', { class: 'qr-box' }, el('img', { src: info.qr, alt: 'QR-Code für die Authenticator-App' })),
                    el('div', { class: 'secret secret-copy', style: 'margin-bottom:.9rem' }, el('span', {}, info.secret),
                        el('button', { class: 'linkbtn', onclick: () => copyToClipboard(info.secret, 'Secret kopiert') }, 'Kopieren')));
                const step = el('div', { class: 'setup-step', style: 'margin:0' }, el('span', { class: 'step-n' }, '2'));
                label.before(step);
                step.append(label);
                label.style.margin = 0;
            },
            save: async (data) => {
                tried = true;
                try {
                    const res = await api.post('/auth/2fa/enable', { code: data.code.replace(/\s/g, ''), password: data.password, setup_id: info.setup_id });
                    codes = res.backup_codes || [];
                } catch (e) {
                    if (e.message === 'reauth_required') {
                        password.disabled = password.closest('.form-field').hidden = false;
                        throw Object.assign(new Error(''), { field: 'password' });
                    }
                    throw Object.assign(e, { field: e.status === 400 ? 'code' : e.status === 403 && !password.disabled ? 'password' : null });
                }
            },
        });
        if (!codes) { if (tried && state.user) await recheck(); return; }
        toast('2FA aktiviert', 'success');
        state.user.totp_enabled = true;
        showBackupCodes(codes);
    }
    // Show one-time backup/recovery codes once, with copy & download. "Erledigt"
    // is gated behind an explicit acknowledgement so the codes — shown only now —
    // can't be dismissed by an accidental tap.
    function showBackupCodes(codes) {
        let chk; // acknowledgement checkbox — gates every dismissal path
        contentModal('Backup-Codes', (body, close) => {
            body.append(el('p', { class: 'backup-warn' }, icon('alert', 15), el('span', {}, 'Wird nur jetzt angezeigt – sichere die Codes, bevor du fortfährst.')));
            body.append(el('p', { class: 'muted' }, 'Jeder Einmal-Code funktioniert einmal, falls du keinen Authenticator zur Hand hast.'));
            const grid = el('div', { class: 'backup-codes' });
            for (const c of codes) grid.append(el('code', {}, c));
            body.append(grid);
            const text = codes.join('\n');
            const row = el('div', { style: 'display:flex;gap:.5rem;margin-top:.9rem' });
            row.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => copyToClipboard(text, 'Kopiert') }, 'Kopieren'));
            row.append(el('button', { type: 'button', class: 'btn btn-ghost btn-sm', onclick: () => downloadText('parkrr-backup-codes.txt', text) }, 'Herunterladen'));
            body.append(row);
            const done = el('button', { type: 'button', class: 'btn btn-primary btn-block', style: 'margin-top:.9rem', disabled: true, onclick: close }, 'Erledigt');
            chk = el('input', { type: 'checkbox', id: 'bc-saved' });
            chk.addEventListener('change', () => { done.disabled = !chk.checked; });
            body.append(el('label', { class: 'ack-check', for: 'bc-saved' }, chk, el('span', {}, 'Ich habe die Codes sicher gespeichert.')));
            body.append(done);
        }, { canClose: () => !!(chk && chk.checked), hideCancel: true, onClose: () => { if (state.user) render(); } });
    }
    function downloadText(filename, text) {
        const a = el('a', { href: 'data:text/plain;charset=utf-8,' + encodeURIComponent(text), download: filename });
        document.body.append(a); a.click(); a.remove();
    }
    // Copy to the clipboard, reporting success only once the write resolves and
    // an error when the API is unavailable or the write is rejected.
    function copyToClipboard(text, okMsg) {
        if (!navigator.clipboard) { toast('Kopieren wird hier nicht unterstützt', 'error'); return; }
        navigator.clipboard.writeText(text)
            .then(() => toast(okMsg, 'success'))
            .catch(() => toast('Kopieren fehlgeschlagen', 'error'));
    }
    // Terminal-Schritt mit Kopierknopf: Befehle sollen nicht abgetippt werden muessen.
    function copyCmd(text, cls = '') {
        return el('span', { class: 'copy-cmd' }, el('code', { class: cls }, text),
            el('button', { class: 'btn btn-ghost btn-sm copy-btn', type: 'button', title: 'Kopieren', 'aria-label': 'Kopieren: ' + text,
                onclick: () => copyToClipboard(text, 'Kopiert') }, icon('copy', 14)));
    }
    // Kontextlink in den passenden Handbuch-Abschnitt (#/help?s=…).
    function helpLink(heading, label) {
        return el('a', { class: 'help-link', href: '#/help?s=' + encodeURIComponent(helpSlug(heading)) }, icon('book', 14), el('span', {}, label + ' ›'));
    }
    async function disable2FA() {
        await formModal({
            title: '2FA deaktivieren', submitLabel: 'Deaktivieren',
            danger: 'Der zweite Faktor wird entfernt – dein Konto ist danach nur noch per Passwort geschützt.',
            fields: [{ name: 'password', label: 'Passwort zur Bestätigung', type: 'password', required: true }],
            save: async (data) => {
                await api.post('/auth/2fa/disable', { password: data.password });
                toast('2FA deaktiviert', 'success'); state.user.totp_enabled = false; render();
            },
        });
    }
    async function revokeSession(handle) {
        try { await api.del('/auth/sessions/' + handle); toast('Sitzung abgemeldet', 'success'); render(); }
        catch (e) { toast(e.message, 'error'); }
    }
    async function revokeOthers() {
        if (!await confirmDialog('Andere Sitzungen abmelden?', 'Alle anderen Geräte werden abgemeldet, und ein Kalender-Abo wird widerrufen.', 'Abmelden', { tone: 'neutral' })) return;
        try { await api.post('/auth/sessions/revoke-others'); toast('Andere Sitzungen abgemeldet', 'success'); render(); }
        catch (e) { toast(e.message, 'error'); }
    }

    // ================= STELLPLÄTZE =================
    // Garagen, Hallen und ihre Miniaturen, in Metern. Die Halle selbst zeigen und
    // bearbeiten hall-view.js und hall-editor.js.
    const SVGNS = 'http://www.w3.org/2000/svg';
    const svgEl = (tag, attrs = {}) => { const n = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) if (v != null) n.setAttribute(k, v); return n; };
    const asObj = (v) => { if (v == null) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v || '{}'); } catch (e) { return {}; } };
    const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

    // The 4 corners of a block rotated by rot° about its centre.
    const quad = (b) => { const cx = b.x + b.w / 2, cy = b.y + b.h / 2, r = (b.rot || 0) * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r); return [[b.x, b.y], [b.x + b.w, b.y], [b.x + b.w, b.y + b.h], [b.x, b.y + b.h]].map(([px, py]) => { const dx = px - cx, dy = py - cy; return [cx + dx * cos - dy * sin, cy + dx * sin + dy * cos]; }); };
    // Hall floor shape presets (metres), parameterised by Wm×Hm.
    const gpShape = (n, W, H) => { const r = Math.round;
        if (n === 'rect') return [[0, 0], [W, 0], [W, H], [0, H]];
        if (n === 'l') return [[0, 0], [r(W * .62), 0], [r(W * .62), r(H * .5)], [W, r(H * .5)], [W, H], [0, H]];
        if (n === 'trap') return [[r(W * .16), 0], [r(W * .84), 0], [W, H], [0, H]];
        if (n === 'step') return [[0, 0], [W, 0], [W, r(H * .42)], [r(W * .6), r(H * .42)], [r(W * .6), H], [0, H]];
        if (n === 'u') return [[0, 0], [r(W * .3), 0], [r(W * .3), r(H * .6)], [r(W * .7), r(H * .6)], [r(W * .7), 0], [W, 0], [W, H], [0, H]];
        return [[0, 0], [W, 0], [W, H], [0, H]]; };

    // Fahrzeug-Darstellung: Kategoriename (v.type) → Top-View-Symbol-Key + Standard-Footprint.
    const catKey = (type) => { const t = (type || '').toLowerCase();
        if (/motorr|moped|roller|bike/.test(t)) return 'Motorrad';
        if (/wohnmobil|reisemobil|camper/.test(t)) return 'Wohnmobil';
        if (/wohnwagen|caravan/.test(t)) return 'Wohnwagen';
        if (/boot|jetski|trailer/.test(t)) return 'Boot / Trailer';
        if (/traktor|schlepper|landmasch/.test(t)) return 'Traktor';
        if (/ladewagen/.test(t)) return 'Ladewagen';
        if (/rückewagen|rueckewagen|forst/.test(t)) return 'Rückewagen';
        if (/kipper|mulde/.test(t)) return 'Kipper';
        if (/anhäng|anhaeng|häng|haeng/.test(t)) return 'Anhänger';
        if (/transport|sprinter|kasten|\bvan\b|bus/.test(t)) return 'Transporter';
        return 'PKW'; };
    const CATDEF = { PKW: [4.5, 1.9], Motorrad: [2.2, 0.9], Transporter: [5.4, 2.1], Wohnmobil: [7.0, 2.3], Wohnwagen: [6.0, 2.2], 'Anhänger': [4.0, 1.8], 'Boot / Trailer': [6.0, 2.3], Traktor: [4.6, 2.2], Ladewagen: [8.0, 2.5], 'Rückewagen': [7.5, 2.4], Kipper: [6.5, 2.4] };
    const catFoot = (type) => CATDEF[catKey(type)] || [4.5, 2];
    // Built-in top-view icons: category → static raster asset (drawn vertical, front up).
    const CATICON = { PKW: 'pkw', Motorrad: 'motorrad', Transporter: 'transporter', Wohnmobil: 'wohnmobil', Wohnwagen: 'wohnwagen', 'Anhänger': 'anhaenger', 'Boot / Trailer': 'boot', Traktor: 'traktor', Ladewagen: 'ladewagen', 'Rückewagen': 'rueckewagen', Kipper: 'kipper' };
    const CATICON_BASE = '/img/vehicles/';

    // ---- garages list ----
    // Kalenderansicht (Hundert 55): die Termine des Betriebs in einem Monat —
    // Abholungen (Enddatum), Reservierungsbeginne, faellige Rechnungen und
    // Abholwuensche aus dem Portal. Alles aus vorhandenen APIs; der Kalender ist
    // eine LESART, keine neue Datenquelle.
    let calMonth = null; // 'YYYY-MM'; null = aktueller Monat
    routes.calendar = async (page) => {
        const now = new Date();
        const [y, m] = calMonth ? calMonth.split('-').map(Number) : [now.getFullYear(), now.getMonth() + 1];
        const first = new Date(y, m - 1, 1);
        // Monatsnamen oesterreichisch (Jänner); Zahlen und Betraege bleiben de-DE.
        const label = first.toLocaleDateString('de-AT', { month: 'long', year: 'numeric' });

        page.innerHTML = '';
        const nav = (d) => { const t = new Date(y, m - 1 + d, 1); calMonth = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0'); render(); };
        const calendarHead = el('div', { class: 'detail-head calendar-head' },
            el('button', { class: 'back-btn', onclick: () => navigate('dashboard'), 'aria-label': 'Zurück' }, '‹'),
            el('h2', { style: 'margin:0;flex:1' }, 'Kalender · ' + label),
            el('div', { class: 'calendar-navigation', role: 'group', 'aria-label': 'Monat wählen' },
            el('button', { class: 'btn btn-ghost btn-sm', 'aria-label': 'Voriger Monat', onclick: () => nav(-1) }, '‹'),
            el('button', { class: 'btn btn-ghost btn-sm', onclick: () => { calMonth = null; render(); } }, 'Heute'),
            el('button', { class: 'btn btn-ghost btn-sm', 'aria-label': 'Nächster Monat', onclick: () => nav(1) }, '›')),
            // Wochenliste (Ausbau 11): diese Woche als PDF zum Mitnehmen in die Halle.
            el('a', { class: 'btn btn-ghost btn-sm', href: '/api/reports/week.pdf', download: '', title: 'Abholungen, Einlagerungen und Abholwünsche dieser Woche, sortiert nach Halle und Platz' }, icon('download', 15), ' Woche als PDF'));
        page.append(calendarHead);

        let vehicles = [], overdue = [], requests = [];
        // Fälligkeiten bis zum LETZTEN Tag des angezeigten Monats holen, nicht nur die
        // bereits überfälligen: ohne das Fenster konnte die Ebene "Fällige Rechnung"
        // im laufenden Monat nur Vergangenes zeigen und in jedem künftigen Monat gar
        // nichts — ausgerechnet in der Ansicht, die vorausschauen soll.
        const lastOfMonth = new Date(y, m, 0);
        const dueUntil = lastOfMonth.getFullYear() + '-'
            + String(lastOfMonth.getMonth() + 1).padStart(2, '0') + '-'
            + String(lastOfMonth.getDate()).padStart(2, '0');
        try {
            [vehicles, overdue] = await Promise.all([
                api.get('/vehicles'),
                seesMoney() ? api.get('/invoices/overdue?due_until=' + dueUntil) : Promise.resolve([])]);
            if (canManage()) { try { requests = await api.get('/portal-requests'); } catch (e) { requests = []; } }
        } catch (e) { throw e; } // The route error view provides recovery.

        // Ereignisse je Tag einsammeln (nur dieser Monat).
        const inMonth = (iso) => iso && iso.slice(0, 7) === (y + '-' + String(m).padStart(2, '0'));
        const byDay = {};
        // prefix + name: das Raster zeigt den Namen (die Art tragen Farbe und Symbol),
        // Tooltip, Screenreader und Terminliste lesen beides.
        const CAL_ICON = { pickup: 'key', reserve: 'pin', due: 'euro', wish: 'mail' };
        const add = (iso, kind, prefix, name, href) => {
            if (!inMonth(iso)) return;
            const d = Number(iso.slice(8, 10));
            (byDay[d] = byDay[d] || []).push({ kind, prefix, name, text: prefix + name, href });
        };
        vehicles.forEach((v) => {
            const who = v.label || v.category_name || 'Gefährt';
            if (v.status === 'cancelled') return;
            add(v.end_date, 'pickup', 'Abholung: ', who, '#/vehicles/' + v.id);
            add(v.reserved_from, 'reserve', 'Reservierung: ', who, '#/vehicles/' + v.id);
        });
        (overdue || []).forEach((iv) => add(iv.due_on, 'due', 'Fällig: ', 'Rechnung ' + iv.number, '#/invoices/' + iv.id));
        (requests || []).filter((r) => r.status === 'offen' && r.kind === 'pickup').forEach((r) => {
            const pl = asObj(r.payload);
            add(pl.date, 'wish', 'Abholwunsch' + (pl.time ? ' ' + pl.time : '') + ': ', r.person_name, '#/person/' + r.person_id);
        });

        // Monatsraster: Mo-So, fuehrende Leerzellen aus dem Wochentag des Ersten.
        const days = new Date(y, m, 0).getDate();
        const lead = (first.getDay() + 6) % 7; // Mo=0
        const grid = el('div', { class: 'cal-grid', role: 'group', 'aria-label': 'Kalender ' + label });
        ['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So'].forEach((d) => grid.append(el('div', { class: 'cal-head' }, d)));
        for (let i = 0; i < lead; i++) grid.append(el('div', { class: 'cal-cell cal-placeholder', 'aria-hidden': 'true' }));
        const today = now.getFullYear() === y && now.getMonth() + 1 === m ? now.getDate() : -1;
        for (let d = 1; d <= days; d++) {
            const cell = el('div', { class: 'cal-cell' + (d === today ? ' today' : ''), role: 'group', 'aria-label': d + '. ' + label },
                el('span', { class: 'cal-day' }, String(d)));
            // Name zuerst: "Abholung: Demo …" schnitt genau das Nuetzliche ab.
            (byDay[d] || []).forEach((ev) => cell.append(
                el('a', { class: 'cal-ev cal-' + ev.kind, href: ev.href, title: ev.text },
                    icon(CAL_ICON[ev.kind], 12), el('span', { class: 'sr-only' }, ev.prefix), ev.name)));
            grid.append(cell);
        }
        const agenda = el('div', { class: 'cal-agenda' });
        const eventDays = Object.keys(byDay).map(Number).sort((a, b) => a - b);
        eventDays.forEach(day => {
            const date = new Date(y, m - 1, day).toLocaleDateString('de-AT', { weekday: 'long', day: 'numeric', month: 'long' });
            const items = el('ul', {});
            byDay[day].forEach(ev => items.append(el('li', {}, el('a', { class: 'cal-agenda-link cal-' + ev.kind, href: ev.href }, ev.text))));
            agenda.append(el('section', { class: 'cal-agenda-day' }, el('h3', {}, date), items));
        });
        if (!eventDays.length) agenda.append(emptyState('log', 'Keine Termine in diesem Monat. Mit den Pfeilen einen anderen Monat wählen.'));
        const views = el('div', { class: 'segments cal-views', role: 'group', 'aria-label': 'Kalenderansicht' });
        const setView = list => {
            grid.hidden = list; agenda.hidden = !list;
            [...views.children].forEach((button, i) => { const active = list === (i === 1); button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
        };
        views.append(el('button', { type: 'button', onclick: () => setView(false) }, 'Monat'),
            el('button', { type: 'button', onclick: () => setView(true) }, 'Terminliste'));
        setView(window.matchMedia('(max-width: 640px)').matches);
        calendarHead.append(views);
        page.append(grid, agenda);
        page.append(el('div', { class: 'cal-legend muted' },
            el('span', { class: 'cal-ev cal-pickup' }, icon(CAL_ICON.pickup, 12), 'Abholung'), ' ',
            el('span', { class: 'cal-ev cal-reserve' }, icon(CAL_ICON.reserve, 12), 'Reservierung'), ' ',
            el('span', { class: 'cal-ev cal-due' }, icon(CAL_ICON.due, 12), 'Fällige Rechnung'), ' ',
            el('span', { class: 'cal-ev cal-wish' }, icon(CAL_ICON.wish, 12), 'Abholwunsch (Portal)')));
    };

    routes.garages = async (page) => {
        const [garages, unplaced] = await Promise.all([api.get('/garages'),
            canManage() ? api.get('/vehicles/unassigned').catch(() => []) : Promise.resolve([])]);
        // Hallen je Garage fuer die Belegungs-Miniaturen. Der Start des Planer-Reiters
        // war eine Namensliste mit "Hallen öffnen": keine Belegung, kein Grundriss.
        const hallsOf = await Promise.all(garages.map((g) => (g.hall_count ? api.get('/garages/' + g.id + '/halls').catch(() => []) : Promise.resolve([]))));
        page.innerHTML = '';
        const head = el('div', { class: 'page-head' }, el('h2', {}, 'Stellplätze'));
        if (canManage()) head.append(el('button', { class: 'btn btn-primary btn-sm btn-add', onclick: () => garageForm() }, '+ Garage'));
        page.append(head);
        if (!garages.length) { page.append(emptyState('box', 'Noch keine Garage. Lege zuerst eine Garage an und füge anschließend ihre Hallen hinzu.')); return; }
        // Direkter Einstieg fuer den haeufigsten Auftrag: Gefaehrte ohne Platz einplanen.
        if (unplaced.length && hallsOf.some((hs) => hs.length)) {
            const n = unplaced.length;
            page.append(el('div', { class: 'card unplaced-cta' },
                el('span', {}, el('b', {}, n + (n === 1 ? ' Gefährt' : ' Gefährte')), n === 1 ? ' ist noch nicht platziert.' : ' sind noch nicht platziert.'),
                el('button', { class: 'btn btn-primary btn-sm', type: 'button', onclick: () => placeInPlan(null) }, icon('pin', 15), ' Im Plan platzieren')));
        }
        const list = el('div', { class: 'storage-list' });
        garages.forEach((g, gi) => {
            const halls = hallsOf[gi] || [];
            const card = el('div', { class: 'card card-link', ...entryOf('/garages/' + g.id) },
                el('div', { class: 'card-row' },
                    el('div', { style: 'flex:1' },
                        el('h3', {}, el('a', { class: 'record-link', href: '#/garage/' + g.id }, g.name)),
                        el('div', { class: 'card-meta' }, (g.hall_count || 0) + (g.hall_count === 1 ? ' Halle' : ' Hallen'))),
                    el('div', { class: 'card-actions' },
                        canManage() && el('button', { class: 'btn btn-ghost btn-sm', title: 'Umbenennen', 'aria-label': g.name + ' umbenennen', onclick: () => garageForm(g) }, icon('edit')),
                        canManage() && el('button', { class: 'btn btn-ghost btn-sm', title: 'Löschen', 'aria-label': g.name + ' löschen', onclick: () => delGarage(g) }, icon('trash'))),
                    cardChev()));
            if (halls.length) {
                const minis = el('div', { class: 'hall-minis' });
                halls.forEach((hl) => minis.append(hallMini(hl)));
                card.append(minis);
            } else card.append(el('p', { class: 'card-meta hall-minis-empty' }, 'Noch keine Halle angelegt.'));
            list.append(card);
        });
        page.append(list);
    };
    // Kleine Belegungsansicht einer Halle: Grundriss und platzierte Gefaehrte, ein
    // direkter Link in den Planer. Die Plätze kommen nach (hallPlanFrame), damit die
    // Seite nicht auf sie wartet; bis dahin steht der Umriss.
    function hallMini(hl) {
        const n = hl.spot_count || 0;
        const link = el('a', { class: 'hall-mini', href: '#/hall/' + hl.id },
            hallPlanFrame(hl, 'hall-mini-plan', 'Grundriss ' + hl.name + ': ' + n + (n === 1 ? ' Gefährt' : ' Gefährte') + ' platziert'),
            el('span', { class: 'hall-mini-txt' }, el('b', {}, hl.name), el('span', {}, n + (n === 1 ? ' Gefährt' : ' Gefährte'))));
        return link;
    }
    // Hallenblick: der Grundriss einer Halle auf der dunklen Planfläche. Der Umriss
    // steht sofort; die Plätze kommen aus dem einen /occupancy-Abruf der Seite, und
    // nur wenn die Halle dort fehlt (oder der Abruf scheitert), aus ihrem eigenen Plan.
    // Ohne label ist das Bild Zierde (aria-hidden), weil der Text daneben alles sagt.
    // Ohne Umriss bleibt der Rahmen verborgen statt als leere Fläche zu stehen.
    function hallPlanFrame(hl, cls, label) {
        const frame = el('span', label ? { class: 'hall-plan-frame ' + cls, role: 'img', 'aria-label': label }
            : { class: 'hall-plan-frame ' + cls, 'aria-hidden': 'true' });
        const draw = (spots) => { const svg = planMini(hl.geometry, spots, { width: 120, height: 72 }); if (svg) frame.replaceChildren(svg); return svg; };
        if (!draw([])) { frame.hidden = true; return frame; }
        occupancyData().then((occ) => {
            const hall = occupancyHall(occ, hl.id);
            if (hall) return hall.spots || [];
            return hl.spot_count ? api.get('/halls/' + hl.id + '/plan').then((plan) => (plan && plan.spots) || []) : [];
        }).then((spots) => { if (spots.length) draw(spots); }).catch(() => { /* Miniatur ist Zusatz */ });
        return frame;
    }
    async function garageForm(g) {
        await formModal({ title: g ? 'Garage umbenennen' : 'Neue Garage', submitLabel: 'Speichern',
            fields: [{ name: 'name', label: 'Name', required: true, value: g ? g.name : '' }],
            save: async (d) => { if (g) await api.put('/garages/' + g.id, { name: d.name.trim() }); else await api.post('/garages', { name: d.name.trim() }); render(); } });
    }
    function delGarage(g) {
        // deleteWithUndo (Hundert UX-52): eine Garage nimmt alle Hallen und Plätze
        // mit — genau die Sorte Klick, für die das Rückgängig-Fenster existiert.
        deleteWithUndo('Garage löschen?', `„${g.name}" samt allen Hallen und Stellplätzen wird entfernt. Zugewiesene Gefährte werden freigegeben (nicht gelöscht).`,
            '/garages/' + g.id, () => render());
    }

    // ---- halls of a garage ----
    routes.garage = async (page, id) => {
        const [garages, halls] = await Promise.all([api.get('/garages'), api.get('/garages/' + id + '/halls')]);
        const g = garages.find((x) => x.id === id) || { name: 'Garage' };
        page.innerHTML = '';
        page.append(el('div', { class: 'detail-head' },
            el('button', { class: 'back-btn', 'aria-label': 'Zurück', onclick: () => navigate('garages') }, '‹'),
            el('h2', {}, g.name)));
        const head = el('div', { class: 'page-head' }, el('h3', {}, 'Hallen'));
        if (canManage()) head.append(el('button', { class: 'btn btn-primary btn-sm', onclick: () => hallForm(id) }, '+ Halle'));
        page.append(head);
        if (!halls.length) { page.append(emptyState('box', 'Noch keine Halle. Mit „+ Halle“ einen Grundriss anlegen und anschließend Gefährte platzieren.')); return; }
        const polyArea = (pts) => { let a = 0; for (let i = 0; i < pts.length; i++) { const j = (i + 1) % pts.length; a += pts[i][0] * pts[j][1] - pts[j][0] * pts[i][1]; } return Math.abs(a) / 2; };
        const list = el('div', { class: 'storage-list hall-list' });
        halls.forEach((hl) => {
            const geo = asObj(hl.geometry); const area = (geo.floor && geo.floor.length >= 3) ? polyArea(geo.floor) : 0;
            list.append(el('div', { class: 'card card-link', ...entryOf('/halls/' + hl.id) },
                el('div', { class: 'card-row' },
                    el('div', { style: 'flex:1' },
                        el('h3', {}, el('a', { class: 'record-link', href: '#/hall/' + hl.id }, hl.name)),
                        el('div', { class: 'card-meta' }, (hl.spot_count || 0) + (hl.spot_count === 1 ? ' Gefährt' : ' Gefährte') + (area ? ' · ' + Math.round(area).toLocaleString('de-DE') + ' m²' : ''))),
                    el('div', { class: 'card-actions' },
                        // Etikettenbogen (Ausbau 12): alle platzierten Gefährte der Halle auf A4.
                        hl.spot_count ? el('a', { class: 'btn btn-ghost btn-sm', href: '/api/halls/' + hl.id + '/labels', target: '_blank', rel: 'noopener',
                            title: 'Etiketten mit QR-Code für alle Gefährte dieser Halle', 'aria-label': 'Etiketten für ' + hl.name + ' drucken' }, '🖶 Etiketten') : null,
                        canManage() && el('button', { class: 'btn btn-ghost btn-sm', title: 'Umbenennen', 'aria-label': hl.name + ' umbenennen', onclick: () => hallForm(id, hl) }, icon('edit')),
                        canManage() && el('button', { class: 'btn btn-ghost btn-sm', title: 'Grundriss in eine neue Halle übernehmen', 'aria-label': hl.name + ' duplizieren', onclick: () => copyHall(id, hl) }, 'Duplizieren'),
                        canManage() && el('button', { class: 'btn btn-ghost btn-sm', title: 'Löschen', 'aria-label': hl.name + ' löschen', onclick: () => delHall(hl) }, icon('trash'))),
                    cardChev()),
                hallPlanFrame(hl, 'hall-card-plan')));
        });
        page.append(list);
    };
    async function hallForm(garageID, hl) {
        await formModal({ title: hl ? 'Halle umbenennen' : 'Neue Halle', submitLabel: 'Speichern',
            fields: [{ name: 'name', label: 'Name', required: true, value: hl ? hl.name : '' }],
            save: async (d) => {
                if (hl) await api.put('/halls/' + hl.id + '/name', { name: d.name.trim() });
                else await api.post('/garages/' + garageID + '/halls', { name: d.name.trim(), geometry: { floor: [[0, 0], [14, 0], [14, 9], [0, 9]], Wm: 14, Hm: 9, tor: 3, load: 5, shape: 'rect', excl: [] } });
                render();
            } });
    }
    // Eine neue Halle mit demselben Grundriss, samt Flächen und Plätzen, ohne die Gefährte.
    async function copyHall(garageID, hl) {
        let made = false;
        await formModal({ title: 'Halle duplizieren', submitLabel: 'Duplizieren',
            fields: [{ name: 'name', label: 'Name der neuen Halle', required: true, value: hl.name + ' (Kopie)' }],
            save: async (d) => {
                const plan = await api.get('/halls/' + hl.id + '/plan');
                await api.post('/garages/' + garageID + '/halls', { name: d.name.trim(), geometry: plan.hall.geometry });
                made = true;
            } });
        if (made) { toast('Grundriss übernommen, ohne Gefährte', 'success'); render(); }
    }
    function delHall(hl) {
        deleteWithUndo('Halle löschen?', `„${hl.name}" samt Stellplätzen wird entfernt. Zugewiesene Gefährte werden freigegeben.`,
            '/halls/' + hl.id, () => render());
    }

    // ---- Halle: Hallenansicht und Grundriss-Editor (eigene Module) ----
    // Draufsicht-Symbol eines Gefährts: eigenes Icon, gewähltes Symbol oder der Typ.
    const iconReplaced = new Map(); // Nummer des eigenen Icons -> wann hier ersetzt
    const ownIconURL = (id) => '/api/planner-icons/' + id + (iconReplaced.has(String(id)) ? '?t=' + iconReplaced.get(String(id)) : '');
    const hallVehIcon = (s) => {
        const sym = s.symbol || s.planner_symbol || '';
        if (sym.indexOf('custom:') === 0) return ownIconURL(sym.slice(7));
        const slug = CATICON[CATICON[sym] ? sym : catKey(s.type)];
        return slug ? CATICON_BASE + slug + '.png' : null;
    };
    // Die Symbole zur Wahl je Gefährt: Automatik und eingebaute, dazu die eigenen vom Server.
    const SYMBOLS = [{ value: '', label: 'Automatisch (aus Typ)' }].concat(['PKW', 'Motorrad', 'Transporter', 'Wohnmobil', 'Wohnwagen', 'Anhänger', 'Boot / Trailer', 'Traktor', 'Ladewagen', 'Rückewagen', 'Kipper'].map((k) => ({ value: k, label: k })));
    async function symbolOptions() {
        const own = await api.get('/planner-icons');
        return SYMBOLS.concat(own.map((ic) => ({ value: 'custom:' + ic.id, label: 'Eigenes: ' + ic.name })));
    }
    // Dazu der gespeicherte, wenn er in der Liste fehlt, weil die eigenen nicht (neu) geladen sind:
    // Sonst zeigte die Auswahl „Automatisch“, und das nächste Speichern nähme ihn dem Gefährt weg.
    const withSymbol = (list, own) => (!own || list.some((o) => o.value === own) ? list : list.concat({ value: own, label: own.startsWith('custom:') ? 'Eigenes Symbol' : own }));
    // seq: der Aufbau (renderSeq), zu dem die Ansicht gehört. Meldet sie ihr Aufräumen
    // erst an, nachdem eine neuere Route übernommen hat, wird sofort aufgeräumt statt
    // es an die neue Seite zu hängen.
    const hallApp = (seq) => ({
        el, api, norm, toast, toastAction, toastTurn, confirmDialog, askedNow, sessionMark, formModal: (form) => formModal({ ...form, ofPage: true }), navigate, canManage, canHall, catFoot, fmtDate, today,
        userId: state.user ? state.user.id : null, failText, timeLimit, vehIcon: hallVehIcon, symbols: SYMBOLS, symbolOptions, withSymbol, handoverForm, mayPause, pauseSheet, iconsDialog: plannerIconsDialog,
        setCleanup: (fn) => { if (seq !== renderSeq) { fn(); return; } const prev = routeLayoutCleanup; routeLayoutCleanup = () => { if (prev) prev(); fn(); }; },
        onReload: (fn) => { if (seq === renderSeq) routeReload = { fn, at: location.hash }; },
        // Baut die Seite neu auf. Für eine Halle, die es nicht mehr gibt: Der Aufbau sagt es. Eine
        // offene Rückfrage gehörte zur alten Seite und gilt wie beim Verlassen als abgelehnt, ein
        // Formular der Halle geht zu.
        rebuild: () => { if (seq === renderSeq) { leaveQuestions(); renderRoute(); } },
        // Zeigt die gerade offene Seite neu, auch wenn die Ansicht, die das verlangt, längst verlassen ist.
        render: () => (state.user ? render() : undefined),
        openView: (hallId) => navigate('hall/' + hallId),
        openEditor: (hallId) => navigate('hall/' + hallId + '?grundriss=1'),
    });
    // Beide Hallenrouten prüfen vor dem Einhängen, ob ihr Aufbau noch der aktuelle ist:
    // wer während des Ladens weitergeht, bekäme sonst eine Ansicht in eine Seite, die
    // nicht mehr im Dokument hängt, samt ihrer Dialoge (Entwurf übernehmen) und Lauscher.
    async function hallViewRoute(page, id, query) {
        const seq = renderSeq, asked = performance.now(); // seit wann der Plan unterwegs ist
        const [{ mountHallView }, data] = await Promise.all([loadRouteModule(loadHallView), api.get('/halls/' + id + '/plan')]);
        if (seq !== renderSeq) return;
        try { localStorage.setItem('parkrr-last-hall', String(id)); } catch (e) { /* storage blocked */ }
        const [unplaced, halls] = await Promise.all([api.get('/vehicles/unassigned'), api.get('/garages/' + data.hall.garage_id + '/halls')]);
        // Vor dem Verbrauchen der vorgemerkten Ziele: sie gehören dem neueren Aufbau.
        if (seq !== renderSeq) return;
        const start = { vehicle: query && query.get('fz') ? Number(query.get('fz')) : null, spot: pendingSpotFocus, arm: pendingArmVehicle, place: query ? query.get('platz') : null };
        pendingSpotFocus = null; pendingArmVehicle = null;
        mountHallView(page, { hallId: id, data, asked, unplaced, halls, start, app: hallApp(seq) });
    }
    async function hallEditorRoute(page, id) {
        const seq = renderSeq;
        const [{ mountHallEditor }, data] = await Promise.all([loadRouteModule(loadHallEditor), api.get('/halls/' + id + '/plan')]);
        if (seq !== renderSeq) return;
        const halls = await api.get('/garages/' + data.hall.garage_id + '/halls');
        if (seq !== renderSeq) return;
        mountHallEditor(page, { hallId: id, data, halls, user: state.user, app: hallApp(seq) });
    }
    routes.hall = async (page, id, query) => (query && query.get('grundriss') === '1' && canManage()
        ? hallEditorRoute(page, id) : hallViewRoute(page, id, query || new URLSearchParams()));

    // ================= HILFE =================
    // Das Betreiber-Handbuch (Kopie von docs/betreiber-handbuch.md in internal/help,
    // in die App eingebettet) als Seite, nur fuer Admins. Ein kleiner Markdown-Leser fuer genau die Formen, die das Handbuch nutzt:
    // Ueberschriften, Absaetze, Listen, Codeblock, Tabellen, Zitate, Trennlinien sowie
    // **fett**, `Code` und Links. Gebaut wird aus DOM-Knoten, nie ueber innerHTML.
    function helpSlug(text) { return norm(text).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
    function mdInline(text) {
        const out = [];
        const re = /`([^`]+)`|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/g;
        let last = 0, m;
        while ((m = re.exec(text))) {
            if (m.index > last) out.push(text.slice(last, m.index));
            if (m[1] != null) out.push(el('code', {}, m[1]));
            else if (m[2] != null) out.push(el('strong', {}, ...mdInline(m[2])));
            // Externe Links oeffnen neu, Anker springen im Handbuch. Pfade ins Repository
            // (README.md, …) gibt es in der App nicht: dort bleibt nur der Text.
            else if (/^https?:\/\//i.test(m[4])) out.push(el('a', { href: m[4], target: '_blank', rel: 'noopener noreferrer' }, ...mdInline(m[3])));
            else if (m[4].startsWith('#')) out.push(el('a', { href: '#/help?s=' + encodeURIComponent(helpSlug(m[4].slice(1))) }, ...mdInline(m[3])));
            else out.push(...mdInline(m[3]));
            last = re.lastIndex;
        }
        if (last < text.length) out.push(text.slice(last));
        return out;
    }
    function mdRender(md) {
        const root = el('div', { class: 'md card' });
        const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
        const LIST = /^(\s*)([-*]|\d+\.)\s+(.*)$/;
        const BLOCK = /^(#{1,6}\s|```|>|\|)|^\s*([-*]|\d+\.)\s+|^-{3,}\s*$/;
        let i = 0, sawTitle = false;
        while (i < lines.length) {
            const line = lines[i];
            if (!line.trim()) { i++; continue; }
            let m;
            if ((m = /^(#{1,6})\s+(.*)$/.exec(line))) {
                i++;
                // Der Titel (#) steht schon im Seitenkopf; ## wird h3, ### h4 …
                if (m[1].length === 1 && !sawTitle) { sawTitle = true; continue; }
                const text = m[2].trim();
                root.append(el('h' + Math.min(6, m[1].length + 1), { id: 'h-' + helpSlug(text) }, ...mdInline(text)));
                continue;
            }
            if (line.startsWith('```')) {
                const body = [];
                i++;
                while (i < lines.length && !lines[i].startsWith('```')) body.push(lines[i++]);
                i++;
                const code = body.join('\n');
                // Wie die Tabellen: scrollt der Block seitlich (Telefon), muss er per
                // Tastatur erreichbar sein (axe: scrollable-region-focusable).
                root.append(el('div', { class: 'md-pre' }, el('pre', { tabindex: '0', role: 'region', 'aria-label': 'Codeblock' }, el('code', {}, code)),
                    el('button', { class: 'btn btn-ghost btn-sm copy-btn', type: 'button', title: 'Kopieren', 'aria-label': 'Codeblock kopieren',
                        onclick: () => copyToClipboard(code, 'Kopiert') }, icon('copy', 14))));
                continue;
            }
            if (/^-{3,}\s*$/.test(line)) { root.append(el('hr', {})); i++; continue; }
            if (line.startsWith('|')) {
                const rows = [];
                while (i < lines.length && lines[i].startsWith('|')) rows.push(lines[i++].trim());
                const cells = (r) => r.replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
                const table = el('table', {});
                table.append(el('thead', {}, el('tr', {}, ...cells(rows[0]).map((c) => el('th', { scope: 'col' }, ...mdInline(c))))));
                const tbody = el('tbody', {});
                rows.slice(1).filter((r) => !/^\|[\s:|-]+\|?$/.test(r))
                    .forEach((r) => tbody.append(el('tr', {}, ...cells(r).map((c) => el('td', {}, ...mdInline(c))))));
                table.append(tbody);
                root.append(el('div', { class: 'md-table', tabindex: '0', role: 'region', 'aria-label': 'Tabelle' }, table));
                continue;
            }
            if (line.startsWith('>')) {
                const body = [];
                while (i < lines.length && lines[i].startsWith('>')) body.push(lines[i++].replace(/^>\s?/, ''));
                root.append(el('blockquote', {}, el('p', {}, ...mdInline(body.join(' ')))));
                continue;
            }
            if ((m = LIST.exec(line))) {
                const ordered = /\d/.test(m[2]);
                const list = el(ordered ? 'ol' : 'ul', {});
                if (ordered && parseInt(m[2], 10) !== 1) list.setAttribute('start', String(parseInt(m[2], 10)));
                let item = null, text = '';
                const flush = () => { if (item) { item.append(...mdInline(text.trim())); list.append(item); } };
                while (i < lines.length) {
                    const lm = LIST.exec(lines[i]);
                    if (lm && lm[1].length < 2 && /\d/.test(lm[2]) === ordered) { flush(); item = el('li', {}); text = lm[3]; i++; continue; }
                    if (item && lines[i].trim() && /^\s/.test(lines[i])) { text += ' ' + lines[i].trim(); i++; continue; }
                    break;
                }
                flush();
                root.append(list);
                continue;
            }
            const para = [];
            while (i < lines.length && lines[i].trim() && !(para.length && BLOCK.test(lines[i]))) para.push(lines[i++].trim());
            root.append(el('p', {}, ...mdInline(para.join(' '))));
        }
        return root;
    }
    routes.help = async (page, _id, query = new URLSearchParams()) => {
        if (!isAdmin()) { page.innerHTML = ''; page.append(emptyState('lock', 'Nur für Administratoren.')); return; }
        const res = await api.get('/help/handbook');
        page.innerHTML = '';
        page.append(el('div', { class: 'page-head' }, el('h2', {}, 'Hilfe & Handbuch')));
        const md = res && typeof res.markdown === 'string' ? res.markdown : '';
        if (!md) { page.append(emptyState('book', 'Das Handbuch ist in dieser Installation nicht verfügbar.')); return; }
        page.append(mdRender(md));
        // Sprungziel eines Kontextlinks (Backup, Steuerjahr): ?s=<abschnitt>. Erst nach
        // dem Seitenaufbau, der zuvor an den Anfang scrollt.
        const target = query.get('s');
        if (target) requestAnimationFrame(() => {
            const h = document.getElementById('h-' + target);
            if (!h || !page.contains(h)) return;
            h.tabIndex = -1;
            h.scrollIntoView({ block: 'start', behavior: 'instant' });
            h.focus({ preventScroll: true });
        });
    };

    function openMenu() {
        const dlg = $('#menu');
        const body = $('#menu-body');
        body.innerHTML = '';
        body.append(el('div', { class: 'sheet-user' },
            el('div', { class: 'name' }, esc(state.user.username)),
            el('div', { class: 'muted' }, ROLE_LABEL[state.user.role] || state.user.role)));
        const current = parseHash().name;
        const item = (ic, label, fn, cls = '', route = null) => {
            const b = el('button', { class: 'menu-item ' + cls }, el('span', { class: 'ic' }, icon(ic, 18)), el('span', {}, label));
            if (route && route === current) b.setAttribute('aria-current', 'page');
            b.addEventListener('click', () => { dlg.close(); fn(); });
            return b;
        };
        // Neun flache Eintraege mischten ORTE (Rechnungen, Audit-Log) mit BEFEHLEN
        // (Design wechseln, Abmelden). Drei Gruppen, jede mit einer Ueberschrift.
        const group = (title) => body.append(el('div', { class: 'menu-sec' }, title));
        group('Betrieb');
        if (seesMoney()) body.append(item('receipt', 'Rechnungen', () => navigate('invoices'), '', 'invoices'));
        if (seesMoney()) body.append(item('euro', 'Zusatzkosten', () => navigate('finance'), '', 'finance'));
        body.append(item('check', 'Serviceaufgaben', () => navigate('service'), '', 'service'));
        body.append(item('key', 'Schlüsselbuch', () => navigate('keys'), '', 'keys'));
        if (canManage()) body.append(item('ledger', 'Kontoauszug', () => navigate('bank'), '', 'bank'));
        if (canTax()) body.append(item('ledger', 'Steuerjahr', () => navigate('taxyear'), '', 'taxyear'));
        group('Verwaltung');
        if (isAdmin()) body.append(item('receiptGear', 'Rechnungs-Einstellungen', () => navigate('billing'), '', 'billing'));
        body.append(item('settings', 'Einstellungen', () => navigate('settings'), '', 'settings'));
        if (isAdmin()) body.append(item('users', 'Benutzer', () => navigate('users'), '', 'users'));
        if (isAdmin()) body.append(item('log', 'Audit-Log', () => navigate('audit'), '', 'audit'));
        if (isAdmin()) body.append(item('archive', 'Backup', () => navigate('backup'), '', 'backup'));
        // Betreiber-Handbuch: nur fuer Admins (Betreiberentscheid 15.10.2026).
        if (isAdmin()) body.append(item('book', 'Hilfe & Handbuch', () => navigate('help'), '', 'help'));
        group('Sitzung');
        // 'Design wechseln' ist raus: der Mond-Knopf in der Kopfzeile tut dasselbe
        // und traegt bereits aria-label='Design wechseln'.
        // Nur zeigen, solange der Browser die Installation tatsächlich anbietet.
        if (canInstall()) body.append(item('download', 'App installieren', runInstallPrompt));
        body.append(item('logout', 'Abmelden', () => logout(), 'danger'));
        // Schliessen auch ohne Escape oder Tipp daneben. Steht oben rechts, kommt in der
        // Tab-Reihenfolge aber zuletzt: der Fokus landet beim Oeffnen weiter auf dem
        // ersten Eintrag.
        body.append(el('button', { class: 'btn-icon sheet-close', type: 'button', 'aria-label': 'Menü schließen', title: 'Schließen', onclick: () => dlg.close() }, icon('close', 20)));
        dlg.showModal();
    }

    // ---------- auth / bootstrap ----------
    async function showApp() {
        $('#login-view').hidden = true;
        $('#app-view').hidden = false;
        refreshBackupDot();
        if (!location.hash || location.hash === '#') location.hash = '#/dashboard';
        else renderRoute();
    }

    // Backup-Ampel im Header. Nur für Bearbeiter und Admins: Nur-Leser können auf
    // einen Backup-Ausfall ohnehin nicht reagieren, und der Endpunkt ist editor+.
    // Bewusst ein eigener, schlanker Aufruf — /backup/status wäre admin-only und
    // trüge Verzeichnis, Bucket und Dateiliste mit, die hier nichts zu suchen haben.
    // --- Backup-Status-Indikator ------------------------------------------------
    // Zwei Ausbaustufen, umschaltbar über BKDOT_STYLE:
    //   'ring'  — feiner Vektor-Ring mit Zustandsglyph (Standard, kompakt, 20px)
    //   'badge' — Schild-Icon mit kleinem Eck-Badge (expliziter, etwas größer)
    // Beide nutzen currentColor, die Farbe setzt die .bkdot--*-Klasse. Dadurch
    // stimmen Hell- und Dunkelmodus automatisch, ohne zweite Farbtabelle.
    const BKDOT_STYLE = 'ring';
    // Glyphen als Pfade statt als Textzeichen: ein Unicode-Häkchen in einem 11px
    // Kreis skaliert nicht mit, wird von der Schriftart bestimmt und lief über den
    // Kreis hinaus. Als Vektor sitzt es bei 16 wie bei 24 px exakt.
    const BK_GLYPH = {
        ok: '<path class="bkico__glyph" d="M8.4 12.4l2.5 2.5 4.7-5.2"/>',
        warn: '<path class="bkico__glyph" d="M12 7.7v4.7"/><path class="bkico__glyph" d="M12 15.7h.01"/>',
        bad: '<path class="bkico__glyph" d="M9.4 9.4l5.2 5.2"/><path class="bkico__glyph" d="M14.6 9.4l-5.2 5.2"/>',
    };
    // Ring: Spur (schwach) + Bogen. Bei "warn" ist der Bogen offen und dreht sich
    // langsam und ungleichmäßig; der echte Laufzustand (.is-running) nutzt dieselbe
    // Keyframe zügig und linear. Tempo und Kurve trennen die beiden Bedeutungen —
    // die Animation selbst ist in beiden Fällen eine Drehung (siehe style.css).
    const BK_RING = (state) => '<svg class="bkico" viewBox="0 0 24 24" width="20" height="20" fill="none" aria-hidden="true">'
        + '<circle class="bkico__track" cx="12" cy="12" r="9"/>'
        + '<circle class="bkico__arc" cx="12" cy="12" r="9"/>'
        + BK_GLYPH[state] + '</svg>';
    // Badge: Schild (Backup = Schutz) mit Zustandspunkt unten rechts.
    const BK_BADGE = (state) => '<svg class="bkico bkico--badge" viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true">'
        + '<path class="bkico__shield" d="M12 3.2l6.4 2.4v5.2c0 3.9-2.6 6.6-6.4 7.8-3.8-1.2-6.4-3.9-6.4-7.8V5.6Z"/>'
        + '<circle class="bkico__badge-bg" cx="17.6" cy="17.6" r="4.6"/>'
        + '<g class="bkico__badge-fg" transform="translate(17.6 17.6) scale(.42) translate(-12 -12)">'
        + BK_GLYPH[state] + '</g></svg>';
    const BK_ICON = { ring: BK_RING, badge: BK_BADGE };
    // EIN Schließweg für alle Auslöser: Tap auf die Ampel, Klick daneben, Escape und
    // der Weg in die Backup-Verwaltung. blur() ist dabei nicht kosmetisch — das CSS
    // öffnet das Popover auch bei :focus-within. Wer nur die Klasse entfernt, lässt
    // den Fokus auf dem Button: sichtbar offen, während aria-expanded "false" meldet.
    function closeBackupPop() {
        const wrap = $('#bkdot'), btn = $('#bkdot-btn');
        if (!wrap) return;
        wrap.classList.remove('is-open');
        if (btn) btn.setAttribute('aria-expanded', 'false');
        // Den Fokus aus dem GANZEN Bereich nehmen, nicht nur vom Button: nach einem
        // Klick auf den Link im Popover liegt er auf dem Link. Nur den Button zu
        // blurren ließ das Popover offen stehen, während aria-expanded schon "false"
        // meldete — derselbe Auseinanderlauf wie zuvor, eine Ebene tiefer.
        const act = document.activeElement;
        if (act && wrap.contains(act) && typeof act.blur === 'function') act.blur();
    }
    async function refreshBackupDot() {
        const wrap = $('#bkdot');
        if (!wrap) return;
        if (!canManage()) { wrap.hidden = true; return; }
        let hh;
        try { hh = await api.get('/backup/health'); } catch (e) { wrap.hidden = true; return; }
        if (!hh || !hh.tone) { wrap.hidden = true; return; }
        wrap.hidden = false;
        wrap.className = 'bkdot bkdot--' + hh.tone + ' bkdot--style-' + BKDOT_STYLE;
        const mark = wrap.querySelector('.bkdot__mark');
        if (mark) mark.innerHTML = (BK_ICON[BKDOT_STYLE] || BK_RING)(hh.tone);
        // Die Kurzinfo steht im Popover UND im aria-label, damit sie per Screenreader
        // ohne Öffnen vorgelesen wird.
        // Ein fehlendes Alter heißt NICHT "nicht aktiviert": ein eingerichtetes Ziel,
        // das nur noch nie gelaufen ist, hat ebenfalls keins. Vorher stand dann
        // "Automatische Backups sind nicht aktiviert." neben dem Titel "Noch kein
        // automatisches Backup" — zwei Aussagen, die sich widersprechen.
        // Ob etwas eingerichtet ist, sagt allein der Titel vom Server.
        const meta = hh.age_label
            ? 'Letztes Backup ' + hh.age_label
                + (hh.s3 === 'ok' ? ' · S3 ok' : hh.s3 === 'fehlgeschlagen' ? ' · S3 fehlgeschlagen' : '')
                + (hh.encrypted ? ' · verschlüsselt' : '')
            : (hh.encrypted ? 'Noch kein erfolgreicher Lauf · verschlüsselt' : 'Noch kein erfolgreicher Lauf');
        const btn = $('#bkdot-btn');
        if (btn) btn.setAttribute('aria-label', 'Backup: ' + hh.title + (hh.age_label ? ', ' + hh.age_label : ''));
        const pop = $('#bkdot-pop');
        if (!pop) return;
        pop.innerHTML = '';
        pop.append(el('span', { class: 'bkdot__pop-title' }, hh.title),
            el('span', { class: 'bkdot__pop-meta' }, meta));
        // Der Weg zur Verwaltung nur für Admins — Bearbeiter sehen den Zustand,
        // können ihn aber nicht ändern, und ein Link ins Nichts hilft niemandem.
        if (isAdmin()) {
            pop.append(el('button', { class: 'bkdot__pop-link', type: 'button',
                onclick: () => { closeBackupPop(); navigate('backup'); } }, 'Backup-Verwaltung ›'));
        }
    }
    const EYE_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>';
    const EYE_OFF_SVG = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7c1.7 0 3.2.5 4.5 1.2M22 12s-3.6 7-10 7c-1.7 0-3.2-.5-4.5-1.2"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/></svg>';
    // A show/hide eye button bound to a password input, for reuse across the
    // login card and any modal password field.
    function pwToggleBtn(input) {
        const btn = el('button', { type: 'button', class: 'affix-btn', 'aria-label': 'Passwort anzeigen', 'aria-pressed': 'false' });
        btn.innerHTML = EYE_SVG;
        btn.addEventListener('click', () => {
            const vis = input.type === 'password';
            input.type = vis ? 'text' : 'password';
            btn.setAttribute('aria-pressed', String(vis));
            btn.setAttribute('aria-label', vis ? 'Passwort verbergen' : 'Passwort anzeigen');
            btn.innerHTML = vis ? EYE_OFF_SVG : EYE_SVG;
        });
        return btn;
    }
    // Toggle password field visibility (login show/hide affix button).
    function setPwVisible(vis) {
        const inp = $('#login-password'); const btn = $('#login-pw-toggle');
        if (!inp || !btn) return;
        inp.type = vis ? 'text' : 'password';
        btn.setAttribute('aria-pressed', String(vis));
        btn.setAttribute('aria-label', vis ? 'Passwort verbergen' : 'Passwort anzeigen');
        btn.innerHTML = vis ? EYE_OFF_SVG : EYE_SVG;
    }
    // 2FA entry: the app code uses six single-digit slots (clearer, auto-advancing,
    // paste-aware); the backup code a single grouped field. Both feed the same login
    // submit via getTotpValue(), so the auth path is unchanged — the backend accepts
    // either.
    let totpBackupMode = false;
    function buildOtp() {
        const g = $('#login-otp');
        if (!g || g.children.length) return; // build once
        for (let i = 0; i < 6; i++) {
            g.append(el('input', {
                class: 'otp-slot', id: 'login-otp-' + i, type: 'text', inputmode: 'numeric',
                maxlength: 1, 'aria-label': `Ziffer ${i + 1} von 6`,
                autocomplete: i === 0 ? 'one-time-code' : 'off',
            }));
        }
        const slots = $$('.otp-slot', g);
        slots.forEach((s, i) => {
            s.addEventListener('input', () => {
                const digits = s.value.replace(/\D/g, '');
                if (digits.length > 1) {
                    // Multi-digit input (one-time-code autofill / IME) lands in one
                    // slot: spread it across this and the following slots instead of
                    // dropping all but the first digit.
                    [...digits].forEach((c, k) => {
                        const t = slots[i + k];
                        if (!t) return;
                        t.value = c;
                        t.classList.add('is-filled');
                    });
                    (slots.slice(i).find((t) => !t.value) || slots[slots.length - 1]).focus();
                    return;
                }
                s.value = digits;
                s.classList.toggle('is-filled', !!digits);
                if (digits && i < 5) slots[i + 1].focus();
            });
            s.addEventListener('keydown', (e) => {
                if (e.key === 'Backspace' && !s.value && i > 0) { e.preventDefault(); slots[i - 1].focus(); }
            });
            s.addEventListener('paste', (e) => {
                e.preventDefault();
                const d = (e.clipboardData.getData('text') || '').replace(/\D/g, '').slice(0, 6);
                if (!d) return;
                [...d].forEach((c, k) => { if (slots[k]) { slots[k].value = c; slots[k].classList.add('is-filled'); } });
                (slots[Math.min(d.length, 5)] || slots[5]).focus();
            });
        });
    }
    const otpValue = () => $$('.otp-slot').map((s) => s.value).join('');
    const getTotpValue = () => (totpBackupMode ? $('#login-backup').value.trim() : otpValue());
    function clearTotp() {
        const bk = $('#login-backup'); if (bk) bk.value = '';
        $$('.otp-slot').forEach((s) => { s.value = ''; s.classList.remove('is-filled'); });
    }
    function focusTotp() {
        if (totpBackupMode) { const bk = $('#login-backup'); if (bk) bk.focus(); }
        else { const s = $('.otp-slot'); if (s) s.focus(); }
    }
    // Switch between the app-code slots and the single backup-code field.
    function setTotpMode(backup) {
        totpBackupMode = !!backup;
        const otp = $('#login-otp'), bk = $('#login-backup');
        if (!otp || !bk) return;
        otp.hidden = backup;
        bk.hidden = !backup;
        const label = $('#login-totp-label');
        label.setAttribute('for', backup ? 'login-backup' : 'login-otp-0');
        label.textContent = backup ? 'Backup-Code' : 'Zwei-Faktor-Code';
        $('#login-backup-toggle').textContent = backup ? 'Stattdessen App-Code' : 'Backup-Code verwenden';
        $('#login-totp-help').textContent = backup
            ? 'Einmal-Code aus deiner Backup-Liste (Format ABCD-EFGH-IJKL).'
            : '6-stelliger Code aus der App – oder ein Backup-Code, falls kein Handy zur Hand.';
        clearTotp();
    }
    // Belegungspuls-Hintergrund (Login-04): ein Stellplatz-Raster, dessen Felder in
    // Wellen aus der Mitte pulsieren. Die radiale Staffelung sitzt im animation-delay
    // je Zelle — via CSSOM gesetzt, weil die CSP Inline-Styles blockt. Einmalig gebaut.
    // Phasen-Seed fuer den Login-Puls: jede Zelle bekommt einen FESTEN Versatz, der
    // ueber Soft-Reloads (F5) STABIL bleibt und nur bei einem Hard-Reload (Strg+F5)
    // neu gewuerfelt wird — dieselbe Logik wie beim Marken-Fahrzeug/Favicon (siehe
    // pickVehicleIndex): bei einem Hard-Reload umgeht der Browser den Service Worker,
    // also ist navigator.serviceWorker.controller dann null.
    let loginBayRng = null;
    function seededLoginRng() {
        if (loginBayRng) return loginBayRng;
        const controlled = !('serviceWorker' in navigator) || !!navigator.serviceWorker.controller;
        let seed = NaN;
        if (controlled) {
            try { seed = parseInt(localStorage.getItem('parkrr-login-seed'), 10); } catch { /* storage blocked */ }
        }
        if (!Number.isFinite(seed)) {
            seed = (Math.random() * 0x100000000) >>> 0;
            try { localStorage.setItem('parkrr-login-seed', String(seed)); } catch { /* storage blocked */ }
        }
        // mulberry32: winziger, deterministischer PRNG — gleicher Seed, gleiche Folge.
        let a = seed >>> 0;
        loginBayRng = function () {
            a = a + 0x6D2B79F5 | 0;
            let t = Math.imul(a ^ a >>> 15, 1 | a);
            t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
            return ((t ^ t >>> 14) >>> 0) / 0x100000000;
        };
        return loginBayRng;
    }
    function paintLoginBays() {
        const box = $('#login-bays');
        if (!box) return;
        // Wie im Artefakt: die Stellplatz-Felder werden in scheinbar ZUFÄLLIGER
        // Reihenfolge hervorgehoben — kein Kreis von innen nach außen. Jede Zelle
        // bekommt einen festen Phasen-Versatz (negatives Delay), also glimmt das
        // Raster verstreut auf. Der Versatz kommt aus einem stabilen Seed, damit ein
        // F5 dasselbe Muster zeigt; neu gewuerfelt nur bei Hard-Reload.
        // Zellzahl aus dem Viewport ableiten (56px Zelle + 140px gap = 196px Raster),
        // damit JEDER Screen von oben bis unten gefuellt ist — nicht mehr fix 180.
        // Nur FEHLENDE Zellen ergaenzen (nie neu aufbauen): bestehende behalten ihre
        // Phase, ueberzaehlige bei kleineren Fenstern werden geclippt.
        const rng = seededLoginRng();
        const DUR = 20, PITCH = 196;
        // An die WANDUHR ankern: die Zyklus-Position einer Zelle ist (jetzt + Versatz)
        // mod DUR (= CSS animation-duration von .lv-bay). Dadurch setzt die Animation
        // nach einem Reload dort wieder an, wo sie ohne Reload staende — kein sichtbarer
        // Ruecksprung an den Zyklusanfang, sie laeuft optisch einfach weiter.
        const nowSec = Date.now() / 1000;
        const need = (Math.ceil(window.innerWidth / PITCH) + 1) * (Math.ceil(window.innerHeight / PITCH) + 1);
        for (let i = box.childElementCount; i < need; i++) {
            const cell = el('i');
            const delay = (nowSec + rng() * DUR) % DUR;
            cell.style.animationDelay = '-' + delay.toFixed(2) + 's';
            box.append(cell);
        }
    }
    // instead: Der Hinweis, der statt der Anmeldung dasteht, solange auf eine Antwort gewartet wird.
    function showLogin(logoutFailed = false, instead = null) {
        // Die Ansicht gibt es nicht mehr: was für sie noch unterwegs ist (eine Löschvorschau, ein
        // ladender Plan), öffnet und baut über der Anmeldung nichts mehr.
        renderSeq++; clearRouteLayout(); leaveQuestions();
        $('#app-view').hidden = true;
        $('#login-view').hidden = false;
        paintLoginBays();
        $('#login-totp-wrap').hidden = true;
        $('#login-form').classList.remove('is-2fa');
        setTotpMode(false);
        setPwVisible(false);
        const pkBtn = $('#passkey-login');
        const showPk = !!(state.capabilities.passkeys && webauthnSupported());
        if (pkBtn) pkBtn.hidden = !showPk;
        const or = $('#login-or'); if (or) or.hidden = !showPk;
        // Passkey-only (Hundert 42): den Passwortteil GAR NICHT zeigen, statt ihn
        // beim Absenden am Server scheitern zu lassen. Ohne Passkey-Unterstützung im
        // Browser bleibt die Maske sichtbar — mit Hinweis wäre schöner, aber ein
        // Formular, das der Server sicher ablehnt, ist die schlechteste Variante.
        const pkOnly = !!state.capabilities.passkey_only && showPk;
        $('#login-form').classList.toggle('pk-only', pkOnly);
        [document.querySelector('label[for="login-username"]'),
            $('#login-username'),
            document.querySelector('label[for="login-password"]'),
            $('#login-password') && $('#login-password').closest('.input-affix'),
            $('#login-form button[type="submit"]'),
        ].forEach((n) => { if (n) n.hidden = pkOnly; });
        if (or) or.hidden = !showPk || pkOnly;
        document.querySelectorAll('#logout-pending, #logout-running, #start-waiting').forEach((n) => n.remove());
        // Verborgen samt dem Passkey darin. Den Fokus nimmt ein Feld erst an, wenn es zu sehen ist.
        $('#login-form').hidden = logoutFailed || !!instead;
        if (!logoutFailed && !instead) $(pkOnly ? '#passkey-login' : '#login-username').focus();
        if (instead) $('#login-form').before(instead);
        if (logoutFailed) {
            // Local privacy lock is not proof that the server session was revoked.
            const retry = el('button', { class: 'btn btn-primary', type: 'button', onclick: async () => {
                retry.disabled = true;
                await logout();
            } }, 'Abmeldung erneut versuchen');
            const notice = el('div', { id: 'logout-pending', class: 'load-notice', role: 'alert' },
                el('p', {}, 'Abmeldung nicht bestätigt. Die Ansicht ist gesperrt, die Serversitzung kann aber noch aktiv sein.'),
                session ? null : el('p', {}, 'Die vorige Version hat nicht vermerkt, wessen Abmeldung es war. Ein neuer Versuch meldet ab, wer jetzt in diesem Browser angemeldet ist.'), retry);
            $('#login-form').before(notice);
            retry.focus();
        }
    }
    // Beim Start zeigt die Seite erst etwas, wenn der Server geantwortet hat. Bleibt er still, sagt es nach vier Sekunden
    // ein Hinweis, sonst bliebe sie leer. Die Anfrage läuft weiter: Kommt die Antwort doch noch, geht es mit ihr weiter
    // wie sonst. Gerufen, bevor gewartet wird; das Ergebnis nimmt den Hinweis zurück, wenn nichts mehr aussteht.
    function sayWhenSilent() {
        const timer = setTimeout(() => {
            const again = el('button', { class: 'btn btn-primary', type: 'button', onclick: reloadPage }, 'Neu laden');
            showLogin(false, el('div', { id: 'start-waiting', class: 'load-notice', role: 'alert' },
                el('p', {}, 'Der Server antwortet noch nicht. Sobald er antwortet, geht es hier von selbst weiter.'), again));
            again.focus();
            document.documentElement.classList.remove('preboot');
            syncThemeColor();
        }, 4000);
        return () => { clearTimeout(timer); $('#start-waiting')?.remove(); };
    }
    // Die Sitzung, der eine offene Abmeldung gilt: die, die der Browser beim ersten Versuch hatte. Hat er
    // seither eine andere (neu angemeldet, neues Passwort), kann er die gemeinte nicht mehr beenden, und
    // der Vermerk gilt nicht mehr.
    let unconfirmed = null;
    const replaced = () => unconfirmed !== null && ![unconfirmed, ''].includes(sessionMark());
    // Ob feststeht, dass es die Sitzung dieses Kontos ist.
    const knownOwn = () => !!session?.token && markOf(session.token) === unconfirmed;
    // Vermerkt die offene Abmeldung, und wessen sie ist: Nach einem Neuladen beendete sie sonst die Sitzung, die
    // dann da ist. Ein eigener Eintrag, weil eine ältere Version (nach einem Rollback) nur die 1 kennt.
    const noteLogout = () => {
        try {
            sessionStorage.setItem('parkrr.logoutPending', '1');
            if (session) sessionStorage.setItem('parkrr.logoutAccount', JSON.stringify({ id: session.id, name: session.name, of: unconfirmed, own: knownOwn() || undefined }));
        } catch { /* storage may be unavailable */ }
    };
    const forgetLogout = () => { try { sessionStorage.removeItem('parkrr.logoutPending'); sessionStorage.removeItem('parkrr.logoutAccount'); } catch { /* storage may be unavailable */ } };
    // Konten, deren Abmeldung die Seite aufgeben musste, ohne dass das Ende der Sitzung feststeht. Meist hat
    // die neue Anmeldung sie beendet, aber nicht, wenn zwei zugleich unterwegs waren: Dann brachte keine das
    // Cookie der anderen mit. Das steht im Streifen, bis es jemand wegklickt, auch nach dem Neuladen.
    const GIVEN_UP = 'parkrr.logoutGivenUp'; // liest eine ältere Version nicht
    let givenUp = [];
    try { const kept = JSON.parse(sessionStorage.getItem(GIVEN_UP)); if (Array.isArray(kept)) givenUp = kept; } catch { /* storage may be unavailable */ }
    function keepGivenUp(names) {
        givenUp = names;
        try { if (names.length) sessionStorage.setItem(GIVEN_UP, JSON.stringify(names)); else sessionStorage.removeItem(GIVEN_UP); } catch { /* storage may be unavailable */ }
        paintBanner();
    }
    // Ohne Namen ist nicht bekannt, wessen sie war (eine ältere Version hat es nicht vermerkt).
    const giveUpLogout = (name) => { forgetLogout(); if (name) keepGivenUp([...new Set([...givenUp, name])]); };
    // Schon mit der Seite: Eine ältere Version (nach einem Rollback) prüft das nicht und beendete die neue.
    window.addEventListener('pagehide', () => { if (replaced()) giveUpLogout(session?.name); });
    // Beim Laden: ob hier noch eine Abmeldung offen ist, die der Sitzung dieses Browsers gilt. Nach
    // einem Absturz des Tabs steht der Vermerk auch da, wenn er nicht mehr gilt.
    function logoutPending() {
        let pending = false;
        try {
            pending = sessionStorage.getItem('parkrr.logoutPending') === '1';
            // Wessen sie ist. Eine ältere Version hat es nicht vermerkt: Dann bleibt session leer (init).
            const whose = pending && JSON.parse(sessionStorage.getItem('parkrr.logoutAccount'));
            if (whose) unconfirmed = whose.of ?? null;
            if (replaced()) { unconfirmed = null; giveUpLogout(whose.name); return false; }
            // own: Dass es die Sitzung dieses Kontos ist, stand schon fest. Hat der Browser sie noch, braucht die Seite nicht
            // zu fragen, und die Abmeldung geht auch hinaus, wenn gerade niemand sagt, wessen Sitzung es ist.
            if (whose) session = { id: whose.id, name: whose.name, token: (whose.own && getCookie('parkrr_csrf')) || null, other: '' };
        } catch { /* storage may be unavailable */ }
        return pending;
    }
    let offered; // wartet, bis feststeht, was der Server kann (init)
    async function logout() {
        // proven: Die Sitzung dieses Kontos ist beendet, das steht fest, oder hier war schon keine mehr.
        let logoutFailed = false, proven = false, timer;
        if (unconfirmed === null) unconfirmed = sessionMark();
        leaveToasts(); // Eine Löschung, die noch wartet, unterbleibt.
        noteLogout();
        // Gesperrt ist die Seite sofort, nicht erst mit der Antwort: Ohne angemeldetes Konto geht außer der
        // Abmeldung nichts mehr hinaus (ownToken), und keine Rückfrage öffnet sich.
        state.user = null;
        // Ein offener Dialog (z. B. ein Formular, dessen Speichern an der
        // abgelaufenen Sitzung scheiterte) läge sonst modal über der Anmeldung.
        document.querySelectorAll('dialog[open]').forEach((d) => d.close());
        showLogin(false, el('div', { id: 'logout-running', class: 'load-notice', role: 'status' }, 'Wird abgemeldet …'));
        // Bis zur Antwort geht hier gar nichts. Darum eine Frist für alles, auch für die Nachfrage, die auf
        // eine Ablehnung noch folgt (handle). Erst aufgeben, dann abbrechen: Safari 15 nennt dabei keinen Grund.
        const abort = new AbortController();
        const deadline = new Promise((resolve, reject) => {
            timer = setTimeout(() => { const late = new Error('Keine Antwort auf die Abmeldung'); reject(late); abort.abort(late); }, 8000);
        });
        try {
            const { status, ended } = await Promise.race([api.post('/auth/logout', undefined, {}, unconfirmed, abort.signal), deadline]) || {};
            // no_session: Unterwegs war das Cookie weg, und der Server hatte nichts zu beenden. Alles andere
            // ist nicht von ihm.
            logoutFailed = status !== 'ok' && status !== 'no_session';
            // Dass es die Sitzung nicht mehr gibt, sagt nur ended: Eine ältere Version antwortet auch dann „ok“,
            // wenn keine ankam. Und bei der Ausnahme in ownToken kann es die eines anderen Kontos gewesen sein.
            proven = ended === true && knownOwn();
        } catch (e) {
            // Dasselbe Konto hat sich seither neu angemeldet. Diese Sitzung bleibt, und die Seite öffnet
            // sich mit ihr, wie wenn sie neu geladen wird, solange die Abmeldung noch offen ist.
            if (e.ended) { unconfirmed = null; giveUpLogout(session?.name); location.reload(); return; }
            // Die eigene Sitzung gibt es in diesem Browser nicht mehr: Angemeldet ist niemand oder ein
            // anderes Konto. Dessen Sitzung bleibt, und der Hinweisstreifen sagt es.
            logoutFailed = !(e.otherAccount || e.nobody);
            // Nichts zu sagen ist nur, wenn hier schon beim ersten Versuch keine mehr war, etwa im zweiten Tab nach
            // dem Abmelden im ersten. Sonst kann bloß ihr Cookie fehlen, und sie selbst gilt noch.
            proven = !!e.nobody && unconfirmed === '' && sessionMark() === '';
        } finally { clearTimeout(timer); }
        if (!logoutFailed) {
            unconfirmed = null; forgetLogout();
            if (!proven) giveUpLogout(session?.name);
        }
        leaveToasts(); // was in dieser Zeit noch dazukam, etwa von einem Speichern, das schon unterwegs war
        // Die Oberfläche wird beim Abmelden NICHT neu geladen, erst wenn sich danach ein anderes
        // Konto anmeldet (signedIn). Was hier getippt und gewählt war, geht trotzdem gleich:
        // Suchbegriffe (oft Kundennamen) und Vorfilter, dazu die Mehrfachauswahl der Gefährte
        // und Posten. Auch dasselbe Konto beginnt nach dem Anmelden von vorn.
        listState.clear();
        // Ebenso die Filter der Register neben Person, Gefährt und Rechnung.
        for (const kind of Object.keys(registerQuery)) delete registerQuery[kind];
        bulkSel.clear();
        bulkMode = false;
        chargeSel.clear();
        chargeBulkMode = false;
        dashYear = null;
        calMonth = null;
        // Die 2FA-Hinweis-Sperre ist an die SITZUNG gebunden, nicht an die Seite.
        // Blieb sie gesetzt, bekam der nächste Anmeldende ohne zweiten Faktor am
        // selben Rechner keinen Hinweis und keine Weiterleitung mehr, sondern auf
        // jeder Route nur "Fehler: 2fa_enrollment_required" — ohne zu erfahren, was
        // zu tun ist. Ebenso die Zählerstände fremder Listen.
        twoFARedirected = false;
        twoFALoggingOut = false;
        sessionLoggingOut = false;
        authFloor = reqSeq;
        totalCounts.clear();
        // Womit man sich hier wieder anmelden kann, steht erst mit dieser Antwort fest.
        if (!logoutFailed) { const answered = sayWhenSilent(); await offered; answered(); }
        showLogin(logoutFailed);
    }

    // ---------- passkeys (WebAuthn) ----------
    const webauthnSupported = () => typeof window.PublicKeyCredential !== 'undefined';
    const b64uToBuf = (s) => {
        s = String(s).replace(/-/g, '+').replace(/_/g, '/');
        const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
        const bin = atob(s + pad);
        const buf = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
        return buf.buffer;
    };
    const bufToB64u = (buf) => {
        const bytes = new Uint8Array(buf);
        let bin = '';
        for (const b of bytes) bin += String.fromCharCode(b);
        return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    };

    async function passkeyRegister() {
        if (!webauthnSupported()) { toast('Dieses Gerät unterstützt keine Passkeys', 'error'); return; }
        try {
            const opts = await withStepUp((pw) => api.post('/passkeys/register/begin', { password: pw }));
            const pk = opts.publicKey;
            pk.challenge = b64uToBuf(pk.challenge);
            pk.user.id = b64uToBuf(pk.user.id);
            if (pk.excludeCredentials) pk.excludeCredentials.forEach((c) => { c.id = b64uToBuf(c.id); });
            const cred = await navigator.credentials.create({ publicKey: pk });
            await api.post('/passkeys/register/finish', {
                id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
                response: {
                    attestationObject: bufToB64u(cred.response.attestationObject),
                    clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                    transports: cred.response.getTransports ? cred.response.getTransports() : [],
                },
                clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
            });
            toast('Passkey hinzugefügt', 'success');
            render();
        } catch (e) {
            if (e && (e.name === 'NotAllowedError' || e.cancelled)) return; // user cancelled the prompt / step-up
            toast(e.message || 'Passkey-Registrierung fehlgeschlagen', 'error');
        }
    }

    async function passkeyLogin() {
        if (!webauthnSupported()) { toast('Dieses Gerät unterstützt keine Passkeys', 'error'); return; }
        const errEl = $('#login-error'); errEl.hidden = true;
        try {
            const opts = await api.post('/auth/passkey/login/begin', {});
            const pk = opts.publicKey;
            pk.challenge = b64uToBuf(pk.challenge);
            if (pk.allowCredentials) pk.allowCredentials.forEach((c) => { c.id = b64uToBuf(c.id); });
            const cred = await navigator.credentials.get({ publicKey: pk });
            signedIn(await api.post('/auth/passkey/login/finish', {
                id: cred.id, rawId: bufToB64u(cred.rawId), type: cred.type,
                response: {
                    authenticatorData: bufToB64u(cred.response.authenticatorData),
                    clientDataJSON: bufToB64u(cred.response.clientDataJSON),
                    signature: bufToB64u(cred.response.signature),
                    userHandle: cred.response.userHandle ? bufToB64u(cred.response.userHandle) : null,
                },
                clientExtensionResults: cred.getClientExtensionResults ? cred.getClientExtensionResults() : {},
            }));
        } catch (e) {
            if (e && e.name === 'NotAllowedError') return; // user cancelled
            errEl.textContent = e.message || 'Passkey-Anmeldung fehlgeschlagen';
            errEl.hidden = false;
        }
    }

    function passkeysCard() {
        const card = el('div', { class: 'card' },
            el('div', { class: 'page-head' }, el('h3', {}, 'Passkeys'),
                el('button', { class: 'btn-sect', onclick: passkeyRegister }, '+ Passkey')),
            el('p', { class: 'muted' }, 'Anmeldung per Fingerabdruck/Gesichtserkennung – ohne Passwort.'));
        const list = el('div', {});
        card.append(list);
        const refresh = async () => {
            list.innerHTML = '';
            let creds = [];
            try { creds = await api.get('/passkeys'); } catch { /* ignore */ }
            if (!creds.length) { list.append(el('p', { class: 'muted' }, 'Noch keine Passkeys.')); return; }
            for (const c of creds) {
                list.append(el('div', { class: 'balance' },
                    el('div', {}, el('div', {}, esc(c.name)),
                        el('div', { class: 't-time' }, 'seit ' + fmtDate(c.created_at) +
                            (c.last_used_at ? ' · zuletzt ' + fmtDate(c.last_used_at) : ''))),
                    el('button', { class: 'btn btn-ghost btn-sm', onclick: () => delPasskey(c) }, 'Entfernen')));
            }
        };
        refresh();
        return card;
    }
    async function delPasskey(c) {
        const remainingAccess = state.capabilities.passkey_only
            ? 'Andere Passkeys bleiben gültig; mindestens ein Passkey muss erhalten bleiben.'
            : 'Andere Passkeys und dein Passwort bleiben gültig.';
        if (!await confirmDialog('Passkey entfernen?', `„${c.name}“ wird entfernt. Anmeldung mit diesem Gerät ist danach nicht mehr möglich. ${remainingAccess}`, 'Entfernen')) return;
        try {
            await withStepUp((password) => api.del('/passkeys/' + c.id, { password }), {
                allowPassword: !state.capabilities.passkey_only,
            });
            toast('Passkey entfernt', 'success');
            render();
        } catch (e) {
            if (!e?.cancelled) toast(e?.message || 'Entfernen fehlgeschlagen', 'error');
        }
    }

    // Der Sprunglink wird IMMER gebunden — auch auf dem Kundenportal, das den
    // Rest von init() ueberspringt. Fehlte die Bindung dort, lief die normale
    // Anker-Navigation: der ERSTE Tastendruck (Tab, Enter) ersetzte
    // `#/portal/<token>` durch `#page` und warf damit den Zugangs-Token aus der
    // Adresszeile. Neuladen, Zurueck oder ein Lesezeichen landeten danach ohne
    // Token — gemessen, nicht vermutet.
    // Das Ziel wird beim Klick aufgeloest, weil je nach Ansicht eine andere Region
    // sichtbar ist; `#page` liegt im verborgenen App-Shell, solange das Portal laeuft.
    function bindSkipLink() {
        const link = $('.skip-link');
        if (!link) return;
        link.addEventListener('click', (e) => {
            e.preventDefault();
            // Sichtbarkeit am BESITZER pruefen, nicht am Ziel: #page liegt in
            // #app-view, und nur die Huelle traegt `hidden`. Ein Test auf
            // !page.hidden war deshalb IMMER wahr — im Portal gewann #page und der
            // Sprunglink setzte den Fokus in einen verborgenen Teilbaum.
            const target = [['#page', '#app-view'], ['#portal-view', '#portal-view'], ['#login-view', '#login-view']]
                .map(([sel, ownerSel]) => [$(sel), $(ownerSel)])
                .filter(([n, owner]) => n && owner && !owner.hidden)
                .map(([n]) => n)[0];
            if (!target) return;
            if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
            target.focus({ preventScroll: true });
            target.scrollIntoView({ block: 'start' });
        });
    }
    function bindStatic() {
        $('#login-form').addEventListener('submit', async (e) => {
            e.preventDefault();
            const submit = $('#login-form button[type="submit"]');
            if (submit.disabled) return;
            submit.disabled = true;
            submit.setAttribute('aria-busy', 'true');
            submit.textContent = 'Anmelden …';
            const errEl = $('#login-error'); errEl.hidden = true;
            const body = { username: $('#login-username').value, password: $('#login-password').value };
            const totp = getTotpValue();
            if (totp) body.totp_code = totp;
            try {
                const user = await api.post('/auth/login', body);
                $('#login-password').value = ''; clearTotp();
                signedIn(user);
            } catch (err) {
                if (err.data && err.data.totp_required) {
                    $('#login-totp-wrap').hidden = false;
                    $('#login-form').classList.add('is-2fa');
                    focusTotp();
                    errEl.textContent = totp ? err.message : 'Bitte Zwei-Faktor-Code eingeben.';
                } else {
                    // A plain auth failure (not a 2FA prompt) — e.g. the user went
                    // back and mistyped the password — so clear any stale 2FA step
                    // rather than leaving a "Passwort korrekt" banner next to an
                    // "invalid credentials" error.
                    $('#login-totp-wrap').hidden = true;
                    $('#login-form').classList.remove('is-2fa');
                    setTotpMode(false); // resets to app-code mode and clears the slots
                    errEl.textContent = err.message;
                }
                errEl.hidden = false;
            } finally {
                submit.disabled = false;
                submit.setAttribute('aria-busy', 'false');
                submit.textContent = 'Anmelden';
            }
        });
        const pkBtn = $('#passkey-login');
        if (pkBtn) pkBtn.addEventListener('click', passkeyLogin);
        buildOtp();
        $('#login-pw-toggle').addEventListener('click', () => setPwVisible($('#login-password').type === 'password'));
        $('#login-backup-toggle').addEventListener('click', () => setTotpMode(!totpBackupMode));
        $('#theme-btn').addEventListener('click', toggleTheme);
        // Backup-Ampel neben dem Design-Umschalter. Tap schaltet das Popover um —
        // Hover und Fokus erledigt das CSS, aber auf Touch gibt es kein Hover.
        (function () {
            const wrap = $('#bkdot'), btn = $('#bkdot-btn');
            if (!wrap || !btn) return;
            const close = closeBackupPop; // derselbe Weg wie für den Link im Popover
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                // Beim SCHLIESSEN über close() gehen, nicht nur die Klasse umschalten:
                // sonst bleibt der Fokus auf dem Button, :focus-within hält das Popover
                // sichtbar offen und aria-expanded meldet gleichzeitig "false".
                if (wrap.classList.contains('is-open')) { close(); return; }
                wrap.classList.add('is-open');
                btn.setAttribute('aria-expanded', 'true');
            });
            document.addEventListener('click', (e) => { if (!wrap.contains(e.target)) close(); });
            document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
        })();
        $('#menu-btn').addEventListener('click', openMenu);
        $$('.tab').forEach((t) => t.addEventListener('click', () => navigate(t.dataset.route)));
        for (const id of ['#modal', '#confirm', '#menu']) {
            $(id).addEventListener('click', (e) => {
                if (e.target !== e.currentTarget) return;
                const guard = e.currentTarget._canClose; // a gated contentModal blocks backdrop dismissal
                if (!guard || guard()) e.currentTarget.close();
            });
        }
        window.addEventListener('hashchange', () => { leaveQuestions(); if (state.user) renderRoute(); });
    }

    // PWA install prompt: offer installation when the browser allows it.
    let deferredInstall = null;
    function setupInstallPrompt() {
        window.addEventListener('beforeinstallprompt', (e) => {
            e.preventDefault();
            deferredInstall = e;
            toastAction('Parkrr als App installieren?', 'Installieren', runInstallPrompt, 8000);
        });
        // Nach erfolgreicher Installation ist das Angebot gegenstandslos.
        window.addEventListener('appinstalled', () => { deferredInstall = null; });
    }
    // Zweite Chance: der Toast lief nach 8 Sekunden ab und das Angebot war für immer
    // weg (Chrome loggt dann "Banner not shown ... must call prompt()"). Das Menü hält
    // den aufgehobenen Event dauerhaft verfügbar (Hundert PWA-64).
    async function runInstallPrompt() {
        if (!deferredInstall) return;
        const ev = deferredInstall;
        deferredInstall = null; // ein Event ist einmalig verwendbar
        try { ev.prompt(); await ev.userChoice; } catch { /* vom Browser verworfen */ }
    }
    const canInstall = () => !!deferredInstall;
    // Offline indicator: a banner plus a body class while the network is down. The same banner says
    // when another account is signed in in this browser by now (confirmSession).
    function setupOfflineIndicator() {
        const banner = el('div', { class: 'offline-banner', role: 'status', 'aria-live': 'polite', hidden: true }, t('offline.banner'));
        document.body.append(banner);
        let shown = '';
        const line = (text, label, onclick) => el('div', {}, text + ' ', el('button', { class: 'btn btn-sm', type: 'button', onclick }, label));
        const update = () => {
            const off = navigator.onLine === false, down = off || reach.down, other = (!down && session && session.other) || '';
            // Nur neu gebaut, wenn sich etwas ändert: Sonst läse ein Screenreader es jedes Mal wieder vor, und der Knopf verlöre den Fokus.
            const now = JSON.stringify([down, off, other, givenUp]);
            if (now === shown) return;
            shown = now;
            const lines = down ? [t(off ? 'offline.banner' : 'offline.server')] : [];
            // Der Knopf, weil die installierte App keinen eigenen zum Neuladen hat.
            if (other) lines.push(line(other + '.', 'Neu laden', reloadPage));
            for (const name of givenUp) {
                lines.push(line('Die Abmeldung von „' + name + '“ ist nicht bestätigt. Ob die Sitzung beendet ist, zeigt „Aktive Sitzungen“ in den Einstellungen dieses Kontos.',
                    'Verstanden', () => keepGivenUp(givenUp.filter((n) => n !== name))));
            }
            banner.replaceChildren(...lines);
            banner.hidden = !lines.length;
            document.body.classList.toggle('is-offline', down);
        };
        reach.onChange = update;
        // Zurück im Netz oder zurück in der App: sofort nachfragen statt den Takt abzuwarten.
        const recheck = () => { if (reach.down) scheduleReachProbe(0); };
        window.addEventListener('online', () => { update(); recheck(); });
        window.addEventListener('offline', update);
        document.addEventListener('visibilitychange', () => {
            if (document.hidden) return;
            recheck();
            // Zurück in diesem Tab, und in einem anderen hat die Sitzung gewechselt: gleich klären,
            // nicht erst, wenn hier etwas eingegeben ist.
            if (state.user && getCookie('parkrr_csrf') !== session.token) api.get('/auth/me').catch(() => { /* sagt der Streifen oder die Anmeldung */ });
            // Auf der Anmeldeseite fragt niemand mehr nach. Dort gilt die Zeile, solange der Browser die Sitzung hat, von der sie spricht.
            if (!state.user && session?.other && getCookie('parkrr_csrf') !== session.otherToken) { session.other = ''; update(); }
        });
        update();
    }

    // ---------- rotating brand vehicle (login logo / topbar logo / favicon) ----------
    // Picks one vehicle per session (persisted), so refreshes stay stable and a new
    // session shows a new one — the login logo, topbar logo and favicon all match.
    const VEHICLES = [
        '<path d="M4.5 12 12 5.2 19.5 12"/><path d="M6.6 12.2v6.3M17.4 12.2v6.3"/><rect x="9" y="14.4" width="6" height="4" rx="1.1"/>',
        '<path d="M4.5 15.5v-3c0-.5.15-1 .45-1.4l1.7-2.3c.35-.5.9-.8 1.5-.8h6.7c.6 0 1.15.3 1.5.75l1.75 2.35c.3.4.45.9.45 1.4v3"/><path d="M2.5 15.5h19"/><circle cx="7.3" cy="16.3" r="1.7"/><circle cx="16.7" cy="16.3" r="1.7"/>',
        '<path d="M3 15V11a3 3 0 0 1 3-3h9.7a2.8 2.8 0 0 1 2.8 2.8V15Z"/><path d="M2.5 15h16.5"/><path d="M18.5 13.2H22"/><rect x="5.5" y="10" width="4.5" height="3.3" rx=".6"/><circle cx="12.6" cy="16.3" r="1.8"/>',
        '<path d="M3 14.5V11h13.5v3.5"/><path d="M3 14.5h13.5"/><path d="M16.5 12.8H21"/><circle cx="9" cy="16.3" r="1.8"/>',
        '<path d="M3.5 13.5h16.5l-1.7 3.3a2 2 0 0 1-1.8 1.1H7a2 2 0 0 1-1.8-1.1L3.5 13.5Z"/><path d="M8.5 13.5v-3l4 1.3v1.7"/><path d="M2.5 20.4c1.4.9 2.7.9 4 0s2.6-.9 4 0 2.7.9 4 0 2.6-.9 4 0"/>',
        '<path d="M2.5 16V9.2A1.2 1.2 0 0 1 3.7 8H13v8"/><path d="M13 8h3.4c.4 0 .8.2 1.05.5l2.3 3c.25.35.4.75.4 1.2V16H13"/><rect x="4.5" y="10" width="4" height="3" rx=".5"/><circle cx="7" cy="16.6" r="1.7"/><circle cx="16.6" cy="16.6" r="1.7"/>',
        '<path d="M2.5 16v-4.8C2.5 9 4 7.5 6.2 7.5h9.6C18 7.5 19.5 9 19.5 11.2V16"/><path d="M2.5 12h17M11 8v4"/><circle cx="6.5" cy="16.6" r="1.7"/><circle cx="15.5" cy="16.6" r="1.7"/>',
        '<circle cx="5.5" cy="15.5" r="3.2"/><circle cx="18.5" cy="15.5" r="3.2"/><path d="M5.5 15.5l3.2-4.5h4.3l1.9 3.1"/><path d="M8.7 11 7.9 8.4H11"/><path d="M15 14.2l3.5 1.3"/>',
        '<path d="M4 16.4h14l-1.6 2.6a1.8 1.8 0 0 1-1.5.9H7.1a1.8 1.8 0 0 1-1.5-.9L4 16.4Z"/><path d="M11.2 15V3.6L17.6 15Z"/><path d="M11.2 15H5.4L11.2 8.6"/>',
        '<path d="M3 14.2h13.6a3 3 0 0 1-3 2.9H6a3 3 0 0 1-3-2.9Z"/><path d="M11 14l3.3-3.2 1.8 1"/><path d="M2.5 20c1.3.9 2.6.9 4 0s2.6-.9 4 0 2.6.9 4 0 2.6-.9 4 0"/>',
        '<path d="M3 15.5v-2.2l1.6-.6 1.4-3c.3-.6.9-1 1.6-1h6c.6 0 1.2.3 1.5.9l1.4 2.9 2.5.9v2.1"/><path d="M2.5 15.5h19"/><path d="M6 12.7h5"/><circle cx="7.3" cy="16.3" r="1.7"/><circle cx="16.7" cy="16.3" r="1.7"/>',
    ];
    // Gewünschtes Verhalten: normaler Reload (F5) → GLEICHES Fahrzeug; Hard-Reload
    // (Strg+Umschalt+R) → NEUES Fahrzeug.
    // Der verlässliche Unterschied: ein Hard-Reload UMGEHT den Service Worker, die
    // Seite ist dann nicht SW-kontrolliert → navigator.serviceWorker.controller ist
    // null. Ein normaler Load/Soft-Reload unter aktivem SW hat einen Controller.
    // Also: Controller da → gespeichertes
    // Fahrzeug aus localStorage behalten; kein Controller (Hard-Reload / allererste
    // Wahl / kein SW) → neu würfeln und speichern. Ohne SW-Unterstützung immer behalten.
    // vehIndex cacht die Wahl für die Seitenlebensdauer, damit JEDES Glyph — Kopf-Logo,
    // Login-Badge, Favicon, später der Portal-Kopf — auf demselben Fahrzeug sitzt.
    let vehIndex = -1;
    function pickVehicleIndex() {
        if (vehIndex >= 0 && vehIndex < VEHICLES.length) return vehIndex;
        const controlled = !('serviceWorker' in navigator) || !!navigator.serviceWorker.controller;
        let idx = -1;
        if (controlled) {
            try { idx = parseInt(localStorage.getItem('parkrr-veh'), 10); } catch { /* storage blocked */ }
        }
        if (!(idx >= 0 && idx < VEHICLES.length)) {
            idx = Math.floor(Math.random() * VEHICLES.length);
            try { localStorage.setItem('parkrr-veh', String(idx)); } catch { /* storage blocked */ }
        }
        vehIndex = idx;
        return idx;
    }
    // Baut das Marken-Glyph für EIN Element — auch für Ansichten, die nach init()
    // entstehen (Portal) und den document-weiten applyBrand-Lauf samt Favicon-
    // Neuaufbau nicht brauchen.
    const brandGlyph = (size, idx = pickVehicleIndex()) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${VEHICLES[idx]}</svg>`;
    function applyBrand() {
        // pickVehicleIndex() ist jetzt seitenweit stabil (in vehIndex gecacht) —
        // Kopf-Logos, Login-Badge, Favicon und ein später gerendertes Portal-Glyph
        // teilen sich damit dasselbe Fahrzeug, auch bei blockiertem Storage.
        const inner = VEHICLES[pickVehicleIndex()];
        $$('.brand-veh').forEach((node) => { node.innerHTML = brandGlyph(node.dataset.veh || 24); });
        // Favicon: a filled teal tile + white glyph so it reads at tab size, and it
        // rotates with the logos. Drop every existing icon link first, otherwise the
        // static favicon.ico (sizes="any") wins and the dynamic one is ignored.
        // Tile bleibt bewusst auf #0d9488 wie die statischen Icons (icons/*.svg,
        // favicon.ico) — nicht auf der neuen Marke #0F7A73: Tab-Favicon und
        // installiertes App-Icon sollen dieselbe Farbe tragen. Nur die Titelleiste
        // (manifest/theme-color) ist petrol.
        const raw = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0d9488"/><g fill="none" stroke="#ffffff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${inner}</g></svg>`;
        document.querySelectorAll('link[rel~="icon"]').forEach((l) => l.remove());
        const link = document.createElement('link');
        link.rel = 'icon';
        link.type = 'image/svg+xml';
        link.href = 'data:image/svg+xml,' + encodeURIComponent(raw);
        document.head.appendChild(link);
    }

    // Sprungziele, die keine Datenzeilen sind: Abschnittsnamen kann /api/search nicht
    // liefern, sie stehen in keiner Tabelle. Also lokal, über Bezeichnung plus
    // Stichwörter — damit "kennzeichen" auf der Gefährte-Seite landet und "preis" bei
    // den Tarifen.
    const CMDK_NAV = [
        { label: 'Übersicht', sub: 'Dashboard', url: '#/dashboard', kw: 'start home uebersicht zahlen kennzahlen' },
        { label: 'Personen', sub: 'Stammdaten', url: '#/persons', kw: 'kunde halter mieter adresse kontakt' },
        { edit: true, label: 'Warteliste', sub: 'Interessenten ohne freien Platz', url: '#/waitlist', kw: 'warteliste interessent anfrage voll warten' },
        { label: 'Serviceaufgaben', sub: 'Laden, Reifendruck, lüften', url: '#/service', kw: 'service aufgabe batterie laden reifen lueften wartung faellig' },
        { label: 'Schlüsselbuch', sub: 'Schlüssel, Handsender, Karten', url: '#/keys', kw: 'schluessel handsender fernbedienung karte zugang tor code' },
        { money: true, label: 'Kontoauszug', sub: 'camt.053 einlesen, Zahlungen zuordnen', url: '#/bank', kw: 'konto bank camt auszug ueberweisung zahlung zuordnen import' },
        { label: 'Gefährte', sub: 'Fahrzeuge', url: '#/vehicles', kw: 'auto wohnwagen wohnmobil boot anhaenger kennzeichen' },
        { money: true, label: 'Zusatzkosten', sub: 'Buchungen', url: '#/finance', kw: 'kosten strom reinigung leistung' },
        { money: true, label: 'Rechnungen', sub: 'Offen, überfällig, bezahlt', url: '#/invoices', kw: 'rechnung beleg mahnung storno offen ueberfaellig' },
        { money: true, label: 'Tarife & Dienste', sub: 'Preise', url: '#/tariffs', kw: 'preis kategorie tarif dienst miete' },
        { label: 'Stellplätze', sub: 'Garagen, Hallen & Planer', url: '#/garages', kw: 'garage halle planer plan stellplatz' },
        { label: 'Einstellungen', sub: '', url: '#/settings', kw: 'optionen konfiguration profil passwort' },
    ];
    // Nur für Admins — ein Sprungziel, das mit 403 endet, hilft niemandem.
    const CMDK_NAV_ADMIN = [
        { label: 'Rechnungs-Einstellungen', sub: 'Nummernkreis & Ausstellung', url: '#/billing', kw: 'rechnung beleg ust nummer' },
        { label: 'Benutzer', sub: 'Zugänge', url: '#/users', kw: 'konto rolle admin bearbeiter' },
        { label: 'Audit-Log', sub: 'Verlauf', url: '#/audit', kw: 'protokoll verlauf wer wann' },
        { label: 'Backup', sub: 'Sicherung', url: '#/backup', kw: 'sicherung archiv wiederherstellen s3' },
    ];
    const CMDK_KIND = { person: 'Person', vehicle: 'Gefährt', invoice: 'Rechnung', garage: 'Garage',
        hall: 'Halle', category: 'Tarif', service: 'Dienst', nav: 'Gehe zu', action: 'Aktion' };
    // Aktionen der Palette (Ausbau 4). Jede öffnet nur einen vorhandenen Dialog; keine
    // eigene Fachlogik. Rollen wie bei den Knöpfen: Leser sehen nur die neutralen.
    const withLookups = (fn) => async () => {
        const here = openingHere();
        if (!state.persons.length || !state.categories.length) { try { await refreshLookups(); } catch (e) { /* Formular meldet selbst, was fehlt */ } }
        if (here()) fn();
    };
    const CMDK_ACTIONS = () => [
        canManage() && { label: 'Person anlegen', sub: 'Neue Stammdaten', kw: 'neu neue person kunde mieter anlegen erstellen', run: () => personForm() },
        canManage() && { label: 'Gefährt einlagern', sub: 'Neues Gefährt mit Tarif', kw: 'neu neues gefaehrt fahrzeug einlagern einstellen anlegen auto wohnwagen wohnmobil', run: withLookups(() => vehicleForm()) },
        canBill() && { label: 'Zusatzkosten buchen', sub: 'Leistung erfassen', kw: 'neu neue position zusatzkosten leistung buchen strom reinigung', run: withLookups(() => chargeForm()) },
        { label: 'Tastenkürzel', sub: 'Übersicht', kw: 'tastatur kuerzel shortcut hilfe taste', run: () => showShortcutHelp() },
        { label: 'Hell oder dunkel', sub: 'Darstellung umschalten', kw: 'theme dunkel hell modus farbe darstellung', run: () => toggleTheme() },
    ].filter(Boolean);

    // Globale Befehlspalette (⌘K / Lupe): springt zu Personen, Gefährten, Rechnungen,
    // Garagen, Hallen, Tarifen und Diensten.
    //
    // Der Vergleich läuft seit der Umstellung im Server (/api/search): dort wird
    // gestemmt, diakritika-gefaltet und ab vier Zeichen auch auf Tippfehler geprüft.
    // Vorher lud diese Funktion /persons und /vehicles vollständig und filterte mit
    // .includes() — das kannte nur zwei Objektarten und verzieh keinen Vertipper.
    function openCommandPalette() {
        if (!state.user || modalIsOpen()) return;
        const opener = document.activeElement;
        const overlay = el('div', { id: 'cmdk', class: 'cmdk', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Suche' });
        // Combobox-Muster: der Fokus bleibt im Eingabefeld, die Auswahl wandert über
        // aria-activedescendant. Vorher trug das Eingabefeld gar keine Rolle — die
        // Pfeiltasten verschoben zwar sichtbar die Auswahl, für Hilfstechnik passierte
        // dabei aber schlicht nichts.
        const input = el('input', { class: 'cmdk-input', type: 'search', autocomplete: 'off',
            'aria-label': 'Suche', role: 'combobox', 'aria-expanded': 'false',
            'aria-controls': 'cmdk-list', 'aria-autocomplete': 'list',
            placeholder: 'Person, Kennzeichen, Rechnung, Halle …' });
        const results = el('div', { class: 'cmdk-results', id: 'cmdk-list', role: 'listbox', 'aria-label': 'Treffer' });
        // Der Hinweistext steht NEBEN der Liste, nicht darin: ein listbox darf nur
        // option-Kinder haben, sonst ist der Baum ungültig (aria-required-children).
        const hint = el('div', { class: 'cmdk-hint', role: 'status' });
        overlay.append(el('div', { class: 'cmdk-box' }, input, results, hint));
        document.body.append(overlay);
        input.focus();

        let items = [], sel = 0, timer = null, seq = 0;
        // seq beim Schließen hochzählen: eine noch laufende Antwort darf die Liste
        // eines bereits geschlossenen Fensters nicht mehr füllen — sonst zeigte ein
        // erneutes Öffnen Treffer zu einer Eingabe, die niemand mehr sieht.
        const close = () => {
            seq++; clearTimeout(timer);
            openQuestions.delete(close); overlay.remove();
            document.removeEventListener('keydown', onKey, true);
            // Fokus zurück, wo er herkam. Ohne das landet er nach dem Schließen auf
            // <body>, und die Tastaturbedienung fängt oben auf der Seite wieder an.
            if (opener && opener.focus && document.contains(opener)) opener.focus();
        };
        openQuestions.add(close); // Sie geht mit der Seite zu, auch wenn die Sitzung endet.
        overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close(); });
        // EIN Weg zum Ziel für Klick und Enter. navigate() statt location.href, damit
        // ein Sprung auf die bereits offene Adresse trotzdem neu zeichnet.
        const go = (it) => { close(); if (it.run) it.run(); else navigate(String(it.url).replace(/^#\/?/, '')); };

        const navHits = (q) => CMDK_NAV.concat(isAdmin() ? CMDK_NAV_ADMIN : [])
            .filter((c) => (!c.money || seesMoney()) && (!c.edit || canManage()))
            .filter((c) => norm(c.label + ' ' + c.sub + ' ' + c.kw).includes(q))
            .map((c) => ({ kind: 'nav', label: c.label, sub: c.sub, url: c.url }));
        // Aktionen zuerst: "neu" oder "anlegen" soll sofort zum Dialog führen. Ohne
        // Eingabe stehen alle Aktionen da, so ist die Palette auch ohne Suchbegriff nützlich.
        const actionHits = (q) => CMDK_ACTIONS()
            .filter((c) => !q || norm(c.label + ' ' + c.sub + ' ' + c.kw).includes(q))
            .map((c) => ({ kind: 'action', label: c.label, sub: c.sub, url: '#', run: c.run }));

        const rowId = (i) => 'cmdk-opt-' + i;
        // Leerer Hinweis heißt weg, nicht "leere Zeile mit Innenabstand".
        const setHint = (text) => { hint.textContent = text; hint.hidden = !text; };
        const highlight = () => {
            Array.prototype.forEach.call(results.children, (row, i) => {
                row.classList.toggle('on', i === sel);
                row.setAttribute('aria-selected', String(i === sel));
            });
            const cur = results.children[sel];
            // aria-activedescendant ist der Teil, der die Auswahl überhaupt ansagbar
            // macht — der Fokus selbst bleibt im Eingabefeld.
            if (cur) {
                input.setAttribute('aria-activedescendant', cur.id);
                if (cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
            } else {
                input.removeAttribute('aria-activedescendant');
            }
        };
        // pending: die Anfrage läuft noch. Ohne diesen Zustand stand bei jedem
        // Tastendruck 180 ms lang "Keine Treffer." da, bevor die echten Treffer kamen —
        // bei einem Personennamen trifft kein einziges Sprungziel, also genau im
        // häufigsten Fall. Der Hinweis behauptete damit das Gegenteil des Ergebnisses.
        const show = (list, pending) => {
            items = list;
            if (sel >= items.length) sel = Math.max(0, items.length - 1);
            results.innerHTML = '';
            input.setAttribute('aria-expanded', String(items.length > 0));
            if (!items.length) {
                setHint(input.value.trim().length < 2
                    ? '↑↓ wählen · Enter öffnen · Esc schließen'
                    : (pending ? 'Suche läuft …' : 'Keine Treffer.'));
                input.removeAttribute('aria-activedescendant');
                return;
            }
            setHint(pending ? 'Suche läuft …' : '');
            // <a href> mit tabindex=-1: der Verweis bleibt (mittlere Maustaste, Adresse
            // kopieren), aber der Fokus wandert nicht hinein. Fokussierbare Zeilen und
            // ein Enter-Handler auf Dokumentebene liefen auseinander — Tab auf die
            // dritte Zeile, Enter, und die ERSTE wurde geöffnet.
            items.forEach((it, i) => results.append(el('a', {
                class: 'cmdk-row' + (i === sel ? ' on' : ''), href: it.url, id: rowId(i),
                role: 'option', 'aria-selected': String(i === sel), tabindex: '-1',
                onclick: (e) => {
                    // Strg/Cmd/Umschalt und die mittlere Maustaste dem Browser lassen:
                    // sonst nimmt preventDefault genau das "in neuem Tab öffnen" wieder
                    // weg, für das die Zeile überhaupt ein <a href> geworden ist.
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    go(it);
                },
            },
            el('span', { class: 'cmdk-type' }, CMDK_KIND[it.kind] || it.kind),
            el('span', { class: 'cmdk-lbl' }, it.label),
            it.sub ? el('span', { class: 'cmdk-sub' }, it.sub) : null)));
            highlight();
        };

        const run = () => {
            clearTimeout(timer);
            const raw = input.value.trim();
            sel = 0;
            // Unter zwei Zeichen antwortet der Server ohnehin leer; gar nicht erst fragen.
            // seq MUSS auch hier hochzählen: sonst füllt eine noch laufende Antwort zur
            // vorigen, längeren Eingabe die Liste wieder — mit Treffern zu einem Text,
            // den der Benutzer gerade weggelöscht hat.
            if (raw.length < 2) { seq++; show(raw ? [] : actionHits('')); return; }
            // Die Sprungziele stehen sofort da, die Datentreffer kommen nach; sonst
            // flackert die Liste bei jedem Tastendruck auf leer.
            const local = actionHits(norm(raw)).concat(navHits(norm(raw)));
            show(local, true);
            const mine = ++seq;
            timer = setTimeout(async () => {
                let hits = [];
                try { hits = await api.get('/search?q=' + encodeURIComponent(raw)); }
                catch (e) { /* die Sprungziele stehen schon — lieber weniger als nichts */ }
                if (mine === seq) show(local.concat(hits || []), false);
            }, 180);
        };
        const onKey = (e) => {
            // Solange die Suche offen ist, gehören ihr die Tasten: Esc bricht sonst auch das
            // Platzieren im Plan dahinter ab. Nur Strg+K geht weiter (dort wird es dem Browser genommen).
            if (!((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) e.stopPropagation();
            if (e.key === 'Escape') { e.preventDefault(); close(); }
            else if (e.key === 'ArrowDown') { e.preventDefault(); if (items.length) { sel = (sel + 1) % items.length; highlight(); } }
            else if (e.key === 'ArrowUp') { e.preventDefault(); if (items.length) { sel = (sel - 1 + items.length) % items.length; highlight(); } }
            else if (e.key === 'Enter') { e.preventDefault(); if (items[sel]) go(items[sel]); }
        };
        document.addEventListener('keydown', onKey, true);
        input.addEventListener('input', run);
        show(actionHits(''));
        setHint('Tippen zum Suchen · ↑↓ wählen · Enter öffnen · Esc schließen');
    }

    // Public self-service portal (no login): rendered when the hash is
    // Portal resources are fetched with the token in the Authorization header (never
    // in the URL), so it stays out of server/reverse-proxy logs and Referer (SEC-01).
    // PDFs and the pay-QR therefore can't be plain <a>/<img> URLs — fetch them as
    // blobs and hand the browser an object URL.
    async function portalFetch(token, path, as, opts = {}) {
        const headers = { 'Authorization': 'Bearer ' + token, 'Accept': as === 'json' ? 'application/json' : '*/*' };
        if (opts.body) headers['Content-Type'] = 'application/json';
        const res = await fetch('/api/portal' + path, {
            method: opts.method || 'GET',
            body: opts.body,
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            headers,
        });
        if (!res.ok) {
            // Der Server antwortet mit deutschem Fehlertext im JSON — den zeigen,
            // statt eines nackten Statuscodes (z. B. der 429-Deckel des Briefkastens).
            let msg = 'portal ' + res.status;
            try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* leer */ }
            const err = new Error(msg); err.status = res.status; throw err;
        }
        if (as === 'response') return res;
        return as === 'json' ? res.json() : res.blob();
    }
    async function portalOpenPdf(token, id) {
        // Open the tab synchronously (inside the click) so it isn't popup-blocked, then
        // point it at the fetched blob. window.open(..., 'noopener') returns null (so the
        // handle would be unusable) — open without it and sever opener manually to keep
        // the new tab isolated.
        const win = window.open('', '_blank');
        if (win) win.opener = null;
        try {
            const url = URL.createObjectURL(await portalFetch(token, '/invoices/' + id + '/pdf', 'blob'));
            if (win) win.location = url; else window.open(url, '_blank', 'noopener');
            // Nach der Übergabe an den Tab wieder freigeben (großzügige Frist, der Tab
            // hat den Blob dann geladen) — vorher leckte jede geöffnete Rechnung eine
            // Objekt-URL pro Sitzung (Hundert PORTAL-91; dlBlob macht es vor).
            setTimeout(() => URL.revokeObjectURL(url), 60000);
        } catch { if (win) win.close(); toast(PORTAL_STR[portalLang()].pdf_err, 'error'); }
    }

    // #/portal/<token>. Read-only view of one person's vehicles + invoices.
    // Portal-Zweisprachigkeit (Hundert 89): das Portal ist die einzige Ansicht,
    // die KUNDEN sehen — und nicht jeder Einsteller liest Deutsch. Ein kleines
    // eigenes Wörterbuch statt einer App-weiten i18n (die wäre Punkt 98): die
    // Portal-Oberfläche hat rund fünfzehn Texte, die App tausende.
    const PORTAL_STR = {
        de: {
            invalid: 'Dieser Link ist ungültig oder abgelaufen. Bitte fordern Sie einen neuen an.',
            open_total: 'Offener Betrag', your_vehicles: 'Ihre Gefährte', no_vehicles: 'Keine aktiven Gefährte.',
            handovers: 'Übergabeprotokolle', signed: 'unterschrieben: ', storein: 'Einlagerung', storeout: 'Auslagerung',
            req_pause: 'Kurz abholen (z. B. Urlaub)', req_from: 'Abholtag', req_back: 'Zurück am (leer = offen)',
            contract: 'Einstellvertrag', contract_read: 'Vertrag lesen', contract_accept: 'Gelesen und angenommen', contract_accepted: 'angenommen', contract_open: 'noch nicht angenommen',
            contract_hint: 'Bitte zuerst den Vertrag lesen, dann annehmen.', contract_done: 'Vielen Dank, der Vertrag ist angenommen.',
            contract_popup: 'Bitte Pop-ups erlauben und den Vertrag erneut öffnen.',
            invoices: 'Rechnungen', no_invoices: 'Keine Rechnungen.', invoice: 'Rechnung ', open_part: 'offen ',
            pdf_err: 'Die Rechnung konnte nicht geladen werden.', skip: 'Zum Inhalt springen', title: 'Übersicht',
            silent: 'Der Server antwortet noch nicht. Sobald er antwortet, geht es hier von selbst weiter.', again: 'Erneut versuchen',
            scan_pay: 'Scan zum Bezahlen (SEPA)', qr_alt: 'SEPA-Zahlungs-QR', foot: 'Ihre Übersicht · bereitgestellt mit Parkrr',
            requests: 'Anliegen', req_contact: 'Kontaktdaten ändern', req_pickup: 'Abholung anmelden',
            req_email: 'Neue E-Mail', req_phone: 'Neue Telefonnummer', req_address: 'Neue Adresse',
            req_date: 'Wunschtermin', req_note: 'Anmerkung (optional)', req_send: 'Absenden',
            req_slot: 'Termin', req_slot_pick: 'Bitte wählen', req_extend: 'Einlagerung verlängern', req_vehicle: 'Gefährt', req_until: 'Verlängern bis', req_no_slots: 'Zurzeit sind keine Abholtermine frei. Bitte melden Sie sich beim Betreiber.',
            req_sent: 'Übermittelt — der Betreiber meldet sich.', req_err: 'Senden fehlgeschlagen.', contract_err: 'Der Vertrag konnte nicht geladen oder angenommen werden.',
            req_hint: 'Änderungen werden vom Betreiber geprüft und übernommen.', sign_out: 'Portal verlassen',
            // Dieselben Worte wie in der Betreiberansicht (STATUS_LABEL): der Kunde las
            // "eingestellt", wo am Telefon von "eingelagert" die Rede ist — derselbe
            // Zustand unter zwei Namen.
            status: { reserved: 'reserviert', stored: 'eingelagert', collected: 'abgeholt', cancelled: 'storniert' },
            inv_status: { offen: 'offen', teilbezahlt: 'teilweise bezahlt', bezahlt: 'bezahlt', storniert: 'storniert', storno: 'Storno' },
        },
        en: {
            invalid: 'This link is invalid or has expired. Please request a new one.',
            open_total: 'Open balance', your_vehicles: 'Your vehicles', no_vehicles: 'No active vehicles.',
            handovers: 'Handover protocols', signed: 'signed by ', storein: 'Check-in', storeout: 'Check-out',
            req_pause: 'Take it out for a while (e.g. holiday)', req_from: 'Pick-up day', req_back: 'Back on (empty = open)',
            contract: 'Storage contract', contract_read: 'Read contract', contract_accept: 'Read and accepted', contract_accepted: 'accepted', contract_open: 'not accepted yet',
            contract_hint: 'Please read the contract first, then accept it.', contract_done: 'Thank you, the contract is accepted.',
            contract_popup: 'Please allow pop-ups and open the contract again.',
            invoices: 'Invoices', no_invoices: 'No invoices.', invoice: 'Invoice ', open_part: 'open ',
            pdf_err: 'The invoice could not be loaded.', skip: 'Skip to content', title: 'Overview',
            silent: 'The server is not answering yet. This page goes on by itself as soon as it does.', again: 'Try again',
            scan_pay: 'Scan to pay (SEPA)', qr_alt: 'SEPA payment QR', foot: 'Your overview · powered by Parkrr',
            requests: 'Requests', req_contact: 'Update contact details', req_pickup: 'Request pickup',
            req_email: 'New e-mail', req_phone: 'New phone number', req_address: 'New address',
            req_date: 'Preferred date', req_note: 'Note (optional)', req_send: 'Send',
            req_slot: 'Time slot', req_slot_pick: 'Please choose', req_extend: 'Extend storage', req_vehicle: 'Vehicle', req_until: 'Extend until', req_no_slots: 'No pickup slots are available right now. Please contact the operator.',
            req_sent: 'Submitted — the operator will get back to you.', req_err: 'Sending failed.', contract_err: 'The contract could not be loaded or accepted.',
            req_hint: 'Changes are reviewed and applied by the operator.', sign_out: 'Leave portal',
            status: { reserved: 'reserved', stored: 'stored', collected: 'collected', cancelled: 'cancelled' },
            inv_status: { offen: 'open', teilbezahlt: 'partly paid', bezahlt: 'paid', storniert: 'cancelled', storno: 'credit note' },
        },
    };
    function portalLang() {
        try { const v = localStorage.getItem('parkrr_portal_lang'); if (v === 'de' || v === 'en') return v; } catch (e) { /* egal */ }
        return String(navigator.language || 'de').toLowerCase().startsWith('de') ? 'de' : 'en';
    }

    const portalSessionKey = 'parkrr_portal_token';
    let portalAccessToken = '';
    function consumePortalToken() {
        const match = (location.hash || '').match(/^#\/portal\/([A-Za-z0-9_-]+)$/);
        if (match) {
            portalAccessToken = match[1];
            try { sessionStorage.setItem(portalSessionKey, portalAccessToken); } catch (e) { /* memory still works */ }
            // Replace the current history entry immediately: the bearer must not
            // survive in back/forward history, bookmarks, or synced history.
            history.replaceState(null, '', location.pathname + location.search + '#/portal');
            return portalAccessToken;
        }
        if ((location.hash || '') !== '#/portal') return '';
        if (!portalAccessToken) {
            try { portalAccessToken = sessionStorage.getItem(portalSessionKey) || ''; } catch (e) { /* no storage */ }
        }
        return portalAccessToken;
    }
    function leavePortal() {
        portalAccessToken = '';
        try { sessionStorage.removeItem(portalSessionKey); } catch (e) { /* no storage */ }
        history.replaceState(null, '', location.pathname + location.search + '#/');
        location.reload();
    }

    let portalRenderSeq = 0;
    async function renderPortal(token) {
        const seq = ++portalRenderSeq;
        const lv = $('#login-view'); if (lv) lv.hidden = true;
        const av = $('#app-view'); if (av) av.hidden = true;
        const pv = $('#portal-view');
        pv.hidden = false;
        pv.setAttribute('aria-busy', 'true');
        pv.innerHTML = '';
        pv.append(skeleton(4));
        const lang = portalLang();
        // WCAG 3.1.1: die Sprache der Seite MUSS im Markup stehen. index.html ist auf
        // lang="de" festgenagelt, und der Umschalter tauschte bisher nur die Texte —
        // ein englisches Portal wurde also mit deutscher Aussprache vorgelesen.
        document.documentElement.lang = lang;
        // Der Reiter hiess immer 'Parkrr' — die einzige document.title-Zuweisung
        // sitzt im Betreiber-Router, den das Portal nie erreicht. Und der Sprunglink
        // ist das erste fokussierbare Element der Seite: auf Englisch stand dort
        // trotzdem Deutsch.
        const skipEl = $('.skip-link');
        if (skipEl) skipEl.textContent = PORTAL_STR[lang].skip;
        const P9 = PORTAL_STR[lang];
        // Der Server spricht Deutsch: Im englischen Portal steht davor, was nicht ging.
        const portalFail = (e, what) => (lang === 'de' ? (e && e.message) || what : what + (e && e.message ? ' (' + e.message + ')' : ''));
        // Zahlen und Datum bleiben oesterreichisch, auch auf Englisch: der Betrag
        // hier MUSS zu der Rechnung passen, die der Kunde auf derselben Seite
        // herunterlaedt, und zu dem SEPA-QR, mit dem er zahlt. euroFormat ist
        // app-weit auf de-DE festgelegt; mit en-GB-Datum stand vorher
        // '18/09/2026 · 1.234,56 €' in einer Zeile — zwei Konventionen nebeneinander.
        // Uebersetzt werden die WORTE, nicht die Zahlenschreibweise.
        const locale = 'de-DE';
        // Bleibt der Server still, sagt es die Seite auch hier (sayWhenSilent). Kommt die Antwort doch noch, geht es mit ihr weiter.
        const silent = setTimeout(() => {
            if (seq !== portalRenderSeq) return;
            pv.setAttribute('aria-busy', 'false'); // sonst läse ein Screenreader den Hinweis nicht vor
            pv.replaceChildren(el('div', { class: 'portal-wrap' }, el('div', { class: 'load-notice', role: 'alert' }, el('p', {}, P9.silent),
                el('button', { class: 'btn btn-primary', type: 'button', onclick: () => renderPortal(token) }, P9.again))));
        }, 4000);
        let sum;
        try { sum = await portalFetch(token, '/summary', 'json'); }
        catch (e) {
            clearTimeout(silent);
            if (seq !== portalRenderSeq) return;
            pv.innerHTML = '';
            pv.setAttribute('aria-busy', 'false');
            const expired = [401, 403, 404, 410].includes(e.status);
            pv.append(el('div', { class: 'portal-wrap' }, el('div', { class: 'portal-card' },
                el('h1', {}, 'Parkrr'),
                el('p', { class: 'muted', role: 'alert' }, expired ? P9.invalid : (lang === 'de' ? 'Der Zugang konnte gerade nicht geladen werden.' : 'Unable to load your portal right now.')),
                !expired ? el('button', { class: 'btn btn-primary', type: 'button', onclick: () => renderPortal(token) }, P9.again) : null)));
            return;
        }
        clearTimeout(silent);
        if (seq !== portalRenderSeq) return;
        sum.vehicles = sum.vehicles || []; sum.invoices = sum.invoices || [];
        pv.setAttribute('aria-busy', 'false');
        pv.innerHTML = '';
        // Der Reiter hiess immer 'Parkrr': die einzige document.title-Zuweisung sitzt
        // im Betreiber-Router, den das Portal nie erreicht.
        document.title = (sum.operator_name || 'Parkrr') + ' · ' + P9.title;
        const wrap = el('div', { class: 'portal-wrap' });
        wrap.append(el('div', { class: 'portal-head' },
            // Direkt gefüllt: init() lief mit applyBrand(), bevor dieser Kopf
            // existierte — ein zweiter Voll-Lauf würde nur das Favicon neu bauen.
            el('span', { class: 'brand-veh', 'data-veh': '34', 'aria-hidden': 'true', html: brandGlyph(34) }),
            // Der Kunde hat bei einem BETRIEB eingelagert, nicht bei einer Software.
            // Stand hier 'Parkrr', las die Seite wie Phishing: ein blanker Token-Link,
            // eine unsignierte Mail und ein Produktname, den der Kunde nie gehoert hat.
            // Ist seller_name auf einer frischen Instanz noch leer, bleibt der
            // Produktname als Rueckfall stehen.
            el('div', { class: 'portal-identity' }, el('h1', {}, esc(sum.operator_name || 'Parkrr')),
                el('p', { class: 'muted' }, esc(sum.person_name))),
            // Sprachumschalter: die Wahl bleibt im Browser (localStorage) und gilt
            // beim nächsten Öffnen wieder.
            // WCAG 2.5.3 (Label in Name): der sichtbare Text ('EN'/'DE') MUSS im
            // barrierefreien Namen vorkommen, sonst findet Sprachsteuerung den Knopf
            // nicht — "klick EN" traf einen Knopf, der "Switch to English" hiess.
            el('div', { class: 'portal-actions' },
                el('button', { class: 'btn btn-ghost btn-sm portal-lang', 'aria-label': lang === 'de' ? 'EN – Switch to English' : 'DE – Auf Deutsch umschalten',
                    onclick: () => { try { localStorage.setItem('parkrr_portal_lang', lang === 'de' ? 'en' : 'de'); } catch (e2) { /* egal */ } renderPortal(token); } },
                    lang === 'de' ? 'EN' : 'DE'),
                el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: leavePortal }, P9.sign_out))));
        wrap.append(el('div', { class: 'portal-card portal-balance' },
            el('div', { class: 'muted' }, P9.open_total),
            el('div', { class: 'portal-amt' + (sum.open_total > 0.005 ? ' owe' : '') }, eur(sum.open_total))));
        const vcard = el('div', { class: 'portal-card' }, el('h2', {}, P9.your_vehicles));
        if (!sum.vehicles.length) vcard.append(el('p', { class: 'muted' }, P9.no_vehicles));
        else sum.vehicles.forEach((v) => vcard.append(el('div', { class: 'portal-row' },
            el('span', {}, esc(v.label)), el('span', { class: 'badge badge-' + v.status }, P9.status[v.status] || v.status))));
        wrap.append(vcard);
        // Einstellvertrag (Ausbau 30): lesen (PDF mit den eigenen Angaben), dann annehmen.
        // Angenommen wird genau die gelesene Version; der Knopf wird erst nach dem Lesen frei.
        if (sum.contract) {
            const ccard = el('div', { class: 'portal-card portal-contract' }, el('h2', {}, P9.contract),
                el('p', { class: 'muted' }, esc(sum.contract.title) + ' · Version ' + sum.contract.version));
            sum.vehicles.filter((v) => v.status === 'stored' || v.status === 'reserved').forEach((v) => {
                const done = v.contract_accepted === sum.contract.version;
                let preview = '';
                const state = el('span', { class: 'badge ' + (done ? 'badge-stored' : 'badge-reserved') }, done ? P9.contract_accepted : P9.contract_open);
                const accept = el('button', { class: 'btn btn-primary btn-sm', type: 'button', disabled: true, title: P9.contract_hint }, P9.contract_accept);
                const read = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: async () => {
                    preview = '';
                    accept.disabled = true;
                    accept.title = P9.contract_hint;
                    const win = window.open('', '_blank');
                    if (!win) { toast(P9.contract_popup, 'warn'); return; }
                    win.opener = null;
                    read.disabled = true;
                    try {
                        const response = await portalFetch(token, '/contract?vehicle_id=' + v.id, 'response');
                        const pdf = await response.blob();
                        if (win.closed) { toast(P9.contract_popup, 'warn'); return; }
                        const url = URL.createObjectURL(pdf);
                        setTimeout(() => URL.revokeObjectURL(url), 60000);
                        win.location = url;
                        preview = response.headers.get('X-Contract-Preview') || '';
                        accept.disabled = !preview; if (preview) accept.removeAttribute('title');
                    } catch (e) { win.close(); toast(portalFail(e, P9.contract_err), 'error'); }
                    finally { read.disabled = false; }
                } }, P9.contract_read);
                accept.addEventListener('click', async () => {
                    accept.disabled = true;
                    try { await portalFetch(token, '/contract/accept', 'json', { method: 'POST', body: JSON.stringify({ vehicle_id: v.id, version: sum.contract.version, preview }) }); toast(P9.contract_done, 'success'); renderPortal(token); }
                    catch (e) { accept.disabled = e.status === 409; toast(portalFail(e, P9.contract_err), 'error'); if (e.status === 409) renderPortal(token); }
                });
                ccard.append(el('div', { class: 'portal-row' }, el('span', {}, esc(v.label), ' ', state),
                    done ? null : el('span', { class: 'portal-contract-actions' }, read, accept)));
            });
            wrap.append(ccard);
        }
        // Übergabeprotokolle (Hundert 84): was der Kunde unterschrieben hat —
        // Richtung, Datum, Zustandsnotizen. Ohne Unterschriftsbild (siehe Server).
        if ((sum.handovers || []).length) {
            const hcard = el('div', { class: 'portal-card' }, el('h2', {}, P9.handovers));
            sum.handovers.forEach((ho) => hcard.append(el('div', { class: 'portal-row' },
                el('span', {}, esc(ho.vehicle_label) + ' · ' + (ho.direction === 'einlagerung' ? P9.storein : P9.storeout),
                    ho.notes ? el('span', { class: 'muted', style: 'display:block;font-size:var(--text-sm)' }, esc(ho.notes)) : null),
                el('span', { class: 'muted', style: 'font-size:var(--text-sm);text-align:right' },
                    new Date(ho.created_at).toLocaleDateString(locale),
                    ho.signer_name ? el('span', { style: 'display:block' }, P9.signed + esc(ho.signer_name)) : null))));
            wrap.append(hcard);
        }
        const icard = el('div', { class: 'portal-card' }, el('h2', {}, P9.invoices));
        if (!sum.invoices.length) icard.append(el('p', { class: 'muted' }, P9.no_invoices));
        else sum.invoices.forEach((iv) => {
            icard.append(
                // Der sichtbare Inhalt liefert den Namen einschließlich Datum,
                // Status, PDF-Hinweis und Beträgen (auch für Sprachsteuerung).
                el('button', { class: 'portal-row link', type: 'button',
                    onclick: () => portalOpenPdf(token, iv.id) },
                    el('span', {}, P9.invoice + esc(iv.number),
                        el('span', { class: 'muted', style: 'display:block;font-size:var(--text-sm)' }, fmtDate(iv.issued_on, locale) + (iv.status ? ' · ' + (P9.inv_status[iv.status] || esc(iv.status)) : '')),
                        // Sichtbarer Hinweis, dass die Zeile das PDF öffnet — bisher stand
                        // "PDF" nur im aria-label.
                        el('span', { class: 'portal-pdf' }, icon('receipt', 13), 'PDF')),
                    el('span', { style: 'text-align:right' }, eur(iv.total),
                        iv.open > 0.005 ? el('span', { class: 'muted', style: 'display:block;font-size:var(--text-sm)' }, P9.open_part + eur(iv.open)) : null)));
            // Scan-to-pay QR for each still-open invoice.
            if (iv.open > 0.005) {
                const qr = el('img', { alt: P9.qr_alt, width: 150, height: 150, style: 'max-width:150px;height:auto' });
                const message = el('p', { class: 'muted', role: 'status' });
                const details = el('details', { class: 'portal-qr' }, el('summary', {}, P9.scan_pay + ' · ' + esc(iv.number)), message);
                let loaded = false, loading = false;
                details.addEventListener('toggle', async () => {
                    if (!details.open || loaded || loading) return;
                    loading = true; message.textContent = lang === 'de' ? 'QR-Code wird geladen …' : 'Loading QR code …';
                    try {
                        const blob = await portalFetch(token, '/invoices/' + iv.id + '/pay-qr', 'blob');
                        const url = URL.createObjectURL(blob);
                        try {
                            await new Promise((resolve, reject) => {
                                qr.onload = resolve;
                                qr.onerror = () => reject(new Error('Invalid QR image'));
                                qr.src = url;
                            });
                            if (seq !== portalRenderSeq) return;
                            details.append(qr); loaded = true; message.textContent = '';
                        } finally { URL.revokeObjectURL(url); }
                    } catch {
                        qr.remove();
                        message.textContent = lang === 'de' ? 'QR-Code nicht verfügbar. Zum erneuten Laden schließen und öffnen.' : 'QR code unavailable. Close and reopen to retry.';
                    } finally { loading = false; }
                });
                icard.append(details);
            }
        });
        wrap.append(icard);
        // Anliegen (Hundert 85/87): der einzige Schreibweg des Portals ist ein
        // Briefkasten — der Kunde reicht ein, der Betreiber übernimmt.
        {
            const rcard = el('div', { class: 'portal-card portal-requests' }, el('h2', {}, P9.requests),
                el('p', { class: 'muted', style: 'font-size:var(--text-sm)' }, P9.req_hint));
            const send = async (body, msgEl, btn) => {
                if (btn.disabled) return;
                // Auch die Felder: was jemand während des Sendens ändert, ginge beim Leeren verloren.
                const fields = [...btn.form.elements].filter((f) => !f.disabled);
                fields.forEach((f) => { f.disabled = true; });
                try {
                    await portalFetch(token, '/requests', 'json', { method: 'POST', body: JSON.stringify(body) });
                    btn.form.reset(); // ein zweiter Klick schickte sonst dasselbe noch einmal
                    msgEl.textContent = P9.req_sent; msgEl.className = 'muted';
                } catch (e) { msgEl.textContent = portalFail(e, P9.req_err); msgEl.className = 'portal-err'; }
                fields.forEach((f) => { f.disabled = false; });
            };
            // Kontaktdaten
            const cEmail = el('input', { type: 'email', placeholder: P9.req_email, 'aria-label': P9.req_email });
            const cPhone = el('input', { type: 'tel', placeholder: P9.req_phone, 'aria-label': P9.req_phone });
            const cAddr = el('input', { type: 'text', placeholder: P9.req_address, 'aria-label': P9.req_address });
            const cMsg = el('p', { class: 'muted', role: 'status' });
            const cBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, P9.req_send);
            const contact = el('form', { class: 'portal-form' },
                el('label', {}, P9.req_email, cEmail), el('label', {}, P9.req_phone, cPhone), el('label', { class: 'form-field-wide' }, P9.req_address, cAddr), cBtn);
            contact.addEventListener('submit', e => {
                e.preventDefault();
                if (![cEmail, cPhone, cAddr].some(input => input.value.trim())) {
                    cMsg.textContent = lang === 'de' ? 'Bitte mindestens eine Kontaktangabe eintragen.' : 'Please enter at least one contact detail.'; cEmail.focus(); return;
                }
                send({ kind: 'contact_update', email: cEmail.value.trim(), phone: cPhone.value.trim(), address: cAddr.value.trim() }, cMsg, cBtn);
            });
            // Abholung
            const pDate = el('input', { type: 'date', required: true, 'aria-label': P9.req_date });
            const pNote = el('input', { type: 'text', placeholder: P9.req_note, 'aria-label': P9.req_note });
            const pMsg = el('p', { class: 'muted', role: 'status' });
            const pBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, P9.req_send);
            // Zeitfenster (Ausbau 23): legt der Betreiber Fenster fest, wählt der Kunde
            // einen freien Zeitpunkt statt eines Datums.
            const pSlot = el('select', { 'aria-label': P9.req_slot, hidden: true });
            const pDateLabel = el('label', {}, P9.req_date, pDate);
            const pSlotLabel = el('label', { hidden: true }, P9.req_slot, pSlot);
            const pickup = el('form', { class: 'portal-form' }, pDateLabel, pSlotLabel, el('label', {}, P9.req_note, pNote), pBtn);
            let slotsActive = false;
            portalFetch(token, '/pickup-slots', 'json').then(({ active, slots }) => {
                if (!active) return;
                slotsActive = true; pDateLabel.hidden = true; pDate.required = false;
                if (!slots.length) { pickup.replaceChildren(el('p', { class: 'muted' }, P9.req_no_slots)); return; }
                pSlotLabel.hidden = false; pSlot.hidden = false; pSlot.required = true;
                pSlot.append(el('option', { value: '' }, P9.req_slot_pick)); // sonst stünde nach dem Senden ein fremder Termin da
                slots.forEach((sl) => {
                    const day = new Date(sl.date + 'T00:00:00');
                    pSlot.append(el('option', { value: sl.date + ' ' + sl.time }, day.toLocaleDateString(lang, { weekday: 'short' }) + ', '
                        + day.toLocaleDateString(locale, { day: '2-digit', month: '2-digit' }) + ' ' + sl.time));
                });
            }).catch(() => { /* ohne Fenster bleibt das Datum */ });
            pickup.addEventListener('submit', e => {
                e.preventDefault();
                if (slotsActive) { const [d, tm] = pSlot.value.split(' '); send({ kind: 'pickup', date: d, time: tm, note: pNote.value.trim() }, pMsg, pBtn); }
                else send({ kind: 'pickup', date: pDate.value, note: pNote.value.trim() }, pMsg, pBtn);
            });
            // Verlängern (Ausbau 22): nur für eingelagerte oder reservierte Gefährte.
            // Nur mit ID: ohne sie (älterer Server) ließe sich das Gefährt nicht benennen.
            const active = (sum.vehicles || []).filter((v) => v.id && (v.status === 'stored' || v.status === 'reserved'));
            let extendBox = null;
            if (active.length) {
                const xVeh = el('select', { 'aria-label': P9.req_vehicle }, ...active.map((v) => el('option', { value: v.id }, v.label + (v.end_date ? ' (' + fmtDate(v.end_date, locale) + ')' : ''))));
                const xUntil = el('input', { type: 'date', required: true, 'aria-label': P9.req_until });
                const xNote = el('input', { type: 'text', placeholder: P9.req_note, 'aria-label': P9.req_note });
                const xMsg = el('p', { class: 'muted', role: 'status' });
                const xBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, P9.req_send);
                const extend = el('form', { class: 'portal-form' }, el('label', {}, P9.req_vehicle, xVeh), el('label', {}, P9.req_until, xUntil), el('label', {}, P9.req_note, xNote), xBtn);
                extend.addEventListener('submit', e => { e.preventDefault(); send({ kind: 'extend', vehicle_id: Number(xVeh.value), until: xUntil.value, note: xNote.value.trim() }, xMsg, xBtn); });
                extendBox = el('details', { class: 'portal-request form-disclosure' }, el('summary', {}, P9.req_extend), extend, xMsg);
            }
            // Kurz abholen (Ruhezeit): nur eingelagerte Gefährte; der Betreiber trägt sie ein.
            const stored = active.filter((v) => v.status === 'stored');
            let pauseBox = null;
            if (stored.length) {
                const kVeh = el('select', { 'aria-label': P9.req_vehicle }, ...stored.map((v) => el('option', { value: v.id }, v.label)));
                const kFrom = el('input', { type: 'date', required: true, 'aria-label': P9.req_from });
                const kBack = el('input', { type: 'date', 'aria-label': P9.req_back });
                const kNote = el('input', { type: 'text', placeholder: P9.req_note, 'aria-label': P9.req_note });
                const kMsg = el('p', { class: 'muted', role: 'status' });
                const kBtn = el('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, P9.req_send);
                const pauseForm = el('form', { class: 'portal-form' }, el('label', {}, P9.req_vehicle, kVeh), el('label', {}, P9.req_from, kFrom),
                    el('label', {}, P9.req_back, kBack), el('label', {}, P9.req_note, kNote), kBtn);
                // Der letzte Ruhetag ist der Tag vor der Rückkehr.
                pauseForm.addEventListener('submit', e => { e.preventDefault(); send({ kind: 'pause', vehicle_id: Number(kVeh.value), date: kFrom.value,
                    until: kBack.value ? addDaysYmd(kBack.value, -1) : '', note: kNote.value.trim() }, kMsg, kBtn); });
                pauseBox = el('details', { class: 'portal-request form-disclosure' }, el('summary', {}, P9.req_pause), pauseForm, kMsg);
            }
            rcard.append(el('div', { class: 'portal-request-groups' },
                el('details', { class: 'portal-request form-disclosure' }, el('summary', {}, P9.req_contact), contact, cMsg),
                el('details', { class: 'portal-request form-disclosure' }, el('summary', {}, P9.req_pickup), pickup, pMsg),
                extendBox, pauseBox));
            wrap.append(rcard);
        }
        wrap.append(el('p', { class: 'portal-foot muted' }, P9.foot));
        pv.append(wrap);
    }

    async function init() {
        // Ein Drop NEBEN eine Ablagezone würde sonst die Datei im Tab öffnen und
        // die App samt eingetipptem Schlüssel wegnavigieren. Global entschärft —
        // aber NICHT über echten Ablagezielen: ein globales preventDefault würgt
        // sonst auch die native Dateizuweisung eines sichtbaren <input type=file>
        // (Planer-Icons) ab, und die Backup-Zone behandelt ihr Drop ohnehin selbst.
        const overDropTarget = (e) => e.target.closest && e.target.closest('input[type="file"], .bk-drop');
        window.addEventListener('dragover', (e) => { if (!overDropTarget(e)) e.preventDefault(); });
        window.addEventListener('drop', (e) => { if (!overDropTarget(e)) e.preventDefault(); });
        // Wird das Fenster auf dem Login-Screen groesser, fehlende Belegungspuls-Zellen
        // nachlegen (paintLoginBays ergaenzt nur, ist bei ausreichender Zahl ein No-Op).
        window.addEventListener('resize', () => { const lv = $('#login-view'); if (lv && !lv.hidden) paintLoginBays(); });
        initTheme();
        applyBrand();
        bindSkipLink();
        // Public portal short-circuits the whole app shell / auth flow.
        const portalToken = consumePortalToken();
        if (portalToken) { await renderPortal(portalToken); document.documentElement.classList.remove('preboot'); syncThemeColor(); return; }
        bindStatic();
        for (const type of ['click', 'auxclick', 'contextmenu']) document.addEventListener(type, claimLink, true);
        setupInstallPrompt();
        setupOfflineIndicator();
        // Was der Server kann: Darauf wartet jede Seite, auch die zum Anmelden (logout), so lange es dauert.
        offered = api.get('/auth/capabilities').catch(() => null).then((can) => { state.capabilities = can || {}; });
        if (logoutPending()) {
            // Reload must not silently reopen an unconfirmed logout. Sie geht gleich hinaus. Ist aber nicht vermerkt, wessen sie
            // war, kann inzwischen ein anderes Konto angemeldet sein: Dann beendet erst ein Klick die Sitzung, die da ist (showLogin).
            if (session) await logout(); else showLogin(true);
        } else {
            const answered = sayWhenSilent();
            await offered;
            // Der Schlüssel VOR der Frage: Wechselt die Sitzung dazwischen, passt er nicht mehr, und
            // die nächste Anfrage klärt es.
            const token = getCookie('parkrr_csrf');
            try { signedIn(await api.get('/auth/me'), token); }
            catch { showLogin(); }
            answered();
        }
        // View steht (synchron in showApp/showLogin gesetzt) — Blaupause freigeben.
        // Vorher blieb sie waehrend der Auth-Roundtrips als Post-Login-Grund sichtbar.
        document.documentElement.classList.remove('preboot');
        syncThemeColor();
        if ('serviceWorker' in navigator) {
            navigator.serviceWorker.register('/sw.js').then((reg) => {
                // Der neue Worker wartet, bis alle Tabs des alten Workers geschlossen sind.
                reg.addEventListener('updatefound', () => {
                    const sw = reg.installing;
                    if (!sw) return;
                    sw.addEventListener('statechange', () => {
                        // Nur wenn schon ein Controller lief, ist das ein UPDATE und
                        // keine Erstinstallation.
                        if (sw.state === 'installed' && navigator.serviceWorker.controller) {
                            toast('Neue Version verfügbar. Zum Aktualisieren alle Parkrr-Tabs schließen und Parkrr erneut öffnen.', 'info');
                        }
                    });
                });
            }).catch(() => {});
        }
        const sb = $('#search-btn'); if (sb) sb.addEventListener('click', () => openCommandPalette());
        // Sichtbarer Hinweis auf die Tastenkombination (Desktop): ⌘K am Mac, sonst Strg K
        // — im Feld und im Tooltip, passend zu aria-keyshortcuts.
        const kbd = $('#search-kbd');
        if (kbd && !/Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '')) {
            kbd.textContent = 'Strg K';
            if (sb) {
                sb.title = 'Suche · Strg K';
                sb.setAttribute('aria-label', 'Suchen … Strg K');
            }
        }
        document.addEventListener('keydown', (e) => {
            if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K') && state.user) { e.preventDefault(); openCommandPalette(); return; }
            handleAppShortcut(e);
        });
    }

    // App-weite Tastenkürzel (Ausbau 7). EINE Tabelle: aus ihr entstehen die Hilfe auf
    // „?“ und das Verhalten, damit beides nicht auseinanderläuft. Hallenansicht und
    // Grundriss-Editor haben eigene Tasten (onKey in hall-view.js und hall-editor.js);
    // dort gelten von hier nur Suche und „?“, und die Hilfe nennt ihre Tasten dazu.
    const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
    const APP_SHORTCUTS = [
        { keys: IS_MAC ? '⌘ K' : 'Strg K', label: 'Suche und Befehle öffnen' },
        { keys: '/', label: 'Ins Suchfeld der Liste springen', key: '/', run: () => {
            const s = $('#page input.search'); if (!s || s.closest('[hidden]')) return false; s.focus(); s.select(); return true; } },
        { keys: 'N', label: 'Neuen Eintrag in dieser Liste anlegen', key: 'n', run: () => {
            const b = $('#page .btn-add'); if (!b || b.disabled || !b.offsetParent) return false; b.click(); return true; } },
        { keys: '?', label: 'Diese Übersicht öffnen', key: '?', run: () => { showShortcutHelp(); return true; } },
        { keys: 'Esc', label: 'Dialog oder Menü schließen' },
    ];
    const PLAN_SHORTCUTS = [
        { keys: '+ / −', label: 'Ansicht vergrößern oder verkleinern' },
        { keys: '0', label: 'Ganze Halle zeigen' },
        { keys: 'Pfeiltasten', label: 'Um 10 cm verschieben, mit Umschalt um 50 cm' },
    ];
    const HALL_SHORTCUTS = [
        { keys: '/', label: 'Ins Suchfeld springen' }, ...PLAN_SHORTCUTS,
        { keys: 'R', label: 'Beim Platzieren um 90° drehen, mit Umschalt um 15°' },
        { keys: 'Enter', label: 'Position übernehmen' },
        { keys: 'Umschalt + Klick', label: 'Mehrere Gefährte wählen, mit Umschalt + Ziehen per Rahmen' },
        { keys: 'Entf', label: 'Gewählte Gruppe aus dem Plan nehmen' },
        { keys: 'Esc', label: 'Platzieren abbrechen oder Auswahl aufheben' },
    ];
    const EDITOR_SHORTCUTS = [
        { keys: 'Buchstabe', label: 'Werkzeug wählen, wie in der Leiste angegeben' }, ...PLAN_SHORTCUTS,
        { keys: IS_MAC ? '⌘ Z' : 'Strg Z', label: 'Rückgängig, mit Umschalt wiederholen' },
        { keys: IS_MAC ? '⌘ D' : 'Strg D', label: 'Auswahl duplizieren' },
        { keys: 'Entf', label: 'Auswahl löschen' },
        { keys: 'Esc', label: 'Wand oder Messung beenden, Auswahl aufheben' },
    ];
    function showShortcutHelp() {
        const own = $('#page .he') ? EDITOR_SHORTCUTS : $('#page .hv') ? HALL_SHORTCUTS : null;
        const shown = own ? [...own, ...APP_SHORTCUTS.filter((s) => !s.key || s.key === '?').filter((s) => s.keys !== 'Esc')] : APP_SHORTCUTS;
        contentModal('Tastaturkürzel', (body) => {
            const list = el('dl', { class: 'kbd-help' });
            for (const s of shown) list.append(el('dt', {}, el('kbd', {}, s.keys)), el('dd', {}, s.label));
            body.append(list);
        });
    }
    function handleAppShortcut(e) {
        if (!state.user || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
        const t = e.target;
        if (t && t.closest && t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
        if (modalIsOpen() || !$('#portal-view').hidden) return;
        if (e.key !== '?' && parseHash().name === 'hall') return;
        const k = e.key === '?' ? '?' : (e.key || '').toLowerCase();
        const sc = APP_SHORTCUTS.find((s) => s.key === k);
        if (sc && sc.run() !== false) e.preventDefault();
    }
    document.addEventListener('DOMContentLoaded', init);
})();

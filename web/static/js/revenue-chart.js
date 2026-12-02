const months = ['Jänner', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const shortMonths = ['J', 'F', 'M', 'A', 'M', 'J', 'J', 'A', 'S', 'O', 'N', 'D'];
const abbrMonths = ['Jän.', 'Feb.', 'März', 'Apr.', 'Mai', 'Juni', 'Juli', 'Aug.', 'Sep.', 'Okt.', 'Nov.', 'Dez.'];
const SVGNS = 'http://www.w3.org/2000/svg';
const sumMoney = values => values.reduce((total, value) => total + Math.round(value * 100), 0) / 100;
const validMonths = values => Array.isArray(values) && values.length === 12 && values.every(Number.isFinite);

// Round axis steps (1, 2, 2.5, 5 × 10ⁿ) so the grid reads like money, not like noise.
function niceScale(max, steps = 3) {
    const raw = Math.max(max, 1) / steps, power = 10 ** Math.floor(Math.log10(raw));
    const unit = [1, 2, 2.5, 5, 10].find(m => raw <= m * power) * power;
    return { step: unit, top: unit * Math.ceil(Math.max(max, 1) / unit) };
}
const axisMoney = value => value >= 10000
    ? (value / 1000).toLocaleString('de-DE', { maximumFractionDigits: 1 }) + ' Tsd. €'
    : Math.round(value).toLocaleString('de-DE') + ' €';
// A column whose data end is rounded (4px) and whose base stays square on the axis.
function columnPath(x, y, width, height, radius = 4) {
    if (height <= 0) return '';
    const r = Math.min(radius, width / 2, height);
    return `M${x.toFixed(1)} ${(y + height).toFixed(1)}V${(y + r).toFixed(1)}Q${x.toFixed(1)} ${y.toFixed(1)} ${(x + r).toFixed(1)} ${y.toFixed(1)}`
        + `H${(x + width - r).toFixed(1)}Q${(x + width).toFixed(1)} ${y.toFixed(1)} ${(x + width).toFixed(1)} ${(y + r).toFixed(1)}V${(y + height).toFixed(1)}Z`;
}

// A separate read-only view: forecasts never replace overview amounts or payments.
// Hallenblick: one column per month, the running month in copper, the forecast and the
// reservation scenario stacked on top, the prior year as a short mark, revenue periods
// bracketed with their sum, and the extra charges as a strip under the same month axis.
export function createRevenueChart(overview, { el, eur, api }) {
    const currentYear = Number.isInteger(overview.current_year) ? overview.current_year : new Date().getFullYear();
    let mode = 'month', targetYear = overview.year, data = null, busy = false, failure = '', ticket = 0, lastWidth = 0, selected = -1;
    const cache = new Map();
    const card = el('section', { class: 'chart-card revenue-chart', 'aria-label': 'Umsatzverlauf und optionale Prognose' });
    const title = el('h3', {}, 'Umsatz pro Monat · ' + targetYear);
    const monthButton = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-pressed': 'true' }, 'Monate');
    const yearButton = el('button', { class: 'btn btn-ghost btn-sm', type: 'button', 'aria-pressed': 'false' }, 'Jahre');
    const forecast = el('input', { type: 'checkbox', disabled: overview.year < currentYear });
    const horizon = el('select', { 'aria-label': 'Planungsjahr der Umsatzprognose' },
        el('option', { value: currentYear }, currentYear + ' · Restjahr'),
        el('option', { value: currentYear + 1 }, currentYear + 1 + ' · Planung'));
    horizon.value = String(currentYear);
    const horizonLabel = el('label', { class: 'revenue-horizon', hidden: true }, 'Planungsjahr ', horizon);
    const compare = el('input', { type: 'checkbox' });
    const compareText = el('span', {}, 'Vorjahr ' + (targetYear - 1));
    const reservations = el('input', { type: 'checkbox', disabled: true });
    const toggle = (input, text) => el('label', { class: 'tg' }, input, typeof text === 'string' ? el('span', {}, text) : text);
    const detailsSummary = el('summary', {}, 'Werte & Vergleich');
    const details = el('details', { class: 'revenue-details' }, detailsSummary);
    const evidence = el('div', { class: 'revenue-evidence' });
    const values = el('div', { class: 'revenue-value-details' });
    details.append(el('p', { class: 'card-meta' }, 'Reservierungen sind ein separates Szenario, keine gesicherten Einnahmen. Die Prognose zeigt auflaufende Miete und Zusatzkosten, nicht Zahlungseingänge oder Steuerwerte.'), evidence, values);
    const message = el('div', { class: 'revenue-message', role: 'status', 'aria-live': 'polite' });
    const error = el('div', { class: 'load-notice', role: 'alert', hidden: true });
    const content = el('div', { class: 'revenue-content' });
    const controls = el('div', { class: 'revenue-controls' },
        el('div', { class: 'revenue-modes', role: 'group', 'aria-label': 'Darstellung des Umsatzes' }, monthButton, yearButton),
        el('div', { class: 'revenue-toggles' }, toggle(forecast, 'Prognose'), toggle(reservations, 'mit Reservierungen'), toggle(compare, compareText), horizonLabel));
    card.append(el('div', { class: 'revenue-head' }, title, controls));
    if (overview.year < currentYear) card.append(el('p', { class: 'card-meta' }, 'Vergangenes Jahr: keine rückwirkende Prognose. Für eine Planung das aktuelle Jahr wählen.'));
    card.append(message, error, content, details);

    function validate(response, year) {
        if (!response || response.year !== year || response.current_year !== currentYear ||
            !/^\d{4}-\d{2}-\d{2}$/.test(response.as_of || '') ||
            !validMonths(response.actual_by_month) || !validMonths(response.forecast_by_month) || !validMonths(response.reservations_by_month) ||
            !(response.previous_by_month === null || validMonths(response.previous_by_month)) ||
            !Array.isArray(response.assumptions) || !response.assumptions.every(item => typeof item === 'string') ||
            !Array.isArray(response.warnings) || !response.warnings.every(item => typeof item === 'string') ||
            !Array.isArray(response.years) || !response.years.length || response.years.length > 102 ||
            !response.years.every(row => Number.isInteger(row.year) && [row.actual, row.forecast, row.reservations].every(Number.isFinite))) {
            throw new Error('Die gelieferten Umsatzwerte sind unvollständig.');
        }
        return response;
    }

    function needsData() { return forecast.checked || compare.checked || mode === 'year'; }

    async function update() {
        const activeTicket = ++ticket;
        targetYear = forecast.checked ? Number(horizon.value) : overview.year;
        horizonLabel.hidden = !forecast.checked;
        reservations.disabled = !forecast.checked;
        compare.disabled = mode === 'year';
        compareText.textContent = 'Vorjahr ' + (targetYear - 1);
        const cached = cache.get(targetYear);
        data = cached && Date.now() - cached.loadedAt < 30000 ? cached.value : null;
        failure = '';
        busy = needsData() && !data;
        render();
        if (!busy) return;
        try {
            const loaded = validate(await api.get('/overview/forecast?year=' + targetYear), targetYear);
            if (activeTicket !== ticket || !card.isConnected) return;
            cache.set(targetYear, { value: loaded, loadedAt: Date.now() });
            data = loaded;
        } catch (err) {
            if (activeTicket !== ticket || !card.isConnected) return;
            failure = err.message || 'Die Umsatzvorschau konnte nicht geladen werden.';
        } finally {
            if (activeTicket === ticket && card.isConnected) {
                busy = false;
                render();
            }
        }
    }

    monthButton.addEventListener('click', () => { mode = 'month'; selected = -1; update(); });
    yearButton.addEventListener('click', () => { mode = 'year'; selected = -1; update(); });
    forecast.addEventListener('change', () => { if (!forecast.checked) reservations.checked = false; update(); });
    horizon.addEventListener('change', update);
    compare.addEventListener('change', update);
    reservations.addEventListener('change', render);

    // The SVG is drawn at the card's real width, so labels stay legible on a phone;
    // a width change of more than a few pixels redraws it.
    if (typeof ResizeObserver === 'function') {
        const observer = new ResizeObserver((entries) => {
            if (!card.isConnected) { observer.disconnect(); return; }
            const width = Math.round(entries[0].contentRect.width);
            // Redraw in the next frame, outside the observer callback: a redraw inside it
            // changes the card's height and the browser reports a ResizeObserver loop.
            if (Math.abs(width - lastWidth) > 8) {
                lastWidth = width;
                requestAnimationFrame(() => { if (!busy && card.isConnected) render(); });
            }
        });
        observer.observe(card);
    }

    // Width of the card's content box. Before the card is attached it is estimated from
    // the route view it will fill, so the first drawing already has its final geometry
    // and the resize observer has nothing to redraw.
    const contentWidth = () => {
        if (card.isConnected && card.clientWidth) {
            const style = getComputedStyle(card);
            return card.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        }
        const host = document.querySelector('#page > .route-view');
        return host && host.clientWidth ? host.clientWidth - 34 : 326;
    };

    const chargesKnown = () => mode === 'month' && targetYear === overview.year && validMonths(overview.charges_by_month)
        && overview.charges_by_month.some(value => value > 0);

    function render() {
        const showForecast = forecast.checked && !!data;
        const includeReservations = showForecast && reservations.checked;
        title.textContent = (mode === 'month' ? 'Umsatz pro Monat · ' : 'Umsatz im Jahresvergleich · ') + targetYear;
        monthButton.setAttribute('aria-pressed', String(mode === 'month'));
        yearButton.setAttribute('aria-pressed', String(mode === 'year'));
        content.setAttribute('aria-busy', String(busy));
        message.textContent = busy ? 'Umsatzwerte werden geladen … Bestehende Beträge bleiben unverändert.' : '';
        error.hidden = !failure;
        error.replaceChildren();
        if (failure) {
            error.append(el('span', {}, failure + ' Es werden keine Ersatzwerte geschätzt.'),
                el('button', { class: 'btn btn-ghost btn-sm', type: 'button', onclick: update }, 'Erneut versuchen'));
        }
        evidence.replaceChildren();
        values.replaceChildren();
        detailsSummary.textContent = 'Werte & Vergleich' + (data?.warnings?.length
            ? ' · ' + data.warnings.length + (data.warnings.length === 1 ? ' Hinweis' : ' Hinweise') : '');
        // A redraw (new width, new option) keeps the keyboard focus on the plot.
        const plotFocused = !!document.activeElement && document.activeElement.classList.contains('revenue-plot') && content.contains(document.activeElement);
        content.replaceChildren();
        const charges = chargesKnown() ? overview.charges_by_month : null;
        // Preserve the familiar actual-only chart until optional data is available.
        if (!data) {
            if (mode === 'month' && targetYear === overview.year && validMonths(overview.revenue_by_month)) {
                // The running month is the server's business month (as_of); the browser
                // clock may still be in the previous month near a month boundary.
                const asOfMonth = /^\d{4}-\d{2}/.test(overview.as_of || '') ? Number(overview.as_of.slice(5, 7)) - 1 : new Date().getMonth();
                const cutoff = targetYear === currentYear ? asOfMonth : targetYear < currentYear ? 11 : -1;
                const rows = months.map((name, index) => ({ name, label: shortMonths[index],
                    actual: index <= cutoff ? overview.revenue_by_month[index] : null,
                    charges: charges && index <= cutoff ? charges[index] : null }));
                const columns = [{ key: 'actual', label: 'Aufgelaufen' }, ...(charges ? [{ key: 'charges', label: 'davon Zusatzkosten' }] : [])];
                content.append(makePlot(rows, columns, { running: targetYear === currentYear ? cutoff : -1, charges: !!charges, focus: plotFocused }),
                    legend({ running: targetYear === currentYear && cutoff >= 0 }));
                values.append(valueTable(rows, columns));
            } else {
                content.append(el('p', { class: 'card-meta' }, busy ? 'Die Zeitreihe wird vorbereitet.' : 'Für diese Ansicht liegen noch keine geprüften Werte vor.'));
            }
            return;
        }
        evidence.append(el('p', { class: 'card-meta' }, 'Datenstand: ' + data.as_of + '. Keine neuen Buchungen, Preisänderungen oder automatische Übernahme.'),
            el('ul', {}, ...(data.assumptions || []).map(text => el('li', {}, text))));
        if (data.warnings?.length) evidence.append(el('p', {}, 'Hinweise zur Datenbasis'), el('ul', {}, ...data.warnings.map(text => el('li', {}, text))));
        if (compare.checked && mode === 'month' && data.previous_by_month === null) {
            content.append(el('p', { class: 'revenue-note' }, 'Keine Vergleichsdaten für ' + (targetYear - 1) + ' – das ist kein Nullumsatz.'));
        }

        let rows;
        const cutoff = Number(data.as_of.slice(5, 7)) - 1;
        if (mode === 'month') {
            rows = months.map((name, index) => ({
                name,
                label: shortMonths[index],
                actual: targetYear < currentYear || (targetYear === currentYear && index <= cutoff) ? data.actual_by_month[index] : null,
                charges: charges && (targetYear < currentYear || index <= cutoff) ? charges[index] : null,
                forecast: showForecast ? data.forecast_by_month[index] : null,
                reservations: includeReservations ? data.reservations_by_month[index] : null,
                previous: compare.checked && data.previous_by_month ? data.previous_by_month[index] : null,
                projected: showForecast && (targetYear > currentYear || (targetYear === currentYear && index >= cutoff)),
            }));
        } else {
            rows = data.years.filter(row => row.year <= Math.min(targetYear, showForecast ? currentYear + 1 : currentYear))
                .map(row => ({ name: String(row.year), label: String(row.year), actual: row.year <= currentYear ? row.actual : null,
                    forecast: showForecast && row.year >= currentYear ? row.forecast : null,
                    reservations: includeReservations && row.year >= currentYear ? row.reservations : null,
                    previous: null, projected: showForecast && row.year >= currentYear }));
        }
        if (!rows.length) {
            content.append(el('p', {}, 'Für diesen Zeitraum sind keine Jahreswerte vorhanden.'));
            return;
        }
        const columns = [{ key: 'actual', label: 'Aufgelaufen' }];
        if (mode === 'month' && charges) columns.push({ key: 'charges', label: 'davon Zusatzkosten' });
        if (showForecast) columns.push({ key: 'forecast', label: 'Bestand · Restprognose' });
        if (includeReservations) columns.push({ key: 'reservations', label: 'Reservierungen · Szenario' });
        if (showForecast) columns.push({ key: 'expected', label: includeReservations ? 'Gesamt mit Szenario' : 'Voraussichtlich gesamt' });
        if (mode === 'month' && compare.checked) columns.push({ key: 'previous', label: 'Vorjahr ' + (targetYear - 1) });
        rows.forEach(row => { row.expected = showForecast ? sumMoney([row.actual || 0, row.forecast || 0, row.reservations || 0]) : null; });
        const running = mode === 'month' && targetYear === currentYear ? cutoff : -1;
        if (mode === 'month') {
            content.append(makePlot(rows, columns, { running, showForecast, includeReservations, charges: !!charges, focus: plotFocused }));
        } else {
            const plotted = rows.slice(-5);
            if (plotted.length < rows.length) content.append(el('p', { class: 'card-meta' }, 'Diagramm: letzte fünf Datenjahre. Alle gelieferten Jahre stehen in der Wertetabelle.'));
            content.append(makeYears(plotted, { showForecast, includeReservations }));
        }
        content.append(legend({ running: running >= 0, showForecast, includeReservations,
            previous: mode === 'month' && compare.checked && data.previous_by_month ? String(targetYear - 1) : '' }));
        if (showForecast) {
            const actual = sumMoney(data.actual_by_month), remaining = sumMoney(data.forecast_by_month), reserved = includeReservations ? sumMoney(data.reservations_by_month) : 0;
            const totals = el('dl', { class: 'revenue-totals', 'aria-label': 'Jahresvorschau ' + targetYear });
            for (const [label, value] of [['Aufgelaufen ' + targetYear, actual], ['Bestand · Restprognose', remaining],
                ...(includeReservations ? [['Reservierungen · Szenario', reserved]] : []),
                [includeReservations ? 'Gesamt mit Szenario' : 'Voraussichtlich gesamt', sumMoney([actual, remaining, reserved])]]) {
                totals.append(el('div', {}, el('dt', {}, label), el('dd', {}, eur(value))));
            }
            content.append(totals);
            evidence.append(el('p', { class: 'card-meta' }, 'Monatsprognose = aufgelaufener Betrag + verbleibender Zeitraum. Ohne Garantie neuer Buchungen oder tatsächlicher Zahlungen.'));
        }
        values.append(valueTable(rows, columns));
    }

    function moneyOrMissing(value) { return value == null ? '—' : eur(value); }

    function valueTable(rows, columns) {
        const tableDetails = el('details', { class: 'revenue-values' }, el('summary', {}, 'Werte als Tabelle'));
        const table = el('table', {}, el('caption', { class: 'sr-only' }, title.textContent),
            el('thead', {}, el('tr', {}, el('th', { scope: 'col' }, mode === 'month' ? 'Monat' : 'Jahr'), ...columns.map(column => el('th', { scope: 'col' }, column.label)))),
            el('tbody', {}, ...rows.map(row => el('tr', {}, el('th', { scope: 'row' }, row.name), ...columns.map(column => el('td', {}, moneyOrMissing(row[column.key])))))));
        tableDetails.append(el('p', { class: 'card-meta' }, '— bedeutet: noch kein Ist-Wert oder keine Vergleichsdaten; 0,00 € ist ein vorhandener Nullwert.'),
            el('div', { class: 'revenue-table-scroll', tabindex: '0', role: 'region', 'aria-label': 'Umsatzwerte, horizontal scrollbar' }, table));
        return tableDetails;
    }

    function legend({ running = false, showForecast = false, includeReservations = false, previous = '' } = {}) {
        const item = (kind, text) => el('span', {}, el('i', { class: 'revenue-key revenue-key-' + kind, 'aria-hidden': 'true' }), text);
        const box = el('div', { class: 'revenue-legend' }, item('actual', 'Aufgelaufen'));
        if (running) box.append(item('now', 'laufender Monat, noch nicht abgeschlossen'));
        if (showForecast) box.append(item('forecast', 'Bestand · Prognose'));
        if (includeReservations) box.append(item('reservation', 'Mit Reservierungen'));
        if (previous) box.append(item('previous', previous + ' · Vorjahr'));
        box.append(el('span', { class: 'revenue-legend-note' }, 'Miete und Zusatzkosten, aufgelaufen, keine Zahlungseingänge. Werte je Monat: zeigen, tippen oder Pfeiltasten.'));
        return box;
    }

    // Year view: few categories, so horizontal bars with the values written beside them.
    function makeYears(rows, { showForecast, includeReservations }) {
        const max = Math.max(1, ...rows.map(row => sumMoney([row.actual || 0, row.forecast || 0, row.reservations || 0])));
        const pct = value => (Math.max(0, value || 0) / max * 100).toFixed(2) + '%';
        const list = el('ul', { class: 'revenue-years' });
        rows.forEach(row => {
            const track = el('span', { class: 'revenue-year-track', 'aria-hidden': 'true' });
            if (row.actual) track.append(el('i', { class: 'revenue-bar-actual', style: 'width:' + pct(row.actual) }));
            if (showForecast && row.projected) track.append(el('i', { class: 'revenue-bar-forecast', style: 'width:' + pct(row.forecast) }));
            if (includeReservations && row.projected && row.reservations) track.append(el('i', { class: 'revenue-bar-reservation', style: 'width:' + pct(row.reservations) }));
            list.append(el('li', {}, el('span', { class: 'revenue-axis' }, row.label), track,
                el('span', { class: 'revenue-year-value' }, el('b', {}, moneyOrMissing(row.actual)),
                    row.projected ? el('small', {}, 'voraussichtlich ' + eur(row.expected)) : null)));
        });
        return list;
    }

    function makePlot(rows, columns, { running = -1, showForecast = false, includeReservations = false, charges = false, focus = false }) {
        if (!lastWidth) lastWidth = Math.round(contentWidth());
        const width = Math.max(280, lastWidth);
        const narrow = width < 560, left = narrow ? 44 : 54, right = 8;
        const spans = periodSpans(rows);
        const top = spans.bracketed ? 46 : 12, plotHeight = narrow ? 132 : 118, axis = 20;
        const base = top + plotHeight, stripTop = base + axis + (charges ? 18 : 0), stripHeight = charges ? 26 : 0;
        const height = stripTop + stripHeight + (charges ? 4 : 0);
        const count = rows.length, slot = (width - left - right) / count, barWidth = Math.min(26, slot * 0.6);
        const cx = index => left + slot * index + slot / 2;
        const stackTop = row => sumMoney([row.actual || 0, row.forecast || 0, row.reservations || 0]);
        const scale = niceScale(Math.max(1, ...rows.map(row => Math.max(stackTop(row), row.previous || 0))));
        const y = value => top + plotHeight * (1 - value / scale.top);
        const svg = document.createElementNS(SVGNS, 'svg');
        svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', title.textContent + '. Säulen je Monat' + (showForecast ? ', darüber die Prognose' : '')
            + (charges ? ', darunter die Zusatzkosten' : '') + '.');
        const node = (tag, attrs, text) => {
            const item = document.createElementNS(SVGNS, tag);
            Object.entries(attrs).forEach(([key, value]) => item.setAttribute(key, value));
            if (text != null) item.textContent = text;
            svg.append(item);
            return item;
        };
        const slots = rows.map((row, index) => node('rect', { class: 'revenue-slot', x: (cx(index) - slot / 2 + 1).toFixed(1), y: top - 4,
            width: Math.max(0, slot - 2).toFixed(1), height: height - top + 4, rx: 6 }));
        for (let tick = 0; tick <= scale.top + 1e-9; tick += scale.step) {
            node('line', { class: 'revenue-grid', x1: left, x2: width - right, y1: y(tick).toFixed(1), y2: y(tick).toFixed(1) });
            node('text', { class: 'revenue-tick', x: left - 6, y: (y(tick) + 4).toFixed(1), 'text-anchor': 'end' }, axisMoney(tick));
        }
        if (spans.bracketed) {
            spans.list.forEach(span => {
                const x1 = cx(span.from) - slot / 2 + 3, x2 = cx(span.to) + slot / 2 - 3;
                if (span.on) {
                    // Zeitraum und Summe auf zwei Zeilen, am Klammerende ausgerichtet, das
                    // näher am Rand liegt: so stoßen zwei Klammern auch am Telefon nicht zusammen.
                    const sum = sumMoney(rows.slice(span.from, span.to + 1).map(row => row.actual || 0));
                    const atEnd = (x1 + x2) / 2 > left + (width - left - right) / 2, anchor = atEnd ? 'end' : 'start', tx = atEnd ? x2 : x1;
                    node('path', { class: 'revenue-span', d: `M${x1.toFixed(1)} ${top - 6}V${top - 12}H${x2.toFixed(1)}V${top - 6}` });
                    node('text', { class: 'revenue-span-range', x: tx.toFixed(1), y: top - 32, 'text-anchor': anchor },
                        span.from === span.to ? abbrMonths[span.from] : abbrMonths[span.from] + '–' + abbrMonths[span.to]);
                    node('text', { class: 'revenue-span-label', x: tx.toFixed(1), y: top - 17, 'text-anchor': anchor },
                        eur(sum) + (span.to === running ? ' bisher' : ''));
                } else if (span.to > span.from) {
                    node('text', { class: 'revenue-gap', x: ((x1 + x2) / 2).toFixed(1), y: (top + plotHeight * 0.62).toFixed(1), 'text-anchor': 'middle' }, 'kein Umsatz');
                }
            });
        }
        const tops = [];
        let previousPath = '';
        rows.forEach((row, index) => {
            const x = cx(index) - barWidth / 2;
            let level = 0;
            const segment = (value, cls, last) => {
                if (!(value > 0)) return;
                const y0 = y(level + value), h = y(level) - y0 - (level > 0 ? 2 : 0);
                if (h > 0) node('path', { class: cls, d: last ? columnPath(x, y0, barWidth, h) : `M${x.toFixed(1)} ${(y0 + h).toFixed(1)}V${y0.toFixed(1)}H${(x + barWidth).toFixed(1)}V${(y0 + h).toFixed(1)}Z` });
                level += value;
            };
            const hasForecast = showForecast && row.projected && row.forecast > 0, hasRes = includeReservations && row.projected && row.reservations > 0;
            segment(row.actual, 'revenue-bar-actual' + (index === running ? ' revenue-bar-now' : ''), !hasForecast && !hasRes);
            if (showForecast && row.projected) segment(row.forecast, 'revenue-bar-forecast', !hasRes);
            if (includeReservations && row.projected) segment(row.reservations, 'revenue-bar-reservation', true);
            if (row.previous != null) previousPath += `M${(cx(index) - barWidth / 2 - 5).toFixed(1)} ${y(row.previous).toFixed(1)}H${(cx(index) + barWidth / 2 + 5).toFixed(1)}`;
            node('text', { class: 'revenue-axis' + (index === running ? ' revenue-axis-now' : ''), x: cx(index).toFixed(1), y: base + 15, 'text-anchor': 'middle' }, row.label);
            tops.push(Math.min(y(Math.max(stackTop(row), 0)), row.previous != null ? y(row.previous) : base));
        });
        if (previousPath) node('path', { class: 'revenue-tick-previous revenue-series-previous', d: previousPath });
        if (charges) {
            const amounts = rows.map(row => row.charges || 0), most = Math.max(...amounts);
            node('text', { class: 'revenue-caption', x: left, y: stripTop - 6 }, 'davon Zusatzkosten · ' + eur(sumMoney(amounts)) + ' im Jahr');
            node('line', { class: 'revenue-grid', x1: left, x2: width - right, y1: stripTop + stripHeight, y2: stripTop + stripHeight });
            if (most > 0) amounts.forEach((value, index) => {
                if (!value) return;
                const h = stripHeight * value / most;
                node('path', { class: 'revenue-bar-charges' + (index === running ? ' revenue-bar-now' : ''),
                    d: columnPath(cx(index) - barWidth * 0.35, stripTop + stripHeight - h, barWidth * 0.7, h, 3) });
            });
        }
        const wrapper = el('div', { class: 'chart revenue-plot', tabindex: '0', role: 'group',
            'aria-label': title.textContent + '. Pfeiltasten wechseln den Zeitraum; Pos1 und Ende springen an die Grenzen.' }, svg);
        const readout = el('div', { class: 'revenue-readout', 'aria-hidden': 'true', hidden: true });
        const live = el('span', { class: 'sr-only', 'aria-live': 'polite' });
        wrapper.append(readout, live);
        let index = -1;
        function select(next) {
            index = Math.max(0, Math.min(rows.length - 1, next));
            selected = index;
            const row = rows[index];
            slots.forEach((rect, i) => rect.classList.toggle('is-hot', i === index));
            const shown = columns.filter(column => row[column.key] != null);
            readout.replaceChildren(el('strong', {}, row.name), ...(shown.length
                ? shown.map((column, i) => el('span', { class: i ? '' : 'is-lead' }, el('b', {}, eur(row[column.key])), ' ' + column.label))
                : [el('span', {}, 'noch kein Wert')]));
            readout.hidden = false;
            live.textContent = row.name + '. ' + columns.map(column => column.label + ': ' + (row[column.key] == null ? 'kein Wert' : eur(row[column.key]))).join('. ');
            // Beside the column when there is no room above it, so it never covers its own month.
            const box = svg.getBoundingClientRect(), k = box.width / width || 1;
            const x = cx(index) * k, topPx = tops[index] * k, tw = readout.offsetWidth, th = readout.offsetHeight;
            const clamp = value => Math.max(0, Math.min(wrapper.clientWidth - tw, value));
            if (topPx - th - 10 >= 0) {
                readout.style.left = clamp(x - tw / 2) + 'px';
                readout.style.top = (topPx - th - 10) + 'px';
            } else {
                const half = slot * k / 2;
                readout.style.left = clamp(x > wrapper.clientWidth / 2 ? x - half - tw - 6 : x + half + 6) + 'px';
                readout.style.top = Math.max(0, topPx) + 'px';
            }
        }
        function hide() {
            selected = -1;
            readout.hidden = true;
            slots.forEach(rect => rect.classList.remove('is-hot'));
        }
        const point = event => {
            const matrix = svg.getScreenCTM();
            if (!matrix) return;
            const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
            select(Math.floor((local.x - left) / slot));
        };
        svg.addEventListener('pointermove', point);
        svg.addEventListener('pointerdown', point);
        svg.addEventListener('pointerleave', () => { if (document.activeElement !== wrapper) hide(); });
        wrapper.addEventListener('blur', () => { if (wrapper.isConnected) hide(); });
        wrapper.addEventListener('keydown', event => {
            let next;
            if (event.key === 'ArrowRight') next = index < 0 ? 0 : index + 1;
            else if (event.key === 'ArrowLeft') next = index < 0 ? rows.length - 1 : index - 1;
            else if (event.key === 'Home') next = 0;
            else if (event.key === 'End') next = rows.length - 1;
            else if (event.key === 'Escape') { hide(); return; }
            else return;
            event.preventDefault(); select(next);
        });
        const frame = el('div', { class: 'revenue-frame' }, wrapper);
        // After a redraw the selected month stays selected, once the new plot has a layout.
        const keep = selected;
        if (focus || keep >= 0) requestAnimationFrame(() => {
            if (!wrapper.isConnected) return;
            if (focus) wrapper.focus({ preventScroll: true });
            if (keep >= 0) select(keep);
        });
        return frame;
    }

    // Contiguous months with and without revenue. Brackets only when there is a real
    // gap of two or more months: a year-round business gets no brackets at all.
    function periodSpans(rows) {
        const list = [];
        for (let i = 0; i < rows.length;) {
            if (rows[i].actual == null) { i++; continue; }
            const on = rows[i].actual > 0;
            let j = i;
            while (j + 1 < rows.length && rows[j + 1].actual != null && (rows[j + 1].actual > 0) === on) j++;
            list.push({ on, from: i, to: j });
            i = j + 1;
        }
        const bracketed = list.some(span => !span.on && span.to > span.from) && list.some(span => span.on);
        return { list, bracketed };
    }

    render();
    return card;
}

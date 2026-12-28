'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the SPA's actual response and logout functions without a live backend.
const source = fs.readFileSync(path.join(__dirname, '../../web/static/js/app.js'), 'utf8');
function section(start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from, 'SPA test section exists');
    return source.slice(from, to);
}
const signOutSection = section('    let unconfirmed = null;', '    // ---------- passkeys (WebAuthn) ----------');
// What logout() puts in place of the sign-in form while it waits. How that looks, and what stands there when the
// server stays silent, is for the browser tests (page-account.spec.js).
const waiting = { el: (tag, { id }) => id, sayWhenSilent: () => () => {} };
function forbidden(error) {
    return { status: 403, ok: false, headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ error }) };
}

const user = (id, username) => ({ id, username });
// An answer as fetch gives it. A body of undefined is none in JSON, such as a gateway's own page.
// whose: the account the server says it is for.
function answer(status, body, whose = null) {
    return { status, ok: status < 300, headers: new Map([['content-type', body === undefined ? 'text/html' : 'application/json'], ['X-Total-Count', '7'], ['X-Parkrr-Account', whose]]),
        json: async () => { if (body === undefined) throw new SyntaxError('synthetic page'); return body; } };
}
// What the server says when the session a sign-out was sent with is over.
const ENDED = { status: 'ok', ended: true };
const transport = fs.readFileSync(path.join(__dirname, '../../web/static/js/api.js'), 'utf8').replace('export function createAPI', 'function createAPI');
// The page's sign-in on the shipped transport, with a cookie jar and a server of its own. me: what
// that says about the session the browser has, in order; the last one stays. Each entry is a user,
// [status, body], or a function that is run for it and may throw (no answer).
// stored: what the page before left in the tab.
function signIn({ cookie = 'first', me = [], limits = true, stored = new Map() } = {}) {
    const seen = { asked: 0, limits: [], timers: [], bounded: 0, sent: [], shown: [], reloads: 0, painted: 0, toasts: [], notices: [], undone: [], locked: [], login: [], down: 0, leave: null, reply: null, ask: async () => true };
    const state = { user: null }, jar = { cookie }, login = { hidden: false }, entry = { hidden: false };
    let page;
    const createAPI = vm.runInNewContext(transport + '\ncreateAPI;', { navigator: { onLine: true }, fetch: async (url, options) => {
        // Without a method: the page asks whose session it is. Everything else is a request of the app.
        if (options.method) { seen.sent.push([options.method, url.slice(4), options.headers['X-CSRF-Token']]); return seen.reply ? seen.reply(options.method, url.slice(4), options) : answer(200, ENDED); }
        assert.equal(url, '/api/auth/me');
        if (options.signal?.reach) seen.bounded++;
        const next = me[Math.min(seen.asked++, me.length - 1)], now = typeof next === 'function' ? await next(options) : next;
        return Array.isArray(now) ? answer(...now) : answer(200, now);
    } });
    const api = createAPI({ sessionToken: (...args) => page.sessionToken(...args), handle: (...args) => page.handle(...args), nextSequence: () => page.next(),
        unreachableMessage: 'unreachable', onUnreachable: () => { seen.down++; }, onReached() {} });
    const sandbox = { state, jar, seen, stored, api, login, t: key => key,
        getCookie: name => (name === 'parkrr_csrf' ? jar.cookie : ''),
        // reach(): its time is up, for the answers that are to come too late.
        AbortSignal: !limits ? {} : { timeout: ms => { seen.limits.push(ms); const own = new AbortController(); return Object.assign(own.signal, { reach: () => own.abort(new DOMException('synthetic limit', 'TimeoutError')) }); } },
        // The deadline of a sign-out is one of its own, for browsers that know no limit either. late() is when it is over.
        AbortController, setTimeout: (late, ms) => { seen.timers.push({ late, ms }); return seen.timers.length; }, clearTimeout: id => { seen.timers[id - 1].off = true; },
        reach: { onChange: () => { seen.painted++; } },
        $: () => login, location: { reload: () => { seen.reloads++; } }, navigate() {},
        showApp: () => seen.shown.push(state.user && state.user.username),
        sessionStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
        leaveToasts() {}, toast: message => seen.toasts.push(message), leftUndone: (what, signedOut) => seen.undone.push(what + (signedOut ? ' (abgemeldet)' : '')),
        confirmNow: (title, message, ok, look) => seen.ask(title, look), toastAction: (text, label, undo, ms, onShow, expire) => seen.notices.push({ undo, expire }),
        window: { addEventListener: (type, listener) => { assert.equal(type, 'pagehide'); seen.leave = listener; } },
        totalCounts: new Map(), listState: new Map(), registerQuery: {}, bulkSel: new Set(), bulkMode: false,
        chargeSel: new Set(), chargeBulkMode: false, dashYear: null, calMonth: null,
        // The one entry on the page, whichever is deleted.
        entry, document: { querySelectorAll: selector => (selector.startsWith('[data-entry=') ? [entry] : []) },
        // locked: the page while a sign-out is under way, with who is signed in on it and how much has been sent by then.
        ...waiting, showLogin: (failed, instead) => (instead ? seen.locked.push([state.user, seen.sent.length]) : seen.login.push(failed)) };
    page = vm.runInNewContext(
        section('    let twoFARedirected =', '    // ---------- state ----------') +
        section('    const sayUndone', '\n') + '\n' + section('    let confirmTail = null;', '    function confirmNow(') +
        signOutSection + section('    const leaving = new Set();', '    // ---------- form modal ----------') +
        '\n({ signedIn, sessionToken, handle, logout, logoutPending, confirmDialog, deleteWithUndo, keepGivenUp, timeLimit, givenUp: () => givenUp, next: () => ++reqSeq, banner: () => (session ? session.other : null) });', sandbox);
    return { ...sandbox, ...page };
}

// Whose session the browser has, when it is not the page's own: every answer there can be, each for a
// read, a write and the sign-out. Only the same account goes on. Anything else sends nothing, and a
// sign-out counts as done only when it is certain that nothing of this page is left to end. Where the
// browser has another session, or a cookie with which nobody is signed in, it is given up, and the strip
// then says that its end is not confirmed (open).
const PENDING = 'parkrr.logoutPending', WHOSE = 'parkrr.logoutAccount', OPEN = 'parkrr.logoutGivenUp';
const noAnswer = () => { throw new TypeError('synthetic network failure'); };
const tooLate = ({ signal }) => { signal.reach(); throw signal.reason; };
const NOBODY = [401, { error: 'not authenticated', code: 'no_session' }];
const EXPIRED = 'Sitzung abgelaufen – bitte erneut anmelden.', FACTOR = 'Bitte erneut mit Passkey oder Zwei-Faktor-Code anmelden.';
for (const [who, says, { fails = null, leaves = null, unclear = false, signOut, open = false }] of [
    ['the same account', user(1, 'anna'), { signOut: 'sent' }],
    ['another account', user(2, 'berta'), { fails: { status: 412, otherAccount: true, reloadRequired: true }, signOut: 'nothing to end', open: true }],
    ['nobody', NOBODY, { fails: { status: 401 }, leaves: EXPIRED, signOut: 'nothing to end', open: true }],
    ['a 401 that is not certain (a gateway, an older version whose lookup failed)', [401, { error: 'not authenticated' }], { fails: { status: 401 }, leaves: EXPIRED, signOut: 'locked' }],
    // Nothing else can be done with such a session, so it ends, whoever's it is. An older version does not say whose that was.
    ['a session of the same account without its second factor', [403, { error: '2fa_authentication_required' }, '1'], { fails: { status: 403 }, leaves: FACTOR, signOut: 'sent' }],
    ['a session of another account without its second factor', [403, { error: '2fa_authentication_required' }, '2'], { fails: { status: 403 }, leaves: FACTOR, signOut: 'sent', open: true }],
    ['a session of nobody knows whom without its second factor', [403, { error: '2fa_authentication_required' }], { fails: { status: 403 }, leaves: FACTOR, signOut: 'sent', open: true }],
    ['the database is away', [503, { error: 'synthetic' }], { fails: { status: 503 }, unclear: true, signOut: 'locked' }],
    ['a gateway without the server', [502], { fails: { status: 502 }, unclear: true, signOut: 'locked' }],
    ['a gateway that refuses', [403], { fails: { status: 403 }, unclear: true, signOut: 'locked' }],
    ['too many requests', [429, { error: 'synthetic' }], { fails: { status: 429 }, unclear: true, signOut: 'locked' }],
    ['no answer', noAnswer, { fails: { network: true, status: undefined }, unclear: true, signOut: 'locked' }],
    ['no answer in time', tooLate, { fails: { network: true, status: undefined }, unclear: true, signOut: 'locked' }],
    ['a page that is not Parkrr', [200], { fails: { network: true, status: undefined }, unclear: true, signOut: 'locked' }],
    ['an answer without a user', [200, {}], { fails: { network: true, status: undefined }, unclear: true, signOut: 'locked' }],
]) test('whose session it is: ' + who, async () => {
    // The page knows its own token, or not yet: right after a sign-in, or when a pending sign-out goes on after a reload.
    for (const token of ['first', null]) {
        const load = () => { const page = signIn({ cookie: 'second', me: [says] }); page.signedIn(user(1, 'anna'), token); return page; };
        const given = open ? [[OPEN, '["anna"]']] : [];
        for (const [ask, request] of [[page => page.api.get('/persons'), ['GET', '/persons', undefined]], [page => page.api.del('/persons/1'), ['DELETE', '/persons/1', 'second']]]) {
            const page = load();
            if (!fails) await ask(page);
            // A read tells what is wrong. For a write that is unclear only here: it was not sent, and says so,
            // since without an answer or with a server error it could have been carried out.
            else if (unclear && request[0] !== 'GET') await assert.rejects(ask(page), { status: 412, message: /^Nicht ausgeführt: / });
            else await assert.rejects(ask(page), found => { for (const key of Object.keys(fails)) assert.equal(found[key], fails[key], key); return true; });
            assert.deepEqual(page.seen.sent, !fails ? [request] : leaves && signOut === 'sent' ? [['POST', '/auth/logout', 'second']] : []);
            assert.deepEqual([page.seen.login, page.seen.toasts], leaves ? [[signOut === 'locked'], [leaves]] : [[], []]);
            assert.equal(!!page.state.user, !leaves, 'the page stays, or leaves for the sign-in');
            if (!leaves) assert.equal(page.stored.size, 0, 'no sign-out is pending');
            else if (signOut !== 'locked') assert.deepEqual([...page.stored], given);
            assert.equal(page.seen.down, says === noAnswer ? 1 : 0, 'the strip reports a server that cannot be reached, not one that takes its time');
            assert.ok(page.seen.asked > 0 && page.seen.bounded === page.seen.asked && page.seen.limits.every(ms => ms === 8000), 'asked, with a limit');
        }
        const page = load();
        await page.logout();
        assert.deepEqual(page.seen.locked, [[null, 0]], 'locked before anything goes out');
        assert.deepEqual(page.seen.sent, signOut === 'sent' ? [['POST', '/auth/logout', 'second']] : []);
        assert.deepEqual(page.seen.login, [signOut === 'locked']);
        assert.equal(page.state.user, null);
        // The mark is the one an older version reads too; whose sign-out it is stands beside it.
        assert.deepEqual([...page.stored], signOut === 'locked' ? [[PENDING, '1'], [WHOSE, '{"id":1,"name":"anna","of":"second"}']] : given);
    }
});

test('the strip keeps what the server said last, until it says something else', async () => {
    for (const next of [NOBODY, [403, { error: '2fa_authentication_required' }], user(1, 'anna')]) {
        const page = signIn({ cookie: 'second', me: [user(2, 'berta'), [503, { error: 'synthetic' }], noAnswer, next] });
        page.signedIn(user(1, 'anna'), 'first');
        for (let i = 0; i < 3; i++) {
            await assert.rejects(page.api.get('/persons'));
            assert.equal(page.banner(), 'In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „anna“');
        }
        await page.api.get('/persons').catch(() => {});
        assert.equal(page.banner(), '');
    }
});

test('signed out in another tab, nothing is left to end here, whatever version the server is', async () => {
    for (const says of [NOBODY, [401, { error: 'not authenticated' }]]) {
        const page = signIn({ me: [says] });
        page.signedIn(user(1, 'anna'), 'first');
        page.jar.cookie = ''; // that sign-out took the cookies with it
        await page.logout();
        assert.deepEqual([page.seen.sent, page.seen.login, [...page.stored]], [[], [false], []]);
    }
    // Unless the browser gets another one in that moment, with which nobody is signed in either.
    const page = signIn({ me: [() => { page.jar.cookie = 'second'; return NOBODY; }, NOBODY] });
    page.signedIn(user(1, 'anna'), 'first');
    page.jar.cookie = '';
    await page.logout();
    assert.deepEqual([page.seen.sent, page.seen.login, [...page.stored.keys()]], [[], [false], [OPEN]]);
});

test('a session that has run out, with its cookies or without them, leaves nothing to say', async () => {
    for (const [cookie, me, sent] of [['', NOBODY, []], ['first', [500], [['GET', '/persons', undefined], ['POST', '/auth/logout', 'first']]]]) {
        const page = signIn({ me: [me] });
        page.signedIn(user(1, 'anna'), 'first');
        page.jar.cookie = cookie;
        page.seen.reply = (method, requestPath) => (requestPath === '/auth/logout' ? answer(200, ENDED) : answer(...NOBODY));
        await assert.rejects(page.api.get('/persons'), { status: 401 });
        assert.deepEqual([page.seen.sent, page.seen.toasts, page.seen.login, [...page.stored]], [sent, [EXPIRED], [false], []]);
    }
});

// A refusal that means nothing but the end of the session says so (said) once the page has told its user: then
// whoever sent the request keeps quiet. After a sign-out of the user's own nobody has told, and they report it.
for (const [what, refusal, notice] of [
    ['has run out', NOBODY, EXPIRED],
    ['lacks its second factor again', [403, { error: '2fa_authentication_required' }], 'Bitte erneut mit Passkey oder Zwei-Faktor-Code anmelden.'],
]) test('who tells that the session ' + what, async () => {
    const page = signIn(), held = [];
    page.seen.reply = (method, path) => (path === '/auth/logout' ? answer(200, ENDED) : new Promise(resolve => { held.push(status => resolve(status ? answer(status, { error: 'synthetic' }) : answer(...refusal))); }));
    const send = async () => { const error = page.api.post('/vehicles', {}).then(() => null, caught => caught); await new Promise(setImmediate); return { error, reply: held.at(-1) }; };
    page.signedIn(user(1, 'anna'), 'first');
    const first = await send(), second = await send(), third = await send();
    first.reply(); second.reply(); third.reply(409);
    assert.deepEqual([(await first.error).said, (await second.error).said, (await third.error).said], [true, true, false]);
    assert.deepEqual([page.seen.toasts, page.state.user], [[notice], null]);
    // What is not even sent any more, with nobody signed in, goes by the same.
    const unsent = async () => { const n = page.seen.sent.length, { signedOut, said } = await (await send()).error; return [signedOut, said, page.seen.sent.length - n]; };
    assert.deepEqual(await unsent(), [true, true, 0]);
    // Signed in again: what is refused now belongs to a sign-out nobody was told of.
    page.signedIn(user(1, 'anna'), 'first');
    const later = await send();
    await page.logout();
    later.reply();
    assert.equal((await later.error).said, false);
    assert.deepEqual(await unsent(), [true, false, 0]);
    assert.equal(page.seen.toasts.length, 1);
});

// Safari 15 has no AbortSignal.timeout, and until 15.3 an aborted request does not say why.
const hangs = why => ({ signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(why || signal.reason)); });
for (const [what, why] of [['', null], [', nor why a request was aborted', new DOMException('synthetic abort', 'AbortError')]]) test('a browser that knows no time limit' + what + ' waits no longer than others', async () => {
    const page = signIn({ cookie: 'second', me: [hangs(why), hangs(why), user(1, 'anna')], limits: false }), { timers } = page.seen;
    page.signedIn(user(1, 'anna'), 'first');
    const read = page.api.get('/persons');
    assert.deepEqual(timers.map(({ ms }) => ms), [8000]);
    timers[0].late();
    await assert.rejects(read, { network: true, message: 'offline.unreachable' });
    // A sign-out stops waiting before the question it asked has ended. The next try joins that question and
    // ends with it, and the one after that asks anew.
    const first = page.logout();
    await settle();
    assert.deepEqual(timers.map(({ ms }) => ms), [8000, 8000, 8000]);
    timers[1].late();
    await first;
    const second = page.logout();
    await settle();
    assert.deepEqual([page.seen.asked, page.seen.login], [2, [true]]);
    timers[2].late();
    await second;
    assert.deepEqual([page.seen.sent, page.seen.login, [...page.stored.keys()]], [[], [true, true], [PENDING, WHOSE]]);
    await page.logout();
    assert.deepEqual([page.seen.asked, page.seen.sent, page.seen.login, page.stored.size], [3, [['POST', '/auth/logout', 'second']], [true, true, false], 0]);
    assert.equal(page.seen.down, 0, 'the server is slow, not away');
    const limit = page.timeLimit(8000);
    timers.at(-1).late();
    assert.equal(limit.reason.name, 'TimeoutError', 'it says what the browser would');
});

test('an unclear answer is no lasting refusal: the next request asks again and goes on', async () => {
    for (const unclear of [[503, { error: 'synthetic' }], noAnswer]) {
        const page = signIn({ cookie: 'second', me: [unclear, user(1, 'anna')] });
        page.signedIn(user(1, 'anna'), 'first');
        await assert.rejects(page.api.get('/persons'));
        assert.equal(page.banner(), '', 'nothing is claimed');
        await page.api.get('/persons');
        await page.api.del('/persons/1');
        assert.deepEqual(page.seen.sent, [['GET', '/persons', undefined], ['DELETE', '/persons/1', 'second']]);
        assert.equal(page.seen.asked, 2, 'asked once more, then no longer');
    }
});

test('while the session is its own, a page sends that token and asks nobody', async () => {
    const page = signIn({ me: [[500]] });
    assert.equal(await page.sessionToken('/auth/me', false), 'first', 'before any sign-in: what is there');
    page.signedIn(user(1, 'anna'), 'first');
    assert.deepEqual(page.seen.shown, ['anna']);
    assert.equal(await page.sessionToken('/persons'), 'first');
    assert.equal(await page.sessionToken('/persons', false), 'first');
    assert.equal(await page.sessionToken(), 'first', 'a backup names no path');
    assert.equal(page.seen.asked, 0);
});

// The answer to a sign-in names the account, but the cookie read after it can be another tab's already.
test('right after signing in a page takes no token before the server has said whose it is', async () => {
    const page = signIn({ me: [user(1, 'anna')] });
    page.signedIn(user(1, 'anna'));
    assert.deepEqual(await Promise.all([page.sessionToken('/persons', false), page.sessionToken('/vehicles', false)]), ['first', 'first']);
    assert.equal(await page.sessionToken('/persons/1'), 'first');
    assert.equal(page.seen.asked, 1, 'asked once');
    const late = signIn({ cookie: 'second', me: [user(2, 'berta')] });
    late.signedIn(user(1, 'anna'));
    await assert.rejects(late.sessionToken('/persons/1'), { otherAccount: true });
});

test('once another account is signed in in this browser, a page sends nothing any more and says who it is', async () => {
    const page = signIn({ me: [user(2, 'berta')] });
    page.signedIn(user(1, 'anna'), 'first');
    page.jar.cookie = 'second';
    const refused = error => error.message === 'In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „anna“, bitte die Seite neu laden'
        && error.status === 412 && error.otherAccount === true && error.reloadRequired === true;
    // Three at once ask once.
    const all = await Promise.allSettled([page.sessionToken('/persons/1'), page.sessionToken('/persons', false), page.sessionToken()]);
    assert.ok(all.every(r => r.status === 'rejected' && refused(r.reason)));
    assert.equal(page.seen.asked, 1);
    assert.equal(page.banner(), 'In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „anna“');
    // It is no once-only refusal.
    await assert.rejects(page.sessionToken('/persons/1'), refused);
    assert.equal(page.seen.asked, 2);
    // Its own sign-out must not end the other account's session, and there is nothing to retry.
    await page.logout();
    assert.deepEqual(page.seen.sent, []);
    assert.deepEqual(page.seen.login, [false]);
    assert.equal(page.state.user, null);
    assert.deepEqual([...page.givenUp()], ['anna'], 'the end of its own is not confirmed');
});

test('the same account with a new session goes on unnoticed', async () => {
    const page = signIn({ me: [user(2, 'berta'), user(1, 'anna')] });
    page.signedIn(user(1, 'anna'), 'first');
    page.jar.cookie = 'second';
    await assert.rejects(page.sessionToken('/persons/1'));
    // Anna is back, with a session of her own once more.
    page.jar.cookie = 'third';
    assert.equal(await page.sessionToken('/persons/1'), 'third');
    assert.equal(page.banner(), '', 'the banner goes again');
    assert.equal(await page.sessionToken('/persons/1'), 'third');
    assert.equal(page.seen.asked, 2, 'asked once per change');
});

const SAID = 'In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „anna“, bitte die Seite neu laden';
const CHANGED = 'Die Anmeldung in diesem Browser hat sich gerade geändert, bitte erneut versuchen';
const UNCLEAR = 'Nicht ausgeführt: Der Server hat die Anmeldung gerade nicht bestätigt, bitte erneut versuchen';

// A question belongs to the session it was asked in, whatever it is about: until the answer the browser
// can get another one, also of the same account, and the page may have noticed that by then or not.
for (const [what, { changes = [], me = user(1, 'anna'), answered = true, look, yes = false, undone = !yes, toasts = [], asked = 1 }] of Object.entries({
    'its session goes on': { yes: true, asked: 0 },
    'the answer is no': { changes: ['second'], answered: false, undone: false, asked: 0 },
    'the same account signed in again': { changes: ['second'] },
    'the same account signed in again, and the page knows': { changes: ['second', 'ask'] },
    'another account came in between': { changes: ['second', 'third'] },
    'another account is signed in': { changes: ['second'], me: user(2, 'berta'), undone: false, toasts: [SAID] },
    'nobody is signed in any more': { changes: [''], me: NOBODY, toasts: [EXPIRED], asked: 2 }, // once more for the sign-out
    'the server does not say': { changes: ['second'], me: [503, { error: 'synthetic' }], undone: false, toasts: [UNCLEAR] },
    'the answer sends nothing, or a no does something too': { changes: ['second'], look: { anySession: true }, yes: true, asked: 0 },
    'there is nothing to choose': { changes: ['second'], look: { single: true }, yes: true, asked: 0 },
})) test('a yes counts in the session the question was asked in: ' + what, async () => {
    const page = signIn({ me: [me] });
    page.signedIn(user(1, 'anna'), 'first');
    page.seen.ask = async () => { for (const step of changes) { if (step === 'ask') await page.sessionToken('/persons', false); else page.jar.cookie = step; } return answered; };
    assert.equal(await page.confirmDialog('Rechnung stornieren?', 'synthetic', 'Stornieren', look), yes);
    assert.deepEqual([page.seen.undone, page.seen.toasts, page.seen.asked], [undone ? ['Rechnung stornieren'] : [], toasts, asked]);
    // The next question starts from the session there is by then.
    if (me.id !== 1) return;
    page.seen.ask = async () => true;
    assert.equal(await page.confirmDialog('Rechnung stornieren?', 'synthetic', 'Stornieren'), true);
});

test('a question that waits behind another one belongs to the session it was asked in, not to the one it is shown in', async () => {
    const page = signIn({ me: [user(1, 'anna')] });
    page.signedIn(user(1, 'anna'), 'first');
    let answerFirst;
    page.seen.ask = title => (title === 'Eingaben verwerfen?' ? new Promise(resolve => { answerFirst = resolve; }) : true);
    const open = page.confirmDialog('Eingaben verwerfen?', 'synthetic', 'Verwerfen', { anySession: true });
    const waiting = page.confirmDialog('Rechnung stornieren?', 'synthetic', 'Stornieren');
    page.jar.cookie = 'second';
    answerFirst(false);
    assert.deepEqual([await open, await waiting, page.seen.undone], [false, false, ['Rechnung stornieren']]);
});

test('a delete whose question was still open when the session changed does not start', async () => {
    const page = signIn({ me: [user(1, 'anna')] }), { entry } = page;
    page.signedIn(user(1, 'anna'), 'first');
    page.seen.ask = async () => { page.jar.cookie = 'second'; return true; };
    assert.equal(await page.deleteWithUndo('Gefährt löschen?', 'synthetic', '/vehicles/1', assert.fail), undefined);
    assert.deepEqual([entry.hidden, page.seen.notices, page.seen.sent, page.seen.undone], [false, [], [], ['Gefährt löschen']]);
});

// Which questions do not belong to a session: two that send nothing, and two of the editor where a no
// drops the draft or the unsaved change.
test('only a question whose yes changes nothing on the server, or whose no does, counts in any session', () => {
    const found = ['app.js', 'hall-view.js', 'hall-editor.js'].flatMap(name =>
        fs.readFileSync(path.join(__dirname, '../../web/static/js', name), 'utf8').split('\n').filter(line => /anySession: true/.test(line)))
        .map(line => /confirmDialog\('([^']+)'/.exec(line)?.[1]);
    assert.deepEqual(found.sort(), ['Ansicht entfernen?', 'Eingaben verwerfen?', 'Grundriss inzwischen geändert', 'Nicht gespeicherte Änderung wiederherstellen?']);
});

// Between the look at the cookie and the request another account can sign in. The server answers for the
// session it gets and says whose it is; what is for another account is not used in any way.
for (const [what, { whose = null, status = 200, body = ['synthetic'], cookie = 'first', me = user(2, 'berta'), send = api => api.get('/vehicles'), fails = null }] of Object.entries({
    'for its own account': { whose: '1' },
    'from an older server, which does not say': {},
    'for another account': { whose: '2', cookie: 'second', fails: { status: 412, otherAccount: true, reloadRequired: true, message: SAID } },
    'for another account, which was gone again by then': { whose: '2', fails: { status: 412, message: CHANGED } },
    'for another account, and the server does not say who is there now': { whose: '2', cookie: 'second', me: [503, { error: 'synthetic' }], fails: { status: 503, message: 'synthetic' } },
    'a refusal of another account that lacks its second factor': { whose: '2', cookie: 'second', status: 403, body: { error: '2fa_authentication_required' }, fails: { status: 412, otherAccount: true, message: SAID } },
    // The server carries out nothing for a session the token does not belong to, so that much is certain.
    ...Object.fromEntries(Object.entries({ 'a change': api => api.post('/vehicles', {}), 'an upload': api => api.upload('/vehicles/1/photos', null) }).flatMap(([kind, send]) => [
        [kind + ' refused by the session of another account', { whose: '2', cookie: 'second', status: 403, body: { error: 'invalid CSRF token' }, send, fails: { status: 412, otherAccount: true, message: SAID } }],
        [kind + ' refused by a session that was gone again by then', { whose: '2', status: 403, body: { error: 'invalid CSRF token' }, send, fails: { status: 412, message: 'Nicht ausgeführt: ' + CHANGED } }],
        [kind + ' refused, and the server does not say who is there now', { whose: '2', cookie: 'second', status: 403, body: { error: 'invalid CSRF token' }, send, me: [503, { error: 'synthetic' }], fails: { status: 412, message: UNCLEAR } }],
    ])),
})) test('whom an answer is for: ' + what, async () => {
    const page = signIn({ me: [me] });
    page.signedIn(user(1, 'anna'), 'first');
    page.seen.reply = () => { page.jar.cookie = cookie; return answer(status, body, whose); };
    const sent = send(page.api);
    if (!fails) { assert.deepEqual(await sent, body); assert.equal(page.totalCounts.get('/vehicles'), 7); return; }
    await assert.rejects(sent, error => { for (const [key, value] of Object.entries(fails)) assert.equal(error[key], value, key); return true; });
    assert.equal(page.totalCounts.size, 0);
    assert.deepEqual([page.state.user.username, page.seen.login], ['anna', []], 'the page stays as it is');
});

// A refusal is about the session its request was sent with. When the browser has another one by the time it
// arrives, such as after a new password in another tab, it says nothing about that one, let alone ends it.
// The browser can get that one before the answer comes, or while the rest of it is still on its way.
for (const [what, { by = 'second', me = user(1, 'anna'), refusal = NOBODY, send = api => api.get('/vehicles'), fails, leaves = false, sent = [] }] of Object.entries({
    'a read': { fails: { status: 412, message: CHANGED } },
    'a read, for want of a second factor': { refusal: [403, { error: '2fa_authentication_required' }], fails: { status: 412, message: CHANGED } },
    'a change': { send: api => api.post('/vehicles', {}), fails: { status: 412, message: 'Nicht ausgeführt: ' + CHANGED } },
    'a change, for its token': { refusal: [403, { error: 'invalid CSRF token' }], send: api => api.post('/vehicles', {}), fails: { status: 412, message: 'Nicht ausgeführt: ' + CHANGED } },
    'an upload': { send: api => api.upload('/vehicles/1/photos', null), fails: { status: 412, message: 'Nicht ausgeführt: ' + CHANGED } },
    'another account is there by now': { me: user(2, 'berta'), fails: { status: 412, otherAccount: true, message: SAID } },
    'nobody is there any more': { by: '', me: NOBODY, fails: { status: 401 }, leaves: true },
    'the session is the same': { by: 'first', fails: { status: 401, message: 'not authenticated' }, leaves: true, sent: [['POST', '/auth/logout', 'first']] },
})) for (const inBody of [false, true]) test('a refusal does not end a session it is not about: ' + what + (inBody ? ', while its body is read' : ''), async () => {
    const page = signIn({ me: [me] }), change = () => { page.jar.cookie = by; };
    page.signedIn(user(1, 'anna'), 'first');
    page.seen.reply = (method, path) => {
        if (path === '/auth/logout') return answer(200, ENDED);
        const refused = answer(...refusal), { json } = refused;
        if (!inBody) change();
        return { ...refused, json: async () => { change(); return json(); } };
    };
    await assert.rejects(send(page.api), error => { for (const [key, value] of Object.entries(fails)) assert.equal(error[key], value, key); return true; });
    assert.deepEqual(page.seen.sent.slice(1), sent, 'what goes out after it');
    assert.deepEqual([!!page.state.user, page.seen.login], leaves ? [false, [false]] : [true, []]);
    if (leaves || me.id !== 1) return;
    page.seen.reply = null;
    await page.api.get('/vehicles'); // the same account goes on
    assert.equal(page.seen.asked, 1);
});

test('a refused sign-in says why, also when the browser has got a session meanwhile', async () => {
    const page = signIn({ cookie: '' });
    page.seen.reply = () => { page.jar.cookie = 'second'; return answer(401, { error: 'synthetic: wrong password' }); };
    await assert.rejects(page.api.post('/auth/login', {}), { status: 401, message: 'synthetic: wrong password' });
    assert.equal(page.seen.asked, 0);
});

test('a caller that gives up does not wait until the page knows whose the answer was; the others wait on', async () => {
    let found;
    const page = signIn({ me: [() => new Promise(resolve => { found = resolve; })] });
    page.signedIn(user(1, 'anna'), 'first');
    page.seen.reply = () => { page.jar.cookie = 'second'; return answer(200, [], '2'); };
    const limit = new AbortController(), given = page.api.get('/vehicles', limit.signal), waiting = page.api.get('/persons');
    while (!found) await new Promise(resolve => { setImmediate(resolve); });
    limit.abort(new Error('synthetic deadline'));
    await assert.rejects(given, /synthetic deadline/);
    found(user(1, 'anna'));
    await assert.rejects(waiting, { status: 412, message: CHANGED });
    assert.equal(page.seen.asked, 1, 'one question for both');
});

test('an answer for another account does not say that the session of this page goes on', async () => {
    const page = signIn();
    // Before anybody has signed in on the page there is nothing to compare: that answer says who it is.
    assert.deepEqual(await page.handle(answer(200, user(2, 'berta'), '2'), '/auth/me', 1), user(2, 'berta'));
    page.signedIn(user(1, 'anna'), 'first');
    await assert.rejects(page.handle(answer(200, [], '2'), '/vehicles', 5));
    // An older request comes back: nobody is signed in. That counts, since nothing newer was for this page.
    await assert.rejects(page.handle(answer(...NOBODY, null), '/persons', 4));
    assert.equal(page.state.user, null);
});

// Somebody in between can answer in the server's place, such as the sign-in page of a Wi-Fi.
test('a web page in place of an answer counts as none, and does not say that the session goes on', async () => {
    const page = signIn();
    page.signedIn(user(1, 'anna'), 'first');
    page.seen.reply = () => answer(200);
    for (const ask of [api => api.get('/vehicles'), api => api.post('/spots/1/move', {}), api => api.put('/halls/1', {}), api => api.del('/vehicles/1'), api => api.upload('/planner-icons', 'synthetic')])
        await assert.rejects(ask(page.api), found => { assert.deepEqual([found.network, found.status, found.message], [true, undefined, 'offline.unreachable']); return true; });
    assert.equal(page.seen.down, 0, 'the strip does not claim that the server is away');
    page.seen.reply = () => answer(204); // nothing to say, and that is from the server
    assert.equal(await page.api.del('/vehicles/1'), null);
    await assert.rejects(page.handle(answer(200), '/vehicles', 90));
    // An older request comes back: nobody is signed in. Nothing newer was answered by the server.
    await assert.rejects(page.handle(answer(...NOBODY), '/persons', 89));
    assert.equal(page.state.user, null);
});

// A delete waits until its notice expires. Meanwhile the browser can get another session, also one of
// the same account, and the page may have noticed that by then or not.
for (const [what, { confirmed = 'first', later = [], me = user(1, 'anna'), sent = null, undone = !sent, toasts = [] }] of Object.entries({
    'its session goes on': { sent: 'first', toasts: ['Gelöscht'] },
    'the same account signed in again': { later: ['second'] },
    'the same account signed in again, and the page knows': { later: ['second', 'ask'] },
    'the same account signed in again before, and the page did not know': { confirmed: 'second', sent: 'second', toasts: ['Gelöscht'] },
    'another account came in between': { later: ['second', 'third'] },
    'another account is signed in': { later: ['second'], me: user(2, 'berta'), undone: false, toasts: [SAID] },
    'nobody is signed in any more': { later: [''], me: NOBODY, toasts: [EXPIRED] },
    'nobody was signed in when it was confirmed': { confirmed: '', later: ['second'] },
    'the new session lacks its second factor': { later: ['second'], me: [403, { error: '2fa_authentication_required' }], toasts: [FACTOR] },
    'the server does not say': { later: ['second'], me: [503, { error: 'synthetic' }], undone: false, toasts: [UNCLEAR] },
})) test('a confirmed delete runs in the session it was confirmed in, or not at all: ' + what, async () => {
    const page = signIn({ cookie: confirmed, me: [me] }), { entry } = page;
    page.signedIn(user(1, 'anna'), 'first');
    let deleted;
    const over = new Promise(resolve => { deleted = resolve; });
    await page.deleteWithUndo('Gefährt löschen?', 'synthetic', '/vehicles/1', deleted);
    assert.deepEqual([entry.hidden, page.seen.sent, page.seen.notices.length], [true, [], 1], 'it waits');
    for (const step of later) { if (step === 'ask') await page.sessionToken('/persons', false); else page.jar.cookie = step; }
    page.seen.notices[0].expire(false);
    assert.equal(await over, !!sent);
    assert.deepEqual(page.seen.sent.filter(([method]) => method === 'DELETE'), sent ? [['DELETE', '/vehicles/1', sent]] : []);
    assert.equal(entry.hidden, !!sent, 'an entry that was not deleted is shown again');
    assert.deepEqual([page.seen.undone, page.seen.toasts], [undone ? ['Gefährt löschen'] : [], toasts]);
});

// Once it is sent, signing out does not take it back, and only the server knows whether it was carried out.
test('a delete already on its way when the page signs out is not called "not executed"', async () => {
    for (const [ends, says] of [[noAnswer, 'unreachable'], [() => answer(500, { error: 'synthetic' }), 'synthetic'], [() => answer(409, { error: 'in use' }), 'in use']]) {
        const page = signIn(), { entry } = page;
        page.signedIn(user(1, 'anna'), 'first');
        let deleted, release;
        const over = new Promise(resolve => { deleted = resolve; }), held = new Promise(resolve => { release = resolve; });
        page.seen.reply = async method => { if (method === 'DELETE') { await held; return ends(); } return answer(200, ENDED); };
        await page.deleteWithUndo('Gefährt löschen?', 'synthetic', '/vehicles/1', deleted);
        page.seen.notices[0].expire(false);
        await new Promise(resolve => { setImmediate(resolve); });
        await page.logout();
        assert.deepEqual([page.seen.sent.map(([method]) => method), page.state.user], [['DELETE', 'POST'], null]);
        release();
        assert.equal(await over, false);
        assert.deepEqual([page.seen.undone, page.seen.toasts, entry.hidden], [[], [says], false]);
    }
});

test('an answer about a session that was replaced meanwhile does not count', async () => {
    let page;
    const swap = () => { page.jar.cookie = 'third'; return user(1, 'anna'); };
    page = signIn({ me: [swap, user(2, 'berta')] });
    page.signedIn(user(1, 'anna'), 'first');
    page.jar.cookie = 'second';
    await assert.rejects(page.sessionToken('/persons/1'), { otherAccount: true });
    assert.equal(page.seen.asked, 2);
    assert.deepEqual(page.seen.limits, [8000], 'one limit for both questions: a caller waits no longer because of it');
});

test('with nobody signed in a page sends only what signing in and starting take', async () => {
    const page = signIn({ me: [[500]] });
    const refused = { status: 401, message: 'Nicht ausgeführt: Hier ist niemand mehr angemeldet' };
    await assert.rejects(page.sessionToken('/persons/1'), refused);
    page.signedIn(user(1, 'anna'), 'first');
    await page.logout();
    assert.deepEqual(page.seen.sent, [['POST', '/auth/logout', 'first']]);
    page.jar.cookie = '';
    await assert.rejects(page.sessionToken('/persons/1'), refused);
    await assert.rejects(page.sessionToken(), refused, 'a backup neither');
    // Nor does what a view was still loading go out: by now it could be another account's.
    for (const requestPath of ['/persons/1', '/auth/sessions', '/auth/2fa/backup-codes', '/auth/me/x']) {
        await assert.rejects(page.sessionToken(requestPath, false), { status: 401, message: 'Hier ist niemand mehr angemeldet' });
    }
    for (const requestPath of ['/auth/me', '/auth/capabilities']) await assert.rejects(page.sessionToken(requestPath), refused, 'to read only');
    for (const requestPath of ['/auth/login', '/auth/passkey/login/begin', '/auth/passkey/login/finish']) assert.equal(await page.sessionToken(requestPath), '');
    for (const requestPath of ['/auth/me', '/auth/capabilities']) assert.equal(await page.sessionToken(requestPath, false), '');
    assert.equal(page.seen.asked, 0);
});

test('a second try of a sign-out that failed does not end the session of another account either', async () => {
    const page = signIn({ me: [user(2, 'berta')] });
    page.signedIn(user(1, 'anna'), 'first');
    const post = page.api.post;
    page.api.post = async () => { throw new Error('synthetic network failure'); };
    await page.logout();
    assert.deepEqual(page.seen.login, [true]);
    page.api.post = post;
    page.jar.cookie = 'second';
    await page.logout();
    assert.deepEqual(page.seen.sent, []);
    assert.deepEqual([page.seen.login, [...page.stored]], [[true, false], [[OPEN, '["anna"]']]]);
});

// Nor a newer session of its own account: from here the one that was meant can no longer be ended. The page
// then opens with the newer one, the same as when it is loaded again.
test('a sign-out does not go over to a session that the same account started since', async () => {
    const again = signIn({ me: [user(1, 'anna')] }), post = again.api.post;
    again.signedIn(user(1, 'anna'), 'first');
    again.api.post = async () => { throw new Error('synthetic network failure'); };
    await again.logout();
    again.api.post = post;
    again.jar.cookie = 'second';
    await again.logout();
    assert.deepEqual([again.seen.sent, again.seen.login, again.seen.reloads, [...again.stored]], [[], [true], 1, [[OPEN, '["anna"]']]]);
    // The new sign-in comes while the server is asked whose session it is.
    const during = signIn({ cookie: 'second', me: [() => { during.jar.cookie = 'third'; return user(1, 'anna'); }, user(1, 'anna')] });
    during.signedIn(user(1, 'anna'), 'first');
    await during.logout();
    assert.deepEqual([during.seen.sent, during.seen.login, during.seen.reloads, [...during.stored]], [[], [], 1, [[OPEN, '["anna"]']]]);
});

// The cookie can go while the request is on its way. The server then had no session to end, and says so.
// What is not its answer at all leaves the sign-out pending.
test('a sign-out is done only when the server had the session that was meant', async () => {
    for (const [body, login, keys] of [[ENDED, false, []], [{ status: 'no_session' }, false, [OPEN]], [{}, true, [PENDING, WHOSE]], [undefined, true, [PENDING, WHOSE]],
        [{ status: 'ok' }, false, [OPEN]]]) { // an older version, which says that also when no session arrived
        const page = signIn();
        page.signedIn(user(1, 'anna'), 'first');
        page.seen.reply = () => answer(200, body);
        await page.logout();
        assert.deepEqual([page.seen.sent, page.seen.login, [...page.stored.keys()]], [[['POST', '/auth/logout', 'first']], [login], keys], JSON.stringify(body));
    }
    // Replaced on the way: the new session refuses it, and stays.
    for (const [me, login, keys] of [[user(2, 'berta'), [false], [OPEN]], [user(1, 'anna'), [true], [PENDING, WHOSE]]]) {
        const page = signIn({ me: [me] });
        page.signedIn(user(1, 'anna'), 'first');
        page.seen.reply = () => { page.jar.cookie = 'second'; return answer(403, { error: 'invalid CSRF token' }); };
        await page.logout();
        assert.deepEqual([page.seen.login, [...page.stored.keys()]], [login, keys], me.username);
    }
});

test('from the moment somebody signs out nothing else goes out, not even what was waiting to be sent', async () => {
    let says, release;
    const page = signIn({ cookie: 'second', me: [() => new Promise(resolve => { says = resolve; })] });
    page.signedIn(user(1, 'anna'), 'first');
    await page.deleteWithUndo('Gefährt löschen?', 'synthetic', '/vehicles/3');
    page.seen.notices[0].expire(false);
    const waiting = Promise.allSettled([page.api.del('/vehicles/1'), page.api.get('/vehicles')]); // for whose session it is
    page.seen.reply = () => new Promise(resolve => { release = () => resolve(answer(200, ENDED)); });
    const out = page.logout();
    assert.deepEqual([page.state.user, page.seen.locked], [null, [[null, 0]]]);
    says(user(1, 'anna'));
    assert.deepEqual((await waiting).map(({ reason }) => [reason.status, reason.message]), [[401, 'Nicht ausgeführt: Hier ist niemand mehr angemeldet'], [401, 'Hier ist niemand mehr angemeldet']]);
    await new Promise(resolve => { setImmediate(resolve); });
    await assert.rejects(page.api.del('/vehicles/2'), { status: 401 });
    assert.equal(await page.confirmDialog('Gefährt löschen?', 'synthetic', 'Löschen'), false, 'no question opens');
    assert.deepEqual([page.seen.undone, page.seen.toasts], [['Gefährt löschen (abgemeldet)'], []]);
    assert.deepEqual([page.seen.sent, page.seen.login], [[['POST', '/auth/logout', 'second']], []], 'its answer is still out');
    release();
    await out;
    assert.deepEqual([page.seen.login, page.stored.size], [[false], 0]);
});

// The page is locked until then, so the deadline is one for everything a sign-out waits for.
const settle = () => new Promise(resolve => { setImmediate(resolve); });
const never = () => new Promise(() => {});
for (const [what, { cookie = 'first', me = user(1, 'anna'), reply, sent = 1 }] of Object.entries({
    'the answer to the sign-out': { reply: (page, signal) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }) },
    'its body': { reply: () => ({ ...answer(200, ENDED), json: never }) },
    'the question before it, whose session it is': { cookie: 'second', me: never, sent: 0 },
    'the question after a refusal (401)': { me: never, reply: page => { page.jar.cookie = 'second'; return answer(...NOBODY); } },
    'the question after a refusal (403)': { me: never, reply: page => { page.jar.cookie = 'second'; return answer(403, { error: 'invalid CSRF token' }); } },
})) test('a sign-out waits eight seconds in all, then it is pending and can be tried again: ' + what, async () => {
    let found;
    const page = signIn({ cookie, me: [me === never ? () => new Promise(resolve => { found = () => resolve(user(1, 'anna')); }) : me] });
    page.signedIn(user(1, 'anna'), 'first');
    page.seen.reply = (method, requestPath, { signal }) => reply(page, signal);
    const out = page.logout();
    await settle();
    assert.deepEqual([page.seen.sent.length, page.seen.login, page.seen.timers.map(({ ms, off }) => [ms, off])], [sent, [], [[8000, undefined]]], 'locked while it waits');
    page.seen.timers[0].late();
    await out;
    await settle();
    assert.deepEqual([page.seen.login, [...page.stored.keys()]], [[true], [PENDING, WHOSE]]);
    assert.equal(page.seen.down, 0, 'the page gave up, the server need not be away');
    // What comes in later changes nothing any more, and nothing goes out after all.
    if (found) found();
    await settle();
    assert.deepEqual([page.seen.sent.length, page.seen.login, [...page.stored.keys()]], [sent, [true], [PENDING, WHOSE]]);
    // The next try has a deadline of its own. The page knows its session by now, or the browser has another one.
    page.seen.reply = null;
    await page.logout();
    assert.deepEqual(page.seen.timers.map(({ ms, off }) => [ms, off]), [[8000, true], [8000, true]]);
});

test('a sign-out that was given up is named for every account until somebody has read it', async () => {
    const stored = new Map();
    for (const [id, name] of [[1, 'anna'], [1, 'anna'], [3, 'carla']]) {
        const page = signIn({ me: [user(2, 'berta')], stored });
        page.signedIn(user(id, name), 'first');
        page.jar.cookie = 'second';
        const painted = page.seen.painted;
        await page.logout();
        assert.ok(page.seen.painted > painted, 'the strip follows');
    }
    const next = signIn({ stored });
    assert.deepEqual([...next.givenUp()], ['anna', 'carla']);
    next.keepGivenUp(['carla']);
    assert.deepEqual([...signIn({ stored }).givenUp()], ['carla']);
    next.keepGivenUp([]);
    assert.equal(stored.size, 0);
    assert.deepEqual([...signIn({ stored: new Map([[OPEN, '{"length":1}']]) }).givenUp()], [], 'what is no list is ignored');
});

// The mark is what the next page in this tab goes by. An older version (after a rollback) ends whatever
// session it finds because of it, so it may stay only while that is the one the sign-out was meant for.
test('a pending sign-out leaves its mark to the next page only while nobody else has signed in', async () => {
    const broken = async () => { throw new Error('synthetic network failure'); };
    const leaving = page => { page.seen.leave(); return [...page.stored.keys()]; }, MARK = [PENDING, WHOSE];
    for (const [cookie, mark] of [['first', MARK], ['', MARK], ['second', [OPEN]]]) {
        const page = signIn({ me: [[503, { error: 'synthetic' }]] }), post = page.api.post;
        page.signedIn(user(1, 'anna'), 'first');
        assert.deepEqual(leaving(page), [], 'nothing is pending');
        page.api.post = broken;
        await page.logout();
        assert.deepEqual([...page.stored.keys()], MARK);
        page.jar.cookie = cookie;
        assert.deepEqual(leaving(page), mark, 'with the cookie ' + cookie);
        // Tried again in vain: it is still meant for the session of the first try.
        page.api.post = post;
        if (cookie === 'second') { await page.logout(); assert.deepEqual([...page.stored.keys()], [OPEN, ...MARK]); assert.deepEqual(leaving(page), mark); }
    }
    // One that is done leaves nothing to the next: that one is about its own session.
    const page = signIn({ me: [user(1, 'anna')] }), post = page.api.post;
    page.signedIn(user(1, 'anna'), 'first');
    await page.logout();
    page.jar.cookie = 'second';
    page.signedIn(user(1, 'anna'), 'second');
    page.api.post = broken;
    await page.logout();
    assert.deepEqual(leaving(page), MARK);
    page.api.post = post;
    await page.logout();
    assert.deepEqual(leaving(page), []);
});

// What the next page does with a mark it finds: also one left by a tab that crashed, where nothing could take it away.
test('a pending sign-out is tried again only in the session it was meant for', async () => {
    const LONG = '0123456789abcdef', first = signIn({ cookie: LONG, me: [noAnswer] });
    first.signedIn(user(1, 'anna'), 'the token of an earlier session');
    await first.logout();
    const left = [...first.stored];
    assert.deepEqual(left, [[PENDING, '1'], [WHOSE, JSON.stringify({ id: 1, name: 'anna', of: '01234567' })]]);
    for (const [cookie, me, pending, sent, open] of [
        [LONG, user(1, 'anna'), true, [['POST', '/auth/logout', LONG]], false],
        [LONG, NOBODY, true, [], true], // the cookie of the session alone can be missing, and it goes on
        [LONG, user(2, 'berta'), true, [], true], // the browser already had that session when the server could not say whose it was
        ['', NOBODY, true, [], true],
        ['another one, ended by now', NOBODY, false, [], true],
        ['another session of anna', user(1, 'anna'), false, [], true],
        ['a session of berta', user(2, 'berta'), false, [], true],
    ]) {
        const next = signIn({ cookie, me: [me], stored: new Map(left) });
        assert.equal(next.logoutPending(), pending, cookie);
        assert.deepEqual([...next.stored.keys()], pending ? [PENDING, WHOSE] : [OPEN]);
        if (pending) await next.logout();
        assert.deepEqual([next.seen.sent, next.seen.login, [...next.stored]], [sent, pending ? [false] : [], open ? [[OPEN, '["anna"]']] : []], cookie);
        // With a session of its own from here on, it leaves nothing behind.
        next.signedIn(user(3, 'carla'), 'later');
        next.jar.cookie = 'later still';
        next.stored.set(PENDING, '1');
        next.seen.leave();
        assert.ok(next.stored.has(PENDING));
    }
    // Without a mark nothing is pending. An older version does not say whose it is: then the page tries nothing by
    // itself (init), and the button is about the session that is there.
    assert.equal(signIn().logoutPending(), false);
    for (const whose of [null, 'not JSON', '{"id":1,"name":"anna"}']) {
        const next = signIn({ cookie: 'whichever', me: [user(1, 'anna')], stored: new Map([[PENDING, '1'], ...(whose ? [[WHOSE, whose]] : [])]) });
        assert.equal(next.logoutPending(), true);
        await next.logout();
        assert.deepEqual([next.seen.sent, next.stored.size], [[['POST', '/auth/logout', 'whichever']], 0]);
    }
    // Nobody can say whose it was then either: there is no account to name.
    const older = signIn({ cookie: 'whichever', stored: new Map([[PENDING, '1']]) });
    assert.equal(older.logoutPending(), true);
    older.seen.reply = () => answer(503, { error: 'synthetic' });
    await older.logout();
    older.jar.cookie = 'another';
    older.seen.leave();
    assert.deepEqual([older.seen.login, older.stored.size], [[true], 0]);
});

// Loaded anew, the page has forgotten its token. The mark says whether it knew that session to be its
// account's, so nobody has to say so again. The test above has the marks of a page that did not know.
test('a page loaded anew ends the session of its own account without asking whose it is', async () => {
    const LONG = '0123456789abcdef', LOGOUT = ['POST', '/auth/logout', LONG], away = () => answer(503, { error: 'synthetic' });
    let stored = new Map(), page = signIn({ cookie: LONG, stored });
    page.signedIn(user(1, 'anna'), LONG);
    for (let tries = 0; tries < 2; tries++) { // tried in vain after loading it anew as well, it still knows
        page.seen.reply = away;
        await page.logout();
        assert.deepEqual([page.seen.sent, page.seen.asked, page.seen.login], [[LOGOUT], 0, [true]]);
        assert.deepEqual([...stored], [[PENDING, '1'], [WHOSE, JSON.stringify({ id: 1, name: 'anna', of: '01234567', own: true })]]);
        page = signIn({ cookie: LONG, me: [noAnswer], stored });
        assert.equal(page.logoutPending(), true);
    }
    const left = [...stored];
    await page.logout();
    assert.deepEqual([page.seen.sent, page.seen.asked, page.seen.login, stored.size], [[LOGOUT], 0, [false], 0], 'ended, and nothing to say about it');
    // Its cookies are gone, or it reaches the server without the one of the session: whether it has ended is open.
    for (const [cookie, reply, sent] of [['', null, []], [LONG, () => answer(200, { status: 'no_session' }), [LOGOUT]]]) {
        stored = new Map(left);
        page = signIn({ cookie, me: [NOBODY], stored });
        page.seen.reply = reply;
        assert.equal(page.logoutPending(), true);
        await page.logout();
        assert.deepEqual([page.seen.sent, page.seen.login, [...stored]], [sent, [false], [[OPEN, '["anna"]']]]);
    }
});

// Right after a sign-in it does not know yet whose token the browser has, and asks before it signs out.
test('what a page learns while it signs out counts after loading it anew as well', async () => {
    const LONG = '0123456789abcdef', LOGOUT = ['POST', '/auth/logout', LONG], mark = own => JSON.stringify({ id: 1, name: 'anna', of: '01234567', ...own });
    for (const says of [user(1, 'anna'), [403, { error: '2fa_authentication_required' }, '1']]) {
        const marks = [], note = then => { marks.push(page.stored.get(WHOSE)); return then; };
        const page = signIn({ cookie: LONG, me: [() => note(says)] });
        page.signedIn(user(1, 'anna'));
        page.seen.reply = () => note(answer(503, { error: 'synthetic' }));
        await page.logout();
        assert.deepEqual(marks, [mark(), mark({ own: true })], 'not known when it asks, noted before the sign-out goes out');
        assert.deepEqual([page.seen.sent, page.seen.asked, page.seen.login], [[LOGOUT], 1, [true]]);
        const next = signIn({ cookie: LONG, me: [noAnswer], stored: page.stored });
        assert.equal(next.logoutPending(), true);
        await next.logout();
        assert.deepEqual([next.seen.sent, next.seen.asked, next.seen.login, next.stored.size], [[LOGOUT], 0, [false], 0]);
    }
});

test('the same account signs in again on the page, another one starts with a fresh page', async () => {
    const page = signIn({ me: [user(1, 'anna')] });
    page.signedIn(user(1, 'anna'), 'first');
    await page.logout();
    page.jar.cookie = 'second';
    page.signedIn(user(1, 'anna'));
    assert.equal(page.seen.reloads, 0);
    assert.deepEqual(page.seen.shown, ['anna', 'anna']);
    assert.equal(await page.sessionToken('/persons/1'), 'second');
    await page.logout();
    page.jar.cookie = 'third';
    page.signedIn(user(2, 'berta'));
    assert.equal(page.seen.reloads, 1);
    assert.deepEqual(page.seen.shown, ['anna', 'anna'], 'nothing is built for the other account on the old page');
    assert.equal(page.login.hidden, true);
    // Until it is gone nothing the first one started runs under the other name.
    await assert.rejects(page.sessionToken('/persons/1'), { status: 401 });
});

test('every request takes its token from the sign-in of its page; only the error report reads the cookie', () => {
    const dir = path.join(__dirname, '../../web/static/js');
    const found = [];
    for (const name of fs.readdirSync(dir).filter(file => file.endsWith('.js'))) {
        const text = fs.readFileSync(path.join(dir, name), 'utf8');
        const uses = [...text.matchAll(/X-CSRF-Token'\]?\s*[:=,]\s*((?:await )?\w+(?:\([^)]*\))?)/g)];
        assert.equal(uses.length, text.split('X-CSRF-Token').length - 1, 'every use is read in ' + name);
        for (const use of uses) found.push([name, use[1], text.slice(0, use.index).split('\n').slice(-2).join('\n')]);
    }
    const own = found.filter(([, token]) => ['token', 'await sessionToken()'].includes(token)), rest = found.filter(use => !own.includes(use));
    assert.ok(own.length >= 6, 'the search finds them: ' + own.length);
    assert.deepEqual(rest.map(([name, token]) => [name, token]), [['app.js', "getCookie('parkrr_csrf')"]]);
    assert.match(rest[0][2], /\/api\/client-error/);
    // And no request goes past both: what is left names no account (the report, a restore's own key, the customer's portal).
    const direct = [...source.matchAll(/fetch\('(\/api\/[^']*)'(.*)/g)].filter(([, , call], i, all) => !source.slice(all[i].index, all[i].index + 260).includes('await sessionToken()'));
    assert.deepEqual(direct.map(([, url]) => url), ['/api/client-error', '/api/restore/status/', '/api/portal']);
});

test('unconfirmed logout stays locally locked until a successful retry', async () => {
    const stored = new Map();
    const views = [];
    const steps = [];
    let fail = true;
    const state = { user: { id: 1 } };
    // A register filter typed by this user (often a customer's name).
    const registerQuery = { person: 'Muster', vehicle: 'WM-12' };
    const sandbox = { state, api: { post: async () => { steps.push('request'); if (fail) throw new Error('offline'); return { status: 'ok' }; } },
        getCookie: () => 'first', window: { addEventListener() {} },
        sessionStorage: { setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
        leaveToasts: () => steps.push(state.user ? 'notices, signed in' : 'notices, signed out'),
        totalCounts: new Map(), listState: new Map(), registerQuery,
        bulkSel: new Set([3]), bulkMode: true, chargeSel: new Set([7]), chargeBulkMode: true,
        twoFARedirected: false, mfaLogoutPending: null, dashYear: null, calMonth: null,
        document: { querySelectorAll: () => [] }, AbortSignal, AbortController, setTimeout, clearTimeout,
        ...waiting, showLogin: (failed, instead) => (instead ? steps.push('locked') : views.push(failed)) };
    const logout = vm.runInNewContext(
        section('    let twoFARedirected =', '    // ---------- state ----------') +
        signOutSection + '\nlogout;', sandbox);
    await logout();
    assert.equal(state.user, null);
    // The notices go before the request, so that no confirmed delete starts while it is under way,
    // and once more after it, for what arrived in between.
    assert.deepEqual(steps, ['notices, signed in', 'locked', 'request', 'notices, signed out']);
    assert.deepEqual(Object.keys(registerQuery), [], 'the next user inherits no register filter');
    assert.deepEqual([sandbox.bulkSel.size, sandbox.bulkMode, sandbox.chargeSel.size, sandbox.chargeBulkMode], [0, false, 0, false],
        'the next user inherits no selection');
    assert.equal(stored.get(PENDING), '1');
    assert.deepEqual(views, [true]);
    fail = false;
    await logout();
    assert.equal(stored.has(PENDING), false);
    assert.deepEqual(views, [true, false]);
});

test('concurrent MFA failures log out and warn once, then reset for the next session', async () => {
    let logoutCalls = 0;
    let loginViews = 0;
    let releaseLogout;
    let logoutStarted;
    const warnings = [];
    const redirects = [];
    const state = { user: { id: 1 } };
    const api = { post: async (url) => {
        assert.equal(url, '/auth/logout');
        logoutCalls++;
        logoutStarted();
        await new Promise((resolve, reject) => { releaseLogout = { resolve, reject }; });
    } };
    const handlers = vm.runInNewContext(
        section('    let twoFARedirected =', '    // ---------- state ----------') +
        signOutSection +
        '\n({ handle, logout });',
        { state, api, totalCounts: new Map(), listState: new Map(), registerQuery: {}, bulkSel: new Set(),
            bulkMode: false, chargeSel: new Set(), chargeBulkMode: false, dashYear: null, calMonth: null, leaveToasts: () => {},
            // logout() closes open <dialog>s; the sandbox has none to close.
            document: { querySelectorAll: () => [] }, getCookie: () => 'first', window: { addEventListener() {} }, AbortSignal, AbortController, setTimeout, clearTimeout,
            ...waiting, showLogin: (failed, instead) => { if (!instead) loginViews++; },
            toast: (message) => warnings.push(message), navigate: (page) => redirects.push(page) },
    );
    for (let session = 1; session <= 2; session++) {
        state.user = { id: session };
        for (let i = 0; i < 2; i++) {
            await assert.rejects(handlers.handle(forbidden('2fa_enrollment_required')), /2fa_enrollment_required/);
        }
        assert.equal(redirects.length, session, 'enrollment redirect resets on logout');
        warnings.length = 0;
        const started = new Promise((resolve) => { logoutStarted = resolve; });
        const pending = Promise.allSettled(Array.from({ length: 20 }, () =>
            handlers.handle(forbidden('2fa_authentication_required'))));
        // A logout that breaks before its request fails this test instead of keeping it waiting.
        await Promise.race([started, pending.then(([first]) => assert.fail('no logout request: ' + first.reason))]);
        assert.equal(logoutCalls, session, 'only one logout is in flight');
        assert.equal(warnings.length, 0, 'warning waits for logout');
        if (session === 1) releaseLogout.resolve({ status: 'ok' });
        else releaseLogout.reject(new Error('logout network failure'));
        const results = await pending;
        assert.ok(results.every((r) => r.status === 'rejected' && r.reason.status === 403));
        assert.equal(state.user, null);
        assert.equal(loginViews, session);
        assert.equal(logoutCalls, session);
        assert.equal(warnings.length, 1, 'only one MFA warning per session');
        await assert.rejects(handlers.handle(forbidden('2fa_authentication_required')), /2fa_authentication_required/);
        assert.equal(logoutCalls, session, 'late failures do not log out again');
        assert.equal(warnings.length, 1);
    }
});

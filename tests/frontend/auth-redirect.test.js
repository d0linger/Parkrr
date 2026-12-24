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
function forbidden(error) {
    return { status: 403, ok: false, headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ error }) };
}

const user = (id, username) => ({ id, username });
// An answer as fetch gives it. A body of undefined is none in JSON, such as a gateway's own page.
function answer(status, body) {
    return { status, ok: status < 300, headers: new Map([['content-type', body === undefined ? 'text/html' : 'application/json']]),
        json: async () => { if (body === undefined) throw new SyntaxError('synthetic page'); return body; } };
}
const transport = fs.readFileSync(path.join(__dirname, '../../web/static/js/api.js'), 'utf8').replace('export function createAPI', 'function createAPI');
// The page's sign-in on the shipped transport, with a cookie jar and a server of its own. me: what
// that says about the session the browser has, in order; the last one stays. Each entry is a user,
// [status, body], or a function that is run for it and may throw (no answer).
// stored: what the page before left in the tab.
function signIn({ cookie = 'first', me = [], limits = true, stored = new Map() } = {}) {
    const seen = { asked: 0, limits: [], bounded: 0, sent: [], shown: [], reloads: 0, painted: 0, toasts: [], notices: [], undone: [], login: [], down: 0, leave: null, reply: null };
    const state = { user: null }, jar = { cookie }, login = { hidden: false };
    let page;
    const createAPI = vm.runInNewContext(transport + '\ncreateAPI;', { navigator: { onLine: true }, fetch: async (url, options) => {
        // Without a method: the page asks whose session it is. Everything else is a request of the app.
        if (options.method) { seen.sent.push([options.method, url.slice(4), options.headers['X-CSRF-Token']]); return seen.reply ? seen.reply(options.method) : answer(200, { status: 'ok' }); }
        assert.equal(url, '/api/auth/me');
        if (options.signal && options.signal.reason.name === 'TimeoutError') seen.bounded++;
        const next = me[Math.min(seen.asked++, me.length - 1)], now = typeof next === 'function' ? await next(options) : next;
        return Array.isArray(now) ? answer(...now) : answer(200, now);
    } });
    const api = createAPI({ sessionToken: (...args) => page.sessionToken(...args), handle: (...args) => page.handle(...args), nextSequence: () => page.next(),
        offlineMessage: 'offline', unreachableMessage: 'unreachable', onUnreachable: () => { seen.down++; }, onReached() {} });
    const sandbox = { state, jar, seen, stored, api, login, t: key => key,
        getCookie: name => (name === 'parkrr_csrf' ? jar.cookie : ''),
        AbortSignal: !limits ? {} : { timeout: ms => { seen.limits.push(ms); return AbortSignal.abort(new DOMException('synthetic limit', 'TimeoutError')); } },
        reach: { onChange: () => { seen.painted++; } },
        $: () => login, location: { reload: () => { seen.reloads++; } }, navigate() {},
        showApp: () => seen.shown.push(state.user && state.user.username),
        sessionStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
        leaveToasts() {}, toast: message => seen.toasts.push(message), leftUndone: what => seen.undone.push(what),
        confirmDialog: async () => true, toastAction: (text, label, undo, ms, onShow, expire) => seen.notices.push({ undo, expire }),
        window: { addEventListener: (type, listener) => { assert.equal(type, 'pagehide'); seen.leave = listener; } },
        totalCounts: new Map(), listState: new Map(), registerQuery: {}, bulkSel: new Set(), bulkMode: false,
        chargeSel: new Set(), chargeBulkMode: false, dashYear: null, calMonth: null,
        document: { querySelectorAll: () => [] }, showLogin: failed => seen.login.push(failed) };
    page = vm.runInNewContext(
        section('    let twoFARedirected =', '    // ---------- state ----------') +
        signOutSection + section('    async function deleteWithUndo(', '    // ---------- form modal ----------') +
        '\n({ signedIn, sessionToken, handle, logout, logoutPending, deleteWithUndo, next: () => ++reqSeq, banner: () => (session ? session.other : null) });', sandbox);
    return { ...sandbox, ...page };
}

// Whose session the browser has, when it is not the page's own: every answer there can be, each for a
// read, a write and the sign-out. Only the same account goes on. Anything else sends nothing, and a
// sign-out counts as done only when it is certain that nothing of this page is left to end.
const noAnswer = () => { throw new TypeError('synthetic network failure'); };
const tooLate = ({ signal }) => { throw signal.reason; };
const NOBODY = [401, { error: 'not authenticated', code: 'no_session' }];
const EXPIRED = 'Sitzung abgelaufen – bitte erneut anmelden.', FACTOR = 'Bitte erneut mit Passkey oder Zwei-Faktor-Code anmelden.';
for (const [who, says, { fails = null, leaves = null, unclear = false, signOut }] of [
    ['the same account', user(1, 'anna'), { signOut: 'sent' }],
    ['another account', user(2, 'berta'), { fails: { status: 412, otherAccount: true, reloadRequired: true }, signOut: 'nothing to end' }],
    ['nobody', NOBODY, { fails: { status: 401 }, leaves: EXPIRED, signOut: 'nothing to end' }],
    ['a 401 that is not certain (a gateway, an older version whose lookup failed)', [401, { error: 'not authenticated' }], { fails: { status: 401 }, leaves: EXPIRED, signOut: 'locked' }],
    ['a session without its second factor', [403, { error: '2fa_authentication_required' }], { fails: { status: 403 }, leaves: FACTOR, signOut: 'sent' }],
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
        const open = () => { const page = signIn({ cookie: 'second', me: [says] }); page.signedIn(user(1, 'anna'), token); return page; };
        for (const [ask, request] of [[page => page.api.get('/persons'), ['GET', '/persons', undefined]], [page => page.api.del('/persons/1'), ['DELETE', '/persons/1', 'second']]]) {
            const page = open();
            if (!fails) await ask(page);
            // A read tells what is wrong. For a write that is unclear only here: it was not sent, and says so,
            // since without an answer or with a server error it could have been carried out.
            else if (unclear && request[0] !== 'GET') await assert.rejects(ask(page), { status: 412, message: /^Nicht ausgeführt: / });
            else await assert.rejects(ask(page), found => { for (const key of Object.keys(fails)) assert.equal(found[key], fails[key], key); return true; });
            assert.deepEqual(page.seen.sent, !fails ? [request] : leaves && signOut === 'sent' ? [['POST', '/auth/logout', 'second']] : []);
            assert.deepEqual([page.seen.login, page.seen.toasts], leaves ? [[signOut === 'locked'], [leaves]] : [[], []]);
            assert.equal(!!page.state.user, !leaves, 'the page stays, or leaves for the sign-in');
            assert.equal(page.seen.down, [noAnswer, tooLate].includes(says) ? 1 : 0, 'the strip reports a server that does not answer');
            assert.ok(page.seen.asked > 0 && page.seen.bounded === page.seen.asked && page.seen.limits.every(ms => ms === 8000), 'asked, with a limit');
        }
        const page = open();
        await page.logout();
        assert.deepEqual(page.seen.sent, signOut === 'sent' ? [['POST', '/auth/logout', 'second']] : []);
        assert.deepEqual(page.seen.login, [signOut === 'locked']);
        assert.equal(page.state.user, null);
        // The mark is the one an older version reads too; whose sign-out it is stands beside it.
        assert.deepEqual([...page.stored], signOut === 'locked' ? [['parkrr.logoutPending', '1'], ['parkrr.logoutAccount', '{"id":1,"name":"anna","of":"second"}']] : []);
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
});

test('a browser that knows no time limit (Safari 15) asks without one', async () => {
    const page = signIn({ cookie: 'second', me: [user(1, 'anna')], limits: false });
    page.signedIn(user(1, 'anna'));
    await page.api.get('/persons');
    page.jar.cookie = 'third';
    await page.logout();
    assert.deepEqual(page.seen.sent, [['GET', '/persons', undefined], ['POST', '/auth/logout', 'third']]);
    assert.deepEqual([page.seen.login, page.seen.down, page.seen.limits], [[false], 0, []]);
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

// A delete waits until its notice expires. Meanwhile the browser can get another session, also one of
// the same account, and the page may have noticed that by then or not.
for (const [what, { confirmed = 'first', later = [], me = user(1, 'anna'), sent = null, undone = !sent, toasts = [] }] of Object.entries({
    'its session goes on': { sent: 'first', toasts: ['Gelöscht'] },
    'the same account signed in again': { later: ['second'] },
    'the same account signed in again, and the page knows': { later: ['second', 'ask'] },
    'the same account signed in again before, and the page did not know': { confirmed: 'second', sent: 'second', toasts: ['Gelöscht'] },
    'another account came in between': { later: ['second', 'third'] },
    'another account is signed in': { later: ['second'], me: user(2, 'berta'), undone: false, toasts: ['In diesem Browser ist jetzt „berta“ angemeldet, nicht mehr „anna“, bitte die Seite neu laden'] },
    'nobody is signed in any more': { later: [''], me: NOBODY, toasts: [EXPIRED] },
    'nobody was signed in when it was confirmed': { confirmed: '', later: ['second'] },
    'the new session lacks its second factor': { later: ['second'], me: [403, { error: '2fa_authentication_required' }], toasts: [FACTOR] },
    'the server does not say': { later: ['second'], me: [503, { error: 'synthetic' }], undone: false, toasts: ['Nicht ausgeführt: Der Server hat die Anmeldung gerade nicht bestätigt, bitte erneut versuchen'] },
})) test('a confirmed delete runs in the session it was confirmed in, or not at all: ' + what, async () => {
    const page = signIn({ cookie: confirmed, me: [me] }), entry = { hidden: false };
    page.signedIn(user(1, 'anna'), 'first');
    let deleted;
    const over = new Promise(resolve => { deleted = resolve; });
    await page.deleteWithUndo('Gefährt löschen?', 'synthetic', '/vehicles/1', deleted, entry);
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
        const page = signIn(), entry = { hidden: false };
        page.signedIn(user(1, 'anna'), 'first');
        let deleted, release;
        const over = new Promise(resolve => { deleted = resolve; }), held = new Promise(resolve => { release = resolve; });
        page.seen.reply = async method => { if (method === 'DELETE') { await held; return ends(); } return answer(200, { status: 'ok' }); };
        await page.deleteWithUndo('Gefährt löschen?', 'synthetic', '/vehicles/1', deleted, entry);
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
    assert.deepEqual(page.seen.login, [true, false]);
});

// The mark is what the next page in this tab goes by. An older version (after a rollback) ends whatever
// session it finds because of it, so it may stay only while that is the one the sign-out was meant for.
test('a pending sign-out leaves its mark to the next page only while nobody else has signed in', async () => {
    const broken = async () => { throw new Error('synthetic network failure'); };
    const leaving = page => { page.seen.leave(); return [...page.stored.keys()]; }, MARK = ['parkrr.logoutPending', 'parkrr.logoutAccount'];
    for (const [cookie, mark] of [['first', MARK], ['', MARK], ['second', []]]) {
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
        if (cookie === 'second') { await page.logout(); assert.deepEqual([...page.stored.keys()], MARK); assert.deepEqual(leaving(page), mark); }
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
    assert.deepEqual(left, [['parkrr.logoutPending', '1'], ['parkrr.logoutAccount', JSON.stringify({ id: 1, name: 'anna', of: '01234567' })]]);
    for (const [cookie, me, pending, sent] of [
        [LONG, user(1, 'anna'), true, [['POST', '/auth/logout', LONG]]],
        [LONG, user(2, 'berta'), true, []], // the browser already had that session when the server could not say whose it was
        ['', NOBODY, true, []],
        ['another session of anna', user(1, 'anna'), false, []],
        ['a session of berta', user(2, 'berta'), false, []],
    ]) {
        const next = signIn({ cookie, me: [me], stored: new Map(left) });
        assert.equal(next.logoutPending(), pending, cookie);
        assert.equal(next.stored.size, pending ? 2 : 0);
        if (pending) await next.logout();
        assert.deepEqual([next.seen.sent, next.seen.login, next.stored.size], [sent, pending ? [false] : [], 0], cookie);
        // With a session of its own from here on, it leaves nothing behind.
        next.signedIn(user(3, 'carla'), 'later');
        next.jar.cookie = 'later still';
        next.stored.set('parkrr.logoutPending', '1');
        next.seen.leave();
        assert.equal(next.stored.size, 1);
    }
    // Without a mark nothing is pending. An older version does not say whose it is: then it is about the session that is there.
    assert.equal(signIn().logoutPending(), false);
    for (const whose of [null, 'not JSON']) {
        const next = signIn({ cookie: 'whichever', stored: new Map([['parkrr.logoutPending', '1'], ...(whose ? [['parkrr.logoutAccount', whose]] : [])]) });
        assert.equal(next.logoutPending(), true);
        await next.logout();
        assert.deepEqual([next.seen.sent, next.stored.size], [[['POST', '/auth/logout', 'whichever']], 0]);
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
    assert.ok(own.length >= 8, 'the search finds them: ' + own.length);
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
    const sandbox = { state, api: { post: async () => { steps.push('request'); if (fail) throw new Error('offline'); } },
        getCookie: () => 'first', window: { addEventListener() {} },
        sessionStorage: { setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
        leaveToasts: () => steps.push(state.user ? 'notices, signed in' : 'notices, signed out'),
        totalCounts: new Map(), listState: new Map(), registerQuery,
        bulkSel: new Set([3]), bulkMode: true, chargeSel: new Set([7]), chargeBulkMode: true,
        twoFARedirected: false, mfaLogoutPending: null, dashYear: null, calMonth: null,
        document: { querySelectorAll: () => [] }, showLogin: failed => views.push(failed) };
    const logout = vm.runInNewContext(
        section('    let twoFARedirected =', '    // ---------- state ----------') +
        signOutSection + '\nlogout;', sandbox);
    await logout();
    assert.equal(state.user, null);
    // The notices go before the request, so that no confirmed delete starts while it is under way,
    // and once more after it, for what arrived in between.
    assert.deepEqual(steps, ['notices, signed in', 'request', 'notices, signed out']);
    assert.deepEqual(Object.keys(registerQuery), [], 'the next user inherits no register filter');
    assert.deepEqual([sandbox.bulkSel.size, sandbox.bulkMode, sandbox.chargeSel.size, sandbox.chargeBulkMode], [0, false, 0, false],
        'the next user inherits no selection');
    assert.equal(stored.get('parkrr.logoutPending'), '1');
    assert.deepEqual(views, [true]);
    fail = false;
    await logout();
    assert.equal(stored.has('parkrr.logoutPending'), false);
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
            document: { querySelectorAll: () => [] }, getCookie: () => 'first', window: { addEventListener() {} },
            showLogin: () => { loginViews++; },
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
        if (session === 1) releaseLogout.resolve();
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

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
function forbidden(error) {
    return { status: 403, ok: false, headers: new Map([['content-type', 'application/json']]),
        json: async () => ({ error }) };
}

const user = (id, username) => ({ id, username });
function answer(status, body) { return { status, ok: status < 300, json: async () => body }; }
// The page's sign-in with a cookie jar and a server of its own. me: what /auth/me answers, in order;
// the last one stays. Each entry is a status, or a user, or a function that is run for it.
function signIn({ cookie = 'first', me = [] } = {}) {
    const seen = { asked: 0, shown: [], reloads: 0, painted: 0, posts: [], toasts: [], login: [] };
    const state = { user: null };
    const jar = { cookie };
    const login = { hidden: false };
    const sandbox = { state, jar, seen,
        getCookie: name => (name === 'parkrr_csrf' ? jar.cookie : ''),
        fetch: async (url, options) => {
            assert.equal(url, '/api/auth/me');
            assert.equal(options.method, undefined, 'asking is a plain read');
            const next = me[Math.min(seen.asked++, me.length - 1)];
            const now = typeof next === 'function' ? await next() : next;
            return typeof now === 'number' ? answer(now, null) : answer(200, now);
        },
        reach: { onChange: () => { seen.painted++; } },
        $: () => login, location: { reload: () => { seen.reloads++; } },
        showApp: () => seen.shown.push(state.user && state.user.username),
        // What createAPI does with it: no request without a token.
        api: { post: async (requestPath) => { seen.posts.push([requestPath, await sandbox.sessionToken(requestPath)]); } },
        sessionStorage: { setItem() {}, removeItem() {} }, leaveToasts() {}, toast: message => seen.toasts.push(message),
        totalCounts: new Map(), listState: new Map(), registerQuery: {}, bulkSel: new Set(), bulkMode: false,
        chargeSel: new Set(), chargeBulkMode: false, dashYear: null, calMonth: null,
        document: { querySelectorAll: () => [] }, showLogin: (failed) => seen.login.push(failed) };
    Object.assign(sandbox, vm.runInNewContext(
        section('    let twoFARedirected =', '    // ---------- state ----------') +
        section('    async function logout()', '    // ---------- passkeys (WebAuthn) ----------') +
        '\n({ signedIn, sessionToken, logout, banner: () => (session ? session.other : null) });', sandbox));
    return { ...sandbox, login };
}

test('while the session is its own, a page sends that token and asks nobody', async () => {
    const page = signIn({ me: [500] });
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
    assert.deepEqual(page.seen.posts, []);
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

test('a session that ended lets the server say so, and the sign-out still goes through', async () => {
    const page = signIn({ me: [401] });
    page.signedIn(user(1, 'anna'), 'first');
    page.jar.cookie = '';
    assert.equal(await page.sessionToken('/persons/1'), '');
    assert.equal(page.banner(), '');
    await page.logout();
    assert.deepEqual(page.seen.posts, [['/auth/logout', '']]);
    assert.deepEqual(page.seen.login, [false]);
});

test('without a clear answer the page keeps its own token, which another session never accepts', async () => {
    for (const unclear of [503, 403, () => { throw new TypeError('synthetic network failure'); }]) {
        const page = signIn({ me: [unclear, user(2, 'berta')] });
        page.signedIn(user(1, 'anna'), 'first');
        page.jar.cookie = 'second';
        assert.equal(await page.sessionToken('/persons/1'), 'first');
        assert.equal(page.banner(), '', 'nothing is claimed');
        await assert.rejects(page.sessionToken('/persons/1'), { otherAccount: true });
        assert.equal(page.seen.asked, 2, 'asked again next time');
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
});

test('with nobody signed in a page writes nothing, but signs in and out', async () => {
    const page = signIn({ me: [500] });
    const refused = error => error.status === 401 && error.message === 'Nicht ausgeführt: Hier ist niemand mehr angemeldet';
    await assert.rejects(page.sessionToken('/persons/1'), refused);
    page.signedIn(user(1, 'anna'), 'first');
    await page.logout();
    assert.deepEqual(page.seen.posts, [['/auth/logout', 'first']]);
    page.jar.cookie = '';
    await assert.rejects(page.sessionToken('/persons/1'), refused);
    await assert.rejects(page.sessionToken(), refused, 'a backup neither');
    for (const requestPath of ['/auth/login', '/auth/passkey/login/begin', '/auth/passkey/login/finish']) assert.equal(await page.sessionToken(requestPath), '');
    assert.equal(await page.sessionToken('/auth/capabilities', false), '');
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
    assert.deepEqual(page.seen.posts, []);
    assert.deepEqual(page.seen.login, [true, false]);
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
        sessionStorage: { setItem: (key, value) => stored.set(key, value), removeItem: key => stored.delete(key) },
        leaveToasts: () => steps.push(state.user ? 'notices, signed in' : 'notices, signed out'),
        totalCounts: new Map(), listState: new Map(), registerQuery,
        bulkSel: new Set([3]), bulkMode: true, chargeSel: new Set([7]), chargeBulkMode: true,
        twoFARedirected: false, mfaLogoutPending: null, dashYear: null, calMonth: null,
        document: { querySelectorAll: () => [] }, showLogin: failed => views.push(failed) };
    const logout = vm.runInNewContext(
        section('    let twoFARedirected =', '    // ---------- state ----------') +
        section('    async function logout()', '    // ---------- passkeys (WebAuthn) ----------') + '\nlogout;', sandbox);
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
        section('    async function logout()', '    // ---------- passkeys (WebAuthn) ----------') +
        '\n({ handle, logout });',
        { state, api, totalCounts: new Map(), listState: new Map(), registerQuery: {}, bulkSel: new Set(),
            bulkMode: false, chargeSel: new Set(), chargeBulkMode: false, dashYear: null, calMonth: null, leaveToasts: () => {},
            // logout() closes open <dialog>s; the sandbox has none to close.
            document: { querySelectorAll: () => [] },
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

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

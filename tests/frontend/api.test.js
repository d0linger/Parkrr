'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Execute the shipped transport with isolated browser dependencies, not a copy.
const source = fs.readFileSync(path.join(__dirname, '../../web/static/js/api.js'), 'utf8');
function harness({ online = true, browser = { onLine: online }, whileSending = () => {}, failure, refused, lookup = null } = {}) {
    const calls = [];
    const handled = [];
    const reach = [];
    const steps = [];
    let sequence = 0;
    const response = { ok: true, status: 200 };
    const createAPI = vm.runInNewContext(source.replace('export function createAPI', 'function createAPI') + '\ncreateAPI;', {
        navigator: browser,
        fetch: async (url, options) => {
            calls.push({ url, options });
            steps.push('sent');
            whileSending();
            if (failure) throw failure;
            return response;
        },
    });
    const api = createAPI({
        sessionToken: async (requestPath, write) => {
            steps.push([requestPath, write]);
            await lookup; // may ask the server first
            if (refused) throw refused;
            return 'synthetic-csrf-token';
        },
        nextSequence: () => { steps.push('numbered'); return ++sequence; },
        handle: (result, requestPath, requestSequence) => {
            handled.push({ result, requestPath, requestSequence });
            return { preview: true, persisted: false };
        },
        unreachableMessage: 'Synthetischer Server-Hinweis',
        onUnreachable: () => reach.push('down'),
        onReached: () => reach.push('up'),
    });
    return { api, calls, handled, response, reach, steps };
}

test('every request asks for its sign-in first, a read and a write told apart, and is numbered only then', async () => {
    const { api, steps } = harness();
    await api.get('/persons');
    assert.deepEqual(steps, [['/persons', false], 'numbered', 'sent']);
    for (const [send, sent] of [
        [() => api.post('/persons', {}), '/persons'], [() => api.put('/persons/1', {}), '/persons/1'], [() => api.del('/persons/1'), '/persons/1'],
        [() => api.postJSONText('/reports/tax-import/preview', '{}'), '/reports/tax-import/preview'], [() => api.upload('/bank-import', {}), '/bank-import'],
    ]) {
        steps.length = 0;
        await send();
        assert.equal(steps[0][0], sent);
        assert.notEqual(steps[0][1], false, 'a write, or not said: ' + sent);
        assert.deepEqual(steps.slice(1), ['numbered', 'sent']);
    }
});

test('a request whose sign-in is refused is not sent at all, whatever it is', async () => {
    const refused = Object.assign(new Error('synthetic other account'), { status: 412 });
    const { api, calls, handled, reach, steps } = harness({ refused });
    for (const send of [() => api.get('/persons'), () => api.post('/persons', {}), () => api.put('/persons/1', {}), () => api.del('/persons/1'),
        () => api.postJSONText('/reports/tax-import/preview', '{}'), () => api.upload('/bank-import', {})]) {
        await assert.rejects(send(), error => error === refused);
    }
    assert.equal(calls.length, 0);
    assert.equal(handled.length, 0);
    assert.ok(!steps.includes('numbered'), 'no number is used up');
    assert.deepEqual(reach, [], 'says nothing about the server');
});

test('a caller that gives up stops waiting for the sign-in at once and sends nothing; the others wait on', async () => {
    let found;
    const { api, calls } = harness({ lookup: new Promise(resolve => { found = resolve; }) });
    const ask = signal => api.request('POST', '/vehicles/1/delete-check', {}, {}, false, signal);
    const mine = new AbortController(), theirs = new AbortController();
    const given = ask(mine.signal), waiting = ask(theirs.signal), plain = api.get('/persons');
    mine.abort(new Error('synthetic deadline'));
    await assert.rejects(given, /synthetic deadline/);
    assert.equal(calls.length, 0, 'nobody is through yet');
    found();
    await Promise.all([waiting, plain]);
    assert.deepEqual(calls.map(call => [call.url, call.options.signal]), [['/api/vehicles/1/delete-check', theirs.signal], ['/api/persons', undefined]]);
    await assert.rejects(ask(mine.signal), /synthetic deadline/, 'given up before it asked');
    assert.equal(calls.length, 2);
});

test('raw JSON preview preserves duplicate keys, whitespace and Unicode without serialization', async () => {
    const { api, calls, handled, response } = harness();
    const raw = '{\r\n "year":2025, "year":2026, "source":"Prüfung €", "source":"ſource"\r\n}\n';
    const result = await api.postJSONText('/reports/tax-import/preview', raw);
    assert.deepEqual(result, { preview: true, persisted: false });
    assert.equal(calls.length, 1);
    const { url, options } = calls[0];
    assert.equal(url, '/api/reports/tax-import/preview');
    assert.equal(options.method, 'POST');
    assert.equal(options.body, raw, 'server must receive the original JSON, including duplicates');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.headers.Accept, 'application/json');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.headers['X-CSRF-Token'], 'synthetic-csrf-token');
    assert.deepEqual(handled, [{ result: response, requestPath: '/reports/tax-import/preview', requestSequence: 1 }]);
});

test('raw JSON uses the existing sequencing and response handler alongside normal requests', async () => {
    const { api, calls, handled } = harness();
    await api.post('/ordinary', { value: 'unchanged' });
    await api.postJSONText('/reports/tax-import/preview', '{"version":1}');
    await api.get('/ordinary');
    assert.equal(calls[0].options.body, '{"value":"unchanged"}');
    assert.equal(calls[2].options.body, undefined);
    assert.equal(calls[2].options.headers['X-CSRF-Token'], undefined);
    assert.deepEqual(handled.map(item => item.requestSequence), [1, 2, 3]);
});

test('a write that cannot leave says so and does not enter the response handler', async () => {
    const { api, handled, reach } = harness({ online: false, failure: new Error('synthetic network failure') });
    await assert.rejects(api.postJSONText('/reports/tax-import/preview', '{}'), error => error.network === true);
    assert.equal(handled.length, 0);
    assert.deepEqual(reach, ['down']);
});

// Then the caller may name the missing connection. Whether the server got the request it still has to ask.
test('a failure counts as a missing connection only when the browser was offline before it and still is', async () => {
    const failure = new Error('synthetic network failure');
    const offline = async (before, after) => {
        const browser = { onLine: before };
        const { api, calls } = harness({ failure, browser, whileSending: () => { browser.onLine = after; } });
        const error = await api.put('/halls/1', {}).then(() => assert.fail('resolved'), e => e);
        assert.equal(error.network, true);
        assert.equal(calls.length, 1); // tried all the same
        return error.offline === true;
    };
    assert.equal(await offline(false, false), true);
    assert.equal(await offline(true, false), false); // cut off on the way: it may have arrived
    assert.equal(await offline(false, true), false);
    assert.equal(await offline(true, true), false);
});

test('only a delete that has to outlast the page is sent that way', async () => {
    const { api, calls } = harness();
    await api.del('/services/1', undefined, 'mark', true);
    await api.del('/services/2', undefined, 'mark');
    await api.put('/services/3', {});
    assert.deepEqual(calls.map(call => call.options.keepalive), [true, undefined, undefined]);
    assert.equal(calls[0].options.headers['X-CSRF-Token'], 'synthetic-csrf-token');
});

test('raw JSON preview propagates network failures for retry without a false success', async () => {
    const failure = new Error('synthetic network failure');
    const { api, calls, handled, reach } = harness({ failure });
    // The browser's own text ("Failed to fetch") is replaced by a sentence; the
    // original stays reachable as the cause, and the app learns the server is down.
    await assert.rejects(api.postJSONText('/reports/tax-import/preview', '{}'),
        error => error.message === 'Synthetischer Server-Hinweis' && error.network === true && error.cause === failure);
    assert.equal(calls.length, 1);
    assert.equal(handled.length, 0);
    assert.deepEqual(reach, ['down']);
});

test('every answered request reports the server as reachable, uploads included', async () => {
    const { api, reach } = harness();
    await api.get('/persons');
    await api.upload('/bank-import', {});
    assert.deepEqual(reach, ['up', 'up']);
});

test('writes and uploads are attempted whatever the offline flag says and fail like requests when unreachable', async () => {
    const offline = harness({ online: false });
    await offline.api.upload('/bank-import', {});
    await offline.api.post('/persons', {});
    await offline.api.del('/persons/3');
    assert.equal(offline.calls.length, 3);
    const failure = new Error('synthetic network failure');
    const down = harness({ failure });
    await assert.rejects(down.api.upload('/bank-import', {}), error => error.network === true && error.cause === failure);
    assert.deepEqual(down.reach, ['down']);
});

test('DELETE forwards an optional step-up body with CSRF and same-origin credentials', async () => {
    const { api, calls } = harness();
    await api.del('/passkeys/12', { password: 'synthetic-password' });
    assert.equal(calls[0].url, '/api/passkeys/12');
    assert.equal(calls[0].options.method, 'DELETE');
    assert.equal(calls[0].options.body, '{"password":"synthetic-password"}');
    assert.equal(calls[0].options.credentials, 'same-origin');
    assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
    assert.equal(calls[0].options.headers['X-CSRF-Token'], 'synthetic-csrf-token');
});

test('existing DELETE callers still send no request body', async () => {
    const { api, calls } = harness();
    await api.del('/vehicles/12');
    assert.equal(calls[0].options.body, undefined);
    assert.equal(calls[0].options.headers['Content-Type'], undefined);
    assert.equal(calls[0].options.headers['X-CSRF-Token'], 'synthetic-csrf-token');
});

test('a connection that breaks while the body is read counts as unreachable, bad JSON does not', async () => {
    const cut = harness();
    const failure = new TypeError('synthetic body failure');
    cut.response.json = async () => { throw failure; };
    const fetched = await cut.api.get('/persons');
    assert.deepEqual(fetched, { preview: true, persisted: false }); // the harness' handle does not read the body
    await assert.rejects(cut.response.json(), error => error.network === true && error.cause === failure
        && error.message === 'Synthetischer Server-Hinweis');
    assert.deepEqual(cut.reach, ['up', 'down']);

    const garbled = harness();
    const syntax = new SyntaxError('synthetic invalid JSON');
    garbled.response.json = async () => { throw syntax; };
    await garbled.api.get('/persons');
    await assert.rejects(garbled.response.json(), error => error === syntax);
    assert.deepEqual(garbled.reach, ['up']);
});

test('an aborted request is the caller\'s deadline, not an unreachable server', async () => {
    const abort = Object.assign(new Error('synthetic abort'), { name: 'AbortError' });
    const { api, calls, reach } = harness({ failure: abort });
    const { signal } = new AbortController();
    await assert.rejects(api.request('POST', '/vehicles/1/delete-check', {}, {}, false, signal), error => error === abort);
    await assert.rejects(api.get('/halls/1/plan', signal), error => error === abort);
    await assert.rejects(api.get('/halls/1/plan'), error => error === abort);
    assert.deepEqual(calls.map(call => call.options.signal), [signal, signal, undefined]);
    assert.deepEqual(reach, []);
    // The signal says so, whatever the reason is called, for the request and while its body is read.
    for (const reason of [new DOMException('synthetic limit', 'TimeoutError'), new Error('synthetic reason')]) {
        const options = { signal: AbortSignal.abort(reason) }, late = harness({ failure: reason }), cut = harness();
        await assert.rejects(late.api.send('/api/auth/me', options), error => error === reason);
        assert.deepEqual(late.reach, []);
        cut.response.json = async () => { throw reason; };
        const answered = await cut.api.send('/api/auth/me', options);
        await assert.rejects(answered.json(), error => error === reason);
        assert.deepEqual(cut.reach, ['up']);
    }
});

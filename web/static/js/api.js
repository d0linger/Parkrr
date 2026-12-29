// Small, dependency-injected HTTP client. Application-specific session handling
// remains in app.js; this module owns only request construction and transport.
export function createAPI({ sessionToken, handle, nextSequence, unreachableMessage, onUnreachable, onReached }) {
    // fetch rejects only when no response arrived at all (no network, server down,
    // connection reset). navigator.onLine misses most of these: a phone with bars
    // but no route, or an app started from the offline cache, still reports "online".
    // The failed request itself is the reliable signal, so it is reported to the app
    // and turned into a sentence instead of the browser's "Failed to fetch".
    const unreachable = (cause) => {
        if (onUnreachable) onUnreachable();
        const err = new Error(unreachableMessage);
        err.network = true;
        err.cause = cause;
        return err;
    };
    const send = async (url, options) => {
        // A request its caller has given up says nothing about the server. Its signal shows that, whatever
        // the reason is called.
        const gaveUp = (cause) => !!options?.signal?.aborted || cause?.name === 'AbortError';
        // Offline before it went out and still so when it failed: the connection is what is missing, and the
        // message may say so (offline). No proof that nothing arrived, for the flag can be wrong, see request.
        const offline = () => globalThis.navigator?.onLine === false;
        const cutOff = offline();
        let response;
        try {
            response = await fetch(url, options);
        } catch (cause) {
            if (gaveUp(cause)) throw cause;
            throw Object.assign(unreachable(cause), cutOff && offline() ? { offline: true } : {});
        }
        if (onReached) onReached();
        // The connection can still break after the headers: fetch has fulfilled by
        // then, and the failure only shows when the body is read. That is the same
        // network failure and is reported the same way. A body that arrived but is
        // not valid JSON (SyntaxError) is a different matter and passes through.
        for (const name of ['json', 'text', 'blob', 'arrayBuffer']) {
            const read = response[name];
            if (typeof read !== 'function') continue;
            response[name] = async () => {
                try {
                    return await read.call(response);
                } catch (cause) {
                    if (cause?.name === 'SyntaxError' || gaveUp(cause)) throw cause;
                    throw unreachable(cause);
                }
            };
        }
        return response;
    };
    // A caller that gives up stops waiting at once, also while the sign-in is being looked up: before the
    // request goes out, and after an answer that is not for this page's account (handle, until). Others
    // may wait for the same lookup, so that goes on.
    const orAborted = (promise, signal) => (!signal ? promise : new Promise((resolve, reject) => {
        const stop = () => reject(signal.reason);
        if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
        promise.then(resolve, reject);
    }));
    const api = {
        async request(method, path, body, headers = {}, rawJSON = false, signal = undefined, within = undefined, keepalive = false) {
            // No veto on navigator.onLine, here and in upload: the flag can be wrong while a route
            // to the server exists, and a request that cannot leave fails with a sentence.
            // Rejects unless this page's account is the one signed in, and with within unless that very
            // session goes on: nothing is sent then. Whether an answer is for this page is checked in
            // handle, which therefore gets the token the request went out with.
            const token = await orAborted(sessionToken(path, method !== 'GET', within), signal);
            const options = {
                method,
                headers: { Accept: 'application/json', ...headers },
                credentials: 'same-origin',
            };
            if (body !== undefined) {
                options.headers['Content-Type'] = 'application/json';
                options.body = rawJSON ? body : JSON.stringify(body);
            }
            if (method !== 'GET') options.headers['X-CSRF-Token'] = token;
            if (signal) options.signal = signal;
            if (keepalive) options.keepalive = true; // goes on when the page is closed
            const sequence = nextSequence();
            return handle(await send('/api' + path, options), path, sequence,
                { write: method !== 'GET', token, until: (lookup) => orAborted(lookup, signal) });
        },
        async upload(path, formData, method = 'POST') {
            const token = await sessionToken(path);
            const sequence = nextSequence();
            const response = await send('/api' + path, {
                method,
                body: formData,
                credentials: 'same-origin',
                headers: { 'X-CSRF-Token': token },
            });
            return handle(response, path, sequence, { write: true, token });
        },
    };
    // Transport alone, without a token: how sessionToken asks the server whose session this is.
    api.send = send;
    api.get = (path, signal) => api.request('GET', path, undefined, {}, false, signal);
    api.post = (path, body, headers, within, signal) => api.request('POST', path, body, headers, false, signal, within);
    // Keep imported JSON intact so server validation can detect duplicate keys.
    api.postJSONText = (path, text) => api.request('POST', path, text, {}, true);
    api.put = (path, body, within) => api.request('PUT', path, body, {}, false, undefined, within);
    api.del = (path, body, within, keepalive) => api.request('DELETE', path, body, {}, false, undefined, within, keepalive);
    return api;
}

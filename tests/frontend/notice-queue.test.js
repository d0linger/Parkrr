'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The app's own queue of notices, with a clock, a box and a mouse that belong to the test.
const source = fs.readFileSync(path.join(__dirname, '../../web/static/js/app.js'), 'utf8');
const from = source.indexOf('    let toastTimer = null;'), to = source.indexOf('    // ---------- confirm ----------', from);
assert.ok(from >= 0 && to > from, 'SPA test section exists');
const shipped = new vm.Script(source.slice(from, to) + '\n({ toast, toastAction, toastTurn, cur: () => toastCur, queue: () => toastQ, back: () => toastBack });');

function notices() {
    const on = {}, timers = new Map();
    let now = 1e6, ids = 0, over = false, entered = false;
    const box = { hidden: true, className: '', parts: [], set innerHTML(_) { this.parts = []; }, append(part) { this.parts.push(part); },
        addEventListener: (type, listener) => { on[type] = listener; }, matches: () => over && !box.hidden, contains: () => false };
    const app = shipped.runInNewContext({ $: () => box, t: text => text, state: { user: { id: 1 } }, modalIsOpen: () => false, sessionLoggingOut: false, window: { addEventListener: (type, listener) => { on[type] = listener; } },
        document: { createTextNode: text => ({ text }), addEventListener: (type, listener) => { on[type] = listener; }, querySelector: () => null, activeElement: null },
        el: () => ({ addEventListener(type, listener) { this[type] = listener; } }),
        Date: { now: () => now }, setTimeout: (f, ms = 0) => { timers.set(++ids, { at: now + ms, f }); return ids; }, clearTimeout: id => timers.delete(id) });
    // A browser tells of the mouse with the next frame: of a box hidden and shown again at once it says nothing.
    const settle = async () => {
        for (let i = 0; i < 10; i++) await Promise.resolve();
        const is = over && !box.hidden;
        if (is !== entered) { entered = is; on[is ? 'pointerenter' : 'pointerleave']({ pointerType: 'mouse' }); }
    };
    const run = async ms => {
        const end = now + ms;
        for (await settle(); ; await settle()) {
            const [id, next] = [...timers].filter(([, x]) => x.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0] || [];
            if (!next) break;
            timers.delete(id); now = next.at; next.f();
        }
        now = end;
    };
    return { app, run, now: () => now, leave: () => on.pagehide(), shown: () => (box.hidden ? null : app.cur().text),
        mouse: async is => { over = is; await settle(); },
        key: async () => { on.keydown({ ctrlKey: true, key: 'z', preventDefault() {}, target: null }); await settle(); },
        click: async () => { const button = !box.hidden && box.parts.find(part => part.click); if (button) { button.click(); await settle(); } } };
}
// A step whose undo stays without an answer until answer() is called with what comes of it.
function steps(n) {
    const pressed = [], open = new Map();
    return { pressed, answer: async (name, again) => { open.get(name)(again ? { again } : {}); await n.run(1); },
        make: name => n.app.toastAction(name, 'Rückgängig', () => { pressed.push(name); return new Promise(r => open.set(name, r)); }) };
}

for (const third of ['is taken back', 'runs out']) test('two undone steps come to nothing, then a third is made and ' + third + ': the later of the two is offered first', async () => {
    const n = notices(), s = steps(n);
    s.make('first'); await n.run(500); s.make('second'); await n.run(500);
    await n.key(); await n.key();
    assert.deepEqual(s.pressed, ['second', 'first']);
    await s.answer('second', 'second: no answer from the server, please try again, in so many words'); await s.answer('first', 'first: not before the second');
    s.make('third'); await n.run(500);
    assert.equal(n.shown(), 'third');
    if (third === 'runs out') await n.run(4500); else { await n.key(); await s.answer('third'); }
    assert.match(n.shown(), /^second: /);
    await n.run(20000);
    assert.equal(n.shown(), null);
});

test('the mouse rests on a notice: the one that comes in its place stays as long', async () => {
    const n = notices(), s = steps(n);
    s.make('first'); await n.run(500); s.make('second'); await n.run(500);
    await n.mouse(true);
    await n.key();
    assert.equal(n.shown(), 'first');
    await n.run(60000);
    assert.equal(n.shown(), 'first');
    await n.mouse(false); await n.run(6000);
    assert.equal(n.shown(), null);
});

test('the later step is taken back with its button: the one before is offered at once, for its time runs, and a message from before that waits', async () => {
    const n = notices(), s = steps(n);
    n.app.toast('message 1'); n.app.toast('message 2'); s.make('first'); await n.run(1700);
    assert.equal(n.shown(), 'first');
    s.make('second'); await n.run(1000);
    await n.click(); await n.run(200);
    assert.equal(n.shown(), 'first');
    await n.run(3500);
    assert.equal(n.shown(), 'message 2');
});

test('a deletion is called off with Ctrl+Z: that is confirmed first, then the step before is offered, then the message from before', async () => {
    const n = notices();
    n.app.toast('message 1'); n.app.toast('message 2');
    n.app.toastAction('step', 'Rückgängig', () => {}, 9000); await n.run(1700);
    assert.equal(n.shown(), 'step');
    n.app.toastAction('deletion', 'Rückgängig', () => n.app.toast('Abgebrochen'), 4500, null, () => assert.fail('deleted')); await n.run(500);
    assert.equal(n.shown(), 'deletion');
    await n.key(); await n.run(200);
    assert.equal(n.shown(), 'Abgebrochen');
    await n.run(3200);
    assert.equal(n.shown(), 'step');
    await n.key(); await n.run(200);
    assert.equal(n.shown(), 'message 2');
});

test('a step that was made first and answered last does not come before the later one', async () => {
    const n = notices(), s = steps(n), first = n.app.toastTurn();
    s.make('second'); await n.run(500);
    n.app.toastAction('first', 'Rückgängig', () => {}, 4500, null, null, first); await n.run(500);
    assert.equal(n.shown(), 'second');
    await n.key();
    assert.equal(n.shown(), 'first');
});

test('the later step is taken back before the earlier one was ever shown: why that did not work is said at once, then the earlier one is back', async () => {
    const n = notices(), s = steps(n), first = n.app.toastTurn();
    s.make('second'); await n.run(500);
    n.app.toastAction('first', 'Rückgängig', () => {}, 7000, null, null, first); await n.run(500);
    await n.key(); await n.run(300);
    assert.equal(n.shown(), 'first');
    n.app.toast('second was changed by somebody else', 'error'); await n.run(1);
    assert.equal(n.shown(), 'second was changed by somebody else');
    await n.run(4000);
    assert.equal(n.shown(), 'first');
});

test('a step is answered after a plain message came: it is the newest all the same, and an error waits until its time is up', async () => {
    const n = notices(), turn = n.app.toastTurn();
    n.app.toast('message'); await n.run(200);
    n.app.toastAction('step', 'Rückgängig', () => {}, 4500, null, null, turn); await n.run(1700);
    assert.equal(n.shown(), 'step');
    n.app.toast('something else went wrong', 'error'); await n.run(4000);
    assert.equal(n.shown(), 'step');
    await n.run(1000);
    assert.equal(n.shown(), 'something else went wrong');
});

test('a step that came to nothing stands there again with the reason: the next error is said at once, and then it is back', async () => {
    const n = notices(), s = steps(n);
    s.make('step'); await n.run(500);
    await n.key(); await n.run(200);
    await s.answer('step', 'step: no answer from the server, please try again'); await n.run(200);
    assert.match(n.shown(), /^step: /);
    n.app.toast('something else went wrong', 'error'); await n.run(1);
    assert.equal(n.shown(), 'something else went wrong');
    await n.run(4000);
    assert.match(n.shown(), /^step: /);
});

test('a button that takes nothing back does its own work, also while a later step that came to nothing waits', async () => {
    const n = notices(), s = steps(n); let placed = 0;
    n.app.toastAction('before', 'Ansehen', () => {}, 1500);
    n.app.toastAction('the old place is taken', 'Im Plan platzieren', () => { placed++; }, 8000);
    s.make('step'); await n.run(3500);
    assert.equal(n.shown(), 'step');
    await n.key(); await n.run(200);
    await s.answer('step', 'step: no answer');
    assert.equal(n.shown(), 'the old place is taken');
    await n.click();
    assert.equal(placed, 1);
});

// Whatever happens in whatever order. Mulberry32, so a failure can be run again by its number.
const random = seed => () => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
test('no undo overtakes a later one that came to nothing, deletions keep their order, and nothing changes under the mouse', async () => {
    let retried = 0;
    for (let seed = 1; seed <= 300; seed++) {
        const next = random(seed), pick = max => Math.floor(next() * max), n = notices(), open = [], asked = [], deleted = [], off = [];
        const waiting = () => [...n.app.queue(), ...n.app.back().filter(q => q.until > n.now())].filter(q => q.undo && !q.onExpire);
        let count = 0, over = false;
        const turns = [];
        const undo = name => () => {
            const no = n.app.cur().no;
            assert.ok(!waiting().some(q => q.kind === 'error' && q.no > no), `${seed}: ${name} before a later one`);
            return new Promise(answer => open.push(() => { const again = next() < 0.6; retried += again; answer(again ? { again: name + ' ' + 'x'.repeat(pick(90)) } : {}); }));
        };
        const does = [
            () => { const name = 'step ' + ++count; n.app.toastAction(name, 'Rückgängig', undo(name), 4500 + pick(4500)); },
            () => { if (turns.length < 3) turns.push(n.app.toastTurn()); else { const name = 'late step ' + ++count; n.app.toastAction(name, 'Rückgängig', undo(name), 4500, null, null, turns.splice(pick(3), 1)[0]); } },
            () => { const name = 'deletion ' + ++count; asked.push(name); n.app.toastAction(name, 'Rückgängig', () => { off.push(name); n.app.toast('Abgebrochen'); }, 4500, null, () => { deleted.push(name); }); },
            () => n.app.toastAction('offer ' + ++count, 'Im Plan platzieren', () => {}, 8000),
            () => n.app.toast('message ' + ++count, pick(2) ? 'error' : ''),
            () => { if (open.length) open.splice(pick(open.length), 1)[0](); },
            async () => { over = !over; await n.mouse(over); },
            async () => { const it = n.app.cur(); await (pick(2) ? n.key() : n.click()); if (it && it.onExpire) assert.ok(off.includes(it.text), `${seed}: ${it.text} was not called off`); },
        ];
        for (let i = 0; i < 40; i++) {
            await does[[0, 0, 0, 1, 1, 2, 3, 4, 5, 5, 5, 6, 7, 7, 7][pick(15)]]();
            await n.run(pick(4) ? pick(900) : pick(9000));
            const cur = n.app.cur();
            assert.ok(!cur || !cur.until || cur.until > cur.shownAt, `${seed}: the time of ${cur && cur.text} was over`);
            const back = cur && n.app.back().find(q => q.until > n.now() && q.no > cur.no);
            assert.ok(!back, `${seed}: ${cur && cur.text} before ${back && back.text}, whose time runs`);
            if (over && cur) { await n.run(20000); assert.equal(n.app.cur(), cur, `${seed}: ${cur.text} went under the mouse`); }
            if (!over && cur && cur.undo && !cur.onExpire) {
                await n.run(500);
                if (n.app.cur() === cur) assert.ok(!waiting().some(q => q.no > cur.no), `${seed}: ${cur.text} before a later one`);
            }
        }
        await n.mouse(false);
        while (open.length) open.pop()();
        await n.run(200000);
        assert.deepEqual([n.shown(), n.app.queue().length], [null, 0], `${seed}: something stays`);
        assert.deepEqual(deleted, asked.filter(name => !off.includes(name)), `${seed}: deletions`);
    }
    assert.ok(retried > 300, 'steps came to nothing');
});

test('the page closes: every delete that still waits goes out at once and only then, what else is offered stays', async () => {
    const n = notices(), said = [];
    for (const name of ['first', 'second']) n.app.toastAction(name, 'Rückgängig', () => {}, 4500, null, (ended, closing) => { said.push([name, ended, closing]); });
    n.app.toastAction('moved', 'Rückgängig', () => {});
    await n.run(500);
    assert.equal(n.shown(), 'first');
    n.leave();
    assert.deepEqual(said, [['first', false, true], ['second', false, true]]);
    await n.run(500);
    assert.equal(n.shown(), 'moved');
    n.leave(); await n.run(20000);
    assert.equal(said.length, 2, 'none a second time');
});

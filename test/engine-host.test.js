// The process shared by the windows (src/engine-host.js, a real one) with a fake runtime and model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EngineClient } from '../src/components/EngineClient.js';
import { TranslatorEngine } from '../src/engine/TranslatorEngine.js';
import { loadRuntime } from '../src/utils/loadRuntime.js';
import { sharedPlace } from '../src/utils/sharedProcess.js';
import { writeFakeModel, writeFakeRuntime } from './fake-model.mjs';

const HOST = resolve(import.meta.dirname, '../src/engine-host.js');
const pause = ms => new Promise(done => setTimeout(done, ms));

/** @param {() => any} condition @param {string} what */
async function until(condition, what) {
    for (let i = 0; i < 400; i++) {
        if (condition()) return;
        await pause(25);
    }
    assert.fail(`not in time: ${what}`);
}

/** @param {number} pid @returns {boolean} */
function runs(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/**
 * An extension with a fake runtime and a model en → ru, and the windows of a test.
 * @param {import('node:test').TestContext} t
 * @param {{ sentenceMs?: number, aloneMs?: number, stuckMs?: number }} [options]
 */
function stage(t, { sentenceMs, aloneMs = 60_000, stuckMs } = {}) {
    const extensionPath = mkdtempSync(join(tmpdir(), 'translator-test-'));
    const model = join(extensionPath, 'en-ru');
    writeFakeRuntime(extensionPath, sentenceMs);
    writeFakeModel(model, 'en', 'ru');
    const place = sharedPlace(`test-${Math.random().toString(36).slice(2, 10)}`);
    const args = [HOST, JSON.stringify({ address: place.socket, extensionPath, threads: 1, aloneMs, stuckMs })];
    const windows = [];
    const journal = kind => readFileSync(join(extensionPath, 'journal'), 'utf8').split('\n').filter(line => line.startsWith(kind)).map((line) => {
        const [, pid, ...rest] = line.split(' ');
        return { pid: Number(pid), text: rest.join(' ') };
    });
    const pids = () => [...new Set(journal('load').map(entry => entry.pid))].filter(pid => pid !== process.pid);
    t.after(async () => {
        await Promise.all(windows.map(window => window.release()));
        for (const pid of pids()) if (runs(pid)) process.kill(pid);
        for (const path of [extensionPath, place.socket, place.lock, place.log]) rmSync(path, { recursive: true, force: true });
    });
    return {
        model, place, journal, pids,
        program: { command: process.execPath, args },
        crash: how => writeFileSync(join(extensionPath, 'crash'), how),
        /** @param {{ idleMs?: number, command?: string }} [options] */
        window({ idleMs = 0, command = process.execPath } = {}) {
            const folders = () => [model];
            const log = [];
            const engine = new TranslatorEngine({ runtime: () => loadRuntime(extensionPath), folders, idleMs });
            const client = new EngineClient({ engine, folders, shared: () => ({ place, program: { command, args } }), log: message => log.push(message) });
            windows.push(client);
            return Object.assign(client, { log, say: async (text, options) => (await client.translate([text], { from: 'en', to: 'ru', ...options })).texts[0] });
        },
    };
}

test('windows that start at once share one process and one loaded model', async (t) => {
    const s = stage(t);
    const windows = [s.window(), s.window(), s.window()];
    const out = await Promise.all(windows.flatMap((window, i) => [window.say(`hello from ${'abc'[i]}.`), window.say(`again ${'abc'[i]}.`)]));
    assert.deepEqual(out, ['HELLO FROM A.', 'AGAIN A.', 'HELLO FROM B.', 'AGAIN B.', 'HELLO FROM C.', 'AGAIN C.']);
    assert.equal(s.pids().length, 1);
    assert.notEqual(s.pids()[0], process.pid);
    assert.equal(s.journal('load').length, 2, 'an encoder and a decoder, once');
    // The cache is shared too
    await windows[2].say('hello from a.');
    assert.equal(s.journal('text').length, 6);
});

test('a whole answer, progress, and no process for what needs no model', async (t) => {
    const s = stage(t);
    const window = s.window();
    await assert.rejects(window.say('hello.', { to: 'uk' }), error => error.code === 'NO_MODEL' && error.from === 'en' && error.to === 'uk');
    assert.equal(await window.say('the same.', { to: 'en' }), 'the same.');
    await window.invalidate([s.model]);
    assert.ok(!existsSync(s.place.socket));
    const seen = [];
    const result = await window.translate(['One here. Two there.\n', '  three.'], { from: 'auto', to: 'ru', onProgress: (done, total) => seen.push([done, total]) });
    assert.deepEqual(result, { texts: ['ONE HERE. TWO THERE.\n', '  THREE.'], from: 'en', to: 'ru', route: [{ folder: s.model, from: 'en', to: 'ru' }] });
    assert.deepEqual(seen, [[1, 3], [2, 3], [3, 3]]);
});

test('windows take turns after every sentence, a higher priority goes first', async (t) => {
    const s = stage(t, { sentenceMs: 100 });
    const [long, chat, user] = [s.window(), s.window(), s.window()];
    await Promise.all([long, chat, user].map(window => window.say('ready.')));
    const file = long.say('A one. A two. A three. A four. A five.');
    await until(() => s.journal('text').some(entry => entry.text === 'A one.'), 'the file has begun');
    await Promise.all([file, chat.say('B one. B two.'), user.say('C one. C two.', { priority: 1 })]);
    const order = s.journal('text').map(entry => entry.text).filter(text => text !== 'ready.');
    assert.deepEqual(order.slice(0, 3), ['A one.', 'C one.', 'C two.']);
    assert.deepEqual(order.slice(3), ['B one.', 'A two.', 'B two.', 'A three.', 'A four.', 'A five.']);
});

test('cancelling: at once, for its own request only', async (t) => {
    const s = stage(t, { sentenceMs: 100 });
    const [one, two] = [s.window(), s.window()];
    const abort = new AbortController();
    const cancelled = one.say('X one. X two. X three. X four.', { signal: abort.signal });
    await until(() => s.journal('text').length, 'the first sentence');
    const other = two.say('Kept one. Kept two.');
    abort.abort();
    await assert.rejects(cancelled, error => error.name === 'AbortError');
    assert.equal(await other, 'KEPT ONE. KEPT TWO.');
    assert.ok(!s.journal('text').some(entry => entry.text === 'X four.'));
    await assert.rejects(one.say('never.', { signal: AbortSignal.abort() }), error => error.name === 'AbortError');
    assert.equal(await one.say('after it.'), 'AFTER IT.');
});

test('a window that closes takes its requests with it, the others go on', async (t) => {
    const s = stage(t, { sentenceMs: 100 });
    const [closing, staying] = [s.window(), s.window()];
    await staying.say('ready.');
    const lost = assert.rejects(closing.say('Y one. Y two. Y three. Y four. Y five.'));
    await until(() => s.journal('text').some(entry => entry.text === 'Y one.'), 'its first sentence');
    await Promise.all([closing.release(), lost]);
    assert.equal(await staying.say('here still.'), 'HERE STILL.');
    assert.ok(!s.journal('text').some(entry => entry.text === 'Y five.'));
    assert.equal(s.pids().length, 1);
});

test('the process dies during a translation: asked again once, then an error; no text in its log', async (t) => {
    const s = stage(t);
    const window = s.window();
    s.crash('throw');
    assert.equal(await window.say('secret words.'), 'SECRET WORDS.');
    assert.equal(s.pids().length, 2);
    s.crash('always');
    await assert.rejects(window.say('other secret.'), error => error.code === 'ENGINE_GONE');
    assert.equal(s.pids().length, 3);
    rmSync(join(s.model, '..', 'crash'), { force: true });
    assert.equal(await window.say('fine again.'), 'FINE AGAIN.');
    assert.ok(!/secret/i.test(window.log.join('\n')), window.log.join('\n'));
    assert.ok(!/secret/i.test(readFileSync(s.place.log, 'utf8')));
});

test('killed while nobody translates: its dead socket is replaced', async (t) => {
    const s = stage(t);
    const window = s.window();
    await window.say('one.');
    process.kill(s.pids()[0], 'SIGKILL');
    await until(() => !runs(s.pids()[0]), 'it is killed');
    assert.ok(existsSync(s.place.socket));
    // As a window that did not know the first one
    assert.equal(await s.window().say('two.'), 'TWO.');
    assert.equal(await window.say('three.'), 'THREE.');
    assert.equal(s.pids().length, 2);
});

test('a lock left by a crashed window expires', async (t) => {
    const s = stage(t);
    mkdirSync(s.place.lock);
    const old = new Date(Date.now() - 60_000);
    utimesSync(s.place.lock, old, old);
    assert.equal(await s.window().say('hello.'), 'HELLO.');
    assert.ok(!existsSync(s.place.lock));
});

test('idle, the process ends, and the next translation starts another', async (t) => {
    const s = stage(t);
    const window = s.window({ idleMs: 200 });
    await window.say('one.');
    await until(() => !runs(s.pids()[0]), 'it has ended');
    assert.ok(!existsSync(s.place.socket));
    assert.equal(await window.say('two.'), 'TWO.');
    assert.equal(s.pids().length, 2);
});

test('a request that comes while the process ends is not lost', async (t) => {
    const s = stage(t, { sentenceMs: 1 });
    const window = s.window({ idleMs: 30 });
    for (let i = 0; i < 12; i++) {
        const text = `${'abcdefghijkl'[i]} text.`;
        assert.equal(await window.say(text), text.toUpperCase());
        await pause(24 + i);
    }
    assert.ok(s.pids().length > 1, 'it did end in between');
    assert.ok(!window.log.some(line => /unexpectedly|ended during/.test(line)), window.log.join('\n'));
});

test('never freed when idle (0): it ends after the last window has gone', async (t) => {
    const s = stage(t, { aloneMs: 300 });
    const [one, two] = [s.window(), s.window()];
    await Promise.all([one.say('one.'), two.say('two.')]);
    await one.release();
    await pause(700);
    assert.ok(runs(s.pids()[0]), 'the other window is there');
    await two.release();
    await until(() => !runs(s.pids()[0]), 'it has ended');
});

test('a translation that never ends does not keep the process after the last window', async (t) => {
    const s = stage(t, { aloneMs: 300 });
    const window = s.window({ idleMs: 60_000 });
    s.crash('hang');
    const lost = assert.rejects(window.say('stuck.'));
    await until(() => s.journal('text').length, 'it has begun');
    await Promise.all([window.release(), lost]);
    await until(() => !runs(s.pids()[0]), 'it has ended');
    assert.ok(!existsSync(s.place.socket));
});

for (const how of ['hang', 'loop']) {
    test(`a process that hangs (${how}) is killed, the windows get their translations from the next one`, async (t) => {
        const s = stage(t, { stuckMs: 2000 });
        const [one, two] = [s.window(), s.window()];
        await two.say('ready.');
        s.crash(how);
        const stuck = one.say('stuck.');
        await until(() => s.journal('text').some(entry => entry.text === 'stuck.'), 'it hangs');
        assert.deepEqual(await Promise.all([stuck, two.say('waiting.')]), ['STUCK.', 'WAITING.']);
        const [first, second, ...more] = s.pids();
        assert.ok(!runs(first) && runs(second) && !more.length, 'one process, not two');
    });
}

test('a process that hangs is killed without any window too', async (t) => {
    const s = stage(t, { stuckMs: 2000, aloneMs: 300 });
    const window = s.window();
    s.crash('loop');
    const lost = assert.rejects(window.say('stuck.'));
    await until(() => s.journal('text').length, 'it hangs');
    await Promise.all([window.release(), lost]);
    await until(() => !runs(s.pids()[0]), 'it is killed');
});

test('idle for longer than the watchdog waits: the process stays', async (t) => {
    // Long enough for a busy computer, where the main thread may get no turn for a second
    const s = stage(t, { stuckMs: 4000 });
    const window = s.window();
    await window.say('one.');
    await pause(6000);
    assert.equal(await window.say('two.'), 'TWO.');
    assert.equal(s.pids().length, 1);
});

test('killed with its window: the process notices and ends', async (t) => {
    const s = stage(t, { aloneMs: 300 });
    // A window that dies says nothing: the system closes its socket
    const script = `
        const { connectShared } = await import(${JSON.stringify(resolve(import.meta.dirname, '../src/utils/sharedProcess.js'))});
        await connectShared(${JSON.stringify(s.place)}, ${JSON.stringify(s.program)});
        console.log('connected');
        setInterval(() => {}, 1000);`;
    const window = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise(done => window.stdout.once('data', done));
    const [pid] = execFileSync('pgrep', ['-f', s.place.socket], { encoding: 'utf8' }).split('\n').map(Number).filter(found => found && found !== window.pid);
    assert.ok(runs(pid));
    window.kill('SIGKILL');
    await until(() => !runs(pid), 'it has ended');
});

test('a model is freed before its files go, and read again', async (t) => {
    const s = stage(t);
    const [one, two] = [s.window(), s.window()];
    await one.say('one.');
    // A window that has not translated yet: the process is another window's
    await two.invalidate([s.model]);
    assert.equal(s.journal('release').length, 2);
    await one.say('one.');
    assert.equal(s.journal('load').length, 4);
    assert.equal(s.pids().length, 1);
});

test('the process cannot be started: the window translates by itself and says why', async (t) => {
    const s = stage(t);
    const window = s.window({ command: join(s.model, 'no-such-program') });
    assert.equal(await window.say('hidden text.'), 'HIDDEN TEXT.');
    assert.equal(await window.say('more of it.'), 'MORE OF IT.');
    assert.equal(s.pids().length, 0);
    assert.equal(window.log.length, 1);
    assert.match(window.log[0], /could not be started.*ENOENT/);
    assert.ok(!/hidden/i.test(window.log[0]));
    assert.ok(!existsSync(s.place.lock));
});

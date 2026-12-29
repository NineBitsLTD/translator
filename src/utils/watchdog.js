import { Worker } from 'node:worker_threads';

/** In how many looks without a sign of life the time runs out. */
const LOOKS = 10;

/**
 * Runs in a thread of its own, so it also sees an endless loop of the main one. It counts its looks and
 * not the time: that goes on while the computer sleeps.
 */
const WATCHER = `
const { workerData: { beats, everyMs, looks } } = require('node:worker_threads');
let last = -1;
let same = 0;
setInterval(() => {
    const now = Atomics.load(beats, 0);
    same = now === last ? same + 1 : 0;
    last = now;
    if (same < looks) return;
    require('node:fs').writeSync(2, 'No sign of life: the process is killed.\\n');
    process.kill(process.pid, 'SIGKILL');
}, everyMs);
`;

/**
 * Kills this process when it gives no sign of life for a while: detached from the windows, nobody else
 * would.
 * @param {number} stuckMs
 * @param {() => boolean} isIdle whether there is nothing to do: then it is enough that the main thread runs
 * @returns {() => void} a sign of life, to be given whenever a piece of work is done
 */
export function startWatchdog(stuckMs, isIdle) {
    const beats = new Int32Array(new SharedArrayBuffer(4));
    const beat = () => { Atomics.add(beats, 0, 1); };
    const everyMs = stuckMs / LOOKS;
    setInterval(() => { if (isIdle()) beat(); }, everyMs / 2).unref();
    new Worker(WATCHER, { eval: true, workerData: { beats, everyMs, looks: LOOKS } }).unref();
    return beat;
}

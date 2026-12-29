import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, lstatSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir, userInfo } from 'node:os';
import { basename, join } from 'node:path';

/** The longest path of a socket (macOS: 104 bytes with the zero at the end). */
const MAX_SOCKET_PATH = 100;
/** How long a process may take from its start to its first answer. */
const START_MS = 20_000;
/** A lock older than this was left by a window that crashed. */
const LOCK_MS = START_MS + 10_000;
const RETRY_MS = 50;
/** What a process needs of the environment; the rest may hold secrets and is not its business. */
const ENVIRONMENT = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'];

/**
 * @typedef {object} Place where the windows find a process they share
 * @property {string} socket its address
 * @property {string} lock a folder that exists while a window starts it
 * @property {string} log what it writes to stderr
 */

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * A folder only its user can enter.
 * @param {string} folder
 * @returns {string} the folder
 * @throws {Error} when somebody else made it
 */
function ownFolder(folder) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (process.getuid) {
        const info = lstatSync(folder);
        if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) throw new Error(`${folder} is not a private folder of this user`);
    }
    return folder;
}

/**
 * @param {string} name of the process: windows with the same name share it
 * @returns {Place}
 */
export function sharedPlace(name) {
    const user = process.getuid?.() ?? createHash('sha1').update(userInfo().username).digest('hex').slice(0, 8);
    const at = parent => join(parent, `translator-${user}`, name);
    const long = process.platform !== 'win32' && Buffer.byteLength(`${at(tmpdir())}.sock`) > MAX_SOCKET_PATH;
    const base = at(long ? '/tmp' : tmpdir());
    ownFolder(join(base, '..'));
    return {
        socket: process.platform === 'win32' ? `\\\\.\\pipe\\translator-${user}-${basename(base)}` : `${base}.sock`,
        lock: `${base}.lock`,
        log: `${base}.log`,
    };
}

/**
 * @param {string} address
 * @returns {Promise<import('node:net').Socket | null>} null when nobody answers there
 */
function dial(address) {
    return new Promise((resolve) => {
        const socket = connect(address);
        socket.once('connect', () => {
            socket.removeAllListeners('error');
            socket.on('error', () => {});
            resolve(socket);
        });
        socket.once('error', () => resolve(null));
    });
}

/**
 * @param {string} lock
 * @returns {Promise<boolean>} whether it was taken
 */
async function takeLock(lock) {
    try {
        await mkdir(lock);
        return true;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
    }
    const age = await stat(lock).then(info => Date.now() - info.mtimeMs, () => 0);
    if (age > LOCK_MS) {
        // Renamed first: only one of the windows that see it gets it
        const old = `${lock}.${process.pid}`;
        await rename(lock, old).then(() => rm(old, { recursive: true, force: true }), () => {});
    }
    return false;
}

/**
 * @param {string} log
 * @returns {string} the beginning of what the process wrote there
 */
function readLog(log) {
    try {
        return readFileSync(log, 'utf8').slice(0, 1000).trim();
    } catch {
        return '';
    }
}

/**
 * Starts a process that outlives this one.
 * @param {Place} place
 * @param {{ command: string, args: string[] }} program a script for Node, or for Electron as Node
 * @returns {() => Error | null} why it is not going to answer (null: it may)
 */
function start({ log }, { command, args }) {
    const output = openSync(log, 'w', 0o600);
    /** @type {() => Error | null} */
    let failure = () => null;
    try {
        const child = spawn(command, args, {
            detached: true,
            windowsHide: true,
            cwd: join(log, '..'),
            stdio: ['ignore', 'ignore', output],
            env: { ...Object.fromEntries(ENVIRONMENT.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])), ELECTRON_RUN_AS_NODE: '1' },
        });
        child.once('error', (error) => { failure = () => error; });
        // 0: another one answers already
        child.once('exit', (code, signal) => {
            if (code !== 0) failure = () => new Error(`the process ended at its start (${signal ?? code}): ${readLog(log)}`);
        });
        child.unref();
    } finally {
        closeSync(output);
    }
    return () => failure();
}

/**
 * Connects to a process shared by windows; when nobody answers, one of the windows starts it and the
 * others wait for it.
 * @param {Place} place
 * @param {{ command: string, args: string[] } | null} program null: only connects, when it runs already
 * @returns {Promise<import('node:net').Socket | null>} null: it does not run and was not to be started
 * @throws {Error} why it could not be started
 */
export async function connectShared(place, program) {
    const until = Date.now() + START_MS;
    for (;;) {
        const running = await dial(place.socket);
        if (running || !program) return running;
        if (await takeLock(place.lock)) {
            try {
                // It may have been started between the call and the lock
                const started = await dial(place.socket);
                if (started) return started;
                // Left by a process that was killed; a pipe of Windows is no file
                if (process.platform !== 'win32') await rm(place.socket, { force: true });
                const failed = start(place, program);
                for (;;) {
                    const socket = await dial(place.socket);
                    if (socket) return socket;
                    const error = failed();
                    if (error) throw error;
                    if (Date.now() > until) throw new Error('the process does not answer');
                    await wait(RETRY_MS);
                }
            } finally {
                await rm(place.lock, { recursive: true, force: true });
            }
        }
        if (Date.now() > until) throw new Error('the process another window starts does not answer');
        await wait(RETRY_MS);
    }
}

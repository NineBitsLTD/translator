import { guessLanguage } from '../utils/guessLanguage.js';
import { jsonLines } from '../utils/jsonLines.js';
import { connectShared } from '../utils/sharedProcess.js';

/** After the process could not be started: how long this window translates by itself before it tries again. */
const BY_ITSELF_MS = 5 * 60_000;

/**
 * @typedef {import('../engine/TranslatorEngine.js').TranslatorEngine} TranslatorEngine
 * @typedef {import('../engine/TranslatorEngine.js').TranslateOptions} TranslateOptions
 * @typedef {import('../engine/TranslatorEngine.js').TranslateResult} TranslateResult
 */

/**
 * @param {boolean} left whether the process ended by itself, being idle
 * @returns {Error} code `ENGINE_GONE`
 */
function gone(left) {
    return Object.assign(new Error('The process that translates has ended unexpectedly.'), { code: 'ENGINE_GONE', left });
}

/**
 * @template T
 * @param {Promise<T>} work goes on when aborted, nobody waits for it
 * @param {AbortSignal | undefined} signal
 * @returns {Promise<T>} rejects as soon as it is aborted
 */
function abortable(work, signal) {
    if (!signal) return work;
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
        work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
}

/** The requests of this window to the shared process (`EngineServer`) over one connection. */
class EngineConnection {

    /** @param {import('node:net').Socket} socket */
    constructor(socket) {
        this._socket = socket;
        this._requests = 0;
        /** @type {Map<number, { resolve: (result: any) => void, reject: (error: any) => void, onProgress?: (done: number, total: number) => void }>} */
        this._waiting = new Map();
        this.open = true;
        this._send = jsonLines(socket, message => this._onMessage(message));
        socket.on('close', () => this._closed(false));
    }

    /** @param {any} message */
    _onMessage(message) {
        if (message.bye) {
            this._closed(true);
            return;
        }
        const request = this._waiting.get(message.id);
        if (!request) return;
        if (message.progress) {
            request.onProgress?.(message.progress[0], message.progress[1]);
            return;
        }
        this._waiting.delete(message.id);
        if (message.error) request.reject(Object.assign(new Error(message.error.message), message.error));
        else request.resolve(message.result);
    }

    /** @param {boolean} left whether the process said that it ends */
    _closed(left) {
        this.open = false;
        const waiting = [...this._waiting.values()];
        this._waiting.clear();
        for (const { reject } of waiting) reject(gone(left));
    }

    /**
     * @param {string} op
     * @param {object} body
     * @param {{ signal?: AbortSignal, onProgress?: (done: number, total: number) => void }} [options]
     * @returns {Promise<any>} rejects with `ENGINE_GONE` when the process ended before it answered
     */
    request(op, body, { signal, onProgress } = {}) {
        if (!this.open) return Promise.reject(gone(true));
        const id = ++this._requests;
        return new Promise((resolve, reject) => {
            const cancel = () => {
                this._waiting.delete(id);
                this._send({ op: 'cancel', id });
                reject(signal?.reason);
            };
            const settled = settle => (value) => {
                signal?.removeEventListener('abort', cancel);
                settle(value);
            };
            this._waiting.set(id, { resolve: settled(resolve), reject: settled(reject), onProgress });
            signal?.addEventListener('abort', cancel, { once: true });
            this._send({ ...body, op, id });
        });
    }

    close() {
        this._socket.destroy();
    }
}

/**
 * The engine as this window uses it, with the methods of `TranslatorEngine`: translating is done by a
 * process that all windows share, so that the models are in memory once; what needs no models
 * (languages, routes) by the engine of the window. When the process cannot be started, the window
 * translates by itself, and the log says why. It knows nothing of VS Code.
 */
export class EngineClient {

    /**
     * @param {object} options
     * @param {TranslatorEngine} options.engine that of this window
     * @param {() => string[]} options.folders the models translations use
     * @param {() => { place: import('../utils/sharedProcess.js').Place, program: { command: string, args: string[] } }} options.shared
     *   the process (`src/engine-host.js`) and where the windows find it
     * @param {(message: string) => void} options.log never gets a text of a translation
     */
    constructor({ engine, folders, shared, log }) {
        this._engine = engine;
        this._folders = folders;
        this._shared = shared;
        this._log = log;
        /** @type {Promise<EngineConnection | null> | null} */
        this._connection = null;
        this._byItselfUntil = 0;
        this._released = false;
    }

    /** Models are freed after this long without work (ms, 0: never). */
    get idleMs() {
        return this._engine.idleMs;
    }

    set idleMs(ms) {
        this._engine.idleMs = ms;
    }

    /** @param {string[]} [folders] */
    models(folders) {
        return this._engine.models(folders);
    }

    /** @param {string} from @param {string} to @param {string[]} [folders] */
    route(from, to, folders) {
        return this._engine.route(from, to, folders);
    }

    /** @param {string} text @param {string} [fallback] */
    detect(text, fallback) {
        return this._engine.detect(text, fallback);
    }

    /**
     * Forgets and frees the models of folders whose files change or go away, here and in the process.
     * @param {string[]} folders
     * @returns {Promise<void>} when none of them is in use
     */
    async invalidate(folders) {
        await Promise.all([this._engine.invalidate(folders), this._invalidateShared(folders)]);
    }

    /** @param {string[]} folders */
    async _invalidateShared(folders) {
        try {
            // Other windows may have started the process: it is not started for this, but asked when it runs
            const connection = await this._connect({ start: false });
            await connection?.request('invalidate', { folders });
        } catch (error) {
            // Ended: it holds no models any more
            if (error?.code !== 'ENGINE_GONE') this._log(`The models could not be freed in the shared process: ${error?.message ?? error}`);
        }
    }

    /**
     * @param {string[]} texts
     * @param {TranslateOptions} options
     * @returns {Promise<TranslateResult>}
     * @throws {Error} code `NO_MODEL`, or `ENGINE_GONE` when the process ended twice during it
     */
    async translate(texts, options) {
        const { from, to, markdown, beams, priority, signal, onProgress } = options;
        const source = !from || from === 'auto' ? guessLanguage(texts.join('\n')) : from;
        const folders = options.folders ?? this._folders();
        const byItself = () => this._engine.translate(texts, { ...options, from: source, folders });
        // No model, or nothing to translate: the answer needs no process
        if (!(await this.route(source, to, folders))?.length) return byItself();
        for (let ended = 0; ;) {
            const connection = await abortable(this._connect({ start: true }), signal);
            signal?.throwIfAborted();
            if (!connection) return byItself();
            try {
                return await connection.request('translate', { texts, from: source, to, markdown, beams, priority, folders, idleMs: this.idleMs }, { signal, onProgress });
            } catch (error) {
                if (error?.code !== 'ENGINE_GONE' || this._released) throw error;
                if (error.left) continue;
                this._log('The shared process ended during a translation.');
                if (++ended > 1) throw error;
            }
        }
    }

    /**
     * @param {{ start: boolean }} options start: whether the process is started when it does not run
     * @returns {Promise<EngineConnection | null>} null: there is no process to use
     */
    async _connect({ start }) {
        const last = this._connection;
        const known = await last;
        if (known?.open) return known;
        // Another request began to connect meanwhile: one connection is enough
        if (this._connection !== last) return this._connect({ start });
        if (this._released || (start && Date.now() < this._byItselfUntil)) return null;
        this._connection = this._open(start);
        return this._connection;
    }

    /**
     * @param {boolean} start
     * @returns {Promise<EngineConnection | null>}
     */
    async _open(start) {
        try {
            const { place, program } = this._shared();
            const socket = await connectShared(place, start ? program : null);
            if (!socket) return null;
            if (this._released) {
                socket.destroy();
                return null;
            }
            this._log('Connected to the shared process.');
            return new EngineConnection(socket);
        } catch (error) {
            if (this._released) return null;
            this._byItselfUntil = Date.now() + BY_ITSELF_MS;
            this._log(`The shared process could not be started, this window translates by itself for ${BY_ITSELF_MS / 60_000} minutes, with models of its own in memory: ${error?.message ?? error}`);
            return null;
        }
    }

    /** The window closes: its requests are cancelled, the process goes on for the others. */
    async release() {
        this._released = true;
        const connection = await this._connection;
        connection?.close();
        await this._engine.release();
    }
}

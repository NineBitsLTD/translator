import { stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { jsonLines } from '../utils/jsonLines.js';

/** Without a window the process ends after this long: a window that reloads is back in seconds. */
const ALONE_MS = 60_000;
/** How long the windows have to close their side when the process ends. */
const CLOSING_MS = 500;

/**
 * @typedef {object} Client a window
 * @property {string} name
 * @property {import('node:net').Socket} socket
 * @property {(message: any) => void} send
 * @property {Map<number, AbortController>} running its requests
 */

/**
 * One engine for all windows of VS Code, over a socket with newline-delimited JSON:
 *   window -> { op: 'translate', id, texts, from, to, markdown, beams, priority, folders, idleMs }
 *             | { op: 'cancel', id } | { op: 'invalidate', id, folders }
 *   engine -> { id, result } | { id, progress: [done, total] } | { id, error: { message, name, code, from, to } }
 *             | { bye: true } it ends: what was not answered is to be asked of the next one
 * The windows take turns after every sentence. It ends when idle, `idleMs` after the last work or
 * ALONE_MS after the last window has gone, whatever it is doing then: only the end of the process gives all of its memory back.
 */
export class EngineServer {

    /**
     * @param {object} options
     * @param {import('./TranslatorEngine.js').TranslatorEngine} options.engine
     * @param {string} options.address of the socket
     * @param {() => void} options.onEnd nobody needs it any more, the windows were told
     * @param {number} [options.aloneMs]
     */
    constructor({ engine, address, onEnd, aloneMs = ALONE_MS }) {
        this._engine = engine;
        this._address = address;
        this._onEnd = onEnd;
        this._aloneMs = aloneMs;
        /** @type {Set<Client>} */
        this._clients = new Set();
        this._clientCount = 0;
        /** That of the last request (ms, 0: never). */
        this._idleMs = 0;
        this._working = 0;
        this._ending = false;
        this._timer = null;
        this._server = createServer(socket => this._onConnection(socket));
    }

    /** @returns {boolean} whether a request is being answered */
    get working() {
        return this._working > 0;
    }

    /**
     * @returns {Promise<void>} when it can be connected to
     * @throws {Error} `EADDRINUSE`: another one is there
     */
    async listen() {
        await new Promise((resolve, reject) => {
            this._server.once('error', reject);
            this._server.listen(this._address, () => resolve(undefined));
        });
        this._file = await this._socketFile();
        this._rest();
    }

    /** @returns {Promise<number>} the number of the file of the socket (0: none) */
    async _socketFile() {
        return process.platform === 'win32' ? 0 : stat(this._address).then(info => info.ino, () => 0);
    }

    /** @param {import('node:net').Socket} socket */
    _onConnection(socket) {
        /** @type {Client} */
        const client = { name: String(++this._clientCount), socket, send: () => {}, running: new Map() };
        client.send = jsonLines(socket, message => this._onMessage(client, message));
        socket.on('error', () => {});
        socket.on('close', () => {
            this._clients.delete(client);
            for (const abort of client.running.values()) abort.abort();
            this._rest();
        });
        this._clients.add(client);
        this._rest();
    }

    /**
     * @param {Client} client
     * @param {any} message
     */
    _onMessage(client, message) {
        // The window was told and asks the next one
        if (this._ending) return;
        switch (message?.op) {
            case 'translate':
                this._idleMs = Number(message.idleMs) || 0;
                this._answer(client, message.id, signal => this._translate(client, message, signal));
                break;
            case 'invalidate':
                this._answer(client, message.id, () => this._engine.invalidate(message.folders));
                break;
            case 'cancel':
                client.running.get(message.id)?.abort();
                break;
        }
    }

    /**
     * @param {Client} client
     * @param {any} message
     * @param {AbortSignal} signal
     */
    _translate(client, { id, texts, from, to, markdown, beams, priority, folders }, signal) {
        return this._engine.translate(texts, {
            from, to, markdown, beams, priority, folders, signal,
            owner: client.name,
            onProgress: (done, total) => client.send({ id, progress: [done, total] }),
        });
    }

    /**
     * @param {Client} client
     * @param {number} id of the request
     * @param {(signal: AbortSignal) => Promise<any>} work
     */
    async _answer(client, id, work) {
        const abort = new AbortController();
        client.running.set(id, abort);
        this._working++;
        this._rest();
        try {
            client.send({ id, result: await work(abort.signal) ?? null });
        } catch (error) {
            const { message, name, code, from, to } = error ?? {};
            client.send({ id, error: { message: message ?? String(error), name, code, from, to } });
        } finally {
            client.running.delete(id);
            this._working--;
            this._rest();
        }
    }

    /** Something began or ended: when the process is to end, if nothing else happens. */
    _rest() {
        clearTimeout(this._timer);
        if (this._ending) return;
        // Without a window nobody waits for what is still being done, and it might never be finished
        const limits = [this._working ? 0 : this._idleMs, this._clients.size ? 0 : this._aloneMs].filter(Boolean);
        if (limits.length) this._timer = setTimeout(() => this._end(), Math.min(...limits));
    }

    async _end() {
        this._ending = true;
        // Closing the server removes the file at its address: not when it is that of another process by now
        if (await this._socketFile() === this._file) this._server.close();
        const closed = [...this._clients].map(({ socket, send }) => new Promise((resolve) => {
            socket.once('close', resolve);
            send({ bye: true });
            socket.end();
        }));
        await Promise.race([Promise.all(closed), new Promise(resolve => setTimeout(resolve, CLOSING_MS))]);
        this._onEnd();
    }
}

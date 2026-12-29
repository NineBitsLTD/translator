import { EngineServer } from './engine/EngineServer.js';
import { TranslatorEngine } from './engine/TranslatorEngine.js';
import { loadRuntime } from './utils/loadRuntime.js';
import { startWatchdog } from './utils/watchdog.js';

/** Working, but no run of a model finished for this long (one takes less than a second, loading half a minute at worst). */
const STUCK_MS = 5 * 60_000;

/**
 * The process with the models, shared by all windows of VS Code (`EngineServer`): started detached by
 * the first window that translates (`EngineClient`), it ends when nobody needs it, and is killed when
 * it hangs (`startWatchdog`): the windows then ask the next one.
 *   node engine-host.cjs '{ "address", "extensionPath", "threads", "aloneMs", "stuckMs" }'
 * What it writes to stderr is kept in a file. The texts are private: of an error only its name, its
 * code and where it happened is written, its message could quote them.
 */
const { address, extensionPath, threads, aloneMs, stuckMs = STUCK_MS } = JSON.parse(process.argv[2]);

process.on('uncaughtException', (error) => {
    const at = String(error?.stack ?? '').split('\n').filter(line => /^\s+at /.test(line));
    console.error([`${error?.name ?? 'Error'} ${/** @type {any} */ (error)?.code ?? ''}`, ...at].join('\n'));
    process.exit(1);
});

/** @returns {any} onnxruntime-node that gives a sign of life with everything it has done */
function watchedRuntime() {
    const { Tensor, InferenceSession } = loadRuntime(extensionPath);
    const create = async (path, options) => {
        const session = await InferenceSession.create(path, options);
        signOfLife();
        return {
            inputNames: session.inputNames,
            run: feeds => session.run(feeds).finally(signOfLife),
            release: () => session.release(),
        };
    };
    return { Tensor, InferenceSession: { create } };
}

const engine = new TranslatorEngine({ runtime: watchedRuntime, folders: () => [], threads });
const server = new EngineServer({ engine, address, aloneMs, onEnd: () => process.exit(0) });
const signOfLife = startWatchdog(stuckMs, () => !server.working);
server.listen().catch((error) => {
    // Another one was faster: the windows use that one
    if (error.code === 'EADDRINUSE') process.exit(0);
    throw error;
});

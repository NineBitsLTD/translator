# Plan — one translation engine for all windows of VS Code

Written on 2026-12-29 for version 1.3.0. Status: done in 1.4.0; installed and checked on the same day.

## Context

Every window of VS Code has its own extension host, and the Translator loads its models inside it (`src/extension.js` creates `TranslatorEngine`, `src/engine/Seq2Seq.js:81` creates the ONNX sessions). The windows share only the model files on the disk. With the chat of `claude-wrapper` translating Claude's messages and thinking, every window with a working Claude keeps its own copy loaded and busy.

Measured on 2026-12-29 on a MacBook Air M2 with 8 GB, three windows, three working sessions of Claude:

| What | Value |
| --- | --- |
| Extension hosts of the three windows | 4.3 + 3.0 + 2.0 GB of 11.8 GB of the whole VS Code |
| Processor | about 100% of a core in each, for hours |
| Busy code (`sample`) | `libonnxruntime.1.dylib`, the runtime of the Translator, in all three; a part of it is `WorkerLoop` and `SpinPause`: threads waiting actively |
| One host in detail | 3.4 GB: 2.5 GB of native memory, 0.8 GB of JavaScript |
| Swap | 12.2 of 13.3 GB |

With 1.4.0, a minute and a half after the windows were reloaded, two windows with a working Claude, both translating:

| What | Value |
| --- | --- |
| Extension hosts | 610 and 317 MB, of it native 273 and 60 MB (1.3.0 the same day: 1.3 to 6.2 GB, native 0.7 to 5.2 GB) |
| The shared process, with Opus-MT | 385 MB |
| `libonnxruntime.1.dylib` of the Translator | in the shared process only (`lsof`) |

The hosts were new, their JavaScript memory grows with the chats; the native memory of the models does not come back.

**Not known** when this was written: how much of the native memory belongs to the models. The process also holds the other extensions, including the history of the chats in `claude-wrapper`. A measurement outside VS Code was stopped: with the full swap a single sentence took 40 seconds. That is why phase 1 measures first.

## Goal

- One process with the models for all windows, none when nobody translates.
- The API for other extensions does not change: `claude-wrapper` works without an update.
- The translations are the same as before, to the character.

**Not a part of this plan:** what the chat sends to be translated. That is decided in `claude-wrapper`, which has its own plan (`docs/plans/plan-translate-less.md` there). The two do not depend on each other.

## Decisions (proposed)

- **A separate process on a local socket**, the pattern of `claude-wrapper` (`server/run-holder.js`, `server/held-run.js`): plain Node, started detached with VS Code's own binary and `ELECTRON_RUN_AS_NODE=1`, newline-delimited JSON. Not a worker thread or a child of one window: those are not shared, and a child ends with its window.
- **Only the translation goes there.** `detectLanguage`, `canTranslate` and the list of models stay in the window: they read small files and need no runtime.
- **When idle the process exits**, instead of only releasing the models: only this gives all of its memory back for certain.
- **The engine stays free of `vscode`** and can still be used directly in Node.

## Phase 1 — Measure

Measured on 2026-12-29 with `test/bench.mjs` in VS Code's binary as Node, without a restart, but with two of the three windows closed and 3.4 GB of swap in use. Two runs of each, old and new in turns; lists of 14 (Opus-MT) and 10 sentences (M2M100), `beams` of the models. "New" is phase 2 with 2 threads.

| | After loading | Peak | After `release()` | Time per sentence | Processor per sentence |
| --- | --- | --- | --- | --- | --- |
| `opus-mt-en-ru`, 1.3.0 | 430 MB | 541, 524 MB | 146, 148 MB | 0.44, 0.57 s | 1.8, 2.3 s |
| `opus-mt-en-ru`, new | 391, 374 MB | 414, 397 MB | 79, 63 MB | 0.57, 0.34 s | 0.8, 0.5 s |
| `m2m100_418M` en → uk, 1.3.0 | 1544, 1563 MB | 1685, 1665 MB | 159, 158 MB | 3.5, 3.6 s | 6.7, 7.8 s |
| `m2m100_418M` en → uk, new | 1504, 1506 MB | 1553, 1559 MB | 71, 72 MB | 1.9, 1.3 s | 2.7, 2.1 s |

With the swap full the same work took 2 to 4 times as much; the comparisons in phase 2 are from then, each against a run next to it.

- Opus-MT in both directions and M2M100 together are about 2.4 GB: nearly all of the 2.5 GB of native memory in "Context" were the models, in every window that used all three.
- In plain Node 452 MB of 481 MB stayed after `release()`: only the end of the process is certain to give the memory back.
- The extension hosts also hold `tts-stt-aloud` with a runtime of its own, and up to 5.2 GB of native memory that went down to 2.9 GB while idle: garbage that waited for the collector of a process with a large heap.

- [x] `test/bench.mjs`, not part of `npm test`.
- [x] Run it for `opus-mt-en-ru` and `m2m100_418M`.
- [x] A long run (Opus-MT): the memory does not grow in a process of its own. 1.3.0, 200 sentences: 425, 434 MB after each hundred; new, 500 sentences: 396, 395, 398, 390, 389 MB.
- [x] The translations of the list by 1.3.0 are `test/bench-reference.json`, compared with `--check`.

## Phase 2 — A lighter engine

Useful even without phase 3. Each change is measured on its own and kept only if it helps.

- [x] Threads do not wait actively (`allow_spinning: '0'` through `extra`, which the native addon does read): 0.9 and 1.4 s of the processor per sentence instead of 2.0 and 2.5 s, not slower. **Kept.**
- [x] `enableCpuMemArena: false`: 243 to 272 MB instead of 392 to 415 MB, but 1.7 and 1.9 s of the processor per sentence instead of 1.2 and 1.0 s, and as much more time. **Not kept**: there is one process now, and the processor was the other half of the complaint. `enableMemPattern: false`: no difference, not kept.
- [x] Fewer threads: 2 instead of 4. Opus-MT: the same time (0.6 and 0.8 s against 1.0 and 0.8 s), a quarter less of the processor; 1 thread is slower. M2M100: 1.1 and 1.1 s against 1.0 and 1.3 s, 1.7 and 1.6 s of the processor against 2.3 and 2.7 s. **Kept**: at most 2, on any computer (not measured on others).
- [x] The tensors of a step are freed as soon as they are not needed (`ArrayBuffer.transfer(0)`), one buffer for the scores: a peak of 395 MB instead of 483 MB, 61 MB after `release()` instead of 116 MB. **Kept.**
- [x] `MODELS_KEPT` stays 3: windows with different pairs take turns after every sentence now, and with 2 the third model would be loaded again and again (M2M100: 5 to 11 s).

All of it together: less than half of the processor time with both models, M2M100 about twice as fast (the table in phase 1); the translations are the same to the character.

## Phase 3 — The shared process

### The process

- [x] `src/engine-host.js` → `dist/engine-host.cjs`, a new step in `build:js` and `watch:js`. It holds one `TranslatorEngine` and loads the runtime with `loadRuntime`.
- [x] Operations: `translate`, `cancel`, `invalidate`. Answers carry the `id` of the request: `result`, `progress`, or `error` with `code`, `from` and `to`, so that `NO_MODEL` reaches the panel as before.
- [x] Every request carries the folders of the active models and `beams`. `_translate` takes the folders from its options: today only `route()` accepts them. Windows with different profiles may have different models.
- [x] Files of a removed or replaced model: `invalidate` frees that model before the window deletes its folder.

### The socket

- [x] The path is short (macOS allows about 100 bytes): a folder of the user in the temporary folder, mode 0700. The name includes the version of the extension, so that after an update old and new windows do not talk to each other's process. On Windows a named pipe.
- [x] Start without a race: several windows open at once. A lock made atomically (`mkdir`), then connect; if nobody answers, remove the dead socket and start the process; the others wait and connect.
- [x] A lock left by a crashed window expires.
- [x] No text of a translation goes to a log: these are private chats.

### The window

- [x] `src/components/EngineClient.js` with the methods of `TranslatorEngine` that are used now (`translate`, `models`, `route`, `detect`, `invalidate`, `release`, `idleMs`). `Translation`, `TranslatorPanel`, `TextCommands` and the API do not change.
- [x] The process is started by the first translation, not when VS Code starts.
- [x] `AbortSignal` becomes `cancel`. A window that closes cancels its own requests only.
- [x] The process dies during a request: start it again and repeat the request once, then report the error.
- [x] The process cannot be started: translate in the window as today and write the reason to the output channel. Never silently, otherwise the memory problem comes back unnoticed.

### The queue

- [x] Several windows now wait in one queue. A long file must not hold up the others: take turns between the windows after every sentence.
- [x] The user's own actions (side bar, selection, clipboard) go before the chat. The API gets an optional `priority`, 0 by default.
- [x] The cache of 5,000 sentences is shared, so a text shown in two windows is translated once.

### The end

- [x] Models are released after `idleMinutes`, as now, and the process exits with them. With 0 ("never") it exits a minute after the last window has disconnected.
- [x] A request that comes while the process is leaving starts a new one and is not lost.

### Decided while implementing

- `src/engine/EngineServer.js` holds the socket, the clients and the end of the process, `src/engine-host.js` is only its entry; the turns are in `src/engine/TurnQueue.js`, inside the engine, so a window that translates by itself has them too; the start, the lock and the address are in `src/utils/sharedProcess.js`.
- The name of the socket also has a hash of the path of the extension: the version being developed does not share a process with the installed one.
- The process ends a minute after the last window with any `idleMinutes`, not only with 0: with a large number it would stay for hours after VS Code is closed. It does not wait for a translation then: one that hangs would keep it for ever.
- A process that hangs is killed: detached, nobody else would do it, and new windows would connect to it and wait. A thread of its own (`src/utils/watchdog.js`) looks for signs of life, so it also sees an endless loop. 5 minutes without a finished run of a model; it counts looks, not time, because of sleep.
- `invalidate` names the folders. A window that did not translate yet asks the process too, but does not start it for this.
- Models are freed between two sentences, never during one: before, `release()` could close a session that was running.
- A whole file has the priority 0, like the chat: it takes turns and does not go before.
- When the process cannot be started, the window translates by itself for 5 minutes before it tries again.
- `onnxruntime-node` 1.31.1 contains telemetry of Microsoft (`mobile.events.data.microsoft.com`; a queue and a `deviceid` in `~/Library/Application Support/Microsoft/DeveloperTools/.onnxruntime`). `loadRuntime` turns it off with `ORT_DISABLE_TELEMETRY=1`, in the process and in a window that translates by itself (checked: the queue is not opened).

## Phase 4 — Tests, documentation, release

- [x] `test/engine-host.test.js` with a fake runtime: two clients and one loaded model; two clients that start at once; a dead socket; cancel; the process killed during a request; turns between clients; exit when idle.
- [x] `test/e2e/windows.mjs`: two windows, one process. `test/e2e/run.mjs` passes too.
- [x] `AGENTS.md`: "Build architecture" and "The engine"; `README.md`; `CHANGELOG.md`; version 1.4.0.
- [x] `.vscodeignore`: add `docs/**`, or this plan gets into the package.
- [x] `scripts/pack.mjs`: check that `dist/engine-host.cjs` is in the package.

## Order

1, 2, 3, 4.

## Verification

- [x] Three windows, a working Claude in each, translation on: `libonnxruntime.1.dylib` is loaded in one process only (`lsof`), and it is not an extension host. Checked with two windows: the third was closed.
- [x] The extension hosts are smaller by the size of the models measured in phase 1. The new numbers are written next to those in "Context".
- [x] Nobody translates for `idleMinutes`: the process is gone (`test/engine-host.test.js`; with the real model and 3 s; after the last window in `test/e2e/windows.mjs`).
- [x] A window is reloaded or closed during a translation: the others go on (`test/e2e/windows.mjs`: the first window goes on, the second comes back to the same process).
- [x] The reference list from phase 1 gives the same translations.
- [x] A short sentence does not take noticeably longer than before: a median of 719 ms by the process and 718 ms in the window, there and back is 0.2 ms. The first one, with the start of the process and loading Opus-MT, 2.9 and 3.0 s against 2.3 and 4.5 s in the window.
- [x] `npm test` and `npx eslint src` pass.

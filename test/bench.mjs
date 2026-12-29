// What the engine costs: the time, the processor time and the memory of translating a fixed list of
// sentences with one model, in plain Node (or in VS Code's binary as Node). Not a part of `npm test`.
//   node test/bench.mjs <folder of a model> [--from en] [--to ru] [--threads 2] [--first 6] [--long 500]
//     [--spin 0] [--arena 0] [--pattern 0]     options of ONNX Runtime, over those of the engine
//     (first: only so many sentences of the list; long: so many others after it, to see the memory grow)
//     [--save | --check]                       the translations: into bench-reference.json | compared with it
// The memory is the footprint of macOS (what is swapped out and compressed counts too), elsewhere the
// resident set. The time depends on what else the computer does, the processor time much less.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { TranslatorEngine } from '../src/engine/TranslatorEngine.js';

const REFERENCE = join(import.meta.dirname, 'bench-reference.json');
/** From a word to a long sentence, with what the engine hides from the models. */
const SENTENCES = [
    'Settings',
    'Not found.',
    'Save the file.',
    'The tests pass now.',
    'Let me check the current state of the repository.',
    'The build fails because the module cannot be resolved.',
    'I will add a new command and update the documentation.',
    'Run `npm install` before you start the server for the first time.',
    'The function returns an empty array when nothing matches the filter.',
    'Open src/main.js and look at the way the connection is closed at the end.',
    'The windows of the editor share only the files of the models, so every one of them keeps its own copy in memory.',
    'If the process does not answer within a few seconds, the window starts another one and sends the request again.',
    'Although the first version worked well on small files, it became slow as soon as the documents grew to several thousand lines, and nobody noticed it until the release.',
    'The queue takes the requests of the user before those of the chat, gives every window its turn after each sentence, and forgets the requests of a window that has been closed, so that a long document never holds up the others.',
];
const SUBJECTS = ['The server', 'This function', 'The new window', 'A background process', 'The user', 'Every request', 'The first test', 'Our plan', 'The old version', 'That message'];
const VERBS = ['reads', 'changes', 'closes', 'checks', 'forgets', 'returns', 'needs', 'replaces', 'shows', 'repeats'];
const OBJECTS = ['the last file', 'all of the settings', 'an empty answer', 'the same connection', 'a list of names', 'the next step', 'the whole page', 'a short report'];
const ENDINGS = ['after the restart', 'when nothing else is running', 'before the deadline', 'without any warning', 'because the network is slow', 'as described in the manual', 'once a day'];

const { values: options, positionals: [folder] } = parseArgs({
    allowPositionals: true,
    options: { from: { type: 'string', default: 'en' }, to: { type: 'string', default: 'ru' }, threads: { type: 'string' }, first: { type: 'string' }, long: { type: 'string', default: '0' }, spin: { type: 'string' }, arena: { type: 'string' }, pattern: { type: 'string' }, save: { type: 'boolean' }, check: { type: 'boolean' } },
});
if (!folder) {
    console.error('node test/bench.mjs <folder of a model> [options]: see the beginning of the file');
    process.exit(1);
}

/** @returns {{ now: number, peak: number }} megabytes */
function memory() {
    if (process.platform !== 'darwin') return { now: Math.round(process.memoryUsage().rss / 2 ** 20), peak: Math.round(process.resourceUsage().maxRSS / 1024) };
    const out = execFileSync('footprint', ['-p', String(process.pid), '-f', 'bytes'], { encoding: 'utf8' });
    const of = name => Math.round(Number(out.match(new RegExp(`${name}: (\\d+)`))[1]) / 2 ** 20);
    return { now: of('phys_footprint'), peak: of('phys_footprint_peak') };
}

/**
 * onnxruntime-node with the options of the command line over those the engine asks for.
 * @returns {any}
 */
function runtime() {
    const ort = createRequire(import.meta.url)('onnxruntime-node');
    const over = {
        ...(options.arena ? { enableCpuMemArena: options.arena === '1' } : {}),
        ...(options.pattern ? { enableMemPattern: options.pattern === '1' } : {}),
        ...(options.spin ? { extra: { session: { intra_op: { allow_spinning: options.spin } } } } : {}),
    };
    return { Tensor: ort.Tensor, InferenceSession: { create: (path, asked) => ort.InferenceSession.create(path, { ...asked, ...over }) } };
}

/** @param {number} count @returns {string[]} different sentences, the same every time */
function manySentences(count) {
    return Array.from({ length: count }, (_, i) => `${SUBJECTS[i % 10]} ${VERBS[Math.floor(i / 10) % 10]} ${OBJECTS[(i * 3 + Math.floor(i / 100)) % 8]} ${ENDINGS[(i * 5 + Math.floor(i / 56)) % 7]}.`);
}

/**
 * @param {string} name
 * @param {string[]} texts
 * @returns {Promise<string[]>} their translations; prints what they cost
 */
async function measure(name, texts) {
    const cpu = process.cpuUsage();
    const started = performance.now();
    const { texts: out } = await engine.translate(texts, translation);
    const ms = performance.now() - started;
    const { user, system } = process.cpuUsage(cpu);
    const { now, peak } = memory();
    console.log(`${name.padEnd(16)} ${String(Math.round(ms / texts.length)).padStart(5)} ms, ${String(Math.round((user + system) / 1000 / texts.length)).padStart(5)} ms of the processor per sentence; memory ${now} MB, peak ${peak} MB`);
    return out;
}

const threads = Number(options.threads) || Math.min(2, Math.max(1, Math.floor(availableParallelism() / 2)));
const translation = { from: options.from, to: options.to };
const engine = new TranslatorEngine({ runtime, folders: () => [resolve(folder)], threads });
const key = `${basename(resolve(folder))} ${options.from}-${options.to}`;
console.log(`${key}, threads ${threads}, spin ${options.spin ?? '-'}, arena ${options.arena ?? '-'}, pattern ${options.pattern ?? '-'}, Node ${process.versions.node}${process.versions.electron ? `, Electron ${process.versions.electron}` : ''}`);
console.log(`start            memory ${memory().now} MB`);
await measure('loading', ['Hello.']);
const sentences = SENTENCES.slice(0, Number(options.first) || SENTENCES.length);
const translated = await measure('the list', sentences);
const long = manySentences(Number(options.long));
for (let at = 0; at < long.length; at += 100) await measure(`${at + 1}-${Math.min(at + 100, long.length)}`, long.slice(at, at + 100));
await engine.release();
await new Promise(done => setTimeout(done, 500));
console.log(`released         memory ${memory().now} MB`);

const reference = existsSync(REFERENCE) ? JSON.parse(readFileSync(REFERENCE, 'utf8')) : {};
if (options.save) {
    reference[key] = Object.fromEntries(sentences.map((sentence, index) => [sentence, translated[index]]));
    writeFileSync(REFERENCE, `${JSON.stringify(reference, null, 2)}\n`);
    console.log(`saved: ${key}`);
}
if (options.check) {
    const other = sentences.filter((sentence, index) => reference[key]?.[sentence] !== translated[index]);
    for (const sentence of other) console.log(`DIFFERENT: ${sentence}\n  was ${reference[key]?.[sentence]}\n  now ${translated[sentences.indexOf(sentence)]}`);
    console.log(other.length ? `${other.length} of ${sentences.length} differ` : 'the same as the reference');
    process.exitCode = other.length ? 1 : 0;
}

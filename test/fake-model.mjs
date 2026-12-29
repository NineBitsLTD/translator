// A model and a runtime of the smallest kind, to test the engine and its process without real models:
// the "translation" of a text is the same text in capital letters.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const PIECES = ['</s>', '<unk>', ...LETTERS, ...LETTERS.toUpperCase(), '▁', '.', ',', '<pad>'];

/** @returns {Buffer} a model of SentencePiece with one piece per character */
function sentencePiece() {
    const field = bytes => Buffer.concat([Buffer.from([0x0a, bytes.length]), bytes]);
    const score = Buffer.alloc(5);
    score[0] = 0x15;
    score.writeFloatLE(-1, 1);
    return Buffer.concat(PIECES.slice(2, -1).map(piece => field(Buffer.concat([field(Buffer.from(piece)), score]))));
}

/**
 * @param {string} folder made with a model from one language into another
 * @param {string} from
 * @param {string} to
 */
export function writeFakeModel(folder, from, to) {
    const pad = PIECES.length - 1;
    mkdirSync(folder, { recursive: true });
    const write = (name, content) => writeFileSync(join(folder, name), typeof content === 'object' && !Buffer.isBuffer(content) ? JSON.stringify(content) : content);
    write('config.json', { model_type: 'marian', d_model: 1, decoder_attention_heads: 1, decoder_start_token_id: pad, pad_token_id: pad, eos_token_id: 0, num_beams: 1, max_length: 512, early_stopping: true });
    write('tokenizer_config.json', { source_lang: from, target_lang: to });
    write('vocab.json', Object.fromEntries(PIECES.map((piece, id) => [piece, id])));
    for (const name of ['source.spm', 'target.spm']) write(name, sentencePiece());
    for (const name of ['encoder_model.onnx', 'decoder_model_merged.onnx']) write(name, '');
}

/**
 * Writes the runtime where `loadRuntime` looks for it. It keeps a journal of what it does in
 * `<extension>/journal` ("load <pid> <file>", "text <pid> <the text>"); a file `<extension>/crash` with
 * `exit` or `throw` in it lets the process die at the next sentence (once), `always` at every one; with
 * `hang` that sentence never ends, with `loop` nothing else in the process goes on either (both once).
 * @param {string} extension the folder of the extension
 * @param {number} [sentenceMs] how long a sentence takes
 */
export function writeFakeRuntime(extension, sentenceMs = 20) {
    const folder = join(extension, 'dist', 'onnxruntime', 'lib');
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(extension, 'journal'), '');
    writeFileSync(join(folder, 'index.cjs'), `
const fs = require('node:fs');
const PIECES = ${JSON.stringify(PIECES)};
const note = line => fs.appendFileSync(${JSON.stringify(join(extension, 'journal'))}, line + '\\n');
const crashFile = ${JSON.stringify(join(extension, 'crash'))};
class Tensor { constructor(type, data, dims) { Object.assign(this, { type, data, dims }); } }
async function encode({ input_ids: { data } }) {
    const text = [...data].slice(0, -1).map(id => PIECES[Number(id)]).join('').replaceAll('▁', ' ').trim();
    note('text ' + process.pid + ' ' + text);
    if (fs.existsSync(crashFile)) {
        const how = fs.readFileSync(crashFile, 'utf8');
        if (how !== 'always') fs.rmSync(crashFile);
        if (how === 'loop') for (;;);
        if (how === 'hang') await new Promise(() => {});
        else if (how === 'throw') setImmediate(() => { throw new Error('failed at: ' + text); });
        else process.exit(9);
    }
    await new Promise(done => setTimeout(done, ${sentenceMs}));
    return { last_hidden_state: new Tensor('float32', Float32Array.from(data, Number), [1, data.length, 1]) };
}
async function decode(feeds) {
    const [beams, , at] = feeds['past_key_values.0.decoder.key'].dims;
    const source = feeds.encoder_hidden_states.data[at] ?? 0;
    const logits = new Float32Array(PIECES.length).fill(-100);
    logits[source >= 2 && source < 28 ? source + 26 : source] = 0;
    return { logits: new Tensor('float32', logits, [beams, 1, PIECES.length]), 'present.0.decoder.key': new Tensor('float32', new Float32Array(at + 1), [beams, 1, at + 1, 1]) };
}
module.exports = {
    Tensor,
    InferenceSession: {
        async create(path) {
            note('load ' + process.pid + ' ' + path);
            return path.includes('encoder') ? { inputNames: ['input_ids', 'attention_mask'], run: encode, release: async () => note('release ' + process.pid + ' ' + path) }
                : { inputNames: ['input_ids', 'past_key_values.0.decoder.key'], run: decode, release: async () => note('release ' + process.pid + ' ' + path) };
        },
    },
};
`);
}

// Two real windows of VS Code (a separate instance with an empty profile), both open, translate:
// the models have to be in one process, and that one is no extension host. Then the second one is
// reloaded in the middle of a long translation: the first goes on, the second comes back to the same
// process. The extension is used as installed, together with a small one that acts in each window
// (macOS only).
//   node test/e2e/windows.mjs <folder of a model en → ru>   (needs a build)
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CODE = '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const TIMEOUT = 3 * 60_000;
/** The process ends a minute after the last window (`ALONE_MS` of EngineServer). */
const END_TIMEOUT = 90_000;
const WINDOWS = ['one', 'two'];
const root = resolve(import.meta.dirname, '../..');
const model = resolve(process.argv[2] ?? '');
if (!process.argv[2] || !existsSync(join(model, 'config.json'))) {
    console.error('node test/e2e/windows.mjs <folder of a model en → ru>');
    process.exit(1);
}

/** @param {string} what @param {number} count @returns {string} different sentences */
function sentences(what, count) {
    return Array.from({ length: count }, (_, i) => `The ${what} number ${i + 1} is open.`).join(' ');
}

const scratch = mkdtempSync(join(tmpdir(), 'translator-windows-'));
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const installed = join(scratch, `extensions/ninebits.translator-${version}`);
for (const name of ['package.json', 'package.nls.json', 'l10n', 'dist', 'resources']) cpSync(join(root, name), join(installed, name), { recursive: true });
const helper = join(scratch, 'extensions/ninebits.translator-window-1.0.0');
mkdirSync(helper, { recursive: true });
writeFileSync(join(helper, 'package.json'), JSON.stringify({ name: 'translator-window', publisher: 'ninebits', version: '1.0.0', engines: { vscode: '^1.107.0' }, main: 'main.js', activationEvents: ['onStartupFinished'] }));
writeFileSync(join(helper, 'main.js'), `
const vscode = require('vscode');
const fs = require('node:fs');
const pause = ms => new Promise(done => setTimeout(done, ms));
exports.activate = async () => {
    const folder = vscode.workspace.workspaceFolders[0].uri.fsPath;
    const translate = async text => (await vscode.extensions.getExtension('ninebits.translator').activate()).translate(text, { from: 'en', to: 'ru' });
    /** The answer of this window: <folder>.<step>.json */
    const answer = async (step, text) => {
        const result = { host: process.pid };
        try {
            result.text = await translate(text);
        } catch (error) {
            result.error = String(error?.stack ?? error);
        }
        fs.writeFileSync(folder + '.part', JSON.stringify(result));
        fs.renameSync(folder + '.part', folder + '.' + step + '.json');
    };
    if (fs.existsSync(folder + '.reloading')) return answer('back', 'The window is back.');
    await answer('open', 'The window is open.');
    while (!fs.existsSync(folder + '.go')) await pause(200);
    if (!folder.endsWith('two')) return answer('long', ${JSON.stringify(sentences('window', 8))});
    fs.writeFileSync(folder + '.reloading', '');
    translate(${JSON.stringify(sentences('page', 60))}).catch(() => {});
    await pause(1500);
    vscode.commands.executeCommand('workbench.action.reloadWindow');
};
`);
mkdirSync(join(scratch, 'data/User'), { recursive: true });
writeFileSync(join(scratch, 'data/User/settings.json'), JSON.stringify({
    'translator.models': [model], 'translator.idleMinutes': 0,
    'window.restoreWindows': 'none', 'update.mode': 'none', 'extensions.autoUpdate': false, 'telemetry.telemetryLevel': 'off', 'workbench.startupEditor': 'none',
}));
for (const name of WINDOWS) mkdirSync(join(scratch, name));

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(VSCODE_|ELECTRON_|CLAUDE)/.test(name)));
const open = name => spawn(CODE, [`--user-data-dir=${join(scratch, 'data')}`, `--extensions-dir=${join(scratch, 'extensions')}`, '--new-window', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-telemetry', join(scratch, name)], { env, stdio: 'ignore' });
const pause = ms => new Promise(done => setTimeout(done, ms));
const run = (command, args) => {
    try {
        return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (error) {
        return String(error.stdout ?? '');
    }
};

/** @returns {number[]} the processes with the runtime of this copy of the extension */
const withRuntime = () => [...new Set(run('lsof', ['-t', join(installed, 'dist/onnxruntime/bin/napi-v6', process.platform, process.arch, 'libonnxruntime.1.dylib')]).split('\n').filter(Boolean).map(Number))];

/** @param {() => any} condition @param {number} ms @returns {Promise<boolean>} */
async function until(condition, ms) {
    for (const end = Date.now() + ms; Date.now() < end; await pause(500)) if (condition()) return true;
    return false;
}

const failures = [];
const check = (name, passed, detail) => {
    console.log(`${passed ? 'ok  ' : 'FAIL'} ${name}: ${detail}`);
    if (!passed) failures.push(name);
};
const main = open(WINDOWS[0]);
try {
    const files = WINDOWS.map(name => join(scratch, `${name}.open.json`));
    // The second one goes to the instance of the first, which has to be ready for it
    if (await until(() => existsSync(files[0]), TIMEOUT)) open(WINDOWS[1]);
    await until(() => files.every(file => existsSync(file)), TIMEOUT / 2);
    const read = file => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { error: 'no answer' });
    const results = files.map(read);
    WINDOWS.forEach((name, i) => check(`window ${name} translates`, /[а-я]/u.test(results[i].text ?? ''), results[i].text ?? results[i].error));
    const hosts = results.map(result => result.host);
    check('two extension hosts', new Set(hosts).size === 2, hosts.join(', '));
    const holders = withRuntime();
    check('one process has the runtime, no extension host', holders.length === 1 && !hosts.includes(holders[0]), holders.join(', '));
    const later = ['one.long.json', 'two.back.json'].map(name => join(scratch, name));
    for (const name of WINDOWS) writeFileSync(join(scratch, `${name}.go`), '');
    await until(() => later.every(file => existsSync(file)), TIMEOUT / 2);
    const [long, back] = later.map(read);
    check('the first window goes on while the second is reloaded', (long.text?.match(/\d+/g) ?? []).join() === '1,2,3,4,5,6,7,8', long.text ?? long.error);
    check('the second is back', /[а-я]/u.test(back.text ?? '') && back.host !== hosts[1], back.text ?? back.error);
    check('still the same process', withRuntime().join() === holders.join(), withRuntime().join(', '));
    main.kill();
    check('it ends after the windows', await until(() => !withRuntime().length, END_TIMEOUT), withRuntime().join(', ') || 'gone');
} finally {
    main.kill();
    await pause(2000);
    for (const pid of withRuntime()) process.kill(pid);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
process.exit(failures.length ? 1 : 0);

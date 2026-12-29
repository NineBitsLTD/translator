import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { EngineClient } from './components/EngineClient';
import { SpeechExtension } from './components/SpeechExtension';
import { TextCommands } from './components/TextCommands';
import { Translation } from './components/Translation';
import { TranslationPreview } from './components/TranslationPreview';
import { TranslationModels } from './components/TranslationModels';
import { TranslatorPanel } from './components/TranslatorPanel';
import { TranslatorSettings } from './components/TranslatorSettings';
import { TranslatorEngine } from './engine/TranslatorEngine.js';
import { loadRuntime } from './utils/loadRuntime';
import { sharedPlace } from './utils/sharedProcess';

/** More threads take more of the processor and no less time (measured on an M2, `docs/plans/completed/plan-shared-engine.md`). */
const MOST_THREADS = 2;

/**
 * @param {TranslatorSettings} settings
 * @returns {number} models are freed after this long without work (ms, 0: never)
 */
function idleMs(settings) {
	return settings.get().idleMinutes * 60_000;
}

/**
 * The engine: ONNX models on the device, in a process shared by all windows with the same extension.
 * @param {import('vscode').ExtensionContext} context
 * @param {TranslatorSettings} settings
 * @param {(message: string) => void} log
 * @returns {EngineClient}
 */
function createEngine(context, settings, log) {
	const { extensionPath } = context;
	const folders = () => settings.activeModels();
	const threads = Math.min(MOST_THREADS, Math.max(1, Math.floor(availableParallelism() / 2)));
	const engine = new TranslatorEngine({ runtime: () => loadRuntime(extensionPath), folders, idleMs: idleMs(settings), threads });
	return new EngineClient({
		engine,
		folders,
		log,
		// Another version, or the same one being developed, has a process of its own
		shared: () => {
			const place = sharedPlace(`${context.extension.packageJSON.version}-${createHash('sha1').update(extensionPath).digest('hex').slice(0, 8)}`);
			const args = JSON.stringify({ address: place.socket, extensionPath, threads });
			return { place, program: { command: process.execPath, args: [join(extensionPath, 'dist', 'engine-host.cjs'), args] } };
		},
	});
}

/**
 * @param {import('vscode').ExtensionContext} context
 * @returns {object} the API of the extension for other extensions
 *   (`vscode.extensions.getExtension('ninebits.translator').activate()`)
 */
export function activate(context) {
	const settings = new TranslatorSettings();
	const log = vscode.window.createOutputChannel('Translator', { log: true });
	const engine = createEngine(context, settings, message => log.info(message));
	const models = new TranslationModels(context, settings, folder => engine.invalidate([folder]));
	let folders = settings.activeModels();
	const settingsChanged = settings.onDidChange(() => {
		engine.idleMs = idleMs(settings);
		const now = settings.activeModels();
		const changed = [...folders.filter(folder => !now.includes(folder)), ...now.filter(folder => !folders.includes(folder))];
		folders = now;
		if (changed.length) engine.invalidate(changed);
	});
	const translation = new Translation(settings, models, engine);
	const speech = new SpeechExtension();
	const panel = new TranslatorPanel(context, settings, translation, speech);
	const preview = new TranslationPreview();
	context.subscriptions.push(log, settings, models, speech, settingsChanged, panel.register(), preview.register(), new TextCommands(translation, panel, preview).register(), { dispose: () => engine.release() });
	// For other extensions: begins downloading a model of the catalog, gives why it does not ('' : it began)
	context.subscriptions.push(vscode.commands.registerCommand('translator.downloadModel', key => models.download(String(key ?? ''))));
	return {
		/**
		 * @param {string | string[]} input
		 * @param {{ from?: string, to?: string, markdown?: boolean, signal?: AbortSignal, priority?: number }} [options] from: `auto`
		 *   by default; to: the target language of the settings by default; priority: 0 by default, what the user asks for in the
		 *   side bar goes with 1, a higher one goes first
		 * @returns {Promise<string | string[]>} in the form given; rejects with `code: 'NO_MODEL'` when no model can do the pair
		 */
		translate: async (input, options) => {
			const result = await translation.translate(Array.isArray(input) ? input.map(String) : [String(input ?? '')], options ?? {});
			return Array.isArray(input) ? result.texts : result.texts[0];
		},
		/** @returns {string} the language of a text, by its letters */
		detectLanguage: text => engine.detect(String(text ?? '')),
		/** @returns {Promise<boolean>} whether the models installed can translate a pair */
		canTranslate: async (from, to) => !!(await engine.route(from, to)),
		/** Models were added or removed. */
		onDidChangeModels: settings.onDidChange,
	};
}

export function deactivate() {}

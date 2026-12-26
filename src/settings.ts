import { App, ButtonComponent, Notice, PluginSettingTab, Setting, SettingDefinitionItem } from 'obsidian';
import { activeDownload, formatBytes, formatDownload, formatPullButton } from './qmd/models';
import type QmdPlugin from './main';
import { DEFAULT_SETTINGS, QmdSettings } from './types';
import { FolderPicker } from './ui/folder-picker';

/** Settings that change which qmd runs or how: the server is restarted after them. */
const RECONFIGURE = new Set<string>(['projectDir', 'qmdBinaryPath', 'serverEnabled', 'serverPort']);
/** Settings that other rows' visibility depends on. */
const TOGGLES_ROWS = new Set<string>(['dailyRefresh', 'serverEnabled', 'deepRerank']);

export class QmdSettingTab extends PluginSettingTab {
	constructor(app: App, private plugin: QmdPlugin) {
		super(app, plugin);
	}

	getControlValue(key: string): unknown {
		const value = this.plugin.settings[key as keyof QmdSettings];
		// Dropdowns and text-backed optional numbers hold strings.
		if (key === 'dailyHour') return String(value);
		if (key === 'deepTimeoutMinutes') return value === null || value === undefined ? '' : String(value);
		return value;
	}

	async setControlValue(key: string, value: unknown): Promise<void> {
		const { plugin } = this;
		const settings = plugin.settings as unknown as Record<string, unknown>;
		const fallback = DEFAULT_SETTINGS[key as keyof QmdSettings];
		if (key === 'deepTimeoutMinutes') {
			const text = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
			plugin.settings.deepTimeoutMinutes = text === '' ? null : Number(text);
		} else if (typeof fallback === 'number') settings[key] = Number(value);
		else if (typeof value === 'string') settings[key] = value.trim();
		else settings[key] = value;

		if (key === 'relatedResults') plugin.search.invalidate();
		await plugin.saveSettings(RECONFIGURE.has(key));
		if (TOGGLES_ROWS.has(key)) this.refreshDomState();
	}

	getSettingDefinitions(): SettingDefinitionItem[] {
		const { plugin } = this;
		const s = () => plugin.settings;
		const hours: Record<string, string> = {};
		for (let hour = 0; hour < 24; hour++) hours[String(hour)] = `${String(hour).padStart(2, '0')}:00`;

		return [
			{
				type: 'group',
				heading: 'Index',
				items: [
					{
						name: 'Index location',
						desc: 'Folder that contains .qmd. Empty: the vault root.',
						control: { type: 'text', key: 'projectDir', placeholder: plugin.vaultPath },
					},
					{
						name: 'Index status',
						render: (setting) => this.renderIndexStatus(setting),
					},
					{
						name: 'Path to qmd',
						desc: 'Empty: find it automatically.',
						control: { type: 'text', key: 'qmdBinaryPath', placeholder: 'Auto-detect' },
					},
					{
						name: 'Other ignore rules',
						desc: `From index.yml, left as they are: ${plugin.config.otherPatterns.join(', ')}`,
						visible: () => plugin.config.otherPatterns.length > 0,
						searchable: false,
					},
				],
			},
			{
				type: 'list',
				heading: 'Excluded folders',
				emptyState: 'All folders are indexed.',
				addItem: {
					name: 'Exclude a folder',
					action: () => {
						const folders = this.app.vault.getAllFolders().filter((folder) => plugin.config.canExclude(folder.path));
						new FolderPicker(this.app, folders, (path) => plugin.excludeFolder(path)).open();
					},
				},
				onDelete: (index) => plugin.includeFolder(plugin.config.folders[index]),
				items: plugin.config.folders.map((folder) => ({
					name: folder,
					desc: this.app.vault.getFolderByPath(folder) ? '' : 'Not in the vault.',
					searchable: false,
				})),
			},
			{
				type: 'group',
				heading: 'Refresh',
				items: [
					{
						name: 'Update index now',
						render: (setting) => this.renderUpdateNow(setting),
					},
					{
						name: 'Purge removed notes',
						desc: 'Deletes text and vectors of unindexed notes and restarts the server.',
						render: (setting) => this.renderPurge(setting),
					},
					{
						name: 'Refresh at startup',
						desc: 'Runs "qmd update" about 20 seconds after Obsidian starts.',
						control: { type: 'toggle', key: 'refreshOnLaunch' },
					},
					{
						name: 'Refresh daily',
						desc: 'Once a day, at the first chance after the hour below.',
						control: { type: 'toggle', key: 'dailyRefresh' },
					},
					{
						name: 'Daily refresh hour',
						control: { type: 'dropdown', key: 'dailyHour', options: hours },
						visible: () => s().dailyRefresh,
					},
					{
						name: 'Embed changed notes',
						desc: 'Runs "qmd embed" after an update, so changed notes are found by meaning too.',
						control: { type: 'toggle', key: 'embedOnRefresh' },
					},
				],
			},
			{
				type: 'group',
				heading: 'Server',
				items: [
					{
						name: 'Keep a qmd server running',
						desc: 'Keeps the models loaded, so a search takes under a second. Off: keyword search only.',
						control: { type: 'toggle', key: 'serverEnabled' },
					},
					{
						name: 'Server status',
						render: (setting) => this.renderServerStatus(setting),
						visible: () => s().serverEnabled,
						searchable: false,
					},
					{
						name: 'Port',
						desc: 'First port to try. If it is taken, the next five are tried.',
						control: {
							type: 'number',
							key: 'serverPort',
							step: 1,
							validate: (port) =>
								Number.isInteger(port) && port >= 1024 && port <= 65530 ? undefined : 'Use a port from 1024 to 65530.',
						},
						visible: () => s().serverEnabled,
					},
				],
			},
			{
				type: 'group',
				heading: 'Search',
				items: [
					{
						name: 'Search results',
						control: { type: 'slider', key: 'maxResults', min: 5, max: 40, step: 5 },
					},
					{
						name: 'Related notes shown',
						control: { type: 'slider', key: 'relatedResults', min: 3, max: 30, step: 1 },
					},
					{
						name: 'Hover preview delay',
						desc: 'How long to rest on a result in the sidebar before its preview opens. With the modifier key held it opens at once.',
						control: {
							type: 'slider',
							key: 'hoverDelayMs',
							min: 0,
							max: 5000,
							step: 250,
							displayFormat: (ms) => `${ms / 1000}s`,
						},
					},
					{
						name: 'Rerank deep search',
						desc: 'Let the LLM reorder deep-search results. Can take minutes without a GPU.',
						control: { type: 'toggle', key: 'deepRerank' },
					},
					{
						name: 'Rerank candidates',
						desc: 'How many results the reranker reads. Fewer is faster.',
						control: { type: 'slider', key: 'candidateLimit', min: 5, max: 40, step: 5 },
						visible: () => s().deepRerank,
					},
					{
						name: 'Deep search timeout',
						desc: 'Minutes to wait before stopping a deep search. Empty: 10 (20 with rerank). 0: no limit.',
						control: {
							type: 'text',
							key: 'deepTimeoutMinutes',
							placeholder: '10 (20 with rerank)',
							validate: (raw) => {
								const text = raw.trim();
								if (!text) return undefined;
								const minutes = Number(text);
								return /^\d+$/.test(text) && minutes <= 1440
									? undefined
									: 'Use a whole number from 0 to 1440, or leave empty for the default.';
							},
						},
					},
					{
						name: 'Search models',
						render: (setting) => this.renderModels(setting),
					},
				],
			},
		];
	}

	private renderIndexStatus(setting: Setting): () => void {
		const { plugin } = this;
		const win = setting.settingEl.win;
		let controller: AbortController | undefined;
		const check = async () => {
			controller?.abort();
			controller = new AbortController();
			const { signal } = controller;
			setting.setDesc('Checking…');
			const status = await plugin.checkIndex(signal);
			if (signal.aborted || !setting.settingEl.isConnected) return;
			plugin.config.reload();
			if (signal.aborted || !setting.settingEl.isConnected) return;
			if (!status) {
				setting.setDesc(plugin.runner.problem ?? plugin.runner.checkError ?? 'Could not check the index.');
				setting.settingEl.addClass('qmd-settings-error');
				return;
			}
			setting.settingEl.removeClass('qmd-settings-error');
			void plugin.server.start(); // no-op when it already runs; starts it once a problem is fixed
			const pending = status.pending ? `, ${status.pending} waiting for embedding` : '';
			const orphaned = status.orphaned ? `, ${status.orphaned} orphaned` : '';
			setting.setDesc(
				`${status.indexPath}: ${status.docs} notes, ${status.vectors} vectors${pending}${orphaned}. Updated ${status.updated || 'never'}.`
			);
		};
		setting.addButton((btn) => btn.setButtonText('Check').onClick(() => void check()));
		const cleanup = () => {
			controller?.abort();
			win.removeEventListener('pagehide', cleanup);
		};
		win.addEventListener('pagehide', cleanup, { once: true });
		void check();
		return cleanup;
	}

	private renderUpdateNow(setting: Setting): () => void {
		const { plugin } = this;
		let button: ButtonComponent | undefined;
		const describe = () => {
			const { lastIndexRun } = plugin.settings;
			const last = lastIndexRun ? new Date(lastIndexRun).toLocaleString() : 'never';
			const { state, message } = plugin.indexer;
			const busy = state !== 'idle' && state !== 'error';
			button?.setDisabled(busy).setButtonText(busy ? 'Updating…' : 'Update now');
			setting.setDesc(busy ? `Index job in progress (${state})…` : `Last refresh: ${last}${message ? ` (${message})` : ''}.`);
		};
		setting.addButton((btn) => {
			button = btn;
			btn.onClick(() => plugin.updateIndex());
		});
		return this.watch(setting, (refresh) => plugin.indexer.onChange(refresh), describe);
	}

	/** A detached settings row can outlive its window even when the tab remains registered. */
	private watch(setting: Setting, listen: (refresh: () => void) => () => void,
		describe: () => void, poll?: () => boolean): () => void {
		const win = setting.settingEl.win;
		let timer: number | undefined;
		const refresh = () => {
			if (!setting.settingEl.isConnected) cleanup();
			else describe();
		};
		const off = listen(refresh);
		const cleanup = () => {
			if (timer !== undefined) win.clearInterval(timer);
			win.removeEventListener('pagehide', cleanup);
			off();
		};
		win.addEventListener('pagehide', cleanup, { once: true });
		if (poll) timer = win.setInterval(() => {
			if (!setting.settingEl.isConnected || poll()) refresh();
		}, 1000);
		describe();
		return cleanup;
	}

	private renderPurge(setting: Setting): void {
		const { plugin } = this;
		setting.addButton((btn) =>
			btn
				.setButtonText('Purge')
				.setDestructive()
				.onClick(async () => {
					btn.setDisabled(true).setButtonText('Purging…');
					await plugin.indexer.purge();
					if (!setting.settingEl.isConnected) return;
					btn.setDisabled(false).setButtonText('Purge');
					const failed = plugin.indexer.state === 'error';
					new Notice(failed ? `Purge failed: ${plugin.indexer.message}` : 'Removed notes purged.', failed ? 10000 : 4000);
					this.update(); // re-runs the index status check
				})
		);
	}

	private renderModels(setting: Setting): () => void {
		const { models } = this.plugin;
		let button: ButtonComponent | null = null;
		const describe = () => {
			const pulling = models.state === 'pulling';
			const allStates = models.states(models.allModels());
			button?.setDisabled(pulling).setButtonText(formatPullButton(allStates, pulling));
			if (models.busy) {
				const active = activeDownload(allStates);
				setting.setDesc(active ? `${formatDownload(active)}…` : 'Checking the models…');
				return;
			}
			const missing = allStates.filter((state) => !state.present);
			const failed = models.state === 'error' ? ` Last download failed: ${models.message}` : '';
			if (missing.length === 0) {
				setting.setDesc(`Downloaded to ${models.dir}.${failed}`);
				return;
			}
			const list = missing
				.map(({ spec }) => (spec.totalBytes ? `${spec.label} (${formatBytes(spec.totalBytes)})` : spec.label))
				.join(', ');
			const action = missing.length === 1 ? 'download it now' : 'download them now';
			setting.setDesc(
				`Not downloaded yet: ${list}. Deep search downloads what it needs the first time, or ${action}.${failed}`
			);
		};
		setting.addButton((btn) => {
			button = btn;
			btn.onClick(async () => {
				const hadMissing = models.states(models.allModels()).some((state) => !state.present);
				await models.pull();
				if (!setting.settingEl.isConnected) return;
				const failed = models.state === 'error';
				const ok = hadMissing ? 'Models downloaded.' : 'Models checked.';
				new Notice(failed ? `Model download failed: ${models.message}` : ok, failed ? 10000 : 4000);
			});
		});
		return this.watch(setting, (refresh) => models.onChange(refresh), describe, () => models.busy);
	}

	private renderServerStatus(setting: Setting): () => void {
		const { server } = this.plugin;
		const log = setting.infoEl.createEl('details', { cls: 'qmd-settings-log' });
		log.createEl('summary', { text: 'Server log' });
		const logText = log.createEl('pre');
		const describe = () => {
			setting.setDesc(server.state === 'ready' ? `Running on port ${server.port}.` : `Server ${server.state}.`);
			logText.setText(server.log.join('\n'));
			log.toggle(server.log.length > 0);
		};
		setting.addButton((btn) =>
			btn.setButtonText('Restart').onClick(async () => {
				btn.setDisabled(true);
				await this.plugin.restartServer();
				if (setting.settingEl.isConnected) btn.setDisabled(false);
			})
		);
		return this.watch(setting, (refresh) => server.onChange(refresh), describe);
	}
}

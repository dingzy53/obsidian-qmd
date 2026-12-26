import { debounce, FileSystemAdapter, Menu, Notice, Plugin, setTooltip, TAbstractFile, TFolder } from 'obsidian';
import { QmdConfig } from './qmd/config';
import { QmdIndexer } from './qmd/indexer';
import { QmdModels } from './qmd/models';
import { QmdRunner } from './qmd/runner';
import { QmdSearch } from './qmd/search';
import { QmdServer, type ManagedServerRecord } from './qmd/server';
import { QmdSettingTab } from './settings';
import { HISTORY_SIZE, QmdSettings, readSettings } from './types';
import { QmdRelatedView, VIEW_TYPE_RELATED } from './ui/related-view';
import { HOVER_SOURCE } from './ui/result-list';
import { ExcerptCache } from './ui/snippet';
import { QmdSearchModal } from './ui/search-modal';
import { QmdSearchView, VIEW_TYPE_SEARCH } from './ui/search-view';

const SERVER_STORAGE_KEY = 'qmd-vault-search-server';

function isServerRecord(value: unknown): value is ManagedServerRecord {
	if (!value || typeof value !== 'object') return false;
	const r = value as Partial<ManagedServerRecord>;
	return typeof r.pid === 'number' && typeof r.port === 'number' && typeof r.projectDir === 'string';
}

export default class QmdPlugin extends Plugin {
	readonly excerpts = new ExcerptCache();
	settings: QmdSettings = readSettings(null);
	private saving = Promise.resolve();
	vaultPath = '';
	runner!: QmdRunner;
	config!: QmdConfig;
	server!: QmdServer;
	models!: QmdModels;
	search!: QmdSearch;
	indexer!: QmdIndexer;

	private statusDot: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	private unloaded = false;
	private configCheck: AbortController | null = null;
	private closing: Promise<void> | null = null;
	private reconfigure = debounce(() => void this.applyConfig(), 1000, true);
	// Several folders changed in a row make one `qmd update`.
	private reindex = debounce(() => void this.applyExclusions(), 2000, true);

	async onload(): Promise<void> {
		await this.loadSettings();
		if (this.unloaded) return;

		const adapter = this.app.vault.adapter;
		this.vaultPath = adapter instanceof FileSystemAdapter ? adapter.getBasePath() : '';
		const getSettings = () => this.settings;
		this.runner = new QmdRunner(getSettings, this.vaultPath);
		this.config = new QmdConfig(this.runner, this.vaultPath);
		this.config.reload();
		this.server = new QmdServer(this.runner, getSettings, {
			load: () => {
				const raw: unknown = this.app.loadLocalStorage(SERVER_STORAGE_KEY);
				return isServerRecord(raw) ? raw : null;
			},
			save: (record) => this.app.saveLocalStorage(SERVER_STORAGE_KEY, record),
		}, () => this.models.canWarmUp());
		this.models = new QmdModels(this.runner, () => this.config.models, getSettings);
		this.search = new QmdSearch(this.app, this.runner, this.server, this.config, this.models, getSettings, this.vaultPath);
		this.indexer = new QmdIndexer(this.runner, this.server, this.search, getSettings, () => this.saveSettings(), this.models);

		this.registerView(VIEW_TYPE_SEARCH, (leaf) => new QmdSearchView(leaf, this));
		this.registerView(VIEW_TYPE_RELATED, (leaf) => new QmdRelatedView(leaf, this));
		this.registerHoverLinkSource(HOVER_SOURCE, { display: 'Vault search (qmd)', defaultMod: false });

		this.addRibbonIcon('sparkles', 'Open search panel', () => void this.openSearchView());

		this.addCommand({
			id: 'search',
			name: 'Search',
			callback: () => new QmdSearchModal(this).open(),
		});
		this.addCommand({
			id: 'open-search-panel',
			name: 'Open search panel',
			callback: () => void this.openSearchView(),
		});
		this.addCommand({
			id: 'open-related-notes',
			name: 'Open related notes',
			callback: () =>
				void this.app.workspace.ensureSideLeaf(VIEW_TYPE_RELATED, 'right', { active: true, reveal: true }),
		});
		this.addCommand({
			id: 'search-selection',
			name: 'Search selected text',
			editorCheckCallback: (checking, editor) => {
				const selection = editor.getSelection().trim();
				if (!selection) return false;
				if (!checking) void this.openSearchView(selection);
				return true;
			},
		});
		this.addCommand({
			id: 'update-index',
			name: 'Update index now',
			callback: () => void this.updateIndex(),
		});
		this.addCommand({
			id: 'restart-server',
			name: 'Restart qmd server',
			callback: () => void this.restartServer(),
		});

		const settingTab = new QmdSettingTab(this.app, this);
		this.addSettingTab(settingTab);
		this.register(this.config.onChange(() => settingTab.update()));
		// The tab keeps its rows until update(), and a folder's children move after its rename event.
		const refreshTab = debounce(() => settingTab.update(), 500, true);
		this.register(() => refreshTab.cancel());
		const folderChanged = (file: TAbstractFile) => {
			if (file instanceof TFolder && this.config.folders.length > 0) refreshTab();
		};

		this.registerEvent(
			this.app.workspace.on('file-menu', (menu, file) => {
				if (!(file instanceof TFolder) || file.isRoot()) return;
				const excluded = this.config.isExcluded(file.path);
				if (!excluded && !this.config.canExclude(file.path)) return;
				menu.addItem((item) =>
					item
						.setTitle(excluded ? 'Include in qmd index' : 'Exclude from qmd index')
						.setIcon(excluded ? 'eye' : 'eye-off')
						.onClick(() => (excluded ? this.includeFolder(file.path) : this.excludeFolder(file.path)))
				);
			})
		);
		this.registerEvent(
			this.app.vault.on('rename', (file, oldPath) => {
				if (file instanceof TFolder) this.editConfig(() => this.config.rename(oldPath, file.path));
				folderChanged(file);
			})
		);
		this.registerEvent(this.app.vault.on('delete', folderChanged));

		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass('qmd-statusbar', 'mod-clickable');
		this.statusEl.setAttribute('role', 'button');
		this.statusEl.setAttribute('tabindex', '0');
		this.statusDot = this.statusEl.createSpan({ cls: 'qmd-status-dot' });
		this.statusEl.createSpan({ text: 'qmd' });
		this.registerDomEvent(this.statusEl, 'click', (evt) => this.showStatusMenu(evt));
		this.registerDomEvent(this.statusEl, 'keydown', (evt) => {
			if (evt.key === 'Enter' || evt.key === ' ') {
				evt.preventDefault();
				this.showStatusMenu();
			}
		});
		this.register(this.server.onChange(() => this.refreshStatus()));
		this.register(this.indexer.onChange(() => this.refreshStatus()));
		this.refreshStatus();

		this.registerEvent(this.app.workspace.on('quit', (tasks) => tasks.add(() => this.shutdown())));
		this.app.workspace.onLayoutReady(() => {
			if (this.unloaded) return;
			// `create` also fires for every existing file while the vault loads.
			this.registerEvent(this.app.vault.on('create', folderChanged));
			void this.start();
		});
	}

	onunload(): void {
		void this.shutdown();
	}

	private shutdown(): Promise<void> {
		if (this.closing) return this.closing;
		this.unloaded = true;
		this.configCheck?.abort();
		this.reconfigure.cancel();
		this.reindex.cancel();
		this.excerpts.dispose();
		if (!this.server) return Promise.resolve(); // disabled while onload() was still reading the settings
		this.indexer.abort();
		this.models.stop();
		this.closing = Promise.all([this.server.dispose(), this.runner.dispose()]).then(() => undefined);
		return this.closing;
	}

	private async start(): Promise<void> {
		await this.runner.verify();
		if (this.unloaded) return;
		this.refreshStatus();
		if (this.runner.problem) new Notice(`qmd: ${this.runner.problem}`, 10000);
		void this.server.start();
		this.indexer.schedule(this);
	}

	/** The index location, binary or server settings changed: check again and restart the server. */
	private async applyConfig(): Promise<void> {
		if (this.unloaded) return;
		this.configCheck?.abort();
		const check = this.configCheck = new AbortController();
		this.runner.resetBinary();
		this.search.invalidate();
		await this.server.stop();
		if (check.signal.aborted) return;
		await this.checkIndex(check.signal);
		if (!check.signal.aborted) await this.server.start();
	}

	async checkIndex(signal?: AbortSignal) {
		if (this.unloaded || signal?.aborted) return null;
		const status = await this.runner.verify(signal);
		if (this.unloaded || signal?.aborted) return null;
		if (!this.runner.problem) this.indexer.clearError();
		this.refreshStatus();
		return status;
	}

	async loadSettings(): Promise<void> {
		this.settings = readSettings(await this.loadData());
	}

	async saveSettings(reconfigure = false): Promise<void> {
		if (reconfigure) this.configCheck?.abort();
		const snapshot = readSettings(this.settings);
		this.saving = this.saving.then(() => this.saveData(snapshot)).catch((error: unknown) => {
			console.error('[qmd-vault-search] Could not save preferences.', error);
			if (!this.unloaded) new Notice('Could not save search preferences.');
		});
		await this.saving;
		if (reconfigure && !this.unloaded) this.reconfigure();
	}

	/** Put a query at the top of the recent-searches list. */
	remember(query: string): void {
		const text = query.trim();
		if (!text || this.settings.history[0] === text) return;
		this.settings.history = [text, ...this.settings.history.filter((q) => q !== text)].slice(0, HISTORY_SIZE);
		void this.saveSettings();
	}

	async openSearchView(query?: string): Promise<void> {
		const leaf = await this.app.workspace.ensureSideLeaf(VIEW_TYPE_SEARCH, 'right', { active: true, reveal: true });
		if (!(leaf.view instanceof QmdSearchView)) return;
		if (query && leaf.view.pane) leaf.view.pane.setQuery(query, leaf.view.pane.folder);
		leaf.view.focusInput();
	}

	excludeFolder(folder: string): void {
		this.changeExclusions(() => this.config.exclude(folder));
	}

	includeFolder(folder: string): void {
		this.changeExclusions(() => this.config.include(folder));
	}

	private changeExclusions(edit: () => void): void {
		// Removals from an earlier refresh are not part of this change; a running one's may be.
		if (this.indexer.state === 'idle') this.indexer.takeRemoved();
		if (this.editConfig(edit)) this.reindex();
	}

	private editConfig(edit: () => void): boolean {
		try {
			edit();
			return true;
		} catch (e) {
			new Notice(`Could not change index.yml: ${e instanceof Error ? e.message : String(e)}`, 10000);
			return false;
		}
	}

	private async applyExclusions(): Promise<void> {
		await this.indexer.rerun();
		if (this.unloaded) return;
		const removed = this.indexer.takeRemoved();
		if (this.indexer.state === 'error') new Notice(`Index refresh failed: ${this.indexer.message}`, 10000);
		else if (removed > 0) {
			const notes = removed === 1 ? '1 note' : `${removed} notes`;
			new Notice(`${notes} removed from search. Their text stays in the index until you purge it in settings.`, 8000);
		}
	}

	async updateIndex(): Promise<void> {
		// The user may have fixed the problem outside Obsidian (installed qmd, added a collection).
		if (this.runner.problem) {
			await this.checkIndex();
			if (this.unloaded) return;
			if (!this.runner.problem) void this.server.start();
		}
		await this.indexer.run();
		if (this.unloaded) return;
		this.search.invalidate();
		const failed = this.indexer.state === 'error';
		new Notice(`Index ${failed ? 'refresh failed: ' : 'refreshed: '}${this.indexer.message}`, failed ? 10000 : 4000);
	}

	async restartServer(): Promise<void> {
		await this.checkIndex();
		if (this.unloaded) return;
		this.search.invalidate();
		await this.server.restart();
	}

	refreshStatus(): void {
		if (!this.statusEl || !this.statusDot) return;
		let cls = 'is-off';
		let text = 'Server off: keyword search only';
		if (this.runner.problem) {
			cls = 'is-error';
			text = this.runner.problem;
		} else if (this.indexer.state === 'updating' || this.indexer.state === 'embedding') {
			cls = 'is-busy';
			text = this.indexer.state === 'updating' ? 'Updating index…' : 'Embedding changed notes…';
		} else if (this.indexer.state === 'purging') {
			cls = 'is-busy';
			text = 'Purging removed notes…';
		} else if (this.indexer.state === 'error') {
			cls = 'is-error';
			text = `Index refresh failed: ${this.indexer.message}`;
		} else if (this.server.state === 'ready') {
			cls = 'is-ready';
			text = `Ready (server on port ${this.server.port})`;
		} else if (this.server.state === 'starting') {
			cls = 'is-busy';
			text = 'Starting server…';
		} else if (this.server.state === 'failed') {
			cls = 'is-error';
			text = 'Server failed to start: keyword search only';
		}
		const lastRun = this.settings.lastIndexRun
			? `\nIndex refreshed ${new Date(this.settings.lastIndexRun).toLocaleString()}`
			: '';
		this.statusDot.className = `qmd-status-dot ${cls}`;
		setTooltip(this.statusEl, `qmd: ${text}${lastRun}`, { placement: 'top' });
	}

	private showStatusMenu(evt?: MouseEvent): void {
		const menu = new Menu();
		menu.addItem((item) =>
			item.setTitle('Update index now').setIcon('refresh-cw').onClick(() => void this.updateIndex())
		);
		menu.addItem((item) =>
			item.setTitle('Restart qmd server').setIcon('rotate-ccw').onClick(() => void this.restartServer())
		);
		menu.addItem((item) =>
			item.setTitle('Settings').setIcon('settings').onClick(() => {
				const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
				setting?.open();
				setting?.openTabById(this.manifest.id);
			})
		);
		if (evt) {
			menu.showAtMouseEvent(evt);
		} else if (this.statusEl) {
			const rect = this.statusEl.getBoundingClientRect();
			menu.showAtPosition({ x: rect.left, y: rect.top });
		}
	}
}

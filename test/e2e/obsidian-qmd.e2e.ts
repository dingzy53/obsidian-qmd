import { browser, expect } from '@wdio/globals';
import { describe, it } from 'mocha';

describe('QMD Vault Search E2E', function () {
	it('loads the qmd-vault-search plugin cleanly', async function () {
		const enabled = await browser.executeObsidian(({ app }) => {
			const plugins = (app as unknown as { plugins: { enabledPlugins: Set<string> } }).plugins;
			return plugins.enabledPlugins.has('qmd-vault-search');
		});
		expect(enabled).toBe(true);
	});

	it('opens the search modal via command', async function () {
		await browser.executeObsidianCommand('qmd-vault-search:search');

		await browser.waitUntil(
			async () => browser.execute(() => Boolean(document.querySelector('.modal-container .modal input'))),
			{ timeout: 10000, timeoutMsg: 'Expected QMD search modal to open' },
		);

		const controls = await browser.execute(() => {
			const modal = document.querySelector('.qmd-modal');
			return [
				modal?.querySelector('.qmd-query')?.getAttribute('aria-label'),
				modal?.querySelector('.qmd-folder')?.getAttribute('aria-label'),
				modal?.querySelector('button.qmd-deep-btn')?.getAttribute('aria-label'),
				modal?.querySelector('.qmd-status-text')?.getAttribute('role'),
			];
		});
		expect(controls).toEqual([
			'Search notes',
			'Filter by folder',
			// Obsidian's setTooltip replaces the icon button's aria-label with the full hint.
			'Deep search: expand the query with the LLM (slow). Shift+Enter',
			'status',
		]);

		await browser.execute(() => {
			const closeBtn = document.querySelector<HTMLElement>('.modal-container .modal-close-button');
			closeBtn?.click();
		});
	});

	it('opens the search and related notes sidebar views', async function () {
		await browser.executeObsidianCommand('qmd-vault-search:open-search-panel');
		await browser.executeObsidianCommand('qmd-vault-search:open-related-notes');

		await browser.waitUntil(
			async () =>
				browser.executeObsidian(({ app }) => {
					return (
						app.workspace.getLeavesOfType('qmd-vault-search-view').length > 0 &&
						app.workspace.getLeavesOfType('qmd-vault-related-view').length > 0
					);
				}),
			{ timeout: 10000, timeoutMsg: 'Expected QMD sidebar leaves to open' },
		);
	});
});

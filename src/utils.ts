import { App, Editor, EditorRange, MarkdownView, PaneType, TFile } from 'obsidian';

/** Obsidian's own flash highlight, which the public Editor type does not declare. */
type FlashingEditor = Editor & {
	addHighlights?: (ranges: EditorRange[], cls: string, removePrevious: boolean, scroll: boolean) => void;
	removeHighlights?: (cls: string) => void;
};

const flashes = new WeakMap<Editor, { win: Window; timer: number }>();

function recentNote(app: App): MarkdownView | null {
	const view = app.workspace.getActiveViewOfType(MarkdownView)
		?? app.workspace.getMostRecentLeaf(app.workspace.rootSplit)?.view;
	return view instanceof MarkdownView ? view : null;
}

/**
 * Open a note at the matched lines (0-based) and flash them, the way core search does.
 */
export async function openAtMatch(
	app: App,
	file: TFile,
	matchLine: number,
	endLine: number,
	pane: PaneType | boolean
): Promise<void> {
	const leaf = app.workspace.getLeaf(pane);
	await leaf.openFile(file, { active: true, eState: { line: Math.max(0, matchLine) } });

	const view = leaf.view;
	if (!(view instanceof MarkdownView) || view.file !== file || view.getMode() !== 'source') return;
	const editor: FlashingEditor = view.editor;
	const from = Math.max(0, Math.min(matchLine, editor.lastLine()));
	const to = Math.min(Math.max(endLine, from), editor.lastLine());
	const range: EditorRange = { from: { line: from, ch: 0 }, to: { line: to, ch: editor.getLine(to).length } };

	editor.setCursor(range.from);
	editor.scrollIntoView(range, true);
	if (editor.addHighlights && editor.removeHighlights) {
		const previous = flashes.get(editor);
		if (previous) previous.win.clearTimeout(previous.timer);
		editor.addHighlights([range], 'is-flashing', true, true);
		const win = view.containerEl.win;
		const timer = win.setTimeout(() => {
			flashes.delete(editor);
			editor.removeHighlights?.('is-flashing');
		}, 2000);
		flashes.set(editor, { win, timer });
	}
}

/** A link to `file` in the format the vault is configured to use. */
export function linkTo(app: App, file: TFile): string {
	return app.fileManager.generateMarkdownLink(file, recentNote(app)?.file?.path ?? app.workspace.getActiveFile()?.path ?? '');
}

/** Insert text at the cursor of the note the user was last working in. */
export function insertIntoEditor(app: App, text: string): boolean {
	const view = recentNote(app);
	if (!view?.file || view.getMode() !== 'source') return false;
	view.editor.replaceSelection(text);
	return true;
}

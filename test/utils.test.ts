import { type App, MarkdownView, TFile } from "obsidian";
import { afterEach, expect, it, vi } from "vitest";
import { insertIntoEditor, openAtMatch } from "../src/utils";

function workspace(mode: "source" | "preview") {
	const file = new TFile();
	const editor = {
		replaceSelection: vi.fn(), lastLine: () => 2, getLine: () => "text",
		setCursor: vi.fn(), scrollIntoView: vi.fn(), addHighlights: vi.fn(), removeHighlights: vi.fn(),
	};
	const view = Object.assign(Object.create(MarkdownView.prototype) as MarkdownView, {
		editor, file, getMode: () => mode, containerEl: { win: { setTimeout, clearTimeout } },
	});
	const rootSplit = {};
	const leaf = { view, openFile: vi.fn() };
	const getMostRecentLeaf = vi.fn(() => leaf);
	const app = { workspace: { rootSplit, getActiveViewOfType: () => null, getMostRecentLeaf, getLeaf: () => leaf } } as unknown as App;
	return { app, rootSplit, getMostRecentLeaf, editor, file };
}

afterEach(() => { vi.useRealTimers(); });

it("never edits a reading-mode note", () => {
	const { app, editor } = workspace("preview");
	expect(insertIntoEditor(app, "link")).toBe(false);
	expect(editor.replaceSelection).not.toHaveBeenCalled();
});

it("uses the most recent main editor while a sidebar has focus", () => {
	const { app, rootSplit, getMostRecentLeaf, editor } = workspace("source");
	expect(insertIntoEditor(app, "link")).toBe(true);
	expect(getMostRecentLeaf).toHaveBeenCalledWith(rootSplit);
	expect(editor.replaceSelection).toHaveBeenCalledWith("link");
});

it("clamps the line and keeps a fresh flash visible across rapid jumps", async () => {
	vi.useFakeTimers();
	const { app, file, editor } = workspace("source");
	await openAtMatch(app, file, -5, -1, false);
	expect(editor.setCursor).toHaveBeenCalledWith({ line: 0, ch: 0 });
	await vi.advanceTimersByTimeAsync(1000);
	await openAtMatch(app, file, 9, 12, false);
	await vi.advanceTimersByTimeAsync(1000);
	expect(editor.removeHighlights).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1000);
	expect(editor.removeHighlights).toHaveBeenCalledOnce();
});

// @vitest-environment jsdom
import type { App, TFile } from "obsidian";
import { beforeEach, expect, it, vi } from "vitest";
import { ExcerptCache } from "../src/ui/snippet";

const mocks = vi.hoisted(() => ({
	load: vi.fn(), unload: vi.fn(), math: vi.fn(), render: vi.fn(), finish: vi.fn(),
}));
vi.mock("obsidian", () => ({
	Component: class {
		load = mocks.load;
		unload = mocks.unload;
	},
	MarkdownRenderer: { render: mocks.render },
	loadMathJax: mocks.math,
	finishRenderMath: mocks.finish,
}));

const app = {} as App;
const file = { path: "note.md", stat: { mtime: 1 } } as TFile;
const excerpt = { markdown: "$x$", startLine: 2, endLine: 4, matchLine: 3, heading: "" };
const doc = globalThis.document;
beforeEach(() => {
	vi.clearAllMocks();
	mocks.math.mockResolvedValue(undefined);
	mocks.render.mockImplementation((_app, text: string, node: HTMLElement) => {
		node.textContent = text;
	});
});

it("disposes render children immediately and imports fresh copies in each window", async () => {
	const cache = new ExcerptCache();
	const rendered = await cache.render(app, file, excerpt, doc);
	expect(rendered?.textContent).toBe("$x$");
	expect(mocks.unload).toHaveBeenCalledOnce();
	rendered?.replaceChildren();
	const other = doc.implementation.createHTMLDocument("");
	const cached = await cache.render(app, file, excerpt, other);
	expect(cached?.ownerDocument).toBe(other);
	expect(cached?.textContent).toBe("$x$");
	expect(mocks.render).toHaveBeenCalledOnce();
	cache.dispose();
	expect(cache.get(file, excerpt, doc)).toBeNull();
});

it("retries failed math startup and always unloads a failed Markdown component", async () => {
	const cache = new ExcerptCache();
	mocks.math.mockRejectedValueOnce(new Error("unavailable"));
	await expect(cache.render(app, file, excerpt, doc)).rejects.toThrow("unavailable");
	mocks.render.mockRejectedValueOnce(new Error("render failed"));
	await expect(cache.render(app, file, excerpt, doc)).rejects.toThrow("render failed");
	expect(mocks.math).toHaveBeenCalledTimes(2);
	expect(mocks.unload).toHaveBeenCalledOnce();
});

it("drops late results and releases the active child on unload", async () => {
	const cache = new ExcerptCache();
	let finish!: () => void;
	mocks.render.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
	const pending = cache.render(app, file, { ...excerpt, markdown: "text" }, doc);
	cache.dispose();
	expect(mocks.unload).toHaveBeenCalledOnce();
	finish();
	await expect(pending).resolves.toBeNull();
	expect(mocks.unload).toHaveBeenCalledOnce();
	expect(cache.get(file, excerpt, doc)).toBeNull();
});

// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import type { App, Setting } from "obsidian";
import type QmdPlugin from "../src/main";
import { QmdSettingTab } from "../src/settings";

interface Rows {
	renderIndexStatus(setting: Setting): () => void;
	renderModels(setting: Setting): () => void;
}

function scope(plugin: Partial<QmdPlugin>) {
	const frame = document.body.appendChild(document.createElement("iframe"));
	const win = frame.contentWindow;
	if (!win) throw new Error("no settings window");
	const settingEl = Object.assign(win.document.body.appendChild(win.document.createElement("div")), { win });
	const setting = { settingEl, setDesc: vi.fn(), addButton: vi.fn() };
	const rows = new QmdSettingTab({} as App, plugin as QmdPlugin) as unknown as Rows;
	return { setting: setting as unknown as Setting, rows, win, describe: setting.setDesc };
}

afterEach(() => {
	document.body.replaceChildren();
	vi.restoreAllMocks();
});

it("aborts a settings verification on pagehide and ignores its late answer", async () => {
	let resolve!: (value: null) => void;
	const checkIndex = vi.fn((_signal?: AbortSignal) => new Promise<null>((done) => { resolve = done; }));
	const { rows, setting, win, describe } = scope({ checkIndex });
	const cleanup = rows.renderIndexStatus(setting);
	win.dispatchEvent(new Event("pagehide"));
	expect(checkIndex.mock.calls[0][0]?.aborted).toBe(true);
	resolve(null);
	await Promise.resolve();
	expect(describe).toHaveBeenCalledTimes(1);
	cleanup();
});

it("removes the model timer and listener from the same pop-out that created them", () => {
	const off = vi.fn();
	const models = { states: () => [], allModels: () => [], dir: "/models", onChange: () => off };
	const { rows, setting, win } = scope({ models: models as unknown as QmdPlugin["models"] });
	const clear = vi.spyOn(win, "clearInterval");
	rows.renderModels(setting);
	win.dispatchEvent(new Event("pagehide"));
	expect(clear).toHaveBeenCalledOnce();
	expect(off).toHaveBeenCalledOnce();
});

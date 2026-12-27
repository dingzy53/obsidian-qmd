import type { App, PluginManifest } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QmdPlugin from "../src/main";
import { DEFAULT_SETTINGS, readSettings, type QmdSettings } from "../src/types";
import { advance, FakeQmd, setupFakes, teardownFakes } from "./fake-qmd";

let qmd: FakeQmd;
let plugin: QmdPlugin;
let schedule: ReturnType<typeof vi.fn>;
const stops = { runner: vi.fn(), models: vi.fn(), indexer: vi.fn() };
const verify = vi.fn(() => new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 500)));

beforeEach(() => {
	qmd = setupFakes();
	verify.mockClear();
	Object.values(stops).forEach((stop) => stop.mockClear());
	plugin = new QmdPlugin({} as App, {} as PluginManifest);
	schedule = vi.fn();
});
afterEach(teardownFakes);

/** The parts onload() builds that starting and stopping processes needs. */
function loaded(): void {
	Object.assign(plugin, {
		runner: Object.assign(qmd, { verify, resetBinary: vi.fn(), dispose: stops.runner }),
		server: qmd.server(),
		search: { invalidate: vi.fn() },
		models: { stop: stops.models },
		indexer: { schedule, abort: stops.indexer, clearError: vi.fn() },
		saveData: () => Promise.resolve(),
	});
}

const start = () => (plugin as unknown as { start(): Promise<void> }).start();

it("validates saved ports, flags and history while preserving an unlimited timeout", () => {
	const settings = readSettings({ serverPort: 0, deepTimeoutMinutes: 0, history: ["one", 23, null, ""], dailyHour: 50, deepRerank: "false" });
	expect(settings.serverPort).toBe(DEFAULT_SETTINGS.serverPort);
	expect(settings.dailyHour).toBe(DEFAULT_SETTINGS.dailyHour);
	expect(settings.deepTimeoutMinutes).toBe(0);
	expect(settings.deepRerank).toBe(false);
	expect(settings.history).toEqual(["one"]);
});

it("saves independent snapshots in the order the user edited them", async () => {
	const writes: string[][] = [];
	plugin.saveData = async (value: QmdSettings) => {
		writes.push(value.history);
		await new Promise((resolve) => window.setTimeout(resolve, 100));
	};
	plugin.settings.history.push("first");
	const first = plugin.saveSettings();
	plugin.settings.history.push("second");
	const second = plugin.saveSettings();
	await advance(10);
	expect(writes).toEqual([["first"]]);
	await advance(200);
	await Promise.all([first, second]);
	expect(writes).toEqual([["first"], ["first", "second"]]);
});

describe("QmdPlugin unload", () => {
	it("starts the server and the schedule when it stays loaded", async () => {
		loaded();
		void start();
		await advance(2000);
		expect(plugin.server.state).toBe("ready");
		expect(schedule).toHaveBeenCalledOnce();
	});

	it("right after enabling, while the index check runs, starts nothing", async () => {
		loaded();
		void start();
		await advance(100);
		plugin.onunload();
		await advance(60_000);
		expect(qmd.children).toHaveLength(0);
		expect(schedule).not.toHaveBeenCalled();
	});

	it("stops everything, and signals the server before it returns", async () => {
		loaded();
		void start();
		await advance(2000);
		plugin.onunload();
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		for (const stop of Object.values(stops)) expect(stop).toHaveBeenCalledOnce();
	});

	it("shares the complete shutdown task between quit and unload", async () => {
		loaded();
		void start();
		await advance(2000);
		const quitting = (plugin as unknown as { shutdown(): Promise<void> }).shutdown();
		plugin.onunload();
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		await advance(2000);
		await quitting;
		expect(qmd.live).toHaveLength(0);
		for (const stop of Object.values(stops)) expect(stop).toHaveBeenCalledOnce();
	});

	it("applies only the latest configuration and clears a recovered status", async () => {
		loaded();
		const clear = vi.spyOn(plugin.indexer, "clearError");
		const apply = () => (plugin as unknown as { applyConfig(): Promise<void> }).applyConfig();
		const first = apply();
		await advance(100);
		const next = apply();
		await advance(2000);
		await Promise.all([first, next]);
		expect(clear).toHaveBeenCalledOnce();
		expect(qmd.children).toHaveLength(1);
	});

	it("ignores a late status check when a settings window closes", async () => {
		loaded();
		const clear = vi.spyOn(plugin.indexer, "clearError");
		const controller = new AbortController();
		const checking = plugin.checkIndex(controller.signal);
		controller.abort();
		await advance(500);
		await checking;
		expect(clear).not.toHaveBeenCalled();
	});

	it("cancels a server restart waiting for changed settings", async () => {
		loaded();
		await plugin.saveSettings(true);
		plugin.onunload();
		await advance(60_000);
		expect(verify).not.toHaveBeenCalled();
	});

	it("while the settings are still being read builds nothing", async () => {
		let read: (saved: Partial<QmdSettings>) => void = () => undefined;
		plugin.loadData = () => new Promise((resolve) => (read = resolve));
		const load = plugin.onload();
		plugin.onunload();
		read({});
		await load;
		expect(plugin.server).toBeUndefined();
	});
});

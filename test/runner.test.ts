import * as fs from "fs";
import * as obsidian from "obsidian";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QmdModels } from "../src/qmd/models";
import { QmdRunner } from "../src/qmd/runner";
import { DEFAULT_SETTINGS } from "../src/types";
import { advance, FakeChild, FakeQmd, setupFakes, teardownFakes } from "./fake-qmd";

const spawned = vi.hoisted(() => ({ start: (_args: string[]): unknown => undefined }));
vi.mock("child_process", () => ({
	execFile: () => undefined,
	spawn: (_cmd: string, args: string[]) => spawned.start(args),
}));

let qmd: FakeQmd;
let runner: QmdRunner;
let models: QmdModels;
let dir: string;
/** Lets a pending binary lookup, and so the spawn after it, go on. */
let found: () => void;

beforeEach(() => {
	qmd = setupFakes();
	spawned.start = (args) => {
		const child = new FakeChild(args, qmd.timing, qmd.ignoreSigint);
		qmd.children.push(child);
		return child;
	};
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "qmd-runner-"));
	fs.mkdirSync(path.join(dir, ".qmd"));
	fs.writeFileSync(path.join(dir, ".qmd", "index.yml"), "collections: {}\n");
	runner = new QmdRunner(() => DEFAULT_SETTINGS, dir);
	vi.spyOn(runner, "isFlatpak").mockReturnValue(false);
	const lookup = new Promise<string>((resolve) => (found = () => resolve("/fake/qmd")));
	vi.spyOn(runner, "resolveBinary").mockReturnValue(lookup);
	models = new QmdModels(runner, () => ({}), () => DEFAULT_SETTINGS);
	vi.spyOn(models, "dir", "get").mockReturnValue(path.join(dir, "models"));
});
afterEach(() => {
	teardownFakes();
	fs.rmSync(dir, { recursive: true, force: true });
});

/** What onunload does with downloads and one-off commands. */
function unload(): void {
	models.stop();
	void runner.dispose();
}

describe("unload and one-off qmd commands", () => {
	it("stops a deep search that has no time limit", async () => {
		found();
		const search = expect(runner.exec(["query", "x"], { timeoutMs: 0 })).rejects.toThrow("aborted");
		await advance(10);
		expect(qmd.live).toHaveLength(1);
		unload();
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		await advance(1000);
		await search;
		expect(qmd.live).toHaveLength(0);
	});

	it("escalates a stuck command at the deadline and waits for cleanup on quit", async () => {
		found();
		qmd.ignoreSigint = true;
		const search = expect(runner.exec(["query", "x"])).rejects.toThrow("aborted");
		await advance(1);
		const closing = runner.dispose();
		await advance(2999);
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		await advance(100);
		await Promise.all([search, closing]);
		expect(qmd.children[0].signals).toEqual(["SIGINT", "SIGKILL"]);
		expect(qmd.live).toHaveLength(0);
	});

	it("cancels when disposal wins between spawn and exec registering the child", async () => {
		const child = new FakeChild(["query"], qmd.timing, false);
		qmd.children.push(child);
		vi.spyOn(runner, "spawn").mockResolvedValue(child as unknown as import("child_process").ChildProcess);
		const search = expect(runner.exec(["query"])).rejects.toThrow("aborted");
		void runner.dispose();
		await advance(1000);
		await search;
		expect(qmd.live).toHaveLength(0);
	});

	it("never launches against the global index when the config disappears during lookup", async () => {
		const pending = expect(runner.exec(["status"])).rejects.toThrow("aborted");
		fs.unlinkSync(path.join(dir, ".qmd", "index.yml"));
		found();
		await pending;
		expect(qmd.children).toHaveLength(0);
	});

	it("starts nothing when the binary lookup ends after the unload", async () => {
		const search = expect(runner.exec(["query", "x"])).rejects.toThrow("aborted");
		await advance(10);
		unload();
		found();
		await advance(1000);
		await search;
		expect(qmd.children).toHaveLength(0);
	});

	it("starts no model download that was still being prepared", async () => {
		const pull = models.pull();
		await advance(10);
		unload();
		found();
		await advance(1000);
		await pull;
		expect(qmd.children).toHaveLength(0);
	});

	it.each(["before", "after"])("stops a deep search released to its download just %s it", async (when) => {
		found();
		const abort = new AbortController();
		const search = expect(
			runner.exec(["query", "x"], {
				timeoutMs: 0,
				signal: abort.signal,
				keepAlive: () => true,
				onRelease: (child) => models.release(child),
			})
		).rejects.toThrow("aborted");
		await advance(10);
		if (when === "before") abort.abort();
		unload();
		if (when === "after") abort.abort();
		await advance(1000);
		await search;
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		expect(qmd.live).toHaveLength(0);
	});
});

describe("model download ownership", () => {
	it("reserves a download before spawning, serializes pull and releases canceled waiters", async () => {
		found();
		const events: string[] = [];
		let finish!: () => void;
		const first = models.withModels(models.deepSearchModels(), undefined, () => {
			events.push("first");
			return new Promise<void>((resolve) => { finish = resolve; });
		});
		expect(models.canWarmUp()).toBe(false);
		const wait = new AbortController();
		const ignored = expect(models.withEmbedding(wait.signal, async () => events.push("canceled"))).rejects.toThrow("aborted");
		const second = models.withEmbedding(undefined, async () => events.push("second"));
		const pull = models.pull();
		wait.abort();
		await advance(1000);
		expect(events).toEqual(["first"]);
		expect(qmd.job("pull")).toBeUndefined();
		await ignored;
		finish();
		await first;
		await advance(1000);
		expect(qmd.job("pull")).toBeDefined();
		expect(events).toEqual(["first"]);
		qmd.job("pull")?.finish(0);
		await Promise.all([second, pull]);
		expect(events).toEqual(["first", "second"]);
		expect(models.busy).toBe(false);
	});

	it("never stamps the latest ETag on existing models during an explicit update check", async () => {
		found();
		fs.mkdirSync(models.dir);
		for (const model of models.allModels()) fs.writeFileSync(path.join(models.dir, model.file), "cached");
		const head = vi.spyOn(obsidian, "requestUrl");
		const pull = models.pull();
		await advance(10);
		expect(head).not.toHaveBeenCalled();
		expect(qmd.job("pull")?.live).toBe(true);
		qmd.job("pull")?.finish(0);
		await pull;
		expect(models.state).toBe("idle");
	});

	it("bounds a released download independently of an unlimited search", async () => {
		found();
		const abort = new AbortController();
		const watch = models.watch(models.deepSearchModels());
		const search = expect(runner.exec(["query"], {
			signal: abort.signal, timeoutMs: 0,
			keepAlive: () => watch.active(), onRelease: (child) => models.release(child),
		})).rejects.toThrow("aborted");
		await advance(1);
		abort.abort();
		await search;
		expect(models.busy).toBe(true);
		await advance(119000);
		expect(qmd.live).toHaveLength(1);
		await advance(2000);
		await models.idle();
		expect(qmd.live).toHaveLength(0);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("QmdRunner.exec abort", () => {
	it("while the spawn is pending stops the process", async () => {
		const abort = new AbortController();
		const search = expect(runner.exec(["query", "x"], { timeoutMs: 0, signal: abort.signal })).rejects.toThrow("aborted");
		await advance(10);
		abort.abort();
		found();
		await advance(1000);
		await search;
		expect(qmd.live).toHaveLength(0);
	});
});

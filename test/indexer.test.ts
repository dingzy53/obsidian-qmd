import type { Plugin } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QmdIndexer } from "../src/qmd/indexer";
import type { QmdSearch } from "../src/qmd/search";
import type { QmdServer } from "../src/qmd/server";
import { advance, FakeChild, FakeQmd, setupFakes, teardownFakes } from "./fake-qmd";

const SETTLE = 60_000;
const CHANGED = "Indexed: 1 new, 0 updated, 3 unchanged, 0 removed\n";

let qmd: FakeQmd;
let server: QmdServer;
let indexer: QmdIndexer;
const save = vi.fn(() => Promise.resolve());

beforeEach(async () => {
	qmd = setupFakes();
	save.mockClear();
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	server = qmd.server();
	const search = { invalidate: vi.fn() } as unknown as QmdSearch;
	indexer = new QmdIndexer(qmd.runner, server, search, () => qmd.settings, save);
	void server.start();
	await advance(1000);
	expect(server.state).toBe("ready");
});
afterEach(teardownFakes);

/** What onunload does. */
function unload(): void {
	indexer.abort();
	void server.dispose();
}

function finish(name: string, output = ""): void {
	const child = qmd.job(name) as FakeChild;
	child.stdout.emit("data", Buffer.from(output));
	child.finish(0);
}

const jobs = () => qmd.children.filter((child) => !child.isServer).map((child) => child.args[0]);

async function expectNothingLeft(ran: string[]): Promise<void> {
	await advance(SETTLE);
	expect(jobs()).toEqual(ran);
	expect(qmd.live).toHaveLength(0);
	expect(qmd.children.filter((child) => child.isServer)).toHaveLength(1);
	expect(save).not.toHaveBeenCalled();
	expect(indexer.state).toBe("idle");
}

describe("QmdIndexer refresh", () => {
	it("keeps a split stdout summary separate from a long stderr progress stream", async () => {
		const done = indexer.run();
		await advance(10);
		const child = qmd.job("update") as FakeChild;
		child.stdout.emit("data", Buffer.from("Indexed: 2 new, "));
		child.stderr.emit("data", Buffer.from("indexing files\r".repeat(3000)));
		child.stdout.emit("data", Buffer.from("4 updated, 9 unchanged, 1 removed\n"));
		child.stderr.emit("data", Buffer.from("done\r".repeat(5000)));
		child.finish(0);
		await advance(SETTLE);
		await done;
		expect(indexer.message).toBe("2 new, 4 updated, 1 removed");
		expect(indexer.takeRemoved()).toBe(1);
	});

	it.each([["All content hashes already have embeddings.", 1], ["Embedded 0 chunks", 1], ["Embedded 3 chunks", 2]] as const)(
		"restarts for actual new embeddings only (%s)", async (report, expected) => {
			void indexer.run();
			await advance(10);
			finish("update", "Indexed: 0 new, 0 updated, 3 unchanged, 0 removed\n(3 unique hashes need vectors)");
			await advance(10);
			finish("embed", report);
			await advance(SETTLE);
			expect(qmd.children.filter((c) => c.isServer)).toHaveLength(expected);
		}
	);

	it("updates, embeds, restarts the server and saves", async () => {
		void indexer.run();
		await advance(10);
		finish("update", `${CHANGED}(1 unique hashes need vectors)`);
		await advance(10);
		finish("embed");
		await advance(SETTLE);
		expect(jobs()).toEqual(["update", "embed"]);
		expect(server.state).toBe("ready");
		expect(qmd.children.filter((child) => child.isServer)).toHaveLength(2);
		expect(qmd.liveServers).toHaveLength(1);
		expect(save).toHaveBeenCalledOnce();
		expect(indexer.message).toBe("1 new, 0 updated, 0 removed");
	});
});

describe("unload during a refresh leaves nothing running", () => {
	it("during update", async () => {
		void indexer.run();
		await advance(10);
		unload();
		await expectNothingLeft(["update"]);
	});

	it("during update, which still ends well", async () => {
		void indexer.run();
		await advance(10);
		unload();
		finish("update", `${CHANGED}(1 unique hashes need vectors)`);
		await expectNothingLeft(["update"]);
	});

	it("while the spawn of update is pending", async () => {
		qmd.timing.spawnMs = 500;
		void indexer.run();
		await advance(10);
		unload();
		await expectNothingLeft(["update"]);
	});

	it("in the gap before embed", async () => {
		void indexer.run();
		await advance(10);
		qmd.timing.spawnMs = 500;
		finish("update", `${CHANGED}(1 unique hashes need vectors)`);
		await advance(10);
		unload();
		await expectNothingLeft(["update", "embed"]);
	});

	it("during the server restart that follows it", async () => {
		void indexer.run();
		await advance(10);
		finish("update", CHANGED);
		await advance(20);
		unload();
		await expectNothingLeft(["update"]);
	});

	it("and nothing starts afterwards", async () => {
		unload();
		void indexer.run();
		void indexer.rerun();
		void indexer.purge();
		const plugin = { registerInterval: (id: number) => id } as unknown as Plugin;
		qmd.settings.dailyHour = 0;
		indexer.schedule(plugin);
		await advance(30 * 60_000);
		await expectNothingLeft([]);
	});
});

describe("QmdIndexer.purge()", () => {
	it("serializes cleanup behind a rerun and never reports success for the wrong job", async () => {
		const first = indexer.run();
		await advance(10);
		const refresh = indexer.rerun();
		const purge = indexer.purge();
		expect(indexer.purge()).toBe(purge);
		finish("update");
		await advance(1000);
		expect(jobs()).toEqual(["update", "update"]);
		finish("update");
		await advance(1000);
		expect(jobs()).toEqual(["update", "update", "cleanup"]);
		expect(indexer.state).toBe("purging");
		expect(qmd.liveServers).toHaveLength(0);
		finish("cleanup");
		await advance(SETTLE);
		await Promise.all([first, refresh, purge]);
		expect(indexer.message).toBe("removed notes purged");
	});

	it("runs an update requested during a purge only after the server comes back", async () => {
		const purge = indexer.purge();
		const update = indexer.run();
		await advance(1000);
		expect(jobs()).toEqual(["cleanup"]);
		finish("cleanup");
		await advance(1000);
		expect(jobs()).toEqual(["cleanup", "update"]);
		expect(server.state).toBe("ready");
		finish("update");
		await advance(SETTLE);
		await Promise.all([purge, update]);
		expect(indexer.message).toBe("no changes");
	});

	it.each(["start", "restart"] as const)("server %s() during the cleanup waits for its end", async (call) => {
		void indexer.purge();
		await advance(1000);
		expect(qmd.job("cleanup")?.live).toBe(true);
		void server[call]();
		await advance(5000);
		expect(qmd.liveServers).toHaveLength(0);
		finish("cleanup");
		await advance(SETTLE);
		expect(indexer.message).toBe("removed notes purged");
		expect(indexer.state).toBe("idle");
		expect(server.state).toBe("ready");
		expect(qmd.liveServers).toHaveLength(1);
	});

	it("reports a failed cleanup and brings the server back", async () => {
		void indexer.purge();
		await advance(1000);
		qmd.job("cleanup")?.finish(1);
		await advance(SETTLE);
		expect(indexer.state).toBe("error");
		expect(server.state).toBe("ready");
	});

	it("is idle again as soon as the cleanup has ended, before the server is up", async () => {
		qmd.timing.bootMs = 10_000;
		void indexer.purge();
		await advance(1000);
		finish("cleanup");
		await advance(1000);
		expect(indexer.state).toBe("idle");
		expect(server.state).toBe("starting");
	});

	it("unload during the cleanup leaves nothing running", async () => {
		void indexer.purge();
		await advance(1000);
		unload();
		await expectNothingLeft(["cleanup"]);
	});

	it("unload while the server is stopping never runs the cleanup", async () => {
		qmd.timing.launcherExitMs = 1000;
		void server.restart();
		await advance(2000);
		void indexer.purge();
		await advance(10);
		unload();
		await advance(SETTLE);
		expect(jobs()).toEqual([]);
		expect(qmd.live).toHaveLength(0);
	});
});

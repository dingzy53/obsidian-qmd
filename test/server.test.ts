import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QmdServer } from "../src/qmd/server";
import { advance, FakeQmd, PORT, setupFakes, teardownFakes } from "./fake-qmd";

const SETTLE = 60_000;

let qmd: FakeQmd;
let server: QmdServer;

beforeEach(() => {
	qmd = setupFakes();
	server = qmd.server();
});
afterEach(teardownFakes);

async function started(): Promise<void> {
	void server.start();
	await advance(1000);
	expect(server.state).toBe("ready");
}

describe("QmdServer start and stop", () => {
	it("start() right after start() launches one server", async () => {
		void server.start();
		void server.start();
		await advance(SETTLE);
		void server.start();
		await advance(SETTLE);
		expect(server.state).toBe("ready");
		expect(qmd.children).toHaveLength(1);
	});

	it("a start() during a launch shares its failure instead of trying again", async () => {
		qmd.deaf = true;
		void server.start();
		await advance(1000);
		void server.start();
		await advance(SETTLE * 2);
		expect(server.state).toBe("failed");
		expect(qmd.children).toHaveLength(1);
		expect(qmd.live).toHaveLength(0);
	});

	it("a start() after a failed launch tries again", async () => {
		qmd.deaf = true;
		void server.start();
		await advance(SETTLE);
		expect(server.state).toBe("failed");
		qmd.deaf = false;
		await started();
	});

	it("start() during stop() ends ready", async () => {
		await started();
		void server.stop();
		void server.start();
		await advance(SETTLE);
		expect(server.state).toBe("ready");
		expect(qmd.liveServers).toHaveLength(1);
		expect(qmd.peak).toBe(1);
	});

	it("a start() overtaken by stop() launches nothing", async () => {
		await started();
		void server.stop();
		void server.start();
		void server.stop();
		await advance(SETTLE);
		expect(server.state).toBe("stopped");
		expect(qmd.children).toHaveLength(1);
		expect(qmd.live).toHaveLength(0);
	});

	it("stop() signals at once, with SIGINT, before anything is awaited", async () => {
		await started();
		void server.stop();
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
	});

	it("cancels model warm-up immediately on interruption", async () => {
		let signal: AbortSignal | undefined;
		const request = vi.spyOn(server, "request");
		request.mockImplementation((_method, path, _body, abort, _timeout, port = PORT) => {
			if (path === "/health") return Promise.resolve({ status: qmd.answers(port) ? "ok" : "starting" });
			signal = abort;
			return new Promise((resolve) => abort?.addEventListener("abort", () => resolve({})));
		});
		await started();
		void server.stop();
		expect(signal?.aborted).toBe(true);
		await advance(1000);
	});

	it("allows the full SQLite shutdown interval after launcher exit and clears the port", async () => {
		qmd.timing.launcherExitMs = 10;
		qmd.timing.serverExitMs = 5000;
		await started();
		const stopped = server.stop();
		await advance(4900);
		expect(qmd.liveServers).toHaveLength(1);
		await advance(200);
		await stopped;
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		expect(server.port).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("does not overwrite the new record when disabled during spawn", async () => {
		qmd.timing.spawnMs = 500;
		void server.start();
		await advance(100);
		void server.dispose();
		const next = qmd.record = { pid: 7770000, port: PORT + 1, projectDir: "/vault" };
		await advance(2000);
		expect(qmd.record).toBe(next);
		expect(qmd.liveServers).toHaveLength(0);
	});

	it("waits for final port-busy diagnostics after launcher exit", async () => {
		void server.start();
		await advance(10);
		const child = qmd.children[0];
		child.live = false;
		child.exitCode = 1;
		child.emit("exit", 1, null);
		await advance(300);
		child.stderr.emit("data", Buffer.from("listen EADDRINUSE"));
		child.emit("close", 1, null);
		await advance(1500);
		expect(server.port).toBe(PORT + 1);
		expect(server.state).toBe("ready");
	});

	it("stop() still sends SIGKILL to the group when the launcher exits first", async () => {
		qmd.timing.launcherExitMs = 10;
		qmd.timing.serverExitMs = 1e9;
		await started();
		void server.stop();
		await advance(SETTLE);
		expect(qmd.children[0].signals).toEqual(["SIGINT", "SIGKILL"]);
		expect(qmd.live).toHaveLength(0);
		expect(server.state).toBe("stopped");
	});

	it("stop() escalates to SIGKILL when SIGINT is ignored", async () => {
		qmd.ignoreSigint = true;
		await started();
		const stopped = server.stop();
		await advance(5400);
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		await advance(1000);
		await stopped;
		expect(qmd.children[0].signals).toEqual(["SIGINT", "SIGKILL"]);
		expect(qmd.live).toHaveLength(0);
	});

	it("stop() during a launch ends stopped, long before the launch would time out", async () => {
		qmd.deaf = true;
		void server.start();
		await advance(1000);
		const stopped = server.stop();
		await advance(1000);
		await stopped;
		expect(server.state).toBe("stopped");
		expect(qmd.live).toHaveLength(0);
		expect(qmd.children[0].signals[0]).toBe("SIGINT");
		await advance(SETTLE);
		expect(qmd.children).toHaveLength(1);
	});

	it("stop() while the spawn is pending stops the child that arrives late", async () => {
		qmd.timing.spawnMs = 500;
		void server.start();
		await advance(100);
		void server.stop();
		await advance(SETTLE);
		expect(server.state).toBe("stopped");
		expect(qmd.children).toHaveLength(1);
		expect(qmd.children[0].signals[0]).toBe("SIGINT");
		expect(qmd.live).toHaveLength(0);
	});

	it("stop() while a launch checks whether the port is free launches nothing", async () => {
		qmd.timing.healthMs = 200;
		void server.start();
		await advance(100);
		void server.stop();
		await advance(SETTLE);
		expect(qmd.children).toHaveLength(0);
		expect(server.state).toBe("stopped");
	});

	it("stop() while the server's first answer is on its way never reports it ready", async () => {
		qmd.timing = { ...qmd.timing, healthMs: 200, bootMs: 0, launcherExitMs: 1000 };
		const states: string[] = [];
		server.onChange(() => states.push(server.state));
		void server.start();
		await advance(300);
		expect(qmd.children).toHaveLength(1);
		void server.stop();
		await advance(SETTLE);
		expect(states).toEqual(["starting", "stopped"]);
		expect(qmd.live).toHaveLength(0);
	});

	it("does not start with the server switched off or a known problem", async () => {
		qmd.settings.serverEnabled = false;
		void server.start();
		void server.restart();
		await advance(SETTLE);
		qmd.settings.serverEnabled = true;
		qmd.problem = "No index";
		void server.start();
		void server.restart();
		await advance(SETTLE);
		expect(qmd.children).toHaveLength(0);
		expect(server.state).toBe("stopped");
	});
});

describe("QmdServer.restart()", () => {
	it("replaces the server", async () => {
		await started();
		void server.restart();
		await advance(SETTLE);
		expect(server.state).toBe("ready");
		expect(qmd.children).toHaveLength(2);
		expect(qmd.liveServers).toHaveLength(1);
		expect(server.port).toBe(PORT);
		expect(qmd.record?.pid).toBe(qmd.children[1].pid);
	});

	// The old server frees its port while its launcher is still running.
	it.each([0, 100, 1000])("two overlapping calls, %i ms apart, leave exactly one server", async (gap) => {
		qmd.timing.launcherExitMs = 2000;
		qmd.timing.serverExitMs = 20;
		await started();
		void server.restart();
		await advance(gap);
		void server.restart();
		await advance(SETTLE);
		expect(server.state).toBe("ready");
		expect(qmd.liveServers).toHaveLength(1);
		expect(qmd.peak).toBe(1);
		expect(qmd.record?.pid).toBe(qmd.liveServers[0].pid);
	});
});

describe("QmdServer automatic restart", () => {
	it("starts again after a crash, three times at most", async () => {
		await started();
		for (let crash = 1; crash <= 3; crash++) {
			qmd.liveServers[0].finish(1);
			expect(server.state).toBe("starting");
			await advance(20_000);
			expect(server.state).toBe("ready");
			expect(qmd.children).toHaveLength(crash + 1);
		}
		qmd.liveServers[0].finish(1);
		expect(server.state).toBe("failed");
		await advance(SETTLE);
		expect(qmd.children).toHaveLength(4);
	});

	it("ends a server whose launcher died alone before starting another", async () => {
		await started();
		qmd.liveServers[0].exit(null, "SIGTERM");
		await advance(SETTLE);
		expect(server.state).toBe("ready");
		expect(qmd.liveServers).toHaveLength(1);
		void server.dispose();
		await advance(SETTLE);
		expect(qmd.live).toHaveLength(0);
	});

	it("counts from zero again after restart()", async () => {
		await started();
		for (let crash = 0; crash < 4; crash++) {
			qmd.liveServers[0].finish(1);
			await advance(20_000);
		}
		expect(server.state).toBe("failed");
		void server.restart();
		await advance(SETTLE);
		qmd.liveServers[0].finish(1);
		await advance(SETTLE);
		expect(server.state).toBe("ready");
	});

	it("is cancelled by stop()", async () => {
		await started();
		qmd.liveServers[0].finish(1);
		void server.stop();
		await advance(SETTLE);
		expect(server.state).toBe("stopped");
		expect(qmd.children).toHaveLength(1);
	});

	it("does not launch a second server when start() comes first", async () => {
		await started();
		qmd.liveServers[0].finish(1);
		void server.start();
		await advance(SETTLE);
		expect(qmd.children).toHaveLength(2);
		expect(qmd.liveServers).toHaveLength(1);
	});
});

describe("QmdServer.whileStopped()", () => {
	/** A job that takes `ms` and records how many servers ran during it. */
	const job = (ms: number, seen: number[]) => async () => {
		seen.push(qmd.liveServers.length);
		await new Promise((resolve) => window.setTimeout(resolve, ms));
		seen.push(qmd.liveServers.length);
	};

	it("runs the job with the server off and brings it back", async () => {
		await started();
		const seen: number[] = [];
		void server.whileStopped(job(5000, seen));
		await advance(SETTLE);
		expect(seen).toEqual([0, 0]);
		expect(server.state).toBe("ready");
		expect(qmd.liveServers).toHaveLength(1);
	});

	it("leaves a server that was off, off", async () => {
		void server.whileStopped(job(1000, []));
		await advance(SETTLE);
		expect(qmd.children).toHaveLength(0);
	});

	it.each(["start", "restart"] as const)("%s() during the job waits for its end", async (call) => {
		await started();
		const seen: number[] = [];
		void server.whileStopped(job(5000, seen));
		await advance(1000);
		void server[call]();
		await advance(2000);
		expect(qmd.children).toHaveLength(1);
		await advance(SETTLE);
		expect(seen).toEqual([0, 0]);
		expect(server.state).toBe("ready");
		expect(qmd.children).toHaveLength(2);
	});

	it.each(["stop", "dispose"] as const)("%s() during the job keeps the server off", async (call) => {
		await started();
		void server.whileStopped(job(5000, []));
		await advance(1000);
		void server[call]();
		await advance(SETTLE);
		expect(server.state).toBe("stopped");
		expect(qmd.children).toHaveLength(1);
		expect(qmd.live).toHaveLength(0);
	});

	it("passes a job's error on, with the server back", async () => {
		await started();
		const failed = server.whileStopped(() => Promise.reject(new Error("cleanup failed")));
		const check = expect(failed).rejects.toThrow("cleanup failed");
		await advance(SETTLE);
		await check;
		expect(server.state).toBe("ready");
		// The queue goes on after an error.
		void server.restart();
		await advance(SETTLE);
		expect(server.state).toBe("ready");
		expect(qmd.liveServers).toHaveLength(1);
	});

	it.each(["start", "restart", "whileStopped"] as const)(
		"brings back a server whose %s() was still under way",
		async (call) => {
			if (call !== "start") await started();
			if (call === "whileStopped") void server.whileStopped(job(100, []));
			else void server[call]();
			void server.whileStopped(job(100, []));
			await advance(SETTLE);
			expect(server.state).toBe("ready");
			expect(qmd.liveServers).toHaveLength(1);
			expect(qmd.peak).toBe(1);
		}
	);
});

describe("QmdServer.dispose()", () => {
	it("signals at once and is final", async () => {
		await started();
		void server.dispose();
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		void server.start();
		void server.restart();
		void server.whileStopped(() => Promise.resolve());
		void server.dispose();
		await advance(SETTLE);
		expect(server.state).toBe("stopped");
		expect(qmd.children).toHaveLength(1);
		expect(qmd.children[0].signals).toEqual(["SIGINT"]);
		expect(qmd.live).toHaveLength(0);
	});

	it.each([0, 40, 100, 200, 400])("during restart(), %i ms in, leaves nothing running", async (delay) => {
		qmd.timing.spawnMs = 100;
		await started();
		void server.restart();
		await advance(delay);
		void server.dispose();
		await advance(SETTLE);
		expect(qmd.live).toHaveLength(0);
		expect(server.state).toBe("stopped");
		expect(qmd.record).toBeNull();
	});

	it("cancels the automatic restart", async () => {
		await started();
		qmd.liveServers[0].finish(1);
		void server.dispose();
		await advance(SETTLE);
		expect(qmd.children).toHaveLength(1);
	});
});

describe("QmdServer record", () => {
	const orphan = { pid: 4_999_999, port: PORT + 5, projectDir: "/vault" };

	it("stop() before any launch keeps the record of an orphan for the next start", async () => {
		qmd.record = orphan;
		void server.stop();
		await advance(SETTLE);
		expect(qmd.record).toBe(orphan);
	});

	it("the end of a stop() does not erase the record of the next plugin instance", async () => {
		qmd.timing.launcherExitMs = 2000;
		qmd.timing.serverExitMs = 20;
		await started();
		void server.dispose();
		const reloaded = qmd.server();
		void reloaded.start();
		await advance(SETTLE);
		expect(reloaded.state).toBe("ready");
		expect(qmd.record?.pid).toBe(qmd.liveServers[0].pid);
	});
});

describe("QmdServer under random interleaving", () => {
	/** mulberry32: small, seeded, the same on every machine. */
	function random(seed: number): () => number {
		return () => {
			seed = (seed + 0x6d2b79f5) | 0;
			let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
		};
	}

	it.each(Array.from({ length: 150 }, (_, i) => i + 1))("seed %i", async (seed) => {
		const next = random(seed);
		const pick = (max: number) => Math.floor(next() * max);
		const calls: string[] = [];
		const open = new Set<string>();
		let wanted = false;
		let jobsWithServer = 0;

		const track = (name: string, run: () => Promise<void>) => {
			const id = `${calls.length}:${name}`;
			calls.push(id);
			open.add(id);
			void run()
				.catch((e: Error) => expect(e.message).toBe("job failed"))
				.finally(() => open.delete(id));
		};
		const job = (ms: number, fails: boolean) => async () => {
			if (qmd.liveServers.length > 0) jobsWithServer++;
			await new Promise((resolve) => window.setTimeout(resolve, ms));
			if (qmd.liveServers.length > 0) jobsWithServer++;
			if (fails) throw new Error("job failed");
		};

		for (let step = 0; step < 40; step++) {
			qmd.timing = {
				spawnMs: pick(3) * 100,
				bootMs: pick(1500),
				launcherExitMs: pick(4000),
				serverExitMs: pick(2500),
				healthMs: pick(3) * 150,
			};
			qmd.ignoreSigint = pick(10) === 0;
			const roll = pick(100);
			if (roll < 25) {
				wanted = true;
				track("start", () => server.start());
			} else if (roll < 45) {
				wanted = false;
				track("stop", () => server.stop());
			} else if (roll < 65) {
				wanted = true;
				track("restart", () => server.restart());
			} else if (roll < 85) {
				const [ms, fails] = [pick(3000), pick(3) === 0];
				track("whileStopped", () => server.whileStopped(job(ms, fails)));
			} else if (roll < 88) {
				if (pick(2) === 0) qmd.liveServers[0]?.finish(1);
				else qmd.liveServers[0]?.exit(1);
			}
			if (pick(3) > 0) await advance(pick(pick(4) === 0 ? 12_000 : 800));
			expect(qmd.liveServers.length, calls.join(" ")).toBeLessThanOrEqual(1);
		}

		await advance(SETTLE * 10);
		expect([...open], calls.join(" ")).toEqual([]);
		expect(jobsWithServer, calls.join(" ")).toBe(0);
		expect(qmd.peak, calls.join(" ")).toBeLessThanOrEqual(1);
		// More crashes than the automatic restart allows may end in "failed".
		if (server.state !== "failed") expect(server.state, calls.join(" ")).toBe(wanted ? "ready" : "stopped");
		expect(qmd.liveServers).toHaveLength(server.state === "ready" ? 1 : 0);

		// Now unload in the middle of something.
		void server.restart().catch(() => undefined);
		await advance(pick(3000));
		void server.dispose();
		const launched = qmd.children.length;
		void server.start();
		void server.whileStopped(job(pick(1000), false));
		await advance(SETTLE * 10);
		expect(qmd.live).toHaveLength(0);
		expect(server.state).toBe("stopped");
		// At most the one spawn that was already pending.
		expect(qmd.children.length - launched).toBeLessThanOrEqual(1);
	});
});

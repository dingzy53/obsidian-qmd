import type { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { vi } from "vitest";
import { waitForExit } from "../src/qmd/process";
import type { QmdRunner } from "../src/qmd/runner";
import { QmdServer, type ManagedServerRecord } from "../src/qmd/server";
import { DEFAULT_SETTINGS, type QmdSettings } from "../src/types";

/** Never the default port: a real server may be listening there. */
export const PORT = 47100;

/** Above Linux's largest pid, so a test that forgets a stub cannot signal a real process. */
let nextPid = 5_000_000;

export interface FakeTiming {
	/** How long runner.spawn() stays pending. */
	spawnMs: number;
	/** From spawn until the server answers. */
	bootMs: number;
	/** From SIGINT until the launcher exits. */
	launcherExitMs: number;
	/** From SIGINT until the real server is gone and its port is free. */
	serverExitMs: number;
	/** How long an answer to a health check is on its way. */
	healthMs: number;
}

/** One `qmd` launch: the launcher the plugin holds, and the real program behind it. */
export class FakeChild extends EventEmitter {
	readonly pid = nextPid++;
	readonly stdout = new EventEmitter();
	readonly stderr = new EventEmitter();
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
	/** The real program is running. */
	live = true;
	readonly signals: NodeJS.Signals[] = [];

	constructor(readonly args: string[], private timing: FakeTiming, private ignoresSigint: boolean) {
		super();
	}

	get port(): number {
		return Number(this.args[this.args.indexOf("--port") + 1]);
	}

	get isServer(): boolean {
		return this.args[0] === "mcp";
	}

	/** The launcher exits; its pipes close with it. */
	exit(code: number | null, signal: NodeJS.Signals | null = null): void {
		if (this.exitCode !== null || this.signalCode !== null) return;
		this.exitCode = code;
		this.signalCode = signal;
		this.emit("exit", code, signal);
		this.emit("close", code, signal);
	}

	/** The job is done, or the whole thing crashed. */
	finish(code: number): void {
		this.live = false;
		this.exit(code);
	}

	/** A signal to the whole process group. */
	signal(signal: NodeJS.Signals): void {
		this.signals.push(signal);
		if (signal === "SIGKILL") {
			this.live = false;
			window.setTimeout(() => this.exit(null, signal), 0);
		} else if (!this.ignoresSigint) {
			window.setTimeout(() => (this.live = false), this.timing.serverExitMs);
			window.setTimeout(() => this.exit(null, signal), this.timing.launcherExitMs);
		}
	}
}

/** Stands in for QmdRunner, the qmd processes it starts, and the ports they listen on. */
export class FakeQmd {
	problem: string | null = null;
	readonly projectDir = "/vault";
	readonly children: FakeChild[] = [];
	readonly settings: QmdSettings = { ...DEFAULT_SETTINGS, serverPort: PORT };
	timing: FakeTiming = { spawnMs: 0, bootMs: 100, launcherExitMs: 50, serverExitMs: 80, healthMs: 0 };
	/** Next children do not react to SIGINT. */
	ignoreSigint = false;
	/** Next servers never answer. */
	deaf = false;
	record: ManagedServerRecord | null = null;
	/** The most servers that were running at the same moment. */
	peak = 0;

	isFlatpak = () => false;

	spawn = async (args: string[]): Promise<ChildProcess> => {
		const timing = { ...this.timing };
		const { ignoreSigint, deaf } = this;
		if (timing.spawnMs > 0) await new Promise((resolve) => window.setTimeout(resolve, timing.spawnMs));
		const child = new FakeChild(args, timing, ignoreSigint);
		this.children.push(child);
		if (child.isServer && !deaf) {
			const upAt = Date.now() + timing.bootMs;
			this.upAt.set(child, upAt);
		}
		this.peak = Math.max(this.peak, this.liveServers.length);
		return child as unknown as ChildProcess;
	};

	isRunning = (child: ChildProcess): boolean =>
		(child as unknown as FakeChild).live || (child.exitCode === null && child.signalCode === null);

	stop = (child: ChildProcess): Promise<void> => {
		this.kill(child);
		return waitForExit(this, child, 3000);
	};

	kill = (child: ChildProcess, signal: NodeJS.Signals = "SIGINT"): void => {
		(child as unknown as FakeChild).signal(signal);
	};

	private upAt = new Map<FakeChild, number>();

	get runner(): QmdRunner {
		return this as unknown as QmdRunner;
	}

	get live(): FakeChild[] {
		return this.children.filter((child) => child.live);
	}

	get liveServers(): FakeChild[] {
		return this.live.filter((child) => child.isServer);
	}

	/** The latest child running this qmd command. */
	job(name: string): FakeChild | undefined {
		return this.children.filter((child) => child.args[0] === name).pop();
	}

	answers(port: number): boolean {
		return this.liveServers.some((c) => c.port === port && Date.now() >= (this.upAt.get(c) ?? Infinity));
	}

	server(): QmdServer {
		const server = new QmdServer(this.runner, () => this.settings, {
			load: () => this.record,
			save: (record) => (this.record = record),
		});
		vi.spyOn(server, "request").mockImplementation(async (_method, path, _body, _signal, _timeout, port = server.port) => {
			const ok = path === "/health" && this.answers(port);
			const { healthMs } = this.timing;
			if (healthMs > 0) await new Promise((resolve) => window.setTimeout(resolve, healthMs));
			if (!ok) throw new Error("connection refused");
			return { status: "ok" };
		});
		return server;
	}
}

/** Fake timers, `window`, and a process.kill that knows only the fake processes. */
export function setupFakes(): FakeQmd {
	vi.useFakeTimers();
	vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval });
	const qmd = new FakeQmd();
	vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
		const child = qmd.children.find((c) => c.pid === Math.abs(pid) && c.live);
		if (!child) throw new Error("ESRCH");
		if (signal) child.signal(signal as NodeJS.Signals);
		return true;
	});
	return qmd;
}

export function teardownFakes(): void {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
}

export const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

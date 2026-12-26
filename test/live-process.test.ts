import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { expect, it, vi } from "vitest";
import { QmdRunner } from "../src/qmd/runner";
import { QmdServer } from "../src/qmd/server";
import { DEFAULT_SETTINGS } from "../src/types";
import { PORT } from "./fake-qmd";

// Exercise a real POSIX process group, with no qmd installation, vault, model or HTTP port.
it.skipIf(process.platform === "win32")("runs exactly one managed stand-in across restart and reload, then zero", async () => {
	const dir = mkdtempSync(join(tmpdir(), "qmd-managed-"));
	const binary = join(dir, "qmd");
	const marker = join(dir, "running");
	const log = join(dir, "lifecycle");
	mkdirSync(join(dir, ".qmd"));
	writeFileSync(join(dir, ".qmd", "index.yml"), "collections: {}\n");
	writeFileSync(binary, `#!/usr/bin/env node
const fs = require("fs");
if (process.argv[2] !== "mcp" || process.argv[3] !== "--http") process.exit(1);
const record = action => fs.appendFileSync("lifecycle", action + " " + process.pid + "\\n");
process.once("SIGINT", () => {
	setTimeout(() => {
		record("stopped");
		fs.unlinkSync("running");
		process.exit(0);
	}, 75);
});
setTimeout(() => process.exit(2), 15000);
fs.writeFileSync("running", String(process.pid), { flag: "wx" });
record("started");
`, { mode: 0o700 });
	vi.stubGlobal("window", { setTimeout, clearTimeout });
	const settings = () => ({ ...DEFAULT_SETTINGS, qmdBinaryPath: binary, serverPort: PORT });
	const create = () => {
		const runner = new QmdRunner(settings, dir);
		vi.spyOn(runner, "isFlatpak").mockReturnValue(false);
		const server = new QmdServer(runner, settings, undefined, () => false);
		vi.spyOn(server, "request").mockImplementation(async () => ({ status: existsSync(marker) ? "ok" : "offline" }));
		return server;
	};
	const live = () => {
		const lines = readFileSync(log, "utf8").trim().split("\n");
		const pids = new Set<number>();
		for (const line of lines) {
			const [event, pid] = line.split(" ");
			if (event === "started") pids.add(Number(pid));
			else pids.delete(Number(pid));
			expect(pids.size).toBeLessThanOrEqual(1);
		}
		for (const pid of pids) expect(process.kill(pid, 0)).toBe(true);
		return pids;
	};
	let server = create();
	try {
		await server.start();
		expect(live().size).toBe(1);
		await server.restart();
		expect(live().size).toBe(1);
		await server.dispose();
		expect(live().size).toBe(0);
		server = create();
		await server.start();
		expect(live().size).toBe(1);
		await server.dispose();
		expect(live().size).toBe(0);
		expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(6);
	} finally {
		await server.dispose();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		rmSync(dir, { recursive: true, force: true });
	}
}, 20000);

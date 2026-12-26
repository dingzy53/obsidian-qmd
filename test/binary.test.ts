import { mkdtempSync, mkdirSync, rmSync } from "fs";
import { homedir, tmpdir } from "os";
import { join } from "path";
import { expect, it } from "vitest";
import { expandHome, unixBins, versionManagerBins, windowsCommand } from "../src/qmd/binary";
import { QmdRunner } from "../src/qmd/runner";
import { DEFAULT_SETTINGS } from "../src/types";

it("expands home at path boundaries only and prioritizes native Homebrew", async () => {
	const runner = new QmdRunner(() => ({ ...DEFAULT_SETTINGS, projectDir: "~/project", qmdBinaryPath: "~/bin/qmd" }), "/vault");
	expect(expandHome("~friend")).toBe("~friend");
	expect(runner.projectDir).toBe(`${homedir()}/project`);
	expect(await runner.resolveBinary()).toBe(`${homedir()}/bin/qmd`);
	const dirs = unixBins("/home", true);
	expect(dirs.indexOf("/opt/homebrew/bin")).toBeLessThan(dirs.indexOf("/usr/local/bin"));
});

it("finds fnm installations in version order and respects manager overrides", () => {
	const dir = mkdtempSync(join(tmpdir(), "qmd-path-"));
	try {
		for (const version of ["v9.9.0", "v20.0.0"]) mkdirSync(join(dir, "node-versions", version), { recursive: true });
		const bins = versionManagerBins(dir, { FNM_DIR: dir, PNPM_HOME: dir, N_PREFIX: join(dir, "custom") });
		expect(bins[1]).toBe(join(dir, "node-versions", "v20.0.0", "installation", "bin"));
		expect(bins).toContain(dir);
		expect(bins).toContain(join(dir, "custom", "bin"));
		expect(bins).toContain(join(dir, ".nodenv", "shims"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

it.each(["qmd.cmd", "qmd", "qmd.bat"])("starts %s through Node with literal query arguments and one Path", (shim) => {
	const home = "C:\\Users\\Me";
	const bin = home + "\\AppData\\Roaming\\npm";
	const entry = bin + "\\node_modules\\@tobilu\\qmd\\dist\\cli\\qmd.js";
	const node = "D:\\Node Runtime\\node.exe";
	const args = ["query", "--", "a & b | (c) %NAME%"];
	const source = { Path: "D:\\Node Runtime", PATH: "C:\\old" };
	const cmd = windowsCommand(bin + "\\" + shim, args, home, source, (p) => [node, entry].includes(p));
	expect(cmd.cmd).toBe(node);
	expect(cmd.argv).toEqual([entry, ...args]);
	expect(cmd.env.Path?.startsWith(bin + ";")).toBe(true);
	expect(cmd.env.Path).not.toContain("/usr");
	expect(cmd.env).not.toHaveProperty("PATH");
	expect(source.PATH).toBe("C:\\old");
});

it("keeps native Windows executables and refuses unsupported shims", () => {
	expect(windowsCommand("D:\\qmd.exe", ["status"], "C:\\U", {}).cmd).toBe("D:\\qmd.exe");
	expect(() => windowsCommand("D:\\qmd.cmd", [], "C:\\U", {}, () => false)).toThrow("node.exe");
});

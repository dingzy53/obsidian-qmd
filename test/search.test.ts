import { ChildProcess } from "child_process";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { App, TFile } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QmdConfig } from "../src/qmd/config";
import type { QmdModels } from "../src/qmd/models";
import { QmdRunner } from "../src/qmd/runner";
import {
	cleanSnippet,
	DEFAULT_DEEP_RERANK_TIMEOUT_MIN,
	DEFAULT_DEEP_TIMEOUT_MIN,
	deepSearchStatus,
	deepSearchTimeoutMs,
	parseJsonArray,
	proseToVecQuery,
	QmdSearch,
	SLOW_DEEP_SEARCH_MS,
	toLexQuery,
	toVecQuery,
} from "../src/qmd/search";
import { isManagedQmdServerCommand, type QmdServer } from "../src/qmd/server";
import { DEFAULT_SETTINGS } from "../src/types";

describe("toLexQuery", () => {
	it("collapses whitespace", () => {
		expect(toLexQuery("  a \n b  ")).toBe("a b");
	});
	it("keeps balanced quotes", () => {
		expect(toLexQuery('"exact phrase" -x')).toBe('"exact phrase" -x');
	});
	it("drops quotes when unbalanced", () => {
		expect(toLexQuery('say "hello')).toBe("say  hello");
	});
});

describe("toVecQuery", () => {
	it("removes negated terms and phrases", () => {
		expect(toVecQuery('foo -bar -"baz qux" quux')).toBe("foo quux");
	});
	it.each([
		['"-foo"', "foo"],
		['"exit -1"', "exit 1"],
		['foo "-bar" -omit', "foo bar"],
		['"--flag" -"exact negation"', "flag"],
	])("keeps quoted terms without sending vector negation for %s", (query, expected) => {
		expect(toVecQuery(query)).toBe(expected);
	});
	it("removes quote marks", () => {
		expect(toVecQuery('"exact phrase"')).toBe("exact phrase");
	});
});

describe("qmd CLI JSON", () => {
	it("ignores bracketed log messages around multiline results and brackets in strings", () => {
		const rows = [{ file: "qmd://vault/A.md", snippet: 'foo ] " [bar]' }];
		const text = JSON.stringify(rows, null, 2);
		expect(parseJsonArray(text)).toEqual(rows);
		expect(parseJsonArray(`[llama] warning\n${text}\n[done]`)).toEqual(rows);
		expect(parseJsonArray("[]")).toEqual([]);
		expect(parseJsonArray('[{"missing":"file"}]')).toEqual([]);
	});

	it("does not issue an empty REST query", async () => {
		const request = vi.fn();
		const search = new QmdSearch({} as App, {} as QmdRunner, { state: "ready", request } as unknown as QmdServer,
			{ reloadIfChanged: () => false } as QmdConfig, {} as QmdModels, () => DEFAULT_SETTINGS, "/vault");
		await expect(search.fast('"')).resolves.toEqual({ results: [], degraded: false });
		expect(request).not.toHaveBeenCalled();
	});
});

describe("proseToVecQuery", () => {
	it("strips dashes that touch a word, so negative numbers do not read as negation", () => {
		expect(proseToVecQuery("a -1 b --c")).toBe("a 1 b c");
	});
});

describe("cleanSnippet", () => {
	it("returns empty for no input", () => {
		expect(cleanSnippet(undefined)).toEqual({ text: "", startLine: 0 });
	});
	it("strips the diff header and reads the start line", () => {
		expect(cleanSnippet("@@ -12,3 @@\nline a\nline b\n")).toEqual({
			text: "line a\nline b",
			startLine: 12,
		});
	});
	it("strips REST line-number prefixes", () => {
		expect(cleanSnippet("1: @@ -5,2 @@\n2: x\n3: y")).toEqual({ text: "x\ny", startLine: 5 });
	});
});

describe("deepSearchTimeoutMs", () => {
	it("defaults to 10 minutes without rerank and 20 minutes with rerank", () => {
		expect(deepSearchTimeoutMs({ deepRerank: false, deepTimeoutMinutes: null })).toBe(
			DEFAULT_DEEP_TIMEOUT_MIN * 60 * 1000
		);
		expect(deepSearchTimeoutMs({ deepRerank: true, deepTimeoutMinutes: null })).toBe(
			DEFAULT_DEEP_RERANK_TIMEOUT_MIN * 60 * 1000
		);
	});
	it("returns 0 (no limit) when configured to 0, regardless of rerank", () => {
		expect(deepSearchTimeoutMs({ deepRerank: false, deepTimeoutMinutes: 0 })).toBe(0);
		expect(deepSearchTimeoutMs({ deepRerank: true, deepTimeoutMinutes: 0 })).toBe(0);
	});
	it("uses the configured minutes when positive", () => {
		expect(deepSearchTimeoutMs({ deepRerank: false, deepTimeoutMinutes: 5 })).toBe(5 * 60 * 1000);
		expect(deepSearchTimeoutMs({ deepRerank: true, deepTimeoutMinutes: 30 })).toBe(30 * 60 * 1000);
	});
	it("falls back to defaults on invalid stored values and caps huge values", () => {
		expect(deepSearchTimeoutMs({ deepRerank: false, deepTimeoutMinutes: -2 })).toBe(10 * 60 * 1000);
		expect(deepSearchTimeoutMs({ deepRerank: true, deepTimeoutMinutes: Number.NaN })).toBe(20 * 60 * 1000);
		expect(deepSearchTimeoutMs({ deepRerank: false, deepTimeoutMinutes: 99_999 })).toBe(1440 * 60 * 1000);
	});
});

describe("deepSearchStatus", () => {
	it("shows download progress while a model is missing", () => {
		expect(deepSearchStatus("Downloading query model (0.4 / 1.3 GB)", 45_000, 0)).toBe(
			"Downloading query model (0.4 / 1.3 GB)… 45 s"
		);
	});
	it("shows a bare timer before 30 s and explains slow model loading after 30 s", () => {
		expect(deepSearchStatus(null, 29_000, 29_000)).toBe("Deep search… 29 s");
		expect(deepSearchStatus(null, SLOW_DEEP_SEARCH_MS, SLOW_DEEP_SEARCH_MS)).toBe(
			"Deep search… 30 s (loading models; slow on low-memory machines)"
		);
		expect(deepSearchStatus(null, 95_000, 20_000)).toBe("Deep search… 95 s");
	});
});

describe("QmdRunner.exec timeoutMs = 0", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("does not arm a timeout when timeoutMs is 0", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("window", { setTimeout, clearTimeout });
		const child = Object.assign(new EventEmitter(), {
			stdout: new EventEmitter(),
			stderr: new EventEmitter(),
			exitCode: null as number | null,
			signalCode: null as NodeJS.Signals | null,
			kill: vi.fn(),
		});
		const runner = new QmdRunner(() => DEFAULT_SETTINGS, "/vault");
		vi.spyOn(runner, "spawn").mockResolvedValue(child as unknown as ChildProcess);

		const done = runner.exec(["query", "x"], { timeoutMs: 0 });
		await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
		expect(child.kill).not.toHaveBeenCalled();

		child.stdout.emit("data", Buffer.from("[]"));
		child.exitCode = 0;
		child.emit("close", 0);
		await expect(done).resolves.toBe("[]");
	});
});

describe("QmdSearch symlink resolution (BUG-05)", () => {
	it("resolves results inside the vault when vaultPath or collection root is a symlink alias", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qmd-search-"));
		try {
			const realVault = path.join(tmp, "real-vault");
			const aliasVault = path.join(tmp, "alias-vault");
			fs.mkdirSync(path.join(realVault, ".qmd"), { recursive: true });
			fs.symlinkSync(realVault, aliasVault);
			fs.writeFileSync(
				path.join(realVault, ".qmd", "index.yml"),
				`collections:\n  vault:\n    path: ${aliasVault}\n`
			);

			const runner = {
				problem: null,
				projectDir: realVault,
				configPath: () => path.join(realVault, ".qmd", "index.yml"),
			} as unknown as QmdRunner;
			const config = new QmdConfig(runner, realVault);
			config.reload();
			const server = {
				state: "ready",
				request: vi.fn(async () => ({
					results: [{ file: "qmd://vault/Notes/Maxwell.md", line: 3, title: "Maxwell", snippet: "@@ -1,1 @@\nGauss" }],
				})),
			} as unknown as QmdServer;
			const fakeFile = new TFile();
			fakeFile.path = "Notes/Maxwell.md";
			const app = { vault: { getFileByPath: (p: string) => (p === "Notes/Maxwell.md" ? fakeFile : null) } } as unknown as App;
			const search = new QmdSearch(app, runner, server, config, { withEmbedding: (_signal, work) => work() } as QmdModels, () => DEFAULT_SETTINGS, realVault);

			const outcome = await search.fast("gauss");
			expect(outcome.results).toHaveLength(1);
			expect(outcome.results[0].path).toBe("Notes/Maxwell.md");
			expect(outcome.results[0].file).toBe(fakeFile);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

describe("result paths and related refresh", () => {
	function fixture() {
		const rootOf = vi.fn(() => "/vault");
		const config = { reloadIfChanged: () => false, rootOf } as unknown as QmdConfig;
		const request = vi.fn(async () => ({ results: [
			{ file: "qmd://vault/..ideas.md" }, { file: "qmd://vault/Cafe%CC%81.md" }, { file: "qmd://vault/../outside.md" },
		] }));
		const server = { state: "ready", request } as unknown as QmdServer;
		const lookup = vi.fn((name: string) => name === "..ideas.md" || name === "Café.md" ? { path: name } : null);
		const app = {
			vault: { getFileByPath: lookup, cachedRead: async () => "body" },
			metadataCache: { getFileCache: () => null },
		} as unknown as App;
		const models = { withEmbedding: (_signal, work) => work() } as QmdModels;
		const search = new QmdSearch(app, {} as QmdRunner, server, config, models, () => DEFAULT_SETTINGS, "/vault");
		return { rootOf, request, lookup, search };
	}

	it("resolves normalized filenames once per root and rejects parent segments", async () => {
		const { search, lookup, rootOf } = fixture();
		const { results } = await search.fast("notes");
		expect(results.map((r) => r.file?.path)).toEqual(["..ideas.md", "Café.md", undefined]);
		expect(results[1].path).toBe("Café.md");
		expect(lookup).not.toHaveBeenCalledWith("../outside.md");
		expect(rootOf).toHaveBeenCalledOnce();
	});

	it("bypasses the related cache only for an explicit refresh", async () => {
		const { request, search } = fixture();
		const note = { path: "N.md", basename: "N", stat: { mtime: 0 } } as TFile;
		await search.related(note);
		await search.related(note);
		expect(request).toHaveBeenCalledOnce();
		await search.related(note, undefined, true);
		expect(request).toHaveBeenCalledTimes(2);
	});
});

describe("isManagedQmdServerCommand (BUG-06)", () => {
	it("matches qmd mcp --http commands with the recorded port only", () => {
		expect(isManagedQmdServerCommand("node /Users/me/.nvm/bin/qmd mcp --http --port 8421", 8421)).toBe(true);
		expect(isManagedQmdServerCommand("qmd mcp --http --port=8422", 8422)).toBe(true);
		expect(isManagedQmdServerCommand("qmd mcp --http --port 8421", 8422)).toBe(false);
		expect(isManagedQmdServerCommand('"C:\\Program Files\\node.exe" "C:\\QMD Path\\qmd.js" mcp --http --port 8421', 8421)).toBe(true);
		expect(isManagedQmdServerCommand("node /qmd/other.js mcp --http --port 8421", 8421)).toBe(false);
		expect(isManagedQmdServerCommand("qmd mcp --http --port 8421 --daemon", 8421)).toBe(false);
		expect(isManagedQmdServerCommand("node server.js --port 8421", 8421)).toBe(false);
	});
});

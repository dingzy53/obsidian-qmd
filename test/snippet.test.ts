import { type App, TFile } from "obsidian";
import { describe, expect, it } from "vitest";
import type { QmdResult } from "../src/types";
import { buildExcerpt } from "../src/ui/snippet";

/** The excerpt for a match on the line that contains "MATCH". */
async function excerpt(lines: string[]) {
	const app = {
		vault: { cachedRead: () => Promise.resolve(lines.join("\n")) },
		metadataCache: { getFileCache: () => null },
	} as unknown as App;
	const result: QmdResult = {
		file: new TFile(),
		path: "Note.md",
		line: lines.findIndex((line) => line.includes("MATCH")) + 1,
		title: "",
		score: 0,
		snippet: "",
		snippetLine: 0,
	};
	const built = await buildExcerpt(app, result);
	if (!built) throw new Error("no excerpt");
	return built;
}

describe("buildExcerpt and fences", () => {
	it("keeps an inline-code line that is the match", async () => {
		const { markdown } = await excerpt(["Before", "```MATCH```", "After"]);
		expect(markdown).toBe("```MATCH```\nAfter");
	});

	it("keeps an inline-code line after the match, and its indent and text", async () => {
		const { markdown } = await excerpt(["MATCH here", "  ````a`b```` and more", "After"]);
		expect(markdown).toBe("MATCH here\n  ````a`b```` and more\nAfter");
	});

	it("does not start inside a block that an inline-code line before the match seems to open", async () => {
		const { markdown, startLine } = await excerpt(["```code```", "Text", "MATCH here", "After", "```js", "x", "```"]);
		expect(startLine).toBe(2);
		expect(markdown).toBe("MATCH here\nAfter\n```\nx\n```");
	});

	it("keeps display math whole after an inline-code line", async () => {
		const { markdown } = await excerpt(["```code```", "$$", "a", "MATCH", "$$", "After"]);
		expect(markdown).toBe("$$\na\nMATCH\n$$\nAfter");
	});

	it.each(["```", "````", "~~~"])("still keeps a real %s fence whole and drops its language", async (mark) => {
		const { markdown } = await excerpt(["Before", `${mark}js title`, "a", "MATCH", mark, "After"]);
		expect(markdown).toBe(`${mark}\na\nMATCH\n${mark}\nAfter`);
	});

	it("reads a tilde fence with a backtick in its info string as a fence", async () => {
		const { markdown } = await excerpt(["Before", "~~~ a`b", "MATCH", "~~~", "After"]);
		expect(markdown).toBe("~~~\nMATCH\n~~~\nAfter");
	});
});

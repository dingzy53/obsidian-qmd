import { expect, it } from "vitest";
import { IndexOutput } from "../src/qmd/index-output";

it("accumulates all update summaries while bounding diagnostics", () => {
	const out = new IndexOutput();
	const message = Buffer.from("Indexed: 10 new, 4 updated, 0 unchanged, 9 removed\n(1 unique hashes need vectors)\n");
	for (const byte of message) out.write(Buffer.from([byte]));
	out.write(Buffer.from("progress…\r".repeat(5000)));
	out.write(Buffer.from("Indexed: 2 new, 1 updated, 4 unchanged, 0 removed\n"));
	const error = Buffer.from("失败");
	for (const byte of error) out.write(Buffer.from([byte]));
	const tail = out.end();
	expect(tail).toContain("失败");
	expect(tail.length).toBeLessThan(100);
	expect(out.report).toEqual({ added: 12, updated: 5, removed: 9, needsVectors: true, embedded: 0 });
});

it("counts actual embeddings after color escapes", () => {
	const out = new IndexOutput();
	out.write(Buffer.from("Embedded \x1b[1m1,234\x1b[0m chunks from 123 documents"));
	out.end();
	expect(out.report.embedded).toBe(1234);
});

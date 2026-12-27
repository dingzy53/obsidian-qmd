import { expect, it } from "vitest";
import { taskkillArgs, windowsPidCommand } from "../src/qmd/process";

it("targets just the recorded tree and reserves force for escalation", async () => {
	expect(taskkillArgs(123, false)).toEqual(["/PID", "123", "/T"]);
	expect(taskkillArgs(123, true)).toEqual(["/PID", "123", "/T", "/F"]);
	for (const invalid of [0, -1, NaN, 3.5]) {
		expect(() => taskkillArgs(invalid, true)).toThrow();
		await expect(windowsPidCommand(invalid)).resolves.toBe("");
	}
});

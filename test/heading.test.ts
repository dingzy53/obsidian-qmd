import { expect, it } from "vitest";
import { headingParts } from "../src/ui/heading";

it.each(["Budget $5 to $10", "$ 5 and $ 6", "\\$x\\$", "unclosed $x"])("keeps %s as text", (value) => {
	expect(headingParts(value)).toEqual([{ math: false, text: value }]);
});

it("renders inline heading math among ordinary text", () => {
	expect(headingParts("For $f(x)$ and $x + y$")).toEqual([
		{ math: false, text: "For " }, { math: true, text: "f(x)" },
		{ math: false, text: " and " }, { math: true, text: "x + y" },
	]);
});

import { describe, expect, it } from "vitest";
import { hslTripleToHex } from "../terminalTheme";

describe("hslTripleToHex", () => {
	it("converts shadcn HSL triples to hex", () => {
		expect(hslTripleToHex("0 0% 0%")).toBe("#000000");
		expect(hslTripleToHex("0 0% 100%")).toBe("#ffffff");
		// terracotta primary (light): 16 70% 50%
		expect(hslTripleToHex("16 70% 50%")).toBe("#d95626");
	});

	it("handles pure hues", () => {
		expect(hslTripleToHex("0 100% 50%")).toBe("#ff0000");
		expect(hslTripleToHex("120 100% 50%")).toBe("#00ff00");
		expect(hslTripleToHex("240 100% 50%")).toBe("#0000ff");
	});

	it("returns null for empty / non-triple values", () => {
		expect(hslTripleToHex("")).toBeNull();
		expect(hslTripleToHex("   ")).toBeNull();
		expect(hslTripleToHex("#ffffff")).toBeNull();
		expect(hslTripleToHex("rgb(1,2,3)")).toBeNull();
	});
});

import { describe, expect, it } from "vitest";
import { filmstripTiles, tileCountForWidth, windowPeaks } from "./clipVisuals";

describe("tileCountForWidth", () => {
	it("gives at least one tile for any positive width", () => {
		expect(tileCountForWidth(1)).toBe(1);
		expect(tileCountForWidth(40)).toBe(1);
	});
	it("scales ~one tile per `per` px and clamps at max", () => {
		expect(tileCountForWidth(180, 90)).toBe(2);
		expect(tileCountForWidth(900, 90)).toBe(10);
		expect(tileCountForWidth(100000, 90, 24)).toBe(24);
	});
	it("is zero for non-positive width", () => {
		expect(tileCountForWidth(0)).toBe(0);
		expect(tileCountForWidth(-10)).toBe(0);
	});
});

describe("filmstripTiles", () => {
	// A 10s asset sampled every 2s → frames at 0,2,4,6,8,10.
	const strip = { timesSec: [0, 2, 4, 6, 8, 10] };

	it("returns [] with no frames or a degenerate window", () => {
		expect(filmstripTiles({ timesSec: [] }, 0, 5, 4)).toEqual([]);
		expect(filmstripTiles(strip, 5, 5, 4)).toEqual([]);
		expect(filmstripTiles(strip, 8, 2, 4)).toEqual([]);
		expect(filmstripTiles(strip, 0, 5, 0)).toEqual([]);
	});

	it("tiles the full width with no gaps", () => {
		const tiles = filmstripTiles(strip, 0, 10, 5);
		expect(tiles).toHaveLength(5);
		expect(tiles[0].xFrac).toBeCloseTo(0);
		for (const t of tiles) expect(t.wFrac).toBeCloseTo(0.2);
		// Last tile ends flush at 1.0.
		const last = tiles[tiles.length - 1];
		expect(last.xFrac + last.wFrac).toBeCloseTo(1);
	});

	it("picks the nearest captured frame at each tile's center", () => {
		// 3 tiles over [0,12) → centers at src 2,6,10 → land exactly on frames
		// t=2,6,10 = indices 1,3,5 (no ambiguity: the sampled asset spans 0..10 but
		// centers pin to captured stamps).
		const wide = { timesSec: [0, 2, 4, 6, 8, 10] };
		const tiles = filmstripTiles(wide, 0, 12, 3);
		expect(tiles.map((t) => t.frameIndex)).toEqual([1, 3, 5]);
	});

	it("slices only the source window — a trimmed clip shows its own frames", () => {
		// Window [3,9), 3 tiles → centers at src 4,6,8 → land on frames t=4,6,8 =
		// indices 2,3,4. A trimmed clip therefore paints only its own slice, never
		// the whole asset (indices 0..5).
		const tiles = filmstripTiles(strip, 3, 9, 3);
		expect(tiles.map((t) => t.frameIndex)).toEqual([2, 3, 4]);
	});
});

describe("windowPeaks", () => {
	// 10 uniform peaks across a 10s asset: index i covers [i, i+1) seconds.
	const peaks = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9];

	it("returns [] on degenerate inputs", () => {
		expect(windowPeaks([], 10, 0, 5, 4)).toEqual([]);
		expect(windowPeaks(peaks, 0, 0, 5, 4)).toEqual([]);
		expect(windowPeaks(peaks, 10, 5, 5, 4)).toEqual([]);
		expect(windowPeaks(peaks, 10, 0, 5, 0)).toEqual([]);
	});

	it("covers only the source window, not the whole asset", () => {
		// Window [5,10) → peak indices 5..9 → values 0.5..0.9. Five buckets = 1:1.
		const out = windowPeaks(peaks, 10, 5, 10, 5);
		expect(out).toHaveLength(5);
		expect(out).toEqual([0.5, 0.6, 0.7, 0.8, 0.9]);
	});

	it("max-downsamples when there are more source samples than buckets", () => {
		// Full window, 2 buckets → each bucket takes the max of its half.
		const out = windowPeaks(peaks, 10, 0, 10, 2);
		expect(out).toEqual([0.4, 0.9]);
	});

	it("clamps a window running past the decoded length", () => {
		// [8,20) clamps to [8,10) → indices 8,9.
		const out = windowPeaks(peaks, 10, 8, 20, 2);
		expect(out).toHaveLength(2);
		expect(Math.max(...out)).toBeCloseTo(0.9);
	});
});

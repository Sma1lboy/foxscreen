import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import { padRanges, sourceRangesToTimeline, sourceTimeToTimeline } from "./sourceMap";

function clip(over: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: "c1",
		assetId: "a1",
		name: "x.mp4",
		sourcePath: "/x.mp4",
		trackIndex: 0,
		startSec: 0,
		inSec: 0,
		outSec: 5,
		...over,
	};
}

describe("sourceTimeToTimeline", () => {
	it("maps a source moment inside the window; null outside", () => {
		const c = clip({ startSec: 10, inSec: 2, outSec: 8 });
		expect(sourceTimeToTimeline(c, 2)).toBe(10);
		expect(sourceTimeToTimeline(c, 5)).toBe(13);
		expect(sourceTimeToTimeline(c, 1)).toBeNull(); // before the in-point
		expect(sourceTimeToTimeline(c, 8)).toBeNull(); // out-point is exclusive
	});
	it("divides by speed", () => {
		const c = clip({ startSec: 10, inSec: 2, outSec: 8, speed: 2 });
		expect(sourceTimeToTimeline(c, 6)).toBe(12); // 4 source s at 2x = 2 timeline s
	});
});

describe("sourceRangesToTimeline", () => {
	it("intersects source ranges with each clip window and converts at clip speed", () => {
		// Two clips cut from the same file: [2,5) at t=0 and [10,14) at t=3, 2x.
		const clips = [
			clip({ id: "a", startSec: 0, inSec: 2, outSec: 5 }),
			clip({ id: "b", startSec: 3, inSec: 10, outSec: 14, speed: 2 }),
		];
		// Word at source [3, 4) → timeline [1, 2). Word at source [11, 13) → [3.5, 4.5).
		expect(
			sourceRangesToTimeline(
				clips,
				[
					[3, 4],
					[11, 13],
				],
				"/x.mp4",
			),
		).toEqual([
			[1, 2],
			[3.5, 4.5],
		]);
	});

	it("drops ranges that were already cut away and clamps partial overlaps", () => {
		const clips = [clip({ id: "a", startSec: 0, inSec: 2, outSec: 5 })];
		expect(
			sourceRangesToTimeline(clips, [
				[0, 1], // fully before the in-point → gone
				[4.5, 9], // clamps to [4.5, 5) → timeline [2.5, 3)
			]),
		).toEqual([[2.5, 3]]);
	});

	it("a source moment kept in TWO clips surfaces twice (merged when adjacent)", () => {
		const clips = [
			clip({ id: "a", startSec: 0, inSec: 0, outSec: 2 }),
			clip({ id: "b", startSec: 5, inSec: 1, outSec: 3 }), // re-uses source [1,2)
		];
		expect(sourceRangesToTimeline(clips, [[1, 1.5]])).toEqual([
			[1, 1.5],
			[5, 5.5],
		]);
	});

	it("filters by sourcePath when given", () => {
		const clips = [
			clip({ id: "a", sourcePath: "/x.mp4" }),
			clip({ id: "b", sourcePath: "/y.mp4", startSec: 10 }),
		];
		expect(sourceRangesToTimeline(clips, [[0, 1]], "/y.mp4")).toEqual([[10, 11]]);
	});
});

describe("padRanges", () => {
	it("grows both sides and merges ranges that now touch", () => {
		expect(
			padRanges(
				[
					[1, 2],
					[2.3, 3],
				],
				0.2,
			),
		).toEqual([[0.8, 3.2]]);
	});
	it("clamps to zero and supports zero pad", () => {
		expect(padRanges([[0.1, 1]], 0.2)).toEqual([[0, 1.2]]);
		expect(padRanges([[1, 2]], 0)).toEqual([[1, 2]]);
	});
});

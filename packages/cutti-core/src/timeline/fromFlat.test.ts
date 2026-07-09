import { describe, expect, it } from "vitest";
import type { CuttiProject } from "../types";
import { timelineFromFlat } from "./fromFlat";

const flat = (segs: Array<Partial<CuttiProject["tracks"][0]["segments"][0]>>): CuttiProject => ({
	version: 1,
	tracks: [
		{
			kind: "video",
			segments: segs.map((s, i) => ({
				id: `s${i}`,
				sourceVideoID: "src",
				startSeconds: 0,
				endSeconds: 1,
				text: `seg ${i}`,
				speedRate: 1,
				...s,
			})),
		},
	],
});

const opts = {
	sourcePath: "/media/talk.mp4",
	makeId: (() => {
		let n = 0;
		return () => `c${++n}`;
	})(),
};

describe("timelineFromFlat", () => {
	it("lays kept segments back-to-back from t=0 with source windows as in/out", () => {
		const { clips, tracks, warnings } = timelineFromFlat(
			flat([
				{ startSeconds: 2, endSeconds: 5 },
				{ startSeconds: 10, endSeconds: 12.5 },
			]),
			{ sourcePath: "/media/talk.mp4", assetId: "a9" },
		);
		expect(clips).toHaveLength(2);
		expect(clips[0]).toMatchObject({
			assetId: "a9",
			name: "talk.mp4",
			sourcePath: "/media/talk.mp4",
			trackIndex: 0,
			startSec: 0,
			inSec: 2,
			outSec: 5,
		});
		expect(clips[1]).toMatchObject({ startSec: 3, inSec: 10, outSec: 12.5 });
		expect(tracks).toHaveLength(1);
		expect(warnings).toEqual([]);
	});

	it("carries speed onto the clip (timeline span rescales) and drops empty source windows", () => {
		const { clips, warnings } = timelineFromFlat(
			flat([
				{ startSeconds: 0, endSeconds: 2, speedRate: 2 },
				{ startSeconds: 3, endSeconds: 3 },
				{ startSeconds: 5, endSeconds: 6 },
			]),
			opts,
		);
		expect(clips).toHaveLength(2);
		expect(clips[0]?.speed).toBe(2);
		// 2s of source at 2x = 1s of timeline, so the next clip starts at 1.
		expect(clips[1]?.startSec).toBe(1);
		expect(warnings.some((w) => w.includes("dropped"))).toBe(true);
	});

	it("carries non-default volume onto the clip", () => {
		const { clips } = timelineFromFlat(flat([{ volumeLevel: 0.5 }, { volumeLevel: 1 }]), opts);
		expect(clips[0]?.volume).toBe(0.5);
		expect(clips[1]?.volume).toBeUndefined();
	});
});

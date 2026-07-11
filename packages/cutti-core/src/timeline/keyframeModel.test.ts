import { describe, expect, it } from "vitest";
import { gainAt, type TimelineClip } from "./clipModel";
import { animatedValueAt, keyframeValueAt, normalizeKeyframes } from "./keyframeModel";
import { applyTimelineOps, TimelineOpError, type TimelineState } from "./ops";
import { DEFAULT_TRACKS } from "./trackModel";

function clip(over: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: "c1",
		assetId: "a1",
		name: "x.mp4",
		sourcePath: "/x.mp4",
		trackIndex: 0,
		startSec: 0,
		inSec: 0,
		outSec: 10,
		...over,
	};
}

const state = (clips: TimelineClip[]): TimelineState => ({
	clips,
	tracks: DEFAULT_TRACKS,
	transitions: [],
	markers: [],
});

describe("keyframe interpolation", () => {
	it("clamps before/after the track and lerps linearly between", () => {
		const track = [
			{ t: 1, v: 0, interp: "linear" as const },
			{ t: 3, v: 100 },
		];
		expect(keyframeValueAt(track, 0, 42)).toBe(0);
		expect(keyframeValueAt(track, 2, 42)).toBe(50);
		expect(keyframeValueAt(track, 5, 42)).toBe(100);
		expect(keyframeValueAt(undefined, 2, 42)).toBe(42); // no track → fallback
	});

	it("hold keeps the left value; smooth eases; duplicate times keep the last", () => {
		const hold = [
			{ t: 0, v: 5, interp: "hold" as const },
			{ t: 2, v: 9 },
		];
		expect(keyframeValueAt(hold, 1.9, 0)).toBe(5);
		expect(keyframeValueAt(hold, 2, 0)).toBe(9);
		const smooth = [
			{ t: 0, v: 0 }, // default smooth
			{ t: 2, v: 1 },
		];
		const mid = keyframeValueAt(smooth, 1, 0);
		expect(mid).toBeCloseTo(0.5, 10); // smoothstep is symmetric at the midpoint
		expect(keyframeValueAt(smooth, 0.5, 0)).toBeLessThan(0.25); // eased, not linear
		expect(
			normalizeKeyframes([
				{ t: 1, v: 1 },
				{ t: 1, v: 2 },
			]),
		).toEqual([{ t: 1, v: 2 }]);
	});

	it("animatedValueAt is clip-relative and falls back to the static field", () => {
		const c = clip({
			startSec: 10,
			posX: 7,
			keyframes: {
				opacity: [
					{ t: 0, v: 1, interp: "linear" },
					{ t: 2, v: 0 },
				],
			},
		});
		expect(animatedValueAt(c, "opacity", 11)).toBeCloseTo(0.5, 10); // 1s into the clip
		expect(animatedValueAt(c, "posX", 11)).toBe(7); // no track → static
	});

	it("volume keyframes drive gainAt (fade the track defines wins over statics)", () => {
		const c = clip({
			volume: 1,
			keyframes: {
				volume: [
					{ t: 0, v: 0, interp: "linear" },
					{ t: 2, v: 1 },
				],
			},
		});
		expect(gainAt(c, 0)).toBe(0);
		expect(gainAt(c, 1)).toBeCloseTo(0.5, 10);
		expect(gainAt(c, 5)).toBe(1);
	});
});

describe("setKeyframes op", () => {
	it("sets, replaces, and clears a track; validates rows", () => {
		const { state: next } = applyTimelineOps(state([clip()]), [
			{
				op: "setKeyframes",
				clipId: "c1",
				property: "scale",
				keyframes: [
					[0, 1],
					[2, 0.5, "hold"],
				],
			},
		]);
		expect(next.clips[0]?.keyframes?.scale).toEqual([
			{ t: 0, v: 1 },
			{ t: 2, v: 0.5, interp: "hold" },
		]);
		const { state: cleared } = applyTimelineOps(next, [
			{ op: "setKeyframes", clipId: "c1", property: "scale", keyframes: [] },
		]);
		expect(cleared.clips[0]?.keyframes).toBeUndefined();
		expect(() =>
			applyTimelineOps(state([clip()]), [
				{ op: "setKeyframes", clipId: "c1", property: "crop" as never, keyframes: [] },
			]),
		).toThrow(/keyframable/);
		expect(() =>
			applyTimelineOps(state([clip()]), [
				{ op: "setKeyframes", clipId: "c1", property: "scale", keyframes: [[-1, 1]] },
			]),
		).toThrow(TimelineOpError);
	});

	it("setClip on an animated property clears its track (statics win back)", () => {
		const { state: animated } = applyTimelineOps(state([clip()]), [
			{ op: "setKeyframes", clipId: "c1", property: "opacity", keyframes: [[0, 0.2]] },
			{ op: "setKeyframes", clipId: "c1", property: "scale", keyframes: [[0, 0.4]] },
		]);
		const { state: next } = applyTimelineOps(animated, [
			{ op: "setClip", clipId: "c1", patch: { opacity: 0.9 } },
		]);
		expect(next.clips[0]?.keyframes?.opacity).toBeUndefined();
		expect(next.clips[0]?.keyframes?.scale).toBeDefined();
		expect(next.clips[0]?.opacity).toBe(0.9);
	});
});

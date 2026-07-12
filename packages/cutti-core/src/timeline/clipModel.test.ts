import { describe, expect, it } from "vitest";
import {
	buildClipCanvasFilter,
	clipAtTime,
	clipBlendMode,
	clipColor,
	clipColorMatrix,
	clipCompositeOperation,
	clipCrop,
	clipDuration,
	clipEndSec,
	clipHandles,
	clipOpacity,
	clipReversed,
	clipRotationDeg,
	clipScale,
	clipSourceDuration,
	clipSourceTimeAt,
	clipSourceWindow,
	clipSpeed,
	clipsInMarquee,
	clipsInTimeWindow,
	clipsTotalDuration,
	clipTransform,
	duplicateClip,
	gainAt,
	hasCrop,
	isImageClip,
	MAX_CLIP_SCALE,
	MAX_CLIP_SPEED,
	MAX_CLIP_VOLUME,
	MIN_CLIP_LENGTH,
	MIN_CLIP_SCALE,
	MIN_CLIP_SPEED,
	nextClipStart,
	normalizeTimeRanges,
	nudgeClip,
	offsetClips,
	pasteClipsAt,
	rampClipSpeed,
	rippleDeleteClip,
	rippleDeleteRanges,
	shiftClipsAfter,
	slipClipSource,
	splitClipAt,
	type TimelineClip,
	trackEndSec,
	trackGaps,
} from "./clipModel";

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

describe("clipDuration / clipEndSec", () => {
	it("duration = outSec - inSec", () => {
		expect(clipDuration(clip({ inSec: 2, outSec: 6 }))).toBe(4);
	});
	it("clamps a negative window to 0", () => {
		expect(clipDuration(clip({ inSec: 6, outSec: 2 }))).toBe(0);
	});
	it("end = startSec + duration (timeline position, not source)", () => {
		expect(clipEndSec(clip({ startSec: 10, inSec: 1, outSec: 4 }))).toBe(13);
	});
});

describe("clip speed", () => {
	it("defaults to 1 and clamps to [MIN_CLIP_SPEED, MAX_CLIP_SPEED]", () => {
		expect(clipSpeed(clip())).toBe(1);
		expect(clipSpeed(clip({ speed: 20 }))).toBe(MAX_CLIP_SPEED);
		expect(clipSpeed(clip({ speed: 0.01 }))).toBe(MIN_CLIP_SPEED);
		expect(clipSpeed(clip({ speed: Number.NaN }))).toBe(1);
	});
	it("timeline duration = source window / speed; source duration is unscaled", () => {
		const c = clip({ inSec: 0, outSec: 4, speed: 2 });
		expect(clipSourceDuration(c)).toBe(4);
		expect(clipDuration(c)).toBe(2);
		expect(clipEndSec(c)).toBe(2);
	});
	it("clipSourceTimeAt maps timeline → source at the clip's rate", () => {
		const c = clip({ startSec: 10, inSec: 1, outSec: 9, speed: 2 });
		expect(clipSourceTimeAt(c, 10)).toBe(1);
		expect(clipSourceTimeAt(c, 12)).toBe(5); // 2 timeline s × 2x = 4 source s
	});
	it("splitClipAt cuts the source window at speed-scaled offset", () => {
		const c = clip({ startSec: 0, inSec: 0, outSec: 8, speed: 2 }); // 4s on timeline
		const halves = splitClipAt(c, 1, () => "right");
		expect(halves).not.toBeNull();
		const [left, right] = halves as [TimelineClip, TimelineClip];
		expect(left.outSec).toBe(2); // 1 timeline s at 2x = 2 source s
		expect(right.inSec).toBe(2);
		expect(right.startSec).toBe(1);
		expect(clipDuration(left) + clipDuration(right)).toBe(4);
	});
});

describe("clipCrop / hasCrop", () => {
	it("defaults to zero insets; clamps each to [0, 0.95]", () => {
		expect(clipCrop(clip())).toEqual({ top: 0, right: 0, bottom: 0, left: 0 });
		const c = clipCrop(clip({ crop: { top: -1, left: 2, right: 0.3 } }));
		expect(c.top).toBe(0);
		expect(c.left).toBe(0.95 * (0.95 / 1.25)); // pair-rescaled below
	});
	it("rescales an opposing pair that would leave nothing", () => {
		const c = clipCrop(clip({ crop: { left: 0.6, right: 0.6 } }));
		expect(c.left + c.right).toBeCloseTo(0.95, 10);
		expect(c.left).toBeCloseTo(c.right, 10);
	});
	it("hasCrop is false only for all-zero insets", () => {
		expect(hasCrop(clipCrop(clip()))).toBe(false);
		expect(hasCrop(clipCrop(clip({ crop: { top: 0.1 } })))).toBe(true);
	});
});

describe("trackEndSec / clipsTotalDuration", () => {
	const clips = [
		clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 3 }), // ends 3 on t0
		clip({ id: "b", trackIndex: 0, startSec: 5, inSec: 0, outSec: 2 }), // ends 7 on t0
		clip({ id: "c", trackIndex: 1, startSec: 0, inSec: 0, outSec: 10 }), // ends 10 on t1
	];
	it("trackEndSec is the rightmost edge on that track only", () => {
		expect(trackEndSec(clips, 0)).toBe(7);
		expect(trackEndSec(clips, 1)).toBe(10);
		expect(trackEndSec(clips, 2)).toBe(0); // empty lane
	});
	it("clipsTotalDuration is the rightmost edge across all tracks", () => {
		expect(clipsTotalDuration(clips)).toBe(10);
		expect(clipsTotalDuration([])).toBe(0);
	});
});

describe("trackGaps", () => {
	it("reports half-open empty spans between clips (and a leading gap)", () => {
		const clips = [
			clip({ id: "a", startSec: 1, inSec: 0, outSec: 2 }), // [1,3)
			clip({ id: "b", startSec: 5, inSec: 0, outSec: 1 }), // [5,6)
		];
		expect(trackGaps(clips, 0)).toEqual([
			[0, 1],
			[3, 5],
		]);
	});
	it("contiguous track → no gaps; horizon extends the tail", () => {
		const clips = [clip({ id: "a", startSec: 0, inSec: 0, outSec: 3 })];
		expect(trackGaps(clips, 0)).toEqual([]);
		expect(trackGaps(clips, 0, 5)).toEqual([[3, 5]]);
		// Empty lane measured against a horizon is one big gap.
		expect(trackGaps(clips, 1, 5)).toEqual([[0, 5]]);
	});
});

describe("clipAtTime", () => {
	// Two contiguous clips on V1, plus an overlapping clip on V2.
	const a = clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 4 }); // [0,4)
	const b = clip({ id: "b", trackIndex: 0, startSec: 6, inSec: 0, outSec: 3 }); // [6,9)
	const v2 = clip({ id: "v2", trackIndex: 1, startSec: 2, inSec: 0, outSec: 5 }); // [2,7)
	const audio = clip({ id: "au", trackIndex: 2, startSec: 0, inSec: 0, outSec: 100 });
	const clips = [a, b, v2, audio];

	it("returns the clip whose half-open span contains the time", () => {
		expect(clipAtTime(clips, 1)?.id).toBe("a");
		expect(clipAtTime(clips, 6.5)?.id).toBe("b");
	});
	it("topmost video track wins on overlap (trackIndex 0 over 1)", () => {
		// t=3 is inside both a ([0,4) on V1) and v2 ([2,7) on V2) → V1 wins.
		expect(clipAtTime(clips, 3)?.id).toBe("a");
		// t=5 is only inside v2 (a has ended) → V2.
		expect(clipAtTime(clips, 5)?.id).toBe("v2");
	});
	it("ignores audio-track clips", () => {
		// t=10 is only under the audio clip → no video clip.
		expect(clipAtTime(clips, 10)).toBeNull();
	});
	it("returns null in a gap", () => {
		// gap on V1 between [4,6); v2 ends at 7, so 5.5 is still v2 — use a real gap.
		expect(clipAtTime([a, b], 5)).toBeNull();
	});
	it("the end boundary is exclusive (start is inclusive)", () => {
		expect(clipAtTime([a], 0)?.id).toBe("a"); // exact start → this clip
		expect(clipAtTime([a], 4)).toBeNull(); // exact end → not this clip
		// At a contiguous seam the next clip owns the boundary.
		const seam = clip({ id: "seam", trackIndex: 0, startSec: 4, inSec: 0, outSec: 2 });
		expect(clipAtTime([a, seam], 4)?.id).toBe("seam");
	});
	it("returns null for an empty timeline", () => {
		expect(clipAtTime([], 0)).toBeNull();
	});
});

describe("image clips (kind: image)", () => {
	const bg = clip({ id: "bg", kind: "image", trackIndex: 1, startSec: 0, inSec: 0, outSec: 4 });
	const vid = clip({ id: "vid", trackIndex: 0, startSec: 0, inSec: 0, outSec: 4 });

	it("isImageClip identifies stills only", () => {
		expect(isImageClip(bg)).toBe(true);
		expect(isImageClip(vid)).toBe(false);
		expect(isImageClip(clip({ kind: "text" }))).toBe(false);
	});
	it("is picture: sequences + composites (a full-frame image under footage is the background)", () => {
		// Footage on track 0 wins the single-source preview; the image is the layer below.
		expect(clipAtTime([vid, bg], 2)?.id).toBe("vid");
		// With no footage over it, the image itself is the picture at that time.
		expect(clipAtTime([bg], 2)?.id).toBe("bg");
	});
	it("carries no audio (gainAt is always 0, even unmuted with volume)", () => {
		expect(gainAt(clip({ kind: "image", volume: 1, outSec: 4 }), 2)).toBe(0);
	});
	it("reads its source window as display duration", () => {
		expect(clipDuration(bg)).toBe(4);
		expect(clipEndSec(bg)).toBe(4);
	});
});

describe("nextClipStart", () => {
	const a = clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 4 });
	const b = clip({ id: "b", trackIndex: 0, startSec: 6, inSec: 0, outSec: 3 });
	const v2 = clip({ id: "v2", trackIndex: 1, startSec: 2, inSec: 0, outSec: 5 });
	const audio = clip({ id: "au", trackIndex: 2, startSec: 12, inSec: 0, outSec: 1 });
	const clips = [a, b, v2, audio];

	it("is the smallest video-clip start strictly greater than t", () => {
		expect(nextClipStart(clips, 0)).toBe(2); // v2 starts at 2
		expect(nextClipStart(clips, 2)).toBe(6); // strictly greater → skips v2 itself
		expect(nextClipStart(clips, 5)).toBe(6);
	});
	it("ignores audio tracks and returns null past the last video clip", () => {
		expect(nextClipStart(clips, 6)).toBeNull(); // audio at 12 is not counted
		expect(nextClipStart([], 0)).toBeNull();
	});
});

describe("splitClipAt", () => {
	// timeline span [10,16], source window [2,8] (dur 6)
	const base = clip({ startSec: 10, inSec: 2, outSec: 8 });

	it("divides both the timeline span and the source window at the cut", () => {
		const res = splitClipAt(base, 13, () => "right-id"); // offset 3
		if (res === null) throw new Error("expected a split");
		const [l, r] = res;
		// left keeps the head, right takes the tail
		expect(l.startSec).toBe(10);
		expect(l.inSec).toBe(2);
		expect(l.outSec).toBe(5); // inSec + offset
		expect(r.id).toBe("right-id");
		expect(r.startSec).toBe(13);
		expect(r.inSec).toBe(5);
		expect(r.outSec).toBe(8);
		// halves are contiguous and conserve the original duration
		expect(clipEndSec(l)).toBe(r.startSec);
		expect(clipDuration(l) + clipDuration(r)).toBeCloseTo(clipDuration(base), 10);
	});

	it("rejects a cut too close to the left edge (< MIN_CLIP_LENGTH)", () => {
		expect(splitClipAt(base, 10 + MIN_CLIP_LENGTH / 2)).toBeNull();
	});
	it("rejects a cut too close to the right edge", () => {
		expect(splitClipAt(base, 16 - MIN_CLIP_LENGTH / 2)).toBeNull();
	});
	it("rejects a cut outside the clip span", () => {
		expect(splitClipAt(base, 5)).toBeNull();
		expect(splitClipAt(base, 20)).toBeNull();
	});
});

describe("duplicateClip", () => {
	// timeline span [10,16], source window [2,8] on track 1
	const base = clip({ id: "orig", trackIndex: 1, startSec: 10, inSec: 2, outSec: 8 });

	it("places the copy immediately after the original on the same track", () => {
		const dup = duplicateClip(base, () => "dup-id");
		expect(dup.id).toBe("dup-id");
		expect(dup.startSec).toBe(clipEndSec(base)); // 16
		expect(dup.trackIndex).toBe(1);
		// source window + audio carried over unchanged
		expect(dup.inSec).toBe(2);
		expect(dup.outSec).toBe(8);
		expect(clipDuration(dup)).toBe(clipDuration(base));
	});

	it("preserves audio fields and only the id + startSec differ", () => {
		const withAudio = clip({ volume: 0.5, muted: true, fadeInSec: 1, fadeOutSec: 2 });
		const dup = duplicateClip(withAudio, () => "x");
		expect(dup.volume).toBe(0.5);
		expect(dup.muted).toBe(true);
		expect(dup.fadeInSec).toBe(1);
		expect(dup.fadeOutSec).toBe(2);
		expect(dup).toMatchObject({ ...withAudio, id: "x", startSec: clipEndSec(withAudio) });
	});

	it("uses an injected makeId for deterministic ids", () => {
		expect(duplicateClip(base, () => "fixed").id).toBe("fixed");
	});
});

describe("nudgeClip", () => {
	const base = clip({ startSec: 5 });

	it("shifts startSec by the (signed) delta", () => {
		expect(nudgeClip(base, 1.5).startSec).toBe(6.5);
		expect(nudgeClip(base, -2).startSec).toBe(3);
	});
	it("clamps the left edge at 0", () => {
		expect(nudgeClip(base, -100).startSec).toBe(0);
	});
	it("leaves every other field untouched", () => {
		expect(nudgeClip(base, 1)).toMatchObject({ ...base, startSec: 6 });
	});
});

describe("offsetClips", () => {
	const clips = [
		clip({ id: "a", startSec: 4, inSec: 0, outSec: 2 }),
		clip({ id: "b", startSec: 9, inSec: 0, outSec: 3 }),
	];

	it("returns [] for an empty set", () => {
		expect(offsetClips([], 5, () => "x")).toEqual([]);
	});

	it("shifts every clip and preserves relative offsets", () => {
		let n = 0;
		const out = offsetClips(clips, 3, () => `id-${++n}`);
		expect(out.map((c) => c.startSec)).toEqual([7, 12]); // +3 each
		// relative gap (5s) is preserved
		expect(out[1].startSec - out[0].startSec).toBe(9 - 4);
	});

	it("mints fresh deterministic ids from makeId", () => {
		let n = 0;
		const out = offsetClips(clips, 0, () => `id-${++n}`);
		expect(out.map((c) => c.id)).toEqual(["id-1", "id-2"]);
	});

	it("clamps so the earliest clip never goes below 0, moving the whole set together", () => {
		// earliest is at 4; a -10 shift would push it to -6, so clamp to -4.
		const out = offsetClips(clips, -10, () => "x");
		expect(out[0].startSec).toBe(0); // 4 - 4
		expect(out[1].startSec).toBe(5); // 9 - 4 — relative gap intact
	});
});

describe("pasteClipsAt", () => {
	const clipboard = [
		clip({ id: "a", startSec: 4, inSec: 0, outSec: 2 }),
		clip({ id: "b", startSec: 9, inSec: 0, outSec: 3 }),
	];

	it("returns [] for an empty clipboard", () => {
		expect(pasteClipsAt([], 10, () => "x")).toEqual([]);
	});

	it("lands the earliest clip at atSec, preserving relative offsets + fresh ids", () => {
		let n = 0;
		const out = pasteClipsAt(clipboard, 20, () => `p-${++n}`);
		expect(out[0].startSec).toBe(20); // earliest (was 4) → atSec
		expect(out[1].startSec).toBe(25); // kept its +5 gap
		expect(out.map((c) => c.id)).toEqual(["p-1", "p-2"]);
	});

	it("clamps a paste at 0 (or negative) so nothing goes below 0", () => {
		const out = pasteClipsAt(clipboard, 0, () => "x");
		expect(out[0].startSec).toBe(0);
		expect(out[1].startSec).toBe(5);
	});
});

describe("rippleDeleteClip", () => {
	const clips = [
		clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 3 }), // [0,3)
		clip({ id: "b", trackIndex: 0, startSec: 3, inSec: 0, outSec: 4 }), // [3,7) — to delete (dur 4)
		clip({ id: "c", trackIndex: 0, startSec: 8, inSec: 0, outSec: 2 }), // [8,10)
		clip({ id: "d", trackIndex: 1, startSec: 9, inSec: 0, outSec: 2 }), // other track
	];

	it("removes the clip and shifts later same-track clips left by its duration", () => {
		const out = rippleDeleteClip(clips, "b");
		expect(out.map((c) => c.id)).toEqual(["a", "c", "d"]);
		expect(out.find((c) => c.id === "a")?.startSec).toBe(0); // before the cut — unchanged
		expect(out.find((c) => c.id === "c")?.startSec).toBe(4); // 8 - 4
		expect(out.find((c) => c.id === "d")?.startSec).toBe(9); // other track — unchanged
	});

	it("returns the input unchanged when the id is missing", () => {
		expect(rippleDeleteClip(clips, "nope")).toBe(clips);
	});

	it("clamps shifted starts at 0", () => {
		const two = [
			clip({ id: "x", trackIndex: 0, startSec: 0, inSec: 0, outSec: 5 }), // dur 5
			clip({ id: "y", trackIndex: 0, startSec: 2, inSec: 0, outSec: 1 }), // overlaps; start < cutEnd → untouched
		];
		// y.startSec (2) < clipEndSec(x)=5, so y is not "after" → left as-is, only x removed.
		const out = rippleDeleteClip(two, "x");
		expect(out).toEqual([two[1]]);
	});
});

describe("gainAt", () => {
	// timeline span [10,20] (dur 10)
	const base = clip({ startSec: 10, inSec: 0, outSec: 10 });

	it("returns 0 outside the clip span (both edges exclusive at the tail)", () => {
		expect(gainAt(base, 9.999)).toBe(0);
		expect(gainAt(base, 20)).toBe(0); // right edge is exclusive
		expect(gainAt(base, 25)).toBe(0);
	});

	it("muted is always 0, even mid-clip with volume + fades", () => {
		expect(gainAt({ ...base, muted: true, volume: 1, fadeInSec: 2, fadeOutSec: 2 }, 15)).toBe(0);
	});

	it("plays the clip volume flat in the middle (default 1)", () => {
		expect(gainAt(base, 15)).toBe(1);
		expect(gainAt({ ...base, volume: 0.5 }, 15)).toBe(0.5);
	});

	it("ramps 0→volume across the fade-in head", () => {
		const c = { ...base, volume: 1, fadeInSec: 4 };
		expect(gainAt(c, 10)).toBe(0); // exact start
		expect(gainAt(c, 11)).toBeCloseTo(0.25, 10);
		expect(gainAt(c, 12)).toBeCloseTo(0.5, 10);
		expect(gainAt(c, 14)).toBeCloseTo(1, 10); // fade-in done
		// fade-in scales the clip volume too
		expect(gainAt({ ...c, volume: 0.5 }, 12)).toBeCloseTo(0.25, 10);
	});

	it("ramps volume→0 across the fade-out tail", () => {
		const c = { ...base, volume: 1, fadeOutSec: 4 };
		expect(gainAt(c, 16)).toBeCloseTo(1, 10); // just before fade-out
		expect(gainAt(c, 18)).toBeCloseTo(0.5, 10);
		expect(gainAt(c, 19)).toBeCloseTo(0.25, 10);
	});

	it("clamps each fade to half the clip duration so they never overlap", () => {
		// dur 10 → half is 5; ask for 8s fades, both clamp to 5s and meet at the middle.
		const c = { ...base, volume: 1, fadeInSec: 8, fadeOutSec: 8 };
		expect(gainAt(c, 12.5)).toBeCloseTo(0.5, 10); // halfway up the (clamped) 5s fade-in
		expect(gainAt(c, 15)).toBeCloseTo(1, 10); // they meet at full gain at the midpoint
		expect(gainAt(c, 17.5)).toBeCloseTo(0.5, 10); // halfway down the 5s fade-out
	});

	it("allows gain above unity up to MAX_CLIP_VOLUME (+12 dB headroom)", () => {
		expect(gainAt({ ...base, volume: 4 }, 15)).toBe(4);
		expect(gainAt({ ...base, volume: 8 }, 15)).toBe(MAX_CLIP_VOLUME); // clamped
		// a boosted volume still rides the fade envelope down toward 0.
		expect(gainAt({ ...base, volume: 2, fadeInSec: 4 }, 11)).toBeCloseTo(0.5, 10);
	});
});

describe("normalizeTimeRanges / rippleDeleteRanges", () => {
	const mkId = (() => {
		let n = 0;
		return () => `r${++n}`;
	})();

	it("normalizeTimeRanges merges overlapping/touching ranges and drops invalid ones", () => {
		expect(
			normalizeTimeRanges([
				[5, 6],
				[1, 2],
				[2, 3],
				[2.5, 2.6],
				[4, 4], // empty → dropped
				[-1, 0.5], // clamped to [0, 0.5)
			]),
		).toEqual([
			[0, 0.5],
			[1, 3],
			[5, 6],
		]);
	});

	it("removes swallowed clips, trims straddlers, and shifts later clips left", () => {
		const clips = [
			clip({ id: "a", startSec: 0, inSec: 0, outSec: 4 }), // straddles cut start
			clip({ id: "b", startSec: 4, inSec: 10, outSec: 12 }), // swallowed
			clip({ id: "c", startSec: 6, inSec: 20, outSec: 24 }), // after → shifts
		];
		const {
			clips: next,
			removedClipIds,
			removedSec,
		} = rippleDeleteRanges(clips, [[3, 6]], undefined, mkId);
		expect(removedSec).toBe(3);
		expect(removedClipIds).toEqual(["b"]);
		expect(next.find((c) => c.id === "a")).toMatchObject({ startSec: 0, inSec: 0, outSec: 3 });
		expect(next.find((c) => c.id === "c")).toMatchObject({ startSec: 3, inSec: 20, outSec: 24 });
	});

	it("splits a clip that spans the whole range into two contiguous pieces", () => {
		const clips = [clip({ id: "a", startSec: 0, inSec: 0, outSec: 10 })];
		const { clips: next } = rippleDeleteRanges(clips, [[2, 5]], undefined, mkId);
		expect(next).toHaveLength(2);
		expect(next[0]).toMatchObject({ id: "a", startSec: 0, inSec: 0, outSec: 2 });
		expect(next[1]).toMatchObject({ startSec: 2, inSec: 5, outSec: 10 });
		expect(next[1]?.id).not.toBe("a");
	});

	it("is speed-aware: source trim points scale by the clip speed", () => {
		// 8s of source at 2x = timeline [0, 4). Cutting timeline [1, 2) removes
		// source [2, 4) — the piece after resumes at source 4.
		const clips = [clip({ id: "a", startSec: 0, inSec: 0, outSec: 8, speed: 2 })];
		const { clips: next } = rippleDeleteRanges(clips, [[1, 2]], undefined, mkId);
		expect(next[0]).toMatchObject({ id: "a", outSec: 2 });
		expect(next[1]).toMatchObject({ startSec: 1, inSec: 4, outSec: 8 });
	});

	it("drops sub-MIN_CLIP_LENGTH slivers instead of keeping unplayable pieces", () => {
		const clips = [clip({ id: "a", startSec: 0, inSec: 0, outSec: 1 })];
		// Keep only 0.05s at the head — below MIN, the whole clip goes.
		const { clips: next, removedClipIds } = rippleDeleteRanges(clips, [[0.05, 1]], undefined, mkId);
		expect(next).toHaveLength(0);
		expect(removedClipIds).toEqual(["a"]);
	});

	it("trackIndex scopes both the cut and the ripple to one lane", () => {
		const clips = [
			clip({ id: "v", trackIndex: 0, startSec: 0, inSec: 0, outSec: 6 }),
			clip({ id: "aud", trackIndex: 2, startSec: 0, inSec: 0, outSec: 6 }),
		];
		const { clips: next } = rippleDeleteRanges(clips, [[1, 2]], 0, mkId);
		const laneZero = next.filter((c) => c.trackIndex === 0);
		expect(laneZero).toHaveLength(2);
		expect(next.find((c) => c.id === "aud")).toMatchObject({ startSec: 0, inSec: 0, outSec: 6 });
	});

	it("applies multiple ranges as one consistent edit (later ranges unaffected by earlier shifts)", () => {
		const clips = [clip({ id: "a", startSec: 0, inSec: 0, outSec: 10 })];
		const { clips: next, removedSec } = rippleDeleteRanges(
			clips,
			[
				[1, 2],
				[4, 6],
			],
			undefined,
			mkId,
		);
		expect(removedSec).toBe(3);
		expect(next.map((c) => [c.startSec, c.inSec, c.outSec])).toEqual([
			[0, 0, 1],
			[1, 2, 4],
			[3, 6, 10],
		]);
	});
});

describe("clipsInMarquee", () => {
	// Three clips: A [0,5] tk0, B [10,15] tk0, C [4,9] tk1.
	const a = clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 5 });
	const b = clip({ id: "b", trackIndex: 0, startSec: 10, inSec: 0, outSec: 5 });
	const c = clip({ id: "c", trackIndex: 1, startSec: 4, inSec: 0, outSec: 5 }); // [4,9]
	const all = [a, b, c];

	it("selects clips whose span overlaps the time window on in-range tracks", () => {
		// Window [2,6] × track 0 only → A overlaps, B is past it, C is off-track.
		expect(clipsInMarquee(all, 2, 6, 0, 0)).toEqual(["a"]);
	});

	it("includes both tracks when the track range spans them", () => {
		// [3,5] × tracks 0..1 → A ([0,5]) and C ([4,9]) both overlap.
		expect(clipsInMarquee(all, 3, 5, 0, 1).sort()).toEqual(["a", "c"]);
	});

	it("normalises reversed time and track bounds", () => {
		expect(clipsInMarquee(all, 6, 2, 1, 0).sort()).toEqual(["a", "c"]);
	});

	it("counts a touching edge as overlap (inclusive)", () => {
		// Window starts exactly at A's right edge (5) → still counts.
		expect(clipsInMarquee(all, 5, 5, 0, 0)).toEqual(["a"]);
		// Window starts exactly at B's left edge (10).
		expect(clipsInMarquee(all, 10, 10, 0, 0)).toEqual(["b"]);
	});

	it("excludes clips that fall fully inside a time gap", () => {
		// Window [6,9] × track 0 → between A and B, nothing on track 0.
		expect(clipsInMarquee(all, 6, 9, 0, 0)).toEqual([]);
	});

	it("excludes clips outside the track range even when time overlaps", () => {
		// C sits on track 1; restrict to track 0 → excluded.
		expect(clipsInMarquee(all, 4, 9, 0, 0)).toEqual(["a"]);
	});

	it("selects everything for an enveloping marquee", () => {
		expect(clipsInMarquee(all, 0, 100, 0, 5).sort()).toEqual(["a", "b", "c"]);
	});

	it("returns [] for no clips", () => {
		expect(clipsInMarquee([], 0, 10, 0, 2)).toEqual([]);
	});
});

describe("v2 visual adjustment defaults & clamps", () => {
	it("opacity defaults to 1 and clamps to [0,1]", () => {
		expect(clipOpacity(clip())).toBe(1);
		expect(clipOpacity(clip({ opacity: 0.4 }))).toBe(0.4);
		expect(clipOpacity(clip({ opacity: -2 }))).toBe(0);
		expect(clipOpacity(clip({ opacity: 9 }))).toBe(1);
		expect(clipOpacity(clip({ opacity: Number.NaN }))).toBe(1);
	});

	it("scale defaults to 1 and clamps to the allowed range", () => {
		expect(clipScale(clip())).toBe(1);
		expect(clipScale(clip({ scale: 1.5 }))).toBe(1.5);
		expect(clipScale(clip({ scale: 0 }))).toBe(MIN_CLIP_SCALE);
		expect(clipScale(clip({ scale: 99 }))).toBe(MAX_CLIP_SCALE);
	});

	it("rotation defaults to 0 and clamps to ±180", () => {
		expect(clipRotationDeg(clip())).toBe(0);
		expect(clipRotationDeg(clip({ rotationDeg: 45 }))).toBe(45);
		expect(clipRotationDeg(clip({ rotationDeg: 400 }))).toBe(180);
		expect(clipRotationDeg(clip({ rotationDeg: -400 }))).toBe(-180);
	});

	it("blend mode falls back to normal for missing/unknown values", () => {
		expect(clipBlendMode(clip())).toBe("normal");
		expect(clipBlendMode(clip({ blendMode: "screen" }))).toBe("screen");
		// @ts-expect-error invalid mode is coerced back to normal at runtime.
		expect(clipBlendMode(clip({ blendMode: "bogus" }))).toBe("normal");
	});

	it("composite operation maps normal→source-over, passes others through", () => {
		expect(clipCompositeOperation(clip())).toBe("source-over");
		expect(clipCompositeOperation(clip({ blendMode: "multiply" }))).toBe("multiply");
	});

	it("clipColor defaults to 0 and clamps to ±100", () => {
		expect(clipColor(clip())).toEqual({
			exposure: 0,
			contrast: 0,
			saturation: 0,
			temperature: 0,
		});
		expect(clipColor(clip({ exposure: 250, temperature: -250 }))).toEqual({
			exposure: 100,
			contrast: 0,
			saturation: 0,
			temperature: -100,
		});
	});
});

describe("buildClipCanvasFilter", () => {
	it("returns 'none' when every amount is the default", () => {
		expect(buildClipCanvasFilter(clipColor(clip()))).toBe("none");
	});

	it("maps exposure/contrast/saturation to 1±amount/100 multipliers", () => {
		const f = buildClipCanvasFilter(
			clipColor(clip({ exposure: 20, contrast: 12, saturation: -50 })),
		);
		expect(f).toContain("brightness(1.200)");
		expect(f).toContain("contrast(1.120)");
		expect(f).toContain("saturate(0.500)");
	});

	it("warm temperature emits sepia, cool emits hue-rotate", () => {
		expect(buildClipCanvasFilter(clipColor(clip({ temperature: 50 })))).toBe("sepia(0.500)");
		expect(buildClipCanvasFilter(clipColor(clip({ temperature: -50 })))).toBe("hue-rotate(-30deg)");
	});
});

describe("clipColorMatrix", () => {
	const apply = (m: number[], rgb: [number, number, number]) => [
		m[0] * rgb[0] + m[1] * rgb[1] + m[2] * rgb[2] + m[4],
		m[5] * rgb[0] + m[6] * rgb[1] + m[7] * rgb[2] + m[9],
		m[10] * rgb[0] + m[11] * rgb[1] + m[12] * rgb[2] + m[14],
	];

	it("returns null for an untouched grade (parity with 'none')", () => {
		expect(clipColorMatrix(clipColor(clip()))).toBeNull();
	});

	it("exposure scales RGB like CSS brightness", () => {
		const m = clipColorMatrix(clipColor(clip({ exposure: 100 })));
		expect(m).not.toBeNull();
		expect(apply(m as number[], [0.25, 0.5, 0.1])).toEqual([0.5, 1, 0.2]);
	});

	it("contrast pivots around 0.5 like CSS contrast", () => {
		const m = clipColorMatrix(clipColor(clip({ contrast: 100 }))) as number[];
		// contrast(2): 0.5 stays put, 0.25 → 0, 0.75 → 1
		const [r, g, b] = apply(m, [0.5, 0.25, 0.75]);
		expect(r).toBeCloseTo(0.5, 6);
		expect(g).toBeCloseTo(0, 6);
		expect(b).toBeCloseTo(1, 6);
	});

	it("saturation −100 collapses to the luminance grey (CSS saturate(0))", () => {
		const m = clipColorMatrix(clipColor(clip({ saturation: -100 }))) as number[];
		const [r, g, b] = apply(m, [1, 0, 0]);
		expect(r).toBeCloseTo(0.213, 6);
		expect(g).toBeCloseTo(0.213, 6);
		expect(b).toBeCloseTo(0.213, 6);
	});

	it("warm temperature is a partial sepia; full warm maps white to sepia white", () => {
		const m = clipColorMatrix(clipColor(clip({ temperature: 100 }))) as number[];
		const [r, g, b] = apply(m, [1, 1, 1]);
		expect(r).toBeCloseTo(0.393 + 0.769 + 0.189, 6);
		expect(g).toBeCloseTo(0.349 + 0.686 + 0.168, 6);
		expect(b).toBeCloseTo(0.272 + 0.534 + 0.131, 6);
	});

	it("cool temperature leaves grey untouched (hue rotation preserves luma axis)", () => {
		const m = clipColorMatrix(clipColor(clip({ temperature: -100 }))) as number[];
		const [r, g, b] = apply(m, [0.5, 0.5, 0.5]);
		expect(r).toBeCloseTo(0.5, 6);
		expect(g).toBeCloseTo(0.5, 6);
		expect(b).toBeCloseTo(0.5, 6);
	});

	it("composes in the buildClipCanvasFilter order (brightness before contrast)", () => {
		// brightness(2) then contrast(2): 0.3 → 0.6 → 0.7. Reversed it'd be 0.3→0.1→0.2.
		const m = clipColorMatrix(clipColor(clip({ exposure: 100, contrast: 100 }))) as number[];
		const [r] = apply(m, [0.3, 0.3, 0.3]);
		expect(r).toBeCloseTo(0.7, 6);
	});

	it("keeps alpha untouched", () => {
		const m = clipColorMatrix(clipColor(clip({ exposure: 40 }))) as number[];
		expect(m.slice(15)).toEqual([0, 0, 0, 1, 0]);
	});
});

describe("clipTransform", () => {
	it("defaults to identity (no offset, scale 1, no rotation)", () => {
		expect(clipTransform(clip())).toEqual({ tx: 0, ty: 0, scale: 1, rotateRad: 0 });
	});

	it("carries pixel offsets, clamps scale, converts degrees to radians", () => {
		const t = clipTransform(clip({ posX: 30, posY: -12, scale: 5, rotationDeg: 90 }));
		expect(t.tx).toBe(30);
		expect(t.ty).toBe(-12);
		expect(t.scale).toBe(MAX_CLIP_SCALE);
		expect(t.rotateRad).toBeCloseTo(Math.PI / 2, 6);
	});
});

describe("clipsInTimeWindow (render --from/--to)", () => {
	// Two back-to-back 5s clips: c1 [0,5), c2 [5,10).
	const two = [
		clip({ id: "c1", startSec: 0, inSec: 0, outSec: 5 }),
		clip({ id: "c2", startSec: 5, inSec: 0, outSec: 5 }),
	];
	it("drops clips fully outside the window", () => {
		const w = clipsInTimeWindow(two, 5, 10);
		expect(w.map((c) => c.id)).toEqual(["c2"]);
	});
	it("rebases a fully-inside clip so `from` becomes timeline 0", () => {
		const w = clipsInTimeWindow(two, 5, 10);
		expect(w[0]).toMatchObject({ id: "c2", startSec: 0, inSec: 0, outSec: 5 });
	});
	it("trims a clip straddling `from` and moves its source in-point", () => {
		const w = clipsInTimeWindow(two, 2, 4); // inside c1 only
		expect(w).toHaveLength(1);
		expect(w[0]).toMatchObject({ id: "c1", startSec: 0, inSec: 2, outSec: 4 });
	});
	it("trims a clip straddling `to`", () => {
		const w = clipsInTimeWindow(two, 4, 7); // tail of c1 + head of c2
		expect(w.map((c) => [c.id, c.startSec, c.inSec, c.outSec])).toEqual([
			["c1", 0, 4, 5],
			["c2", 1, 0, 2],
		]);
	});
	it("is speed-aware: a 2x clip's source window scales with the trim", () => {
		// c [0,4) timeline from source [0,8) at 2x. Window [1,3) → source [2,6).
		const w = clipsInTimeWindow(
			[clip({ id: "s", startSec: 0, inSec: 0, outSec: 8, speed: 2 })],
			1,
			3,
		);
		expect(w[0]).toMatchObject({ id: "s", startSec: 0, inSec: 2, outSec: 6, speed: 2 });
	});
});

describe("slipClipSource", () => {
	it("shifts in/out together and keeps startSec, duration, speed", () => {
		const c = clip({ startSec: 4, inSec: 3, outSec: 8, speed: 2 });
		const s = slipClipSource(c, 2);
		expect(s).not.toBeNull();
		expect(s).toMatchObject({ startSec: 4, inSec: 5, outSec: 10, speed: 2 });
		// timeline duration is (outSec - inSec) / speed = unchanged.
		expect(clipDuration(s as TimelineClip)).toBe(clipDuration(c));
	});

	it("returns null when inSec would go below 0", () => {
		expect(slipClipSource(clip({ inSec: 1, outSec: 5 }), -2)).toBeNull();
	});

	it("returns null for text and image clips", () => {
		expect(slipClipSource(clip({ kind: "text" }), 1)).toBeNull();
		expect(slipClipSource(clip({ kind: "image" }), 1)).toBeNull();
	});

	it("does not scale bySec by speed (source-domain by definition)", () => {
		const s = slipClipSource(clip({ inSec: 0, outSec: 4, speed: 4 }), 1);
		expect(s?.inSec).toBe(1);
		expect(s?.outSec).toBe(5);
	});
});

describe("clipHandles", () => {
	it("reports headSec=inSec and tailSec from a known media duration", () => {
		const h = clipHandles(clip({ inSec: 3.2, outSec: 9.2 }), 10);
		expect(h?.headSec).toBe(3.2);
		expect(h?.tailSec).toBeCloseTo(0.8, 10);
	});

	it("omits tailSec when duration unknown and reports negative overrun", () => {
		expect(clipHandles(clip({ inSec: 2, outSec: 8 }))).toEqual({ headSec: 2 });
		// window over-runs the media (outSec 8 > duration 6) → negative, not hidden.
		expect(clipHandles(clip({ inSec: 2, outSec: 8 }), 6)).toEqual({ headSec: 2, tailSec: -2 });
	});

	it("is null for text/image clips", () => {
		expect(clipHandles(clip({ kind: "text" }), 10)).toBeNull();
		expect(clipHandles(clip({ kind: "image" }), 10)).toBeNull();
	});
});

describe("shiftClipsAfter", () => {
	it("moves clips with startSec >= editPoint on selected lanes only, clamps at 0, half-open at the edit point", () => {
		const clips = [
			clip({ id: "before", startSec: 1 }),
			clip({ id: "at", startSec: 5 }), // exactly the edit point → shifts (half-open)
			clip({ id: "after", startSec: 8 }),
			clip({ id: "other-lane", trackIndex: 1, startSec: 9 }),
			clip({ id: "excluded", startSec: 6 }),
		];
		const out = shiftClipsAfter(clips, 5, -2, new Set([0]), "excluded");
		const by = (id: string) => out.find((c) => c.id === id)?.startSec;
		expect(by("before")).toBe(1); // before E: untouched
		expect(by("at")).toBe(3); // 5 + (-2)
		expect(by("after")).toBe(6); // 8 + (-2)
		expect(by("other-lane")).toBe(9); // lane not selected
		expect(by("excluded")).toBe(6); // excluded id never moves
	});

	it("clamps a shifted left edge at 0", () => {
		const out = shiftClipsAfter([clip({ id: "a", startSec: 1 })], 0, -5, new Set([0]));
		expect(out[0].startSec).toBe(0);
	});
});

describe("clipReversed / reversed clipSourceTimeAt", () => {
	it("clipReversed defaults false; true only for reversed===true", () => {
		expect(clipReversed(clip())).toBe(false);
		expect(clipReversed(clip({ reversed: false }))).toBe(false);
		// biome-ignore lint/suspicious/noExplicitAny: guarding against truthy coercion
		expect(clipReversed({ reversed: 1 as any })).toBe(false);
		expect(clipReversed(clip({ reversed: true }))).toBe(true);
	});

	it("clipSourceTimeAt mirrors when reversed (outSec − span at t=start)", () => {
		const c = clip({ startSec: 0, inSec: 2, outSec: 6, reversed: true });
		expect(clipSourceTimeAt(c, 0)).toBe(6); // clip head plays the source tail
		expect(clipSourceTimeAt(c, 4)).toBe(2); // clip tail plays the source head
	});

	it("clipSourceTimeAt reversed + speed 2 rescales the span", () => {
		const c = clip({ startSec: 0, inSec: 0, outSec: 4, speed: 2, reversed: true });
		// span = (1 − 0) × 2 = 2 → outSec − 2 = 2.
		expect(clipSourceTimeAt(c, 1)).toBe(2);
	});

	it("gainAt returns 0 for a reversed clip even with volume 1", () => {
		const c = clip({ startSec: 0, inSec: 0, outSec: 10, volume: 1, reversed: true });
		expect(gainAt(c, 5)).toBe(0);
	});
});

describe("clipSourceWindow (reversed-aware cut math)", () => {
	it("forward clip: window endpoints map straight through, edges reuse stored bounds", () => {
		const c = clip({ startSec: 10, inSec: 2, outSec: 8 });
		expect(clipSourceWindow(c, 10, 16)).toEqual({ inSec: 2, outSec: 8 });
		expect(clipSourceWindow(c, 13, 16)).toEqual({ inSec: 5, outSec: 8 });
	});

	it("reversed clip: the timeline-LEFT piece holds the LATER source range", () => {
		const c = clip({ startSec: 0, inSec: 0, outSec: 6, reversed: true });
		// Split at t=2: left piece [0,2) plays source [4,6), right [2,6) plays [0,4).
		expect(clipSourceWindow(c, 0, 2)).toEqual({ inSec: 4, outSec: 6 });
		expect(clipSourceWindow(c, 2, 6)).toEqual({ inSec: 0, outSec: 4 });
	});
});

describe("splitClipAt on a reversed clip", () => {
	it("left carries the LATER source range, both stay reversed, windows abut", () => {
		const c = clip({ id: "r", startSec: 0, inSec: 0, outSec: 6, reversed: true });
		const halves = splitClipAt(c, 2, () => "r2");
		expect(halves).not.toBeNull();
		const [left, right] = halves as [TimelineClip, TimelineClip];
		expect(left).toMatchObject({ id: "r", startSec: 0, inSec: 4, outSec: 6, reversed: true });
		expect(right).toMatchObject({ id: "r2", startSec: 2, inSec: 0, outSec: 4, reversed: true });
		// both >= MIN_CLIP_LENGTH, no gap/overlap on the timeline
		expect(clipDuration(left)).toBeGreaterThanOrEqual(MIN_CLIP_LENGTH);
		expect(clipDuration(right)).toBeGreaterThanOrEqual(MIN_CLIP_LENGTH);
		expect(clipEndSec(left)).toBe(right.startSec);
		// source windows abut (no dropped/duplicated frames across the cut)
		expect(left.inSec).toBe(right.outSec);
	});
});

describe("rampClipSpeed", () => {
	it("produces N abutting stepped-speed segments (source partitions, first inherits id)", () => {
		const c = clip({ id: "ramp", startSec: 0, inSec: 0, outSec: 6, trackIndex: 2 });
		let n = 0;
		const segs = rampClipSpeed(
			c,
			[
				{ sourceSec: 0, speed: 1 },
				{ sourceSec: 2, speed: 0.25 },
				{ sourceSec: 4, speed: 2 },
			],
			() => `s${++n}`,
		);
		expect(segs.map((s) => [s.inSec, s.outSec])).toEqual([
			[0, 2],
			[2, 4],
			[4, 6],
		]);
		// timeline lengths = sourceLen / speed: 2/1=2, 2/0.25=8, 2/2=1
		expect(segs.map((s) => clipDuration(s))).toEqual([2, 8, 1]);
		// laid end-to-end from startSec 0: starts 0, 2, 10
		expect(segs.map((s) => s.startSec)).toEqual([0, 2, 10]);
		expect(segs.map((s) => s.id)).toEqual(["ramp", "s1", "s2"]);
		expect(segs.every((s) => s.trackIndex === 2)).toBe(true);
	});

	it("a single point == a whole-clip speed set (degenerate case)", () => {
		const c = clip({ startSec: 5, inSec: 1, outSec: 5 });
		const segs = rampClipSpeed(c, [{ sourceSec: 1, speed: 2 }]);
		expect(segs.length).toBe(1);
		expect(segs[0]).toMatchObject({ startSec: 5, inSec: 1, outSec: 5, speed: 2 });
	});

	it("speed 1 segments carry no speed field (default omitted)", () => {
		const c = clip({ inSec: 0, outSec: 4 });
		const segs = rampClipSpeed(c, [{ sourceSec: 0, speed: 1 }]);
		expect(segs[0].speed).toBeUndefined();
	});
});

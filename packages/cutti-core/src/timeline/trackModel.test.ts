import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import {
	addTrack,
	defaultTracksForClips,
	effectiveClipGain,
	insertGapOnTrack,
	isTrackAudible,
	isTrackLocked,
	makeTrack,
	reindexClipsForRemovedTrack,
	remapClipTracks,
	removeTrack,
	reorderTracks,
	type TimelineTrack,
	toggleLocked,
	toggleMuted,
	toggleSolo,
	trackAtIndex,
	trackDisplayName,
	trackKindForIndex,
} from "./trackModel";

/** A full-volume clip spanning [start, start+len) on a lane. */
function clip(trackIndex: number, opts: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: `c${trackIndex}-${opts.startSec ?? 0}`,
		assetId: "a",
		name: "clip",
		sourcePath: "/tmp/x.mp4",
		trackIndex,
		startSec: 0,
		inSec: 0,
		outSec: 5,
		...opts,
	};
}

function tracks(...flags: Partial<TimelineTrack>[]): TimelineTrack[] {
	return flags.map((f, i) => ({ ...makeTrack(i), ...f, index: i }));
}

describe("trackKindForIndex", () => {
	it("treats lane 2 as audio, others as video", () => {
		expect(trackKindForIndex(0)).toBe("video");
		expect(trackKindForIndex(1)).toBe("video");
		expect(trackKindForIndex(2)).toBe("audio");
		expect(trackKindForIndex(3)).toBe("video");
	});
});

describe("makeTrack", () => {
	it("builds an all-flags-false track with a derived name + kind", () => {
		expect(makeTrack(0)).toEqual({
			index: 0,
			name: "Track 1",
			kind: "video",
			muted: false,
			locked: false,
			solo: false,
		});
		expect(makeTrack(2).kind).toBe("audio");
	});
});

describe("defaultTracksForClips", () => {
	it("returns a single lane for no clips (min 1)", () => {
		const result = defaultTracksForClips([]);
		expect(result).toHaveLength(1);
		expect(result[0].index).toBe(0);
	});

	it("covers every lane index up to the highest clip, contiguously", () => {
		const result = defaultTracksForClips([clip(0), clip(2)]);
		expect(result.map((t) => t.index)).toEqual([0, 1, 2]);
		expect(result[2].kind).toBe("audio");
	});

	it("defaults all flags to false", () => {
		for (const t of defaultTracksForClips([clip(1)])) {
			expect(t.muted).toBe(false);
			expect(t.locked).toBe(false);
			expect(t.solo).toBe(false);
		}
	});
});

describe("isTrackAudible", () => {
	it("is audible by default", () => {
		const ts = tracks({}, {});
		expect(isTrackAudible(ts[0], ts)).toBe(true);
	});

	it("is silent when muted (and nothing soloed)", () => {
		const ts = tracks({ muted: true }, {});
		expect(isTrackAudible(ts[0], ts)).toBe(false);
		expect(isTrackAudible(ts[1], ts)).toBe(true);
	});

	it("solo takes precedence: only soloed lanes are audible", () => {
		const ts = tracks({ solo: true }, {}, { muted: true });
		expect(isTrackAudible(ts[0], ts)).toBe(true); // soloed
		expect(isTrackAudible(ts[1], ts)).toBe(false); // not soloed
		expect(isTrackAudible(ts[2], ts)).toBe(false); // not soloed (mute irrelevant)
	});

	it("a soloed-but-muted lane is still silent under its own solo gate? no — solo wins", () => {
		// A lane that is both soloed and muted: solo gate makes it audible.
		const ts = tracks({ solo: true, muted: true }, {});
		expect(isTrackAudible(ts[0], ts)).toBe(true);
		expect(isTrackAudible(ts[1], ts)).toBe(false);
	});

	it("treats a null track as audible unless something is soloed", () => {
		expect(isTrackAudible(null, tracks({}, {}))).toBe(true);
		expect(isTrackAudible(null, tracks({ solo: true }, {}))).toBe(false);
	});
});

describe("effectiveClipGain", () => {
	it("equals the clip gain when the lane is audible", () => {
		const ts = tracks({});
		const c = clip(0, { volume: 0.5 });
		expect(effectiveClipGain(c, ts[0], ts, 1)).toBeCloseTo(0.5);
	});

	it("is 0 when the lane is muted", () => {
		const ts = tracks({ muted: true });
		expect(effectiveClipGain(clip(0), ts[0], ts, 1)).toBe(0);
	});

	it("is 0 for a non-soloed lane when another lane is soloed", () => {
		const ts = tracks({ solo: true }, {});
		expect(effectiveClipGain(clip(1), ts[1], ts, 1)).toBe(0);
		expect(effectiveClipGain(clip(0), ts[0], ts, 1)).toBeCloseTo(1);
	});

	it("falls back to clip gain when the track is null", () => {
		expect(effectiveClipGain(clip(0), null, [], 1)).toBeCloseTo(1);
	});
});

describe("isTrackLocked / trackAtIndex", () => {
	it("looks up the locked flag, false when missing", () => {
		const ts = tracks({}, { locked: true });
		expect(isTrackLocked(ts, 0)).toBe(false);
		expect(isTrackLocked(ts, 1)).toBe(true);
		expect(isTrackLocked(ts, 9)).toBe(false);
	});

	it("trackAtIndex returns null when absent", () => {
		expect(trackAtIndex(tracks({}), 5)).toBeNull();
	});
});

describe("addTrack", () => {
	it("appends a fresh lane after the last index", () => {
		const ts = addTrack(tracks({}, {}));
		expect(ts).toHaveLength(3);
		expect(ts[2]).toEqual(makeTrack(2));
	});
});

describe("removeTrack + reindexClipsForRemovedTrack", () => {
	it("removes a lane and re-indexes the lanes above it, keeping flags", () => {
		const ts = tracks({}, { locked: true }, { muted: true });
		const result = removeTrack(ts, 1);
		expect(result.map((t) => t.index)).toEqual([0, 1]);
		// The old lane 2 (muted) shifts down to index 1, keeping its mute.
		expect(result[1].muted).toBe(true);
		expect(result[1].name).toBe("Track 2");
		expect(result[1].kind).toBe("video");
	});

	it("never drops below one lane", () => {
		const ts = tracks({});
		expect(removeTrack(ts, 0)).toBe(ts);
	});

	it("drops clips on the removed lane and shifts higher clips down", () => {
		const clips = [clip(0), clip(1, { startSec: 2 }), clip(2, { startSec: 3 })];
		const result = reindexClipsForRemovedTrack(clips, 1);
		expect(result).toHaveLength(2);
		expect(result.map((c) => c.trackIndex)).toEqual([0, 1]);
	});
});

describe("toggle helpers", () => {
	it("toggleMuted/Locked/Solo flip only the targeted lane, purely", () => {
		const ts = tracks({}, {});
		const muted = toggleMuted(ts, 1);
		expect(muted[1].muted).toBe(true);
		expect(muted[0].muted).toBe(false);
		expect(ts[1].muted).toBe(false); // original untouched

		expect(toggleLocked(ts, 0)[0].locked).toBe(true);
		expect(toggleSolo(ts, 0)[0].solo).toBe(true);
	});
});

describe("trackDisplayName", () => {
	it("derives Track N+1 with no override, uses the override when set", () => {
		expect(trackDisplayName(0)).toBe("Track 1");
		expect(trackDisplayName(2)).toBe("Track 3");
		expect(trackDisplayName(0, "A-roll")).toBe("A-roll");
	});
});

describe("reorderTracks / remapClipTracks", () => {
	it("permutes lanes: order[k]=old index → new index k, flags + customName ride along", () => {
		const ts = tracks({ customName: "cam-A", locked: true }, { muted: true }, { solo: true });
		// A@0 → new 1, B@1 → new 2, C@2 → new 0.
		const { tracks: next, remap } = reorderTracks(ts, [2, 0, 1]);
		expect(next.map((t) => t.index)).toEqual([0, 1, 2]);
		// new index 1 is the old lane 0 (cam-A, locked).
		expect(next[1].customName).toBe("cam-A");
		expect(next[1].name).toBe("cam-A");
		expect(next[1].locked).toBe(true);
		// kind re-derived from NEW index: old audio lane (2) now at index 0 → video.
		expect(next[0].kind).toBe("video");
		expect(remap.get(0)).toBe(1);
		expect(remap.get(2)).toBe(0);
	});

	it("identity order is a pure no-op deep-equal", () => {
		const ts = tracks({}, {}, {});
		const { tracks: next } = reorderTracks(ts, [0, 1, 2]);
		expect(next).toEqual(ts);
	});

	it("remapClipTracks rewrites trackIndex per the remap, leaves unlisted lanes", () => {
		const clips = [clip(0, { id: "x" }), clip(2, { id: "y" }), clip(5, { id: "z" })];
		const remap = new Map([
			[0, 1],
			[2, 0],
		]);
		const out = remapClipTracks(clips, remap);
		expect(out.find((c) => c.id === "x")?.trackIndex).toBe(1);
		expect(out.find((c) => c.id === "y")?.trackIndex).toBe(0);
		expect(out.find((c) => c.id === "z")?.trackIndex).toBe(5); // unlisted, untouched
		expect(clips[0].trackIndex).toBe(0); // input untouched
	});
});

describe("insertGapOnTrack", () => {
	it("shifts at/after clips right, leaves earlier/straddling clips and other tracks", () => {
		const clips = [
			clip(0, { id: "before", startSec: 0, outSec: 2 }), // [0,2) ends before at=5
			clip(0, { id: "straddle", startSec: 4, outSec: 6 }), // [4,6) straddles at=5
			clip(0, { id: "after", startSec: 8, outSec: 10 }), // [8,10) at/after at=5
			clip(1, { id: "other", startSec: 8, outSec: 10 }), // other track
		];
		const out = insertGapOnTrack(clips, 0, 5, 3);
		expect(out.find((c) => c.id === "before")?.startSec).toBe(0);
		expect(out.find((c) => c.id === "straddle")?.startSec).toBe(4);
		expect(out.find((c) => c.id === "after")?.startSec).toBe(11); // 8 + 3
		expect(out.find((c) => c.id === "other")?.startSec).toBe(8); // untouched
	});
});

describe("customName survives reindex", () => {
	it("removeTrack keeps a renamed lane's customName + re-derives its name", () => {
		const ts = tracks({}, { customName: "B-roll" }, {});
		// remove lane 0 → old lane 1 shifts to index 0, keeps customName.
		const next = removeTrack(ts, 0);
		expect(next[0].customName).toBe("B-roll");
		expect(next[0].name).toBe("B-roll");
		expect(next[0].index).toBe(0);
	});
});

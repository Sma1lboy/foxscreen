import { describe, expect, it } from "vitest";
import { clipEndSec, type TimelineClip } from "./clipModel";
import { applyTimelineOps, type TimelineOp, TimelineOpError, type TimelineState } from "./ops";
import { DEFAULT_TRACKS, makeTrack } from "./trackModel";

// Why these tests matter: applyTimelineOps is the editing agent's ONLY write
// path into a project's clip timeline. Every branch here is a contract the
// agent (and the CLI) relies on — precise errors on bad input, atomicity, and
// exact parity with the pure functions the editor UI uses.

let n = 0;
const makeId = () => `new-${++n}`;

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

function state(over: Partial<TimelineState> = {}): TimelineState {
	return { clips: [clip()], tracks: DEFAULT_TRACKS, transitions: [], markers: [], ...over };
}

function apply(s: TimelineState, ...ops: TimelineOp[]) {
	return applyTimelineOps(s, ops, makeId);
}

describe("applyTimelineOps — clip ops", () => {
	it("addClip appends at the lane end by default and fills defaults", () => {
		const { state: next, applied } = apply(state(), {
			op: "addClip",
			clip: { sourcePath: "/media/b.mp4", trackIndex: 0, inSec: 1, outSec: 4 },
		});
		const added = next.clips[1];
		expect(added.startSec).toBe(5); // after c1's right edge
		expect(added.name).toBe("b.mp4");
		expect(added.assetId).toBe("/media/b.mp4");
		expect(applied).toHaveLength(1);
	});

	it("addClip rejects a missing lane with a hint", () => {
		expect(() =>
			apply(state(), {
				op: "addClip",
				clip: { sourcePath: "/b.mp4", trackIndex: 9, inSec: 0, outSec: 1 },
			}),
		).toThrow(/no track 9.*addTrack/);
	});

	it("splitClip replaces the clip with two contiguous halves", () => {
		const { state: next } = apply(state(), { op: "splitClip", clipId: "c1", atSec: 2 });
		expect(next.clips).toHaveLength(2);
		const [l, r] = next.clips;
		expect(l.outSec).toBe(2);
		expect(r.inSec).toBe(2);
		expect(clipEndSec(l)).toBe(r.startSec);
	});

	it("trimClip start moves startSec and inSec together", () => {
		const s = state({ clips: [clip({ startSec: 10, inSec: 2, outSec: 8 })] });
		const { state: next } = apply(s, { op: "trimClip", clipId: "c1", edge: "start", toSec: 12 });
		expect(next.clips[0].startSec).toBe(12);
		expect(next.clips[0].inSec).toBe(4);
		expect(next.clips[0].outSec).toBe(8);
	});

	it("trimClip end adjusts outSec from the timeline edge position", () => {
		const s = state({ clips: [clip({ startSec: 10, inSec: 2, outSec: 8 })] });
		const { state: next } = apply(s, { op: "trimClip", clipId: "c1", edge: "end", toSec: 13 });
		expect(next.clips[0].outSec).toBe(5); // 2 + (13 - 10)
	});

	it("trimClip refuses to trim below MIN_CLIP_LENGTH", () => {
		expect(() =>
			apply(state(), { op: "trimClip", clipId: "c1", edge: "end", toSec: 0.01 }),
		).toThrow(TimelineOpError);
	});

	it("moveClip changes start and lane, validating the target lane", () => {
		const { state: next } = apply(state(), {
			op: "moveClip",
			clipId: "c1",
			startSec: 3,
			trackIndex: 1,
		});
		expect(next.clips[0]).toMatchObject({ startSec: 3, trackIndex: 1 });
		expect(() => apply(state(), { op: "moveClip", clipId: "c1", trackIndex: 7 })).toThrow(
			/no track 7/,
		);
	});

	it("rippleDeleteClip closes the gap on the same track only", () => {
		const s = state({
			clips: [
				clip({ id: "a", startSec: 0, outSec: 2 }),
				clip({ id: "b", startSec: 2, outSec: 3 }),
				clip({ id: "other", trackIndex: 1, startSec: 5, outSec: 1 }),
			],
		});
		const { state: next } = apply(s, { op: "rippleDeleteClip", clipId: "a" });
		expect(next.clips.find((c) => c.id === "b")?.startSec).toBe(0);
		expect(next.clips.find((c) => c.id === "other")?.startSec).toBe(5);
	});

	it("setClip patches whitelisted fields and rejects unknown keys", () => {
		const { state: next } = apply(state(), {
			op: "setClip",
			clipId: "c1",
			patch: { opacity: 0.5, blendMode: "multiply", exposure: 20 },
		});
		expect(next.clips[0]).toMatchObject({ opacity: 0.5, blendMode: "multiply", exposure: 20 });
		expect(() =>
			apply(state(), { op: "setClip", clipId: "c1", patch: { startSec: 3 } as never }),
		).toThrow(/does not accept "startSec"/);
		expect(() =>
			apply(state(), { op: "setClip", clipId: "c1", patch: { blendMode: "glow" as never } }),
		).toThrow(/unknown blendMode/);
	});

	it("unknown clip id fails with the list of valid ids", () => {
		expect(() => apply(state(), { op: "deleteClip", clipId: "nope" })).toThrow(
			/existing clip ids: c1/,
		);
	});

	it("edits on a locked lane are rejected", () => {
		const lockedTracks = [{ ...makeTrack(0), locked: true }, makeTrack(1), makeTrack(2)];
		expect(() =>
			apply(state({ tracks: lockedTracks }), { op: "deleteClip", clipId: "c1" }),
		).toThrow(/locked track 0/);
	});
});

describe("applyTimelineOps — clip speed", () => {
	it("setClip accepts speed in range and rejects out-of-range", () => {
		const { state: next } = apply(state(), {
			op: "setClip",
			clipId: "c1",
			patch: { speed: 2 },
		});
		const c = next.clips[0] as TimelineClip;
		expect(c.speed).toBe(2);
		expect(clipEndSec(c)).toBe(2.5); // 5s source at 2x
		expect(() => apply(state(), { op: "setClip", clipId: "c1", patch: { speed: 11 } })).toThrow(
			TimelineOpError,
		);
	});

	it("setClip rejects a speed that leaves the timeline span under MIN_CLIP_LENGTH", () => {
		// 0.3s of source at 4x = 0.075s on the timeline — below the same floor
		// trim/split enforce (found by the fuzz harness).
		const s = state({ clips: [clip({ inSec: 0, outSec: 0.3 })] });
		expect(() => apply(s, { op: "setClip", clipId: "c1", patch: { speed: 4 } })).toThrow(
			/below the .*minimum/,
		);
	});
	it("addClip carries speed; timeline placement uses the sped-up duration", () => {
		const { state: next } = apply(
			state(),
			{ op: "setClip", clipId: "c1", patch: { speed: 2 } }, // c1 now ends at 2.5
			{ op: "addClip", clip: { sourcePath: "/b.mp4", trackIndex: 0, inSec: 0, outSec: 2 } },
		);
		expect(next.clips[1]?.startSec).toBe(2.5);
	});
	it("trimClip converts timeline edges to source at the clip's speed", () => {
		const s = state({ clips: [clip({ inSec: 0, outSec: 8, speed: 2 })] }); // timeline [0,4)
		const { state: next } = apply(s, { op: "trimClip", clipId: "c1", edge: "end", toSec: 3 });
		expect(next.clips[0]?.outSec).toBe(6); // 3 timeline s × 2x
		const { state: next2 } = apply(s, { op: "trimClip", clipId: "c1", edge: "start", toSec: 1 });
		expect(next2.clips[0]?.inSec).toBe(2);
		expect(next2.clips[0]?.startSec).toBe(1);
	});
	it("splitClip at a timeline point on a sped-up clip keeps halves contiguous", () => {
		const s = state({ clips: [clip({ inSec: 0, outSec: 8, speed: 2 })] });
		const { state: next } = apply(s, { op: "splitClip", clipId: "c1", atSec: 1 });
		expect(next.clips.map((c) => [c.inSec, c.outSec])).toEqual([
			[0, 2],
			[2, 8],
		]);
	});
});

describe("applyTimelineOps — crop & flip", () => {
	it("setClip accepts crop insets + flips, validates fractions, null clears", () => {
		const { state: next } = apply(state(), {
			op: "setClip",
			clipId: "c1",
			patch: { crop: { left: 0.25, top: 0.1 }, flipH: true },
		});
		expect(next.clips[0]).toMatchObject({ crop: { left: 0.25, top: 0.1 }, flipH: true });
		const { state: cleared } = apply(next, {
			op: "setClip",
			clipId: "c1",
			patch: { crop: null, flipH: false },
		});
		expect(cleared.clips[0]?.crop).toBeUndefined();
		expect(() =>
			apply(state(), { op: "setClip", clipId: "c1", patch: { crop: { left: 1.2 } } }),
		).toThrow(/fraction in \[0, 1\)/);
		expect(() =>
			apply(state(), { op: "setClip", clipId: "c1", patch: { crop: { middle: 0.2 } as never } }),
		).toThrow(/crop only accepts/);
	});
});

describe("applyTimelineOps — insertClip", () => {
	it("splices at a point: straddler splits, later material shifts right", () => {
		const s = state({
			clips: [
				clip({ id: "a", startSec: 0, inSec: 0, outSec: 5 }), // [0,5)
				clip({ id: "b", startSec: 5, inSec: 0, outSec: 2 }), // [5,7)
			],
		});
		const { state: next } = apply(s, {
			op: "insertClip",
			atSec: 2,
			clip: { sourcePath: "/broll.mp4", trackIndex: 0, inSec: 0, outSec: 3 },
		});
		const spans = next.clips.map((c) => [c.startSec, clipEndSec(c), c.sourcePath]);
		// a-left [0,2), inserted [2,5), a-right [5,8), b [8,10)
		expect(spans).toContainEqual([0, 2, "/x.mp4"]);
		expect(spans).toContainEqual([2, 5, "/broll.mp4"]);
		expect(spans).toContainEqual([5, 8, "/x.mp4"]);
		expect(spans).toContainEqual([8, 10, "/x.mp4"]);
	});

	it("ripples only the target lane by default; allTracks shifts every lane", () => {
		const s = state({
			clips: [
				clip({ id: "v", trackIndex: 0, startSec: 2, inSec: 0, outSec: 2 }),
				clip({ id: "au", trackIndex: 2, startSec: 2, inSec: 0, outSec: 2 }),
			],
		});
		const insert = {
			op: "insertClip",
			atSec: 0,
			clip: { sourcePath: "/b.mp4", trackIndex: 0, inSec: 0, outSec: 1 },
		} as const;
		const { state: scoped } = apply(s, insert);
		expect(scoped.clips.find((c) => c.id === "v")?.startSec).toBe(3);
		expect(scoped.clips.find((c) => c.id === "au")?.startSec).toBe(2);
		const { state: synced } = apply(s, { ...insert, allTracks: true });
		expect(synced.clips.find((c) => c.id === "au")?.startSec).toBe(3);
	});

	it("snaps instead of leaving sub-MIN slivers when the cut grazes an edge", () => {
		const s = state({ clips: [clip({ id: "a", startSec: 0, inSec: 0, outSec: 5 })] });
		const { state: next } = apply(s, {
			op: "insertClip",
			atSec: 0.05, // 0.05s left piece would be sub-MIN → whole clip shifts
			clip: { sourcePath: "/b.mp4", trackIndex: 0, inSec: 0, outSec: 1 },
		});
		expect(next.clips.find((c) => c.id === "a")?.startSec).toBeCloseTo(1.05, 10);
		expect(next.clips).toHaveLength(2);
	});

	it("refuses to shift a locked lane under allTracks", () => {
		const lockedTracks = [makeTrack(0), makeTrack(1), { ...makeTrack(2), locked: true }];
		const s = state({
			tracks: lockedTracks,
			clips: [clip(), clip({ id: "au", trackIndex: 2, startSec: 0, inSec: 0, outSec: 5 })],
		});
		expect(() =>
			apply(s, {
				op: "insertClip",
				atSec: 1,
				clip: { sourcePath: "/b.mp4", trackIndex: 0, inSec: 0, outSec: 1 },
				allTracks: true,
			}),
		).toThrow(/locked track 2/);
	});
});

describe("applyTimelineOps — effects", () => {
	it("setClip accepts blur/vignette/grain, validates ranges, null clears", () => {
		const { state: next } = apply(state(), {
			op: "setClip",
			clipId: "c1",
			patch: { effects: { blur: 8, vignette: 0.4 } },
		});
		expect(next.clips[0]?.effects).toEqual({ blur: 8, vignette: 0.4 });
		const { state: cleared } = apply(next, {
			op: "setClip",
			clipId: "c1",
			patch: { effects: null },
		});
		expect(cleared.clips[0]?.effects).toBeUndefined();
		expect(() =>
			apply(state(), { op: "setClip", clipId: "c1", patch: { effects: { vignette: 3 } } }),
		).toThrow(/within \[0, 1\]/);
		expect(() =>
			apply(state(), { op: "setClip", clipId: "c1", patch: { effects: { glow: 1 } as never } }),
		).toThrow(/blur\/vignette\/grain/);
	});
});

describe("applyTimelineOps — addImage", () => {
	it("splices a full-frame still onto the bottom video track (default) as picture with no audio", () => {
		const { state: next, applied } = apply(state(), {
			op: "addImage",
			sourcePath: "/refs/snow-bg.png",
			startSec: 0,
			endSec: 4,
		});
		const img = next.clips.find((c) => c.kind === "image");
		expect(img).toBeDefined();
		expect(img?.trackIndex).toBe(1);
		expect(img?.sourcePath).toBe("/refs/snow-bg.png");
		expect(img?.name).toBe("snow-bg.png");
		// Source window is read as display duration: inSec 0, outSec = span length.
		expect(img?.inSec).toBe(0);
		expect(img?.outSec).toBe(4);
		expect(clipEndSec(img as TimelineClip)).toBeCloseTo(4);
		expect(applied[0]).toMatch(/addImage/);
	});

	it("accepts transform/crop/colour patches (image is picture, not an overlay)", () => {
		const { state: withImg } = apply(state(), {
			op: "addImage",
			sourcePath: "/refs/bg.jpg",
			startSec: 0,
			endSec: 3,
			id: "img1",
			name: "BG",
		});
		const { state: next } = apply(withImg, {
			op: "setClip",
			clipId: "img1",
			patch: { scale: 1.2, crop: { top: 0.1 }, saturation: 20 },
		});
		const img = next.clips.find((c) => c.id === "img1");
		expect(img?.scale).toBe(1.2);
		expect(img?.crop).toEqual({ top: 0.1 });
		expect(img?.saturation).toBe(20);
	});

	it("rejects an empty source, a sub-minimum span, and a locked/absent track", () => {
		expect(() =>
			apply(state(), { op: "addImage", sourcePath: "", startSec: 0, endSec: 3 }),
		).toThrow(/non-empty sourcePath/);
		expect(() =>
			apply(state(), { op: "addImage", sourcePath: "/a.png", startSec: 0, endSec: 0.01 }),
		).toThrow(/MIN_CLIP_LENGTH/);
		expect(() =>
			apply(state(), {
				op: "addImage",
				sourcePath: "/a.png",
				startSec: 0,
				endSec: 3,
				trackIndex: 9,
			}),
		).toThrow(/no track 9/);
	});
});

describe("applyTimelineOps — addSequence", () => {
	const child = {
		id: "seq-intro",
		name: "Intro",
		clips: [clip({ id: "k1", startSec: 0, inSec: 0, outSec: 6 })], // duration 6
		tracks: DEFAULT_TRACKS,
		transitions: [],
	};
	const seqs = { "seq-intro": child };
	const applySeqs = (s: TimelineState, ops: TimelineOp[], hostSeqId?: string) =>
		applyTimelineOps(s, ops, makeId, { seqs, hostSeqId });

	it("places a carrier clip with sourcePath:'' and the child's window/name", () => {
		const { state: next, applied } = applySeqs(state(), [
			{ op: "addSequence", sequenceId: "seq-intro", trackIndex: 0, startSec: 20 },
		]);
		const carrier = next.clips.find((c) => c.kind === "sequence");
		expect(carrier).toBeDefined();
		expect(carrier?.sequenceId).toBe("seq-intro");
		expect(carrier?.sourcePath).toBe("");
		expect(carrier?.assetId).toBe("");
		expect(carrier?.name).toBe("Intro");
		expect(carrier?.startSec).toBe(20);
		expect(carrier?.inSec).toBe(0);
		expect(carrier?.outSec).toBe(6); // = child duration
		expect(applied[0]).toMatch(/addSequence/);
	});

	it("errors on an unknown sequenceId and lists the existing ids", () => {
		expect(() =>
			applySeqs(state(), [{ op: "addSequence", sequenceId: "ghost", trackIndex: 0 }]),
		).toThrow(/no sequence "ghost" — existing: seq-intro/);
	});

	it("errors on an empty child", () => {
		expect(() =>
			applyTimelineOps(
				state(),
				[{ op: "addSequence", sequenceId: "empty", trackIndex: 0 }],
				makeId,
				{ seqs: { empty: { id: "empty", name: "E", clips: [], tracks: [], transitions: [] } } },
			),
		).toThrow(/is empty \(0s\)/);
	});

	it("rejects placing a sequence inside itself with the cycle path", () => {
		// Editing INSIDE seq-intro (hostSeqId) and placing seq-intro would cycle.
		expect(() =>
			applySeqs(
				state(),
				[{ op: "addSequence", sequenceId: "seq-intro", trackIndex: 0 }],
				"seq-intro",
			),
		).toThrow(/would contain itself: seq-intro → seq-intro/);
	});

	it("clamps an over-run outSec to the child duration with a warning", () => {
		const { state: next, applied } = applySeqs(state(), [
			{ op: "addSequence", sequenceId: "seq-intro", trackIndex: 0, outSec: 12 },
		]);
		const carrier = next.clips.find((c) => c.kind === "sequence");
		expect(carrier?.outSec).toBe(6);
		expect(applied[0]).toContain("clamped outSec 12→6");
	});

	it("rejects speed != 1 on a carrier", () => {
		expect(() =>
			applySeqs(state(), [
				{ op: "addSequence", sequenceId: "seq-intro", trackIndex: 0, speed: 1.5 },
			]),
		).toThrow(/speed must be 1 on sequence clips/);
	});

	it("rejects a locked target track", () => {
		const lockedTracks = [{ ...makeTrack(0), locked: true }, makeTrack(1), makeTrack(2)];
		expect(() =>
			applySeqs(state({ tracks: lockedTracks }), [
				{ op: "addSequence", sequenceId: "seq-intro", trackIndex: 0 },
			]),
		).toThrow(/track 0 is locked/);
	});

	it("never mutates the seqs context object", () => {
		const before = JSON.stringify(seqs);
		applySeqs(state(), [{ op: "addSequence", sequenceId: "seq-intro", trackIndex: 0 }]);
		expect(JSON.stringify(seqs)).toBe(before);
	});
});

describe("applyTimelineOps — rippleDeleteRanges", () => {
	it("cuts the slice out of every track by default and prunes dead transitions", () => {
		const s: TimelineState = {
			clips: [
				clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 4 }),
				clip({ id: "b", trackIndex: 0, startSec: 3, inSec: 0, outSec: 4 }), // overlaps a
				clip({ id: "au", trackIndex: 2, startSec: 0, inSec: 0, outSec: 10 }),
			],
			tracks: DEFAULT_TRACKS,
			transitions: [{ id: "t1", fromClipId: "a", toClipId: "b" }],
			markers: [],
		};
		// Remove [1, 5): "a" keeps only [0,1); "b" keeps its tail; audio splits.
		const { state: next, applied } = apply(s, {
			op: "rippleDeleteRanges",
			ranges: [[1, 5]],
		});
		expect(applied[0]).toContain("removed 4.000s");
		const a = next.clips.find((c) => c.id === "a");
		expect(a).toMatchObject({ startSec: 0, outSec: 1 });
		const b = next.clips.find((c) => c.id === "b");
		expect(b).toMatchObject({ startSec: 1, inSec: 2 });
		// audio clip was split around the hole and closed up
		const audio = next.clips.filter((c) => c.trackIndex === 2);
		expect(audio.map((c) => [c.startSec, c.inSec, c.outSec])).toEqual([
			[0, 0, 1],
			[1, 5, 10],
		]);
		// "b" was trimmed (no longer overlapping "a") → transition pruned? b survived,
		// a survived, so the stored transition stays only if both ids live.
		expect(next.transitions).toHaveLength(1);
	});

	it("rejects malformed ranges and unknown tracks", () => {
		expect(() => apply(state(), { op: "rippleDeleteRanges", ranges: [] })).toThrow(TimelineOpError);
		expect(() => apply(state(), { op: "rippleDeleteRanges", ranges: [[2, 1]] })).toThrow(
			/end must be > start/,
		);
		expect(() =>
			apply(state(), { op: "rippleDeleteRanges", ranges: [[0, 1]], trackIndex: 9 }),
		).toThrow(/no track 9/);
	});

	it("refuses when a range would touch a clip on a locked lane", () => {
		const lockedTracks = [{ ...makeTrack(0), locked: true }, makeTrack(1), makeTrack(2)];
		expect(() =>
			apply(state({ tracks: lockedTracks }), { op: "rippleDeleteRanges", ranges: [[0, 1]] }),
		).toThrow(/locked track 0/);
		// Scoping to an unlocked lane is fine even while another lane is locked.
		const s = state({
			tracks: lockedTracks,
			clips: [clip(), clip({ id: "c2", trackIndex: 1, startSec: 0, inSec: 0, outSec: 5 })],
		});
		const { state: next } = apply(s, {
			op: "rippleDeleteRanges",
			ranges: [[0, 1]],
			trackIndex: 1,
		});
		expect(next.clips.find((c) => c.id === "c2")).toMatchObject({ inSec: 1 });
		expect(next.clips.find((c) => c.id === "c1")).toMatchObject({ inSec: 0, startSec: 0 });
	});

	it("prunes transitions whose clip vanished inside a range", () => {
		const s: TimelineState = {
			clips: [
				clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 2 }),
				clip({ id: "b", trackIndex: 0, startSec: 1, inSec: 0, outSec: 2 }),
			],
			tracks: DEFAULT_TRACKS,
			transitions: [{ id: "t1", fromClipId: "a", toClipId: "b" }],
			markers: [],
		};
		const { state: next } = apply(s, { op: "rippleDeleteRanges", ranges: [[0.5, 3]] });
		expect(next.clips.find((c) => c.id === "b")).toBeUndefined();
		expect(next.transitions).toHaveLength(0);
	});
});

describe("applyTimelineOps — tracks & transitions", () => {
	it("addTrack appends a lane; removeTrack drops its clips, reindexes, prunes transitions", () => {
		const s: TimelineState = {
			clips: [
				clip({ id: "a", trackIndex: 0, startSec: 0, outSec: 4 }),
				clip({ id: "b", trackIndex: 0, startSec: 3, outSec: 4 }), // overlaps a
				clip({ id: "up", trackIndex: 1, startSec: 0, outSec: 2 }),
			],
			tracks: DEFAULT_TRACKS,
			transitions: [],
			markers: [],
		};
		const withXfade = apply(s, { op: "addTransition", fromClipId: "a", toClipId: "b" }).state;
		expect(withXfade.transitions).toHaveLength(1);

		const { state: next } = apply(withXfade, { op: "removeTrack", trackIndex: 0 });
		expect(next.clips.map((c) => c.id)).toEqual(["up"]);
		expect(next.clips[0].trackIndex).toBe(0); // shifted down
		expect(next.transitions).toHaveLength(0); // referenced clips died with the lane
		expect(next.tracks).toHaveLength(2);
	});

	it("setTrack sets absolute flags (not toggles)", () => {
		const { state: next } = apply(state(), {
			op: "setTrack",
			trackIndex: 0,
			muted: true,
			solo: true,
		});
		expect(next.tracks[0]).toMatchObject({ muted: true, solo: true, locked: false });
	});

	it("closeGaps pulls clips left over a mid gap; trailing space is untouched; idempotent", () => {
		// track 0: [0,2) gap [2,5) [5,7)  → after: [0,2)[2,4)
		const s = state({
			clips: [
				clip({ id: "a", trackIndex: 0, startSec: 0, inSec: 0, outSec: 2 }),
				clip({ id: "b", trackIndex: 0, startSec: 5, inSec: 0, outSec: 2 }),
			],
		});
		const { state: next, applied } = apply(s, { op: "closeGaps", trackIndex: 0 });
		expect(next.clips.find((c) => c.id === "b")?.startSec).toBeCloseTo(2, 5);
		expect(applied[0]).toMatch(/removed 3\.000s/);
		// idempotent: applying again finds no gaps.
		const { applied: again } = apply(next, { op: "closeGaps", trackIndex: 0 });
		expect(again[0]).toMatch(/no gaps to close/);
	});

	it("closeGaps refuses a locked lane, but the global form skips locked lanes", () => {
		const locked = [{ ...makeTrack(0), locked: true }, makeTrack(1), makeTrack(2)];
		const s = state({
			clips: [
				clip({ id: "a", trackIndex: 0, startSec: 5, inSec: 0, outSec: 2 }),
				clip({ id: "b", trackIndex: 1, startSec: 5, inSec: 0, outSec: 2 }),
			],
			tracks: locked,
		});
		expect(() => apply(s, { op: "closeGaps", trackIndex: 0 })).toThrow(/locked/);
		const { state: next, applied } = apply(s, { op: "closeGaps" });
		expect(next.clips.find((c) => c.id === "a")?.startSec).toBe(5); // locked lane untouched
		expect(next.clips.find((c) => c.id === "b")?.startSec).toBeCloseTo(0, 5); // lane 1 closed
		expect(applied[0]).toMatch(/skipped locked: 0/);
	});

	it("closeGaps windows closure to [fromSec,toSec)", () => {
		// gaps at [0,2) and [4,6); window [3,10) only closes the second.
		const s = state({
			clips: [
				clip({ id: "a", trackIndex: 0, startSec: 2, inSec: 0, outSec: 2 }),
				clip({ id: "b", trackIndex: 0, startSec: 6, inSec: 0, outSec: 2 }),
			],
		});
		const { state: next } = apply(s, { op: "closeGaps", trackIndex: 0, fromSec: 3, toSec: 10 });
		expect(next.clips.find((c) => c.id === "a")?.startSec).toBe(2); // first gap kept
		expect(next.clips.find((c) => c.id === "b")?.startSec).toBeCloseTo(4, 5); // second closed
	});

	it("insertGap shifts at/after clips right; straddling stays; validates input", () => {
		const s = state({
			clips: [
				clip({ id: "before", trackIndex: 0, startSec: 0, outSec: 2 }),
				clip({ id: "after", trackIndex: 0, startSec: 8, outSec: 2 }),
			],
		});
		const { state: next } = apply(s, {
			op: "insertGap",
			trackIndex: 0,
			atSec: 5,
			durationSec: 3,
		});
		expect(next.clips.find((c) => c.id === "before")?.startSec).toBe(0);
		expect(next.clips.find((c) => c.id === "after")?.startSec).toBe(11);
		expect(() => apply(s, { op: "insertGap", trackIndex: 0, atSec: 5, durationSec: 0 })).toThrow(
			/durationSec must be > 0/,
		);
		expect(() => apply(s, { op: "insertGap", trackIndex: 9, atSec: 5, durationSec: 3 })).toThrow(
			/no track 9/,
		);
	});

	it("reorderTracks renumbers lanes, remaps clips, keeps transitions; validates permutation", () => {
		const s = state({
			clips: [
				clip({ id: "a", trackIndex: 0, startSec: 0, outSec: 4 }),
				clip({ id: "b", trackIndex: 0, startSec: 3, outSec: 4 }), // overlaps a for a transition
				clip({ id: "hi", trackIndex: 2, startSec: 0, outSec: 2 }),
			],
		});
		const withXfade = apply(s, { op: "addTransition", fromClipId: "a", toClipId: "b" }).state;
		// order [2,0,1]: old lane 2 → new 0, old 0 → new 1, old 1 → new 2.
		const { state: next } = apply(withXfade, { op: "reorderTracks", order: [2, 0, 1] });
		expect(next.clips.find((c) => c.id === "hi")?.trackIndex).toBe(0);
		expect(next.clips.find((c) => c.id === "a")?.trackIndex).toBe(1);
		expect(next.transitions).toHaveLength(1); // ids stable, survives
		expect(() => apply(withXfade, { op: "reorderTracks", order: [0, 0, 1] })).toThrow(
			/each current lane index \(0, 1, 2\) exactly once/,
		);
		expect(() => apply(withXfade, { op: "reorderTracks", order: [0, 1] })).toThrow(
			/each current lane index/,
		);
		expect(apply(withXfade, { op: "reorderTracks", order: [0, 1, 2] }).applied[0]).toMatch(
			/no change/,
		);
	});

	it("reorderTracks handles a NON-contiguous tracks array (validates real indices, normalizes)", () => {
		// A legacy/hand-authored project: two lanes but indices 0 and 2 (audio kept at 2).
		const s: TimelineState = {
			clips: [
				clip({ id: "v", trackIndex: 0, startSec: 0, outSec: 4 }),
				clip({ id: "a", trackIndex: 2, startSec: 0, outSec: 4 }),
			],
			tracks: [
				{ ...makeTrack(0), customName: "cam", locked: true },
				{ ...makeTrack(2), kind: "audio" },
			],
			transitions: [],
			markers: [],
		};
		// order must be a permutation of the REAL indices {0,2}; 0..n-1 is rejected.
		expect(() => apply(s, { op: "reorderTracks", order: [0, 1] })).toThrow(
			/each current lane index \(0, 2\) exactly once/,
		);
		// order [2,0]: audio lane → new 0, cam lane → new 1. Result normalizes to 0..1
		// with flags/customName intact and clips remapped — no undefined-flag corruption.
		const { state: next } = apply(s, { op: "reorderTracks", order: [2, 0] });
		expect(next.tracks.map((t) => t.index)).toEqual([0, 1]);
		expect(next.tracks[1].customName).toBe("cam");
		expect(next.tracks[1].locked).toBe(true);
		expect(next.clips.find((c) => c.id === "a")?.trackIndex).toBe(0);
		expect(next.clips.find((c) => c.id === "v")?.trackIndex).toBe(1);
	});

	it("renameTrack sets and clears the display name; validates", () => {
		const set = apply(state(), { op: "renameTrack", trackIndex: 0, name: "A-roll" }).state;
		expect(set.tracks[0].name).toBe("A-roll");
		expect(set.tracks[0].customName).toBe("A-roll");
		const cleared = apply(set, { op: "renameTrack", trackIndex: 0, name: null }).state;
		expect(cleared.tracks[0].name).toBe("Track 1");
		expect(cleared.tracks[0].customName).toBeUndefined();
		expect(() => apply(state(), { op: "renameTrack", trackIndex: 9, name: "x" })).toThrow(
			/no track 9/,
		);
		expect(() =>
			apply(state(), { op: "renameTrack", trackIndex: 0, name: "x".repeat(65) }),
		).toThrow(/≤ 64 chars/);
	});

	it("a custom track name survives a later reorder + removeTrack", () => {
		const s = state({
			clips: [clip({ id: "a", trackIndex: 1, startSec: 0, outSec: 2 })],
			tracks: DEFAULT_TRACKS,
		});
		const named = apply(s, { op: "renameTrack", trackIndex: 1, name: "B-roll" }).state;
		const reordered = apply(named, { op: "reorderTracks", order: [1, 0, 2] }).state;
		// old lane 1 (B-roll) is now at new index 0.
		expect(reordered.tracks[0].customName).toBe("B-roll");
		const afterRemove = apply(reordered, { op: "removeTrack", trackIndex: 2 }).state;
		expect(afterRemove.tracks.find((t) => t.customName === "B-roll")?.name).toBe("B-roll");
	});

	it("addTransition requires a same-track overlap and no duplicate", () => {
		const s = state({
			clips: [clip({ id: "a", startSec: 0, outSec: 4 }), clip({ id: "b", startSec: 6, outSec: 4 })],
		});
		expect(() => apply(s, { op: "addTransition", fromClipId: "a", toClipId: "b" })).toThrow(
			/do not overlap/,
		);
		const overlapping = state({
			clips: [clip({ id: "a", startSec: 0, outSec: 4 }), clip({ id: "b", startSec: 3, outSec: 4 })],
		});
		const once = apply(overlapping, { op: "addTransition", fromClipId: "a", toClipId: "b" }).state;
		expect(() => apply(once, { op: "addTransition", fromClipId: "b", toClipId: "a" })).toThrow(
			/already exists/,
		);
	});

	// overlap [3,4] (width 1.0): a=[0,4], b=[3,7]
	const overlapState = () =>
		state({
			clips: [clip({ id: "a", startSec: 0, outSec: 4 }), clip({ id: "b", startSec: 3, outSec: 4 })],
		});

	it("addTransition stores a non-default kind and omits crossfade", () => {
		const wipe = apply(overlapState(), {
			op: "addTransition",
			fromClipId: "a",
			toClipId: "b",
			kind: "wipe-left",
		}).state;
		expect(wipe.transitions[0].kind).toBe("wipe-left");
		const xfade = apply(overlapState(), {
			op: "addTransition",
			fromClipId: "a",
			toClipId: "b",
			kind: "crossfade",
		}).state;
		expect(xfade.transitions[0].kind).toBeUndefined();
	});

	it("addTransition rejects an unknown kind and leaves state untouched (atomic)", () => {
		const s = overlapState();
		expect(() =>
			apply(s, { op: "addTransition", fromClipId: "a", toClipId: "b", kind: "zoom" as never }),
		).toThrow(/unknown transition kind "zoom" — valid: crossfade, dip-to-black/);
		expect(s.transitions).toHaveLength(0);
	});

	it("addTransition rejects durationSec ≤ 0", () => {
		expect(() =>
			apply(overlapState(), {
				op: "addTransition",
				fromClipId: "a",
				toClipId: "b",
				durationSec: 0,
			}),
		).toThrow(/durationSec must be > 0 \(got 0\)/);
		expect(() =>
			apply(overlapState(), {
				op: "addTransition",
				fromClipId: "a",
				toClipId: "b",
				durationSec: -1,
			}),
		).toThrow(/durationSec must be > 0 \(got -1\)/);
	});

	it("addTransition with durationSec wider than the overlap clamps with a warning note", () => {
		const { state: next, applied } = apply(overlapState(), {
			op: "addTransition",
			fromClipId: "a",
			toClipId: "b",
			durationSec: 5,
		});
		expect(next.transitions[0].durationSec).toBe(5);
		expect(applied[0]).toMatch(/clamped to overlap 1\.00s/);
	});

	it("setTransition changes kind in place and clears durationSec with null", () => {
		const withDur = apply(overlapState(), {
			op: "addTransition",
			fromClipId: "a",
			toClipId: "b",
			kind: "wipe-left",
			durationSec: 0.5,
		}).state;
		const id = withDur.transitions[0].id;
		const cleared = apply(withDur, {
			op: "setTransition",
			id,
			kind: "crossfade",
			durationSec: null,
		}).state;
		// round-trips to lean crossfade JSON: no kind, no durationSec.
		expect(cleared.transitions[0]).toEqual({ id, fromClipId: "a", toClipId: "b" });
	});

	it("setTransition on a missing id lists existing ids; empty change aborts", () => {
		const withT = apply(overlapState(), {
			op: "addTransition",
			fromClipId: "a",
			toClipId: "b",
			id: "t1",
		}).state;
		expect(() => apply(withT, { op: "setTransition", id: "ghost", kind: "wipe-left" })).toThrow(
			/no transition "ghost" — existing: t1/,
		);
		expect(() => apply(withT, { op: "setTransition", id: "t1" })).toThrow(/nothing to change/);
	});

	it("removeTransition still drops the transition (regression)", () => {
		const withT = apply(overlapState(), {
			op: "addTransition",
			fromClipId: "a",
			toClipId: "b",
			id: "t1",
		}).state;
		const gone = apply(withT, { op: "removeTransition", id: "t1" }).state;
		expect(gone.transitions).toHaveLength(0);
	});
});

describe("applyTimelineOps — batch semantics", () => {
	it("is atomic: a failing later op leaves the input state usable and unchanged", () => {
		const s = state();
		expect(() =>
			apply(
				s,
				{ op: "splitClip", clipId: "c1", atSec: 2 },
				{ op: "deleteClip", clipId: "ghost" }, // fails
			),
		).toThrow(TimelineOpError);
		// input untouched (pure): still exactly one clip
		expect(s.clips).toHaveLength(1);
	});

	it("ops see the effects of earlier ops in the same batch", () => {
		let k = 0;
		const { state: next } = applyTimelineOps(
			state(),
			[
				{ op: "duplicateClip", clipId: "c1" },
				{ op: "moveClip", clipId: "dup-1", startSec: 20 }, // id minted by the previous op
			],
			() => `dup-${++k}`,
		);
		expect(next.clips).toHaveLength(2);
		expect(next.clips[1].startSec).toBe(20);
	});

	it("derives lanes from clips when tracks are absent", () => {
		const s: TimelineState = {
			clips: [clip({ trackIndex: 1 })],
			tracks: [],
			transitions: [],
			markers: [],
		};
		const { state: next } = apply(s, { op: "setTrack", trackIndex: 1, muted: true });
		expect(next.tracks).toHaveLength(2);
		expect(next.tracks[1].muted).toBe(true);
	});

	it("names the failing op index in the error", () => {
		try {
			apply(state(), { op: "deleteClip", clipId: "c1" }, { op: "deleteClip", clipId: "c1" });
			expect.unreachable();
		} catch (e) {
			expect((e as TimelineOpError).opIndex).toBe(1);
			expect((e as Error).message).toMatch(/^op\[1\]/);
		}
	});
});

describe("applyTimelineOps — marker ops", () => {
	it("addMarker places a marker with resolved defaults (id injectable → deterministic)", () => {
		const { state: next, applied } = apply(state(), {
			op: "addMarker",
			timeSec: 3,
			name: "Intro",
			id: "mk-x",
		});
		expect(next.markers).toEqual([{ id: "mk-x", timeSec: 3, name: "Intro" }]);
		expect(applied[0]).toContain('addMarker "Intro" @ 3.000s (comment)');
	});

	it("addMarker keeps durationSec for a range and omits it (0) for a point", () => {
		const { state: r } = apply(state(), {
			op: "addMarker",
			timeSec: 1,
			durationSec: 4,
			name: "take",
			id: "m",
		});
		expect(r.markers[0].durationSec).toBe(4);
		const { state: p } = apply(state(), {
			op: "addMarker",
			timeSec: 1,
			durationSec: 0,
			name: "p",
			id: "m",
		});
		expect(p.markers[0].durationSec).toBeUndefined();
	});

	it("addMarker rejects negative timeSec / negative durationSec / unknown color / unknown kind", () => {
		expect(() => apply(state(), { op: "addMarker", timeSec: -1 } as never)).toThrow(
			/timeSec must be >= 0, got -1/,
		);
		expect(() => apply(state(), { op: "addMarker", timeSec: 0, durationSec: -2 } as never)).toThrow(
			/durationSec must be >= 0 \(0 = point marker\), got -2/,
		);
		expect(() => apply(state(), { op: "addMarker", timeSec: 0, color: "teal" } as never)).toThrow(
			/unknown marker color "teal" — one of: blue, green/,
		);
		expect(() => apply(state(), { op: "addMarker", timeSec: 0, kind: "cue" } as never)).toThrow(
			/unknown marker kind "cue" — one of: comment, chapter/,
		);
	});

	it("setMarker patches only listed fields; unknown id lists ids; empty patch rejected", () => {
		const s = state({ markers: [{ id: "mk-1", timeSec: 2, name: "a", color: "red" }] });
		const { state: next } = apply(s, { op: "setMarker", id: "mk-1", timeSec: 9 });
		expect(next.markers[0]).toEqual({ id: "mk-1", timeSec: 9, name: "a", color: "red" });
		expect(() => apply(s, { op: "setMarker", id: "ghost", name: "x" })).toThrow(
			/no marker "ghost" — existing marker ids: mk-1/,
		);
		expect(() => apply(s, { op: "setMarker", id: "mk-1" })).toThrow(
			/setMarker requires at least one field to change/,
		);
	});

	it("setMarker durationSec: 0 converts a range back to a point", () => {
		const s = state({ markers: [{ id: "mk-1", timeSec: 2, durationSec: 5, name: "r" }] });
		const { state: next } = apply(s, { op: "setMarker", id: "mk-1", durationSec: 0 });
		expect(next.markers[0].durationSec).toBeUndefined();
	});

	it("removeMarker drops by id; unknown id lists ids", () => {
		const s = state({ markers: [{ id: "mk-1", timeSec: 0, name: "a" }] });
		const { state: next } = apply(s, { op: "removeMarker", id: "mk-1" });
		expect(next.markers).toHaveLength(0);
		expect(() => apply(s, { op: "removeMarker", id: "nope" })).toThrow(
			/no marker "nope" — existing marker ids: mk-1/,
		);
	});

	it("GLOBAL rippleDeleteRanges shifts a later marker left and drops a marker inside the range", () => {
		const s = state({
			clips: [clip({ id: "c1", startSec: 0, inSec: 0, outSec: 20 })],
			markers: [
				{ id: "keep", timeSec: 15, name: "later" },
				{ id: "gone", timeSec: 6, name: "inside" },
			],
		});
		const { state: next, applied } = apply(s, {
			op: "rippleDeleteRanges",
			ranges: [[5, 8]],
		});
		const ids = next.markers.map((m) => m.id);
		expect(ids).toEqual(["keep"]);
		expect(next.markers[0].timeSec).toBe(12); // 15 - 3
		expect(applied[0]).toContain("dropped 1 marker(s): inside");
	});

	it("LANE-SCOPED rippleDeleteRanges leaves global markers put (global time is not compressed)", () => {
		const s = state({
			clips: [
				clip({ id: "c1", trackIndex: 0, startSec: 0, inSec: 0, outSec: 20 }),
				clip({ id: "c2", trackIndex: 1, startSec: 0, inSec: 0, outSec: 20 }),
			],
			markers: [
				{ id: "keep", timeSec: 15, name: "later" },
				{ id: "mid", timeSec: 6, name: "inside-cut-on-lane-0" },
			],
		});
		const { state: next } = apply(s, {
			op: "rippleDeleteRanges",
			ranges: [[5, 8]],
			trackIndex: 0,
		});
		// lane 1 clip (and everything on the global timeline past lane 0) is unmoved,
		// so a global marker must not shift or drop.
		expect(next.markers).toEqual(s.markers);
	});

	it("ALL-TRACKS insertClip shifts a marker after atSec right by the inserted clip's duration", () => {
		const s = state({
			clips: [clip({ id: "c1", startSec: 0, inSec: 0, outSec: 20 })],
			markers: [
				{ id: "before", timeSec: 3, name: "b" },
				{ id: "after", timeSec: 12, name: "a" },
			],
		});
		const { state: next } = apply(s, {
			op: "insertClip",
			atSec: 10,
			allTracks: true,
			clip: { sourcePath: "/b.mp4", trackIndex: 0, inSec: 0, outSec: 4 },
		});
		expect(next.markers.find((m) => m.id === "before")?.timeSec).toBe(3);
		expect(next.markers.find((m) => m.id === "after")?.timeSec).toBe(16); // 12 + 4
	});

	it("single-lane insertClip (default) leaves global markers put", () => {
		const s = state({
			clips: [clip({ id: "c1", startSec: 0, inSec: 0, outSec: 20 })],
			markers: [{ id: "after", timeSec: 12, name: "a" }],
		});
		const { state: next } = apply(s, {
			op: "insertClip",
			atSec: 10,
			clip: { sourcePath: "/b.mp4", trackIndex: 0, inSec: 0, outSec: 4 },
		});
		expect(next.markers.find((m) => m.id === "after")?.timeSec).toBe(12); // unmoved
	});

	it("plain moveClip / trimClip leave markers untouched", () => {
		const s = state({
			clips: [clip({ id: "c1", startSec: 0, inSec: 0, outSec: 10 })],
			markers: [
				{ id: "m1", timeSec: 2, name: "one" },
				{ id: "m2", timeSec: 8, name: "two" },
			],
		});
		const { state: next } = apply(
			s,
			{ op: "moveClip", clipId: "c1", startSec: 30 },
			{ op: "trimClip", clipId: "c1", edge: "end", toSec: 35 },
		);
		expect(next.markers).toEqual(s.markers);
	});
});

describe("applyTimelineOps — trimClip ripple + slipClip", () => {
	// Three back-to-back clips on track 0 (each 5s), plus an overlay on track 1.
	function rippleState(): TimelineState {
		return state({
			clips: [
				clip({ id: "a", startSec: 0, inSec: 0, outSec: 5 }),
				clip({ id: "b", startSec: 5, inSec: 0, outSec: 5 }),
				clip({ id: "c", startSec: 10, inSec: 0, outSec: 5 }),
				clip({ id: "ov", trackIndex: 1, startSec: 5, inSec: 0, outSec: 5 }),
			],
		});
	}

	it("trimClip end with ripple shortens the clip and shifts later clips on all tracks left by the delta", () => {
		// a end 5 → 3 (delta -2). Everything with startSec >= 5 (old right edge) shifts -2.
		const { state: next } = apply(rippleState(), {
			op: "trimClip",
			clipId: "a",
			edge: "end",
			toSec: 3,
			ripple: true,
		});
		const by = (id: string) => next.clips.find((c) => c.id === id);
		expect(by("a")?.outSec).toBe(3);
		expect(by("b")?.startSec).toBe(3);
		expect(by("c")?.startSec).toBe(8);
		expect(by("ov")?.startSec).toBe(3); // overlay lane shifts too (whole-timeline)
	});

	it("trimClip end with ripple extends the clip and pushes later clips right", () => {
		// a end 5 → 7 (delta +2). Later material pushed right.
		const { state: next } = apply(rippleState(), {
			op: "trimClip",
			clipId: "a",
			edge: "end",
			toSec: 7,
			ripple: true,
		});
		const by = (id: string) => next.clips.find((c) => c.id === id);
		expect(by("a")?.outSec).toBe(7);
		expect(by("b")?.startSec).toBe(7);
		expect(by("c")?.startSec).toBe(12);
	});

	it("trimClip start with ripple holds startSec, consumes head source, and pulls later clips left", () => {
		// b start-trim to 7 with ripple: startSec stays 5, inSec = 2, new end 5+(5-2)=8.
		// oldEnd was 10 → delta = 8 - 10 = -2. c (startSec 10 >= oldEnd) shifts -2.
		const { state: next } = apply(rippleState(), {
			op: "trimClip",
			clipId: "b",
			edge: "start",
			toSec: 7,
			ripple: true,
		});
		const by = (id: string) => next.clips.find((c) => c.id === id);
		expect(by("b")?.startSec).toBe(5); // left edge HELD
		expect(by("b")?.inSec).toBe(2); // head source consumed
		expect(clipEndSec(by("b") as TimelineClip)).toBe(8);
		expect(by("c")?.startSec).toBe(8); // 10 - 2
		expect(by("a")?.startSec).toBe(0); // before the edit point: untouched
	});

	it("trimClip start with ripple on a 2x-speed clip consumes source at 2x per timeline second", () => {
		const s = state({
			clips: [clip({ id: "x", startSec: 0, inSec: 0, outSec: 10, speed: 2 })], // [0,5) timeline
		});
		const { state: next } = apply(s, {
			op: "trimClip",
			clipId: "x",
			edge: "start",
			toSec: 1,
			ripple: true,
		});
		// 1 timeline second at 2x → 2 source seconds consumed from the head.
		expect(next.clips[0].inSec).toBe(2);
		expect(next.clips[0].startSec).toBe(0); // held
	});

	it("trimClip ripple refuses when a clip on a locked track would shift, naming the clip and track", () => {
		const s = rippleState();
		const locked = {
			...s,
			tracks: s.tracks.map((t) => (t.index === 1 ? { ...t, locked: true } : t)),
		};
		expect(() =>
			apply(locked, { op: "trimClip", clipId: "a", edge: "end", toSec: 3, ripple: true }),
		).toThrow(/ripple trim would shift clip "ov" on locked track 1/);
	});

	it("trimClip ripple leaves a straddling clip on another track unshifted", () => {
		// Overlay STRADDLES the edit point (starts before oldEnd=5) → startSec < E → no shift.
		const s = state({
			clips: [
				clip({ id: "a", startSec: 0, inSec: 0, outSec: 5 }),
				clip({ id: "straddle", trackIndex: 1, startSec: 3, inSec: 0, outSec: 5 }), // [3,8)
			],
		});
		const { state: next } = apply(s, {
			op: "trimClip",
			clipId: "a",
			edge: "end",
			toSec: 3,
			ripple: true,
		});
		expect(next.clips.find((c) => c.id === "straddle")?.startSec).toBe(3);
	});

	it("trimClip without ripple leaves a gap and touches nothing else", () => {
		const { state: next } = apply(rippleState(), {
			op: "trimClip",
			clipId: "a",
			edge: "end",
			toSec: 3,
		});
		expect(next.clips.find((c) => c.id === "a")?.outSec).toBe(3);
		expect(next.clips.find((c) => c.id === "b")?.startSec).toBe(5); // unchanged → gap
		expect(next.clips.find((c) => c.id === "c")?.startSec).toBe(10);
	});

	it("trimClip ripple note reports how many clips shifted and by how much", () => {
		const { applied } = apply(rippleState(), {
			op: "trimClip",
			clipId: "a",
			edge: "end",
			toSec: 3,
			ripple: true,
		});
		expect(applied[0]).toMatch(/ripple: 3 clips shifted -2\.000s/);
	});

	it("slipClip shifts the source window and nothing else", () => {
		const s = state({ clips: [clip({ id: "c1", startSec: 4, inSec: 3, outSec: 8 })] });
		const { state: next, applied } = apply(s, { op: "slipClip", clipId: "c1", bySec: 2 });
		expect(next.clips[0]).toMatchObject({ startSec: 4, inSec: 5, outSec: 10 });
		expect(applied[0]).toMatch(/slipClip c1 by \+2\.000s/);
	});

	it("slipClip fails past source 0 naming the head handle", () => {
		const s = state({ clips: [clip({ id: "c1", inSec: 1, outSec: 5 })] });
		expect(() => apply(s, { op: "slipClip", clipId: "c1", bySec: -2 })).toThrow(
			/head handle is 1s/,
		);
	});

	it("slipClip rejects a zero shift", () => {
		expect(() => apply(state(), { op: "slipClip", clipId: "c1", bySec: 0 })).toThrow(
			/bySec must be non-zero/,
		);
	});

	it("slipClip rejects text and image clips", () => {
		const s = state({ clips: [clip({ id: "t", kind: "text", inSec: 0, outSec: 5 })] });
		expect(() => apply(s, { op: "slipClip", clipId: "t", bySec: 1 })).toThrow(
			/is a text clip — slip needs a source timeline/,
		);
		const si = state({ clips: [clip({ id: "im", kind: "image", inSec: 0, outSec: 5 })] });
		expect(() => apply(si, { op: "slipClip", clipId: "im", bySec: 1 })).toThrow(/is a image clip/);
	});

	it("slipClip on a locked track is rejected", () => {
		const s = state();
		const locked = {
			...s,
			tracks: s.tracks.map((t) => (t.index === 0 ? { ...t, locked: true } : t)),
		};
		expect(() => apply(locked, { op: "slipClip", clipId: "c1", bySec: 1 })).toThrow(
			/locked track 0/,
		);
	});

	it("slipClip does not move keyframes (clip-relative animation stays put)", () => {
		const s = state({
			clips: [
				clip({
					id: "c1",
					inSec: 0,
					outSec: 5,
					keyframes: {
						opacity: [
							{ t: 0, v: 1 },
							{ t: 2, v: 0 },
						],
					},
				}),
			],
		});
		const { state: next } = apply(s, { op: "slipClip", clipId: "c1", bySec: 1 });
		expect(next.clips[0].keyframes).toEqual({
			opacity: [
				{ t: 0, v: 1 },
				{ t: 2, v: 0 },
			],
		});
	});

	it("roll recipe: [trim A end, trim B start] moves the boundary and keeps program duration", () => {
		const s = state({
			clips: [
				clip({ id: "a", startSec: 0, inSec: 0, outSec: 5 }), // [0,5)
				clip({ id: "b", startSec: 5, inSec: 0, outSec: 5 }), // [5,10)
			],
		});
		const before = 10;
		const { state: next } = apply(
			s,
			{ op: "trimClip", clipId: "a", edge: "end", toSec: 6 },
			{ op: "trimClip", clipId: "b", edge: "start", toSec: 6 },
		);
		const a = next.clips.find((c) => c.id === "a") as TimelineClip;
		const b = next.clips.find((c) => c.id === "b") as TimelineClip;
		expect(clipEndSec(a)).toBe(6);
		expect(b.startSec).toBe(6);
		expect(clipEndSec(b)).toBe(before); // program duration unchanged
	});

	it("slide recipe: [trim A end, move B, trim C start] keeps program duration", () => {
		const s = state({
			clips: [
				clip({ id: "a", startSec: 0, inSec: 0, outSec: 4 }), // [0,4)
				clip({ id: "b", startSec: 4, inSec: 0, outSec: 3 }), // [4,7)
				clip({ id: "c", startSec: 7, inSec: 0, outSec: 4 }), // [7,11)
			],
		});
		// Slide B one second later: A grows to 5, B → [5,8), C starts at 8.
		const { state: next } = apply(
			s,
			{ op: "trimClip", clipId: "a", edge: "end", toSec: 5 },
			{ op: "moveClip", clipId: "b", startSec: 5 },
			{ op: "trimClip", clipId: "c", edge: "start", toSec: 8 },
		);
		const c = next.clips.find((x) => x.id === "c") as TimelineClip;
		expect(next.clips.find((x) => x.id === "b")?.startSec).toBe(5);
		expect(c.startSec).toBe(8);
		expect(clipEndSec(c)).toBe(11); // program end unchanged
	});

	it("atomicity: roll recipe where B's trim underflows MIN_CLIP_LENGTH leaves state unchanged", () => {
		const s = state({
			clips: [
				clip({ id: "a", startSec: 0, inSec: 0, outSec: 5 }),
				clip({ id: "b", startSec: 5, inSec: 0, outSec: 5 }),
			],
		});
		// A end → 6 succeeds, but B start → 9.95 leaves B < 0.1s: whole batch aborts.
		expect(() =>
			apply(
				s,
				{ op: "trimClip", clipId: "a", edge: "end", toSec: 6 },
				{ op: "trimClip", clipId: "b", edge: "start", toSec: 9.95 },
			),
		).toThrow(TimelineOpError);
	});
});

describe("applyTimelineOps — linkClips / unlinkClips", () => {
	// Why these matter: linking silently corrupts a project if fan-out
	// mis-targets — an edit either ESCAPES the group (partner left behind →
	// A/V desync) or LEAKS past it (unrelated clip moved). Each case pins a
	// membership boundary.
	function avState(over: Partial<TimelineState> = {}): TimelineState {
		return state({
			clips: [
				clip({ id: "v", trackIndex: 0, startSec: 1, inSec: 0, outSec: 5 }),
				clip({ id: "a", trackIndex: 1, startSec: 1.5, inSec: 0, outSec: 5 }), // 0.5s J-cut lead
				clip({ id: "x", trackIndex: 0, startSec: 10, inSec: 0, outSec: 2 }),
			],
			...over,
		});
	}

	function linked(over: Partial<TimelineState> = {}): TimelineState {
		return apply(avState(over), { op: "linkClips", clipIds: ["v", "a"], groupId: "g1" }).state;
	}

	it("linkClips stamps a shared minted id on every member", () => {
		const { state: next, applied } = apply(avState(), {
			op: "linkClips",
			clipIds: ["v", "a"],
		});
		const gid = next.clips.find((c) => c.id === "v")?.linkGroupId;
		expect(typeof gid).toBe("string");
		expect(next.clips.find((c) => c.id === "a")?.linkGroupId).toBe(gid);
		expect(next.clips.find((c) => c.id === "x")?.linkGroupId).toBeUndefined();
		expect(applied[0]).toMatch(/linkClips 2 clips → group /);
	});

	it("linkClips requires 2+ distinct ids and known ids", () => {
		expect(() => apply(avState(), { op: "linkClips", clipIds: ["v", "v"] })).toThrow(
			/at least 2 distinct clip ids/,
		);
		expect(() => apply(avState(), { op: "linkClips", clipIds: ["v", "nope"] })).toThrow(
			/no clip "nope" — existing clip ids: v, a, x/,
		);
	});

	it("linkClips rejects an empty-string groupId (would persist as a non-group)", () => {
		expect(() => apply(avState(), { op: "linkClips", clipIds: ["v", "a"], groupId: "" })).toThrow(
			/groupId must be a non-empty string/,
		);
	});

	it("removeTrack that consumes one member dissolves the stranded survivor", () => {
		// v on track 0, a on track 1, linked; removing track 1 kills a — v must
		// come out of the (now 1-member) group. Found by the fuzz harness.
		const s = linked();
		const { state: next } = apply(s, { op: "removeTrack", trackIndex: 1 });
		expect(next.clips.find((c) => c.id === "a")).toBeUndefined();
		expect(next.clips.find((c) => c.id === "v")?.linkGroupId).toBeUndefined();
	});

	it("rippleDeleteRanges that consumes one member dissolves the stranded survivor", () => {
		// v spans [1,6) on track 0; cut [0,8) scoped to track 0 removes v entirely,
		// leaving a — its only partner — as a 1-member group that must dissolve.
		const s = linked();
		const { state: next } = apply(s, {
			op: "rippleDeleteRanges",
			ranges: [[0, 8]],
			trackIndex: 0,
		});
		expect(next.clips.find((c) => c.id === "v")).toBeUndefined();
		expect(next.clips.find((c) => c.id === "a")?.linkGroupId).toBeUndefined();
	});

	it("linkClips refuses a member on a locked track, naming it", () => {
		const s = avState();
		const lockedState = {
			...s,
			tracks: s.tracks.map((t) => (t.index === 1 ? { ...t, locked: true } : t)),
		};
		expect(() => apply(lockedState, { op: "linkClips", clipIds: ["v", "a"] })).toThrow(
			/clip "a" is on locked track 1/,
		);
	});

	it("linkClips with an existing groupId extends that group; re-homing dissolves a stranded survivor", () => {
		const s = linked();
		const { state: next } = apply(s, { op: "linkClips", clipIds: ["a", "x"], groupId: "g2" });
		expect(next.clips.find((c) => c.id === "a")?.linkGroupId).toBe("g2");
		expect(next.clips.find((c) => c.id === "x")?.linkGroupId).toBe("g2");
		// v was left alone in g1 → auto-dissolved.
		expect(next.clips.find((c) => c.id === "v")?.linkGroupId).toBeUndefined();
	});

	it("unlinkClips by ids clears the field; a group dropping to 1 auto-unlinks the survivor", () => {
		const { state: next, applied } = apply(linked(), { op: "unlinkClips", clipIds: ["a"] });
		expect(next.clips.every((c) => c.linkGroupId === undefined)).toBe(true);
		expect(applied[0]).toMatch(/unlinkClips 1 clip \(group g1 dissolved\)/);
	});

	it("unlinkClips by groupId dissolves the whole group; unknown group lists present groups", () => {
		const { state: next } = apply(linked(), { op: "unlinkClips", groupId: "g1" });
		expect(next.clips.every((c) => c.linkGroupId === undefined)).toBe(true);
		expect(() => apply(linked(), { op: "unlinkClips", groupId: "zzz" })).toThrow(
			/no link group "zzz" \(present: g1\)/,
		);
	});

	it("unlinkClips requires exactly one of clipIds / groupId", () => {
		expect(() => apply(linked(), { op: "unlinkClips" })).toThrow(/requires clipIds or groupId/);
		expect(() => apply(linked(), { op: "unlinkClips", clipIds: ["v"], groupId: "g1" })).toThrow(
			/requires clipIds or groupId/,
		);
	});

	it("moveClip fans the startSec delta out to every member, preserving offsets", () => {
		const { state: next, applied } = apply(linked(), {
			op: "moveClip",
			clipId: "v",
			startSec: 3,
		});
		expect(next.clips.find((c) => c.id === "v")?.startSec).toBe(3);
		expect(next.clips.find((c) => c.id === "a")?.startSec).toBe(3.5); // 0.5s lead preserved
		expect(next.clips.find((c) => c.id === "x")?.startSec).toBe(10); // no leak
		expect(applied[0]).toMatch(/moveClip 2 linked clips → \+2\.000s/);
	});

	it("moveClip linked:false moves only the target", () => {
		const { state: next } = apply(linked(), {
			op: "moveClip",
			clipId: "v",
			startSec: 3,
			linked: false,
		});
		expect(next.clips.find((c) => c.id === "v")?.startSec).toBe(3);
		expect(next.clips.find((c) => c.id === "a")?.startSec).toBe(1.5);
	});

	it("moveClip clamps the group delta so no member goes below 0", () => {
		// v at 1, a at 1.5 → asking v to 0 is -1; earliest member is v (1) so full
		// -1 is achievable... instead pin a at 0.2 so the clamp bites.
		const s = apply(
			avState({
				clips: [
					clip({ id: "v", trackIndex: 0, startSec: 1, inSec: 0, outSec: 5 }),
					clip({ id: "a", trackIndex: 1, startSec: 0.2, inSec: 0, outSec: 5 }),
				],
			}),
			{ op: "linkClips", clipIds: ["v", "a"], groupId: "g1" },
		).state;
		const { state: next } = apply(s, { op: "moveClip", clipId: "v", startSec: 0 });
		// requested delta -1 clamps to -0.2 (a's left edge hits 0).
		expect(next.clips.find((c) => c.id === "a")?.startSec).toBe(0);
		expect(next.clips.find((c) => c.id === "v")?.startSec).toBeCloseTo(0.8, 9);
	});

	it("moveClip cross-track fan-out refuses when a partner's destination is locked/missing, naming it", () => {
		const s = linked({ tracks: [makeTrack(0), makeTrack(1), { ...makeTrack(2), locked: true }] });
		// v track 0 → 1 means a track 1 → 2 (locked).
		expect(() => apply(s, { op: "moveClip", clipId: "v", trackIndex: 1 })).toThrow(
			/linked partner "a" would land on locked track 2/,
		);
		// and off the end of the lane list entirely:
		const s2 = linked({ tracks: [makeTrack(0), makeTrack(1)] });
		expect(() => apply(s2, { op: "moveClip", clipId: "v", trackIndex: 1 })).toThrow(
			/linked partner "a" would land on missing track 2/,
		);
	});

	it("deleteClip removes every member atomically; linked:false dissolves the survivor", () => {
		const { state: next, applied } = apply(linked(), { op: "deleteClip", clipId: "a" });
		expect(next.clips.map((c) => c.id)).toEqual(["x"]);
		expect(applied[0]).toMatch(/deleteClip 2 linked clips \(v, a\)/);

		const { state: solo } = apply(linked(), { op: "deleteClip", clipId: "a", linked: false });
		expect(solo.clips.map((c) => c.id)).toEqual(["v", "x"]);
		expect(solo.clips.find((c) => c.id === "v")?.linkGroupId).toBeUndefined();
	});

	it("rippleDeleteClip fans out per lane: each member's later clips shift left", () => {
		const s = apply(
			state({
				clips: [
					clip({ id: "v", trackIndex: 0, startSec: 0, inSec: 0, outSec: 2 }),
					clip({ id: "a", trackIndex: 1, startSec: 0, inSec: 0, outSec: 2 }),
					clip({ id: "v2", trackIndex: 0, startSec: 2, inSec: 0, outSec: 3 }),
					clip({ id: "a2", trackIndex: 1, startSec: 2, inSec: 0, outSec: 3 }),
				],
			}),
			{ op: "linkClips", clipIds: ["v", "a"], groupId: "g1" },
		).state;
		const { state: next, applied } = apply(s, { op: "rippleDeleteClip", clipId: "v" });
		expect(next.clips.map((c) => c.id).sort()).toEqual(["a2", "v2"]);
		expect(next.clips.find((c) => c.id === "v2")?.startSec).toBe(0);
		expect(next.clips.find((c) => c.id === "a2")?.startSec).toBe(0);
		expect(applied[0]).toMatch(/rippleDeleteClip 2 linked clips/);
	});

	it("trimClip end fans out to a partner sharing the edit point; a non-abutting partner is warned, not stretched", () => {
		// v [1,6) + a [1,6) stacked pair; b [4,5.5) grouped but at neither edge.
		const s = apply(
			state({
				clips: [
					clip({ id: "v", trackIndex: 0, startSec: 1, inSec: 0, outSec: 5 }),
					clip({ id: "a", trackIndex: 1, startSec: 1, inSec: 0, outSec: 5 }),
					clip({ id: "b", trackIndex: 2, startSec: 4, inSec: 0, outSec: 1.5 }),
				],
			}),
			{ op: "linkClips", clipIds: ["v", "a", "b"], groupId: "g1" },
		).state;
		const { state: next, applied } = apply(s, {
			op: "trimClip",
			clipId: "v",
			edge: "end",
			toSec: 4,
		});
		expect(next.clips.find((c) => c.id === "v")?.outSec).toBe(3);
		expect(next.clips.find((c) => c.id === "a")?.outSec).toBe(3); // fanned
		expect(next.clips.find((c) => c.id === "b")?.outSec).toBe(1.5); // untouched
		expect(applied[0]).toMatch(/1 linked partner trimmed/);
		expect(applied[0]).toMatch(/1 linked partner\(s\) not at the edit point/);
	});

	it("trimClip fan-out aborts the whole op when a partner would underflow MIN_CLIP_LENGTH", () => {
		// a is a short stinger starting WITH v (spans [1,1.3)): end-trimming v to
		// 1.5 (valid for v) asks a's end to move by the same −4.5s delta → a underflows.
		const s = apply(
			state({
				clips: [
					clip({ id: "v", trackIndex: 0, startSec: 1, inSec: 0, outSec: 5 }),
					clip({ id: "a", trackIndex: 1, startSec: 1, inSec: 0, outSec: 0.3 }),
				],
			}),
			{ op: "linkClips", clipIds: ["v", "a"], groupId: "g1" },
		).state;
		expect(() => apply(s, { op: "trimClip", clipId: "v", edge: "end", toSec: 1.5 })).toThrow(
			/linked partner "a".*leaves it < 0.1s/,
		);
	});

	it("trimClip linked:false trims the target alone", () => {
		const { state: next } = apply(linked(), {
			op: "trimClip",
			clipId: "v",
			edge: "end",
			toSec: 4,
			linked: false,
		});
		expect(next.clips.find((c) => c.id === "v")?.outSec).toBe(3);
		expect(next.clips.find((c) => c.id === "a")?.outSec).toBe(5);
	});

	it("trimClip fan-out refuses a qualifying partner on a locked lane", () => {
		const s = apply(
			state({
				clips: [
					clip({ id: "v", trackIndex: 0, startSec: 1, inSec: 0, outSec: 5 }),
					clip({ id: "a", trackIndex: 1, startSec: 1, inSec: 0, outSec: 5 }),
				],
			}),
			{ op: "linkClips", clipIds: ["v", "a"], groupId: "g1" },
		).state;
		const lockedState = {
			...s,
			tracks: s.tracks.map((t) => (t.index === 1 ? { ...t, locked: true } : t)),
		};
		expect(() =>
			apply(lockedState, { op: "trimClip", clipId: "v", edge: "end", toSec: 4 }),
		).toThrow(/linked partner "a" is on locked track 1/);
	});

	it("splitClip on a member keeps BOTH halves in the group; duplicateClip's copy joins it", () => {
		const s = linked();
		const { state: split } = apply(s, { op: "splitClip", clipId: "v", atSec: 3 });
		const halves = split.clips.filter((c) => c.linkGroupId === "g1" && c.trackIndex === 0);
		expect(halves).toHaveLength(2);
		const { state: dup } = apply(s, { op: "duplicateClip", clipId: "v" });
		expect(dup.clips.filter((c) => c.linkGroupId === "g1")).toHaveLength(3);
	});

	it("markers and transitions survive link-op rebuilds (four-key forwarding)", () => {
		const s = linked({
			markers: [{ id: "m1", timeSec: 2, name: "beat" }],
		});
		const { state: next } = apply(
			s,
			{ op: "moveClip", clipId: "v", startSec: 3 },
			{ op: "unlinkClips", groupId: "g1" },
		);
		expect(next.markers).toHaveLength(1);
		expect(next.tracks.length).toBeGreaterThan(0);
	});
});

describe("applyTimelineOps — text animations", () => {
	const textClip = () =>
		clip({
			id: "t1",
			kind: "text",
			assetId: "",
			sourcePath: "",
			trackIndex: 0,
			startSec: 0,
			inSec: 0,
			outSec: 3,
			text: "hello world",
		});
	const timings = [
		{ text: "hello", startSec: 0, endSec: 0.5 },
		{ text: "world", startSec: 0.5, endSec: 1.2 },
	];

	it("setClip textAnimation on a video clip throws with the text-clip message", () => {
		expect(() =>
			apply(state(), {
				op: "setClip",
				clipId: "c1",
				patch: { textAnimation: { preset: "fadeIn" } },
			}),
		).toThrow(/not a text clip — textAnimation\/wordTimings only apply to kind "text"/);
	});

	it("setClip stores textAnimation + wordTimings and null clears them", () => {
		const s = state({ clips: [textClip()] });
		const { state: withAnim } = apply(s, {
			op: "setClip",
			clipId: "t1",
			patch: { textAnimation: { preset: "highlightBlock" }, wordTimings: timings },
		});
		expect(withAnim.clips[0].textAnimation).toEqual({ preset: "highlightBlock" });
		expect(withAnim.clips[0].wordTimings).toEqual(timings);
		const { state: cleared, applied } = apply(withAnim, {
			op: "setClip",
			clipId: "t1",
			patch: { textAnimation: null, wordTimings: null },
		});
		expect(cleared.clips[0].textAnimation).toBeUndefined();
		expect(cleared.clips[0].wordTimings).toBeUndefined();
		expect(applied[0]).toContain("setClip t1");
	});

	it("setClip rejects an unknown preset listing all 9", () => {
		expect(() =>
			apply(state({ clips: [textClip()] }), {
				op: "setClip",
				clipId: "t1",
				patch: { textAnimation: { preset: "sparkle" as never } },
			}),
		).toThrow(
			/preset must be one of: fadeIn, popIn, slideUp, typewriter, wordReveal, wordPop, wordCycle, highlightPop, highlightBlock \(got "sparkle"\)/,
		);
	});

	it("setClip accepts typewriter (entrance slot — no karaoke warning, no wordTimings needed)", () => {
		const { state: next, applied } = apply(state({ clips: [textClip()] }), {
			op: "setClip",
			clipId: "t1",
			patch: { textAnimation: { preset: "typewriter" } },
		});
		expect(next.clips[0].textAnimation).toEqual({ preset: "typewriter" });
		expect(applied[0]).not.toContain("⚠");
	});

	it("setClip stores textAnimation.out and null clears both slots", () => {
		const s = state({ clips: [textClip()] });
		const { state: withOut } = apply(s, {
			op: "setClip",
			clipId: "t1",
			patch: { textAnimation: { preset: "typewriter", out: "fadeOut" } },
		});
		expect(withOut.clips[0].textAnimation).toEqual({ preset: "typewriter", out: "fadeOut" });
		const { state: cleared } = apply(withOut, {
			op: "setClip",
			clipId: "t1",
			patch: { textAnimation: null },
		});
		expect(cleared.clips[0].textAnimation).toBeUndefined();
	});

	it("setClip rejects an unknown out preset listing the exit enum", () => {
		expect(() =>
			apply(state({ clips: [textClip()] }), {
				op: "setClip",
				clipId: "t1",
				patch: { textAnimation: { preset: "fadeIn", out: "vanish" as never } },
			}),
		).toThrow(/textAnimation\.out must be one of: fadeOut, popOut, slideDown \(got "vanish"\)/);
	});

	it("addText carries textAnimation.out and notes it", () => {
		const { state: next, applied } = apply(state(), {
			op: "addText",
			text: "bye now",
			startSec: 2,
			endSec: 5,
			trackIndex: 0,
			textAnimation: { preset: "fadeIn", out: "slideDown" },
		});
		const added = next.clips[next.clips.length - 1];
		expect(added.textAnimation).toEqual({ preset: "fadeIn", out: "slideDown" });
		expect(applied[0]).toContain("+anim:fadeIn+out:slideDown");
	});

	it("setClip rejects rampSec out of [0.05, 2]", () => {
		expect(() =>
			apply(state({ clips: [textClip()] }), {
				op: "setClip",
				clipId: "t1",
				patch: { textAnimation: { preset: "fadeIn", rampSec: 3 } },
			}),
		).toThrow(/rampSec must be within \[0.05, 2\], got 3/);
	});

	it("setClip rejects a non-hex highlightColor", () => {
		expect(() =>
			apply(state({ clips: [textClip()] }), {
				op: "setClip",
				clipId: "t1",
				patch: { textAnimation: { preset: "wordReveal", highlightColor: "yellow" } },
			}),
		).toThrow(/highlightColor must be a CSS hex colour like "#FFD900", got "yellow"/);
	});

	it("setClip with a karaoke preset and no wordTimings succeeds with a warning note", () => {
		const { state: next, applied } = apply(state({ clips: [textClip()] }), {
			op: "setClip",
			clipId: "t1",
			patch: { textAnimation: { preset: "wordReveal" } },
		});
		expect(next.clips[0].textAnimation?.preset).toBe("wordReveal");
		expect(applied[0]).toContain("⚠ karaoke preset with no wordTimings — renders as plain text");
	});

	it("setClip rejects wordTimings with endSec <= startSec", () => {
		expect(() =>
			apply(state({ clips: [textClip()] }), {
				op: "setClip",
				clipId: "t1",
				patch: { wordTimings: [{ text: "x", startSec: 1, endSec: 1 }] },
			}),
		).toThrow(/wordTimings\[0\] must be \{ text, startSec>=0, endSec>startSec \}/);
	});

	it("addText carries textAnimation + wordTimings through to the clip", () => {
		const { state: next, applied } = apply(state(), {
			op: "addText",
			text: "hello world",
			startSec: 2,
			endSec: 5,
			trackIndex: 0,
			textAnimation: { preset: "wordReveal" },
			wordTimings: timings,
		});
		const added = next.clips[next.clips.length - 1];
		expect(added.textAnimation).toEqual({ preset: "wordReveal" });
		expect(added.wordTimings).toEqual(timings);
		expect(applied[0]).toContain("+anim:wordReveal");
	});

	it("splitClip clears wordTimings on both halves and warns (preset preserved)", () => {
		const s = state({
			clips: [{ ...textClip(), textAnimation: { preset: "wordReveal" }, wordTimings: timings }],
		});
		const { state: next, applied } = apply(s, { op: "splitClip", clipId: "t1", atSec: 1.5 });
		expect(next.clips).toHaveLength(2);
		for (const half of next.clips) {
			expect(half.wordTimings).toBeUndefined();
			expect(half.textAnimation?.preset).toBe("wordReveal");
		}
		expect(applied[0]).toContain("⚠ wordTimings cleared");
	});

	it("trimClip edge=start clears wordTimings and warns; edge=end keeps them", () => {
		const s = state({
			clips: [{ ...textClip(), wordTimings: timings }],
		});
		const { state: trimmed, applied } = apply(s, {
			op: "trimClip",
			clipId: "t1",
			edge: "start",
			toSec: 0.5,
		});
		expect(trimmed.clips[0].wordTimings).toBeUndefined();
		expect(applied[0]).toContain("⚠ wordTimings cleared");
		const { state: endTrim, applied: applied2 } = apply(s, {
			op: "trimClip",
			clipId: "t1",
			edge: "end",
			toSec: 2,
		});
		expect(endTrim.clips[0].wordTimings).toEqual(timings);
		expect(applied2[0]).not.toContain("wordTimings cleared");
	});

	it("rippleDeleteRanges drops wordTimings on the straddled survivor whose left edge moved", () => {
		// Cut [1,2) out of a [0,3) karaoke clip: the left piece keeps its left
		// edge (timings stay valid); the right piece resumes mid-source, so its
		// clip-relative timings are stale and must be gone — the pure-layer
		// invariant, covering remove-silence/remove-words and the GUI too.
		const s = state({ clips: [{ ...textClip(), wordTimings: timings }] });
		const { state: next } = apply(s, { op: "rippleDeleteRanges", ranges: [[1, 2]] });
		expect(next.clips).toHaveLength(2);
		const [leftPiece, rightPiece] = [...next.clips].sort((a, b) => a.startSec - b.startSec);
		expect(leftPiece.wordTimings).toEqual(timings);
		expect(rightPiece.wordTimings).toBeUndefined();
	});

	it("addText / setClip strip explicitly-passed default rampSec + highlightColor", () => {
		const { state: next } = apply(state({ clips: [textClip()] }), {
			op: "setClip",
			clipId: "t1",
			patch: {
				textAnimation: { preset: "wordReveal", rampSec: 0.25, highlightColor: "#ffd900" },
			},
		});
		expect(next.clips[0].textAnimation).toEqual({ preset: "wordReveal" });
	});
});

describe("applyTimelineOps — speed ramps / freeze / reverse", () => {
	it("freezeFrame splits and inserts a 3s image, rippling downstream", () => {
		const s = state({
			clips: [
				clip({ id: "c1", trackIndex: 0, startSec: 0, inSec: 0, outSec: 10 }),
				clip({ id: "c2", trackIndex: 0, startSec: 10, inSec: 0, outSec: 5 }),
			],
			markers: [{ id: "m1", timeSec: 12, name: "keep me put" }],
		});
		const { state: next, applied } = apply(s, {
			op: "freezeFrame",
			clipId: "c1",
			atSec: 4,
			imagePath: "/tmp/assets/freeze.png",
		});
		const byId = (id: string) => next.clips.find((c) => c.id === id);
		// left half ends at 4, still fills [4,7), right half resumes at 7, c2 at 13.
		expect(byId("c1")?.outSec).toBe(4);
		const still = next.clips.find((c) => c.kind === "image");
		expect(still).toMatchObject({ startSec: 4, inSec: 0, outSec: 3, trackIndex: 0 });
		expect(byId("c2")?.startSec).toBe(13);
		// markers do NOT move (single-lane insert).
		expect(next.markers[0].timeSec).toBe(12);
		expect(applied[0]).toMatch(/freezeFrame .* held 3\.00s at 4s/);
	});

	it("freezeFrame respects a custom durationSec", () => {
		const { state: next } = apply(state({ clips: [clip({ id: "c1", outSec: 10 })] }), {
			op: "freezeFrame",
			clipId: "c1",
			atSec: 5,
			imagePath: "/f.png",
			durationSec: 1.5,
		});
		expect(next.clips.find((c) => c.kind === "image")?.outSec).toBe(1.5);
	});

	it("freezeFrame rejects a text clip", () => {
		const s = state({
			clips: [
				clip({
					id: "t1",
					kind: "text",
					sourcePath: "",
					trackIndex: 1,
					inSec: 0,
					outSec: 4,
					text: "hi",
				}),
			],
		});
		expect(() =>
			apply(s, { op: "freezeFrame", clipId: "t1", atSec: 2, imagePath: "/f.png" }),
		).toThrow(/cannot freeze a text clip "t1"/);
	});

	it("freezeFrame at the clip edge errors with the split hint", () => {
		expect(() =>
			apply(state({ clips: [clip({ id: "c1", outSec: 10 })] }), {
				op: "freezeFrame",
				clipId: "c1",
				atSec: 0,
				imagePath: "/f.png",
			}),
		).toThrow(/cannot freeze "c1" at 0s .* leaving both halves/);
	});

	it("freezeFrame requires a non-empty imagePath", () => {
		expect(() =>
			apply(state({ clips: [clip({ id: "c1", outSec: 10 })] }), {
				op: "freezeFrame",
				clipId: "c1",
				atSec: 4,
				imagePath: "",
			}),
		).toThrow(/freezeFrame requires a non-empty imagePath/);
	});

	it("rampSpeed splits into stepped-speed segments and reports the timeline delta", () => {
		const s = state({
			clips: [
				clip({ id: "c1", trackIndex: 0, startSec: 0, inSec: 0, outSec: 6 }),
				clip({ id: "c2", trackIndex: 0, startSec: 6, inSec: 0, outSec: 2 }),
			],
		});
		const { state: next, applied } = apply(s, {
			op: "rampSpeed",
			clipId: "c1",
			points: [
				{ sourceSec: 0, speed: 1 },
				{ sourceSec: 2, speed: 0.5 },
				{ sourceSec: 4, speed: 2 },
			],
		});
		// segments: 2s@1x=2, 2s@0.5x=4, 2s@2x=1 → new len 7 (old 6), delta +1.
		const segs = next.clips.filter((c) => c.id === "c1" || /^new-/.test(c.id));
		expect(segs.length).toBe(3);
		expect(next.clips.find((c) => c.id === "c2")?.startSec).toBe(7);
		expect(applied[0]).toMatch(/rampSpeed c1 → 3 segments, timeline 6\.00s → 7\.00s/);
	});

	it("rampSpeed rejects out-of-range speed, non-ascending points, and a first != inSec", () => {
		const s = state({ clips: [clip({ id: "c1", inSec: 0, outSec: 6 })] });
		expect(() =>
			apply(s, { op: "rampSpeed", clipId: "c1", points: [{ sourceSec: 0, speed: 11 }] }),
		).toThrow(/speed must be within \[0\.1, 10\], got 11/);
		expect(() =>
			apply(s, {
				op: "rampSpeed",
				clipId: "c1",
				points: [
					{ sourceSec: 0, speed: 1 },
					{ sourceSec: 0, speed: 2 },
				],
			}),
		).toThrow(/not ascending/);
		expect(() =>
			apply(s, { op: "rampSpeed", clipId: "c1", points: [{ sourceSec: 1, speed: 1 }] }),
		).toThrow(/first ramp point sourceSec 1 must equal the clip's inSec 0/);
	});

	it("rampSpeed rejects a segment shorter than MIN_CLIP_LENGTH", () => {
		const s = state({ clips: [clip({ id: "c1", inSec: 0, outSec: 6 })] });
		expect(() =>
			apply(s, {
				op: "rampSpeed",
				clipId: "c1",
				points: [
					{ sourceSec: 0, speed: 1 },
					{ sourceSec: 5.95, speed: 2 }, // last segment 0.05s < 0.1
				],
			}),
		).toThrow(/leaves a segment shorter than MIN_CLIP_LENGTH/);
	});

	it("rampSpeed is atomic: a bad point leaves state untouched", () => {
		const s = state({ clips: [clip({ id: "c1", inSec: 0, outSec: 6 })] });
		expect(() =>
			apply(
				s,
				{ op: "setClip", clipId: "c1", patch: { opacity: 0.5 } },
				{ op: "rampSpeed", clipId: "c1", points: [{ sourceSec: 0, speed: 99 }] },
			),
		).toThrow(TimelineOpError);
		// original state object never mutated (opacity from the first op discarded too).
		expect(s.clips[0].opacity).toBeUndefined();
	});

	it("freezeFrame / rampSpeed on a locked track error with the unlock hint", () => {
		const locked = state({
			clips: [clip({ id: "c1", trackIndex: 0, inSec: 0, outSec: 6 })],
			tracks: [{ ...makeTrack(0), locked: true }],
		});
		expect(() =>
			apply(locked, { op: "freezeFrame", clipId: "c1", atSec: 3, imagePath: "/f.png" }),
		).toThrow(/locked track 0 — unlock it first/);
		expect(() =>
			apply(locked, { op: "rampSpeed", clipId: "c1", points: [{ sourceSec: 0, speed: 2 }] }),
		).toThrow(/locked track 0 — unlock it first/);
	});

	it("setClip { reversed:true } then false round-trips; false is omitted from the clip", () => {
		const s = state({ clips: [clip({ id: "c1", inSec: 0, outSec: 6 })] });
		const on = apply(s, { op: "setClip", clipId: "c1", patch: { reversed: true } }).state;
		expect(on.clips[0].reversed).toBe(true);
		const off = apply(on, { op: "setClip", clipId: "c1", patch: { reversed: false } }).state;
		expect(off.clips[0].reversed).toBeUndefined();
	});

	it("setClip rejects reversed on a text/image clip", () => {
		const s = state({
			clips: [
				clip({
					id: "img",
					kind: "image",
					sourcePath: "/b.png",
					trackIndex: 1,
					inSec: 0,
					outSec: 4,
				}),
			],
		});
		expect(() => apply(s, { op: "setClip", clipId: "img", patch: { reversed: true } })).toThrow(
			/reversed only applies to video clips/,
		);
	});

	it("freezeFrame fans the downstream ripple out to a linked partner's lane", () => {
		let s = state({
			clips: [
				clip({ id: "v", trackIndex: 0, startSec: 0, inSec: 0, outSec: 10 }),
				clip({ id: "a", trackIndex: 1, startSec: 0, inSec: 0, outSec: 10 }),
				clip({ id: "aLater", trackIndex: 1, startSec: 10, inSec: 0, outSec: 3 }),
			],
		});
		s = apply(s, { op: "linkClips", clipIds: ["v", "a"], groupId: "g1" }).state;
		const { state: next } = apply(s, {
			op: "freezeFrame",
			clipId: "v",
			atSec: 4,
			imagePath: "/f.png",
		});
		// the partner lane's later clip shifts by the same +3s freeze delta.
		expect(next.clips.find((c) => c.id === "aLater")?.startSec).toBe(13);
	});

	it("rampSpeed aborts when a linked partner sits on a locked lane in the ripple set", () => {
		let s = state({
			clips: [
				clip({ id: "v", trackIndex: 0, startSec: 0, inSec: 0, outSec: 6 }),
				clip({ id: "a", trackIndex: 1, startSec: 0, inSec: 0, outSec: 6 }),
				clip({ id: "aLater", trackIndex: 1, startSec: 8, inSec: 0, outSec: 2 }),
			],
			tracks: [makeTrack(0), makeTrack(1)],
		});
		s = apply(s, { op: "linkClips", clipIds: ["v", "a"], groupId: "g1" }).state;
		s = apply(s, { op: "setTrack", trackIndex: 1, locked: true }).state;
		expect(() =>
			apply(s, {
				op: "rampSpeed",
				clipId: "v",
				points: [
					{ sourceSec: 0, speed: 1 },
					{ sourceSec: 3, speed: 0.5 },
				],
			}),
		).toThrow(/on locked track 1/);
	});
});

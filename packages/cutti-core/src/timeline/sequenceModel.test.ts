import { describe, expect, it } from "vitest";
import { clipEndSec, type TimelineClip } from "./clipModel";
import {
	buildSequenceFromSelection,
	explodeCarrier,
	findCycle,
	fromPersistableSequence,
	MAX_SEQUENCE_DEPTH,
	type Sequence,
	type SequenceMap,
	sequenceDepth,
	sequenceDuration,
	staleWindowWarning,
	toPersistableSequence,
} from "./sequenceModel";
import { makeTrack } from "./trackModel";
import type { Transition } from "./transitionModel";

// Why these tests matter: sequenceModel is the ONLY non-trivial code in the
// compound-clips feature — the cycle guard (a hand-edited JSON can otherwise
// crash the renderer), the persist-key rename (a wrong key = silent data loss),
// and the nest/explode geometry (fresh ids + rebasing + link-group dissolve).
// The op executor + CLI are thin IO over these.

let idN = 0;
const mid = () => `x${idN++}`;
const clip = (over: Partial<TimelineClip> & { id: string }): TimelineClip => ({
	assetId: "a",
	name: "src.mp4",
	sourcePath: "/s.mp4",
	trackIndex: 0,
	startSec: 0,
	inSec: 0,
	outSec: 1,
	...over,
});
const seq = (id: string, clips: TimelineClip[]): Sequence => ({
	id,
	name: id,
	clips,
	tracks: [makeTrack(0)],
	transitions: [],
});

describe("sequenceDuration", () => {
	it("is 0 for an empty child", () => {
		expect(sequenceDuration({ clips: [] })).toBe(0);
	});
	it("is the far edge of the last clip", () => {
		const clips = [
			clip({ id: "a", startSec: 2, inSec: 0, outSec: 3 }), // ends 5
			clip({ id: "b", startSec: 0, inSec: 0, outSec: 4 }), // ends 4
		];
		expect(sequenceDuration({ clips })).toBe(5);
	});
});

describe("staleWindowWarning", () => {
	const seqs: SequenceMap = { s: seq("s", [clip({ id: "a", inSec: 0, outSec: 9.5 })]) };
	it("is null when outSec <= child duration", () => {
		expect(staleWindowWarning({ id: "cx", outSec: 9.5, sequenceId: "s" }, seqs)).toBeNull();
	});
	it("warns past the child duration", () => {
		const w = staleWindowWarning({ id: "cx", outSec: 12, sequenceId: "s" }, seqs);
		expect(w).toContain("outSec 12");
		expect(w).toContain("9.5");
	});
	it("is null for a dangling reference (that is its own warning)", () => {
		expect(staleWindowWarning({ id: "cx", outSec: 5, sequenceId: "ghost" }, seqs)).toBeNull();
	});
});

describe("findCycle", () => {
	// A carrier referencing childId is placed inside hostSeqId.
	const withRef = (id: string, childId: string): Sequence =>
		seq(id, [clip({ id: `${id}-c`, kind: "sequence", sequenceId: childId, sourcePath: "" })]);

	it("A→B is safe (root host never cycles)", () => {
		const seqs: SequenceMap = { A: seq("A", []), B: seq("B", []) };
		expect(findCycle(seqs, "B", undefined)).toBeNull();
	});
	it("A placed inside A returns [A, A]", () => {
		const seqs: SequenceMap = { A: seq("A", []) };
		expect(findCycle(seqs, "A", "A")).toEqual(["A", "A"]);
	});
	it("A→B→A returns the cycle path", () => {
		// B references A; placing B inside A cycles A → B → A.
		const seqs: SequenceMap = { A: seq("A", []), B: withRef("B", "A") };
		const path = findCycle(seqs, "B", "A");
		expect(path).not.toBeNull();
		expect(path?.[0]).toBe("A");
		expect(path?.[path.length - 1]).toBe("A");
		expect(path).toContain("B");
	});
	it("a deep chain A→B→C→D is safe", () => {
		const seqs: SequenceMap = {
			B: withRef("B", "C"),
			C: withRef("C", "D"),
			D: seq("D", []),
		};
		expect(findCycle(seqs, "B", "A")).toBeNull();
	});
	it("a diamond (shared child, no cycle) is safe", () => {
		// B→D, C→D, A hosts nothing yet; placing B under A is fine.
		const seqs: SequenceMap = {
			B: withRef("B", "D"),
			C: withRef("C", "D"),
			D: seq("D", []),
		};
		expect(findCycle(seqs, "B", "A")).toBeNull();
	});
});

describe("sequenceDepth", () => {
	const carrier = (id: string, seqId: string): TimelineClip =>
		clip({ id, kind: "sequence", sequenceId: seqId, sourcePath: "" });

	it("flat clips = 0", () => {
		expect(sequenceDepth([clip({ id: "a" })], {})).toBe(0);
	});
	it("one carrier over a flat child = 1", () => {
		const seqs: SequenceMap = { s: seq("s", [clip({ id: "x" })]) };
		expect(sequenceDepth([carrier("c", "s")], seqs)).toBe(1);
	});
	it("nested-in-nested = 2", () => {
		const seqs: SequenceMap = {
			inner: seq("inner", [clip({ id: "x" })]),
			outer: seq("outer", [carrier("oc", "inner")]),
		};
		expect(sequenceDepth([carrier("c", "outer")], seqs)).toBe(2);
	});
	it("a cycle yields Infinity (past MAX_SEQUENCE_DEPTH)", () => {
		const seqs: SequenceMap = { loop: seq("loop", [carrier("lc", "loop")]) };
		expect(sequenceDepth([carrier("c", "loop")], seqs)).toBe(Number.POSITIVE_INFINITY);
	});
	it("MAX_SEQUENCE_DEPTH is 8", () => {
		expect(MAX_SEQUENCE_DEPTH).toBe(8);
		// A hand-crafted 9-deep chain exceeds the cap.
		const seqs: SequenceMap = {};
		for (let k = 0; k < 9; k++) {
			const next =
				k < 8
					? [clip({ id: `t${k}`, kind: "sequence", sequenceId: `s${k + 1}`, sourcePath: "" })]
					: [clip({ id: "leaf" })];
			seqs[`s${k}`] = seq(`s${k}`, next);
		}
		expect(
			sequenceDepth(
				[{ ...clip({ id: "c", sourcePath: "" }), kind: "sequence", sequenceId: "s0" }],
				seqs,
			),
		).toBeGreaterThanOrEqual(9);
	});
});

describe("toPersistableSequence / fromPersistableSequence round-trip", () => {
	it("renames clips ↔ timelineClips without loss", () => {
		const s = seq("s", [clip({ id: "a", startSec: 3 }), clip({ id: "b", startSec: 4 })]);
		const file = toPersistableSequence(s);
		expect(file.timelineClips).toHaveLength(2);
		expect((file as unknown as { clips?: unknown }).clips).toBeUndefined();
		const back = fromPersistableSequence(file);
		expect(back).toEqual(s);
	});
	it("defaults absent arrays from a hand-written file", () => {
		const back = fromPersistableSequence({ id: "s", name: "S" } as never);
		expect(back.clips).toEqual([]);
		expect(back.tracks).toEqual([]);
		expect(back.transitions).toEqual([]);
	});
});

describe("buildSequenceFromSelection", () => {
	it("rebases to start 0, preserves lane order, mints fresh ids, spans the selection", () => {
		idN = 0;
		const clips = [
			clip({ id: "A", trackIndex: 0, startSec: 5, inSec: 0, outSec: 2 }), // [5,7)
			clip({ id: "B", trackIndex: 2, startSec: 6, inSec: 0, outSec: 3 }), // [6,9)
			clip({ id: "C", trackIndex: 0, startSec: 10, inSec: 0, outSec: 1 }), // untouched
		];
		const res = buildSequenceFromSelection(clips, [], ["A", "B"], {
			seqId: "seq-x",
			name: "Intro",
			trackCount: 3,
			makeId: mid,
		});
		// child rebased: A start 0, B start 1; dense lanes 0 (was 0), 1 (was 2).
		expect(res.seq.clips.map((c) => c.startSec).sort()).toEqual([0, 1]);
		expect(new Set(res.seq.clips.map((c) => c.trackIndex))).toEqual(new Set([0, 1]));
		expect(res.seq.clips.every((c) => c.id !== "A" && c.id !== "B")).toBe(true);
		// carrier span [5, 9).
		expect(res.carrier.startSec).toBe(5);
		expect(clipEndSec(res.carrier)).toBe(9);
		expect(res.carrier.kind).toBe("sequence");
		expect(res.carrier.sequenceId).toBe("seq-x");
		// originals gone from host, C survives.
		expect(res.remainingClips.map((c) => c.id)).toEqual(["C"]);
	});

	it("appends a track when host material overlaps the carrier span on the home lane", () => {
		idN = 0;
		const clips = [
			clip({ id: "A", trackIndex: 0, startSec: 0, inSec: 0, outSec: 5 }),
			clip({ id: "keep", trackIndex: 0, startSec: 1, inSec: 0, outSec: 1 }), // overlaps [0,5)
		];
		const res = buildSequenceFromSelection(clips, [], ["A"], {
			seqId: "seq-x",
			name: "S",
			trackCount: 1,
			makeId: mid,
		});
		expect(res.appendTrack).toBe(true);
		expect(res.carrier.trackIndex).toBe(1); // = trackCount
	});

	it("moves a fully-selected transition into the child (remapped ids)", () => {
		idN = 0;
		const clips = [
			clip({ id: "A", trackIndex: 0, startSec: 0, inSec: 0, outSec: 3 }),
			clip({ id: "B", trackIndex: 0, startSec: 2, inSec: 0, outSec: 3 }),
		];
		const transitions: Transition[] = [{ id: "t0", fromClipId: "A", toClipId: "B" }];
		const res = buildSequenceFromSelection(clips, transitions, ["A", "B"], {
			seqId: "seq-x",
			name: "S",
			trackCount: 1,
			makeId: mid,
		});
		expect(res.remainingTransitions).toHaveLength(0);
		expect(res.seq.transitions).toHaveLength(1);
		expect(res.seq.transitions[0].fromClipId).not.toBe("A");
	});
});

describe("explodeCarrier", () => {
	it("rebases into host time, mints fresh ids, folds carrier volume, drops out-of-window", () => {
		idN = 0;
		const child = seq("s", [
			clip({ id: "x", trackIndex: 0, startSec: 0, inSec: 0, outSec: 2, volume: 0.8 }), // [0,2)
			clip({ id: "y", trackIndex: 0, startSec: 2, inSec: 0, outSec: 2 }), // [2,4)
			clip({ id: "z", trackIndex: 0, startSec: 10, inSec: 0, outSec: 1 }), // [10,11) — outside
		]);
		const carrier = clip({
			id: "car",
			kind: "sequence",
			sequenceId: "s",
			sourcePath: "",
			startSec: 100,
			inSec: 0,
			outSec: 4, // window [0,4): x + y survive, z dropped
			volume: 0.5,
		});
		const res = explodeCarrier(carrier, child, 0, mid);
		expect(res.clips).toHaveLength(2);
		// fresh ids, no link groups.
		expect(res.clips.every((c) => c.id !== "x" && c.id !== "y")).toBe(true);
		// rebased by carrier.startSec (window offset 0): 100, 102.
		expect(res.clips.map((c) => c.startSec).sort((a, b) => a - b)).toEqual([100, 102]);
		// carrier volume 0.5 × x volume 0.8 = 0.4.
		const xClip = res.clips.find((c) => Math.abs(c.startSec - 100) < 1e-9);
		expect(xClip?.volume).toBeCloseTo(0.4);
		// dropped-clip warning present.
		expect(res.warnings.some((w) => w.includes("outside"))).toBe(true);
	});

	it("warns and discards a non-default group look (opacity)", () => {
		idN = 0;
		const child = seq("s", [clip({ id: "x", startSec: 0, inSec: 0, outSec: 2 })]);
		const carrier = clip({
			id: "car",
			kind: "sequence",
			sequenceId: "s",
			sourcePath: "",
			startSec: 0,
			inSec: 0,
			outSec: 2,
			opacity: 0.5,
		});
		const res = explodeCarrier(carrier, child, 0, mid);
		expect(res.warnings.some((w) => w.includes("opacity"))).toBe(true);
		// look is NOT baked onto the child.
		expect(res.clips[0].opacity).toBeUndefined();
	});
});

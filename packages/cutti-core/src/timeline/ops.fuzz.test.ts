import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { clipDuration, clipEndSec, MIN_CLIP_LENGTH, type TimelineClip } from "./clipModel";
import { KEYFRAMABLE_PROPS } from "./keyframeModel";
import { LAYOUT_NAMES, LAYOUT_TEMPLATES } from "./layouts";
import { linkGroupIds } from "./linkModel";
import { MARKER_KINDS } from "./markerModel";
import { applyTimelineOps, type TimelineOp, TimelineOpError, type TimelineState } from "./ops";
import type { SequenceMap } from "./sequenceModel";
import { TEXT_ANIM_OUT_PRESETS, TEXT_ANIM_PRESETS } from "./textAnimation";
import { makeTrack } from "./trackModel";
import { clipsOverlap, TRANSITION_KINDS } from "./transitionModel";

// Why this suite matters: it is the backpressure for every FUTURE op. A new op
// that can mint a negative time, a non-finite number, a duplicate id, a
// sub-MIN_CLIP_LENGTH sliver, a clip on a dead lane, or a partial apply gets
// caught here by randomized batches — without anyone hand-writing the
// adversarial case. The 8 properties and the op contract each guards:
//   1. finite, non-negative times        — every op's coordinate validation
//   2. spans valid & >= MIN_CLIP_LENGTH  — trim/split/ripple sliver handling
//   3. unique clip ids                   — split/duplicate/add id minting
//   4. ripple leaves no overlap          — rippleDeleteClip/Ranges gap closing
//   5. link/marker/wordTiming integrity  — cross-feature state invariants
//   6. clip trackIndex ↔ live track      — removeTrack/reorderTracks remapping
//   7. no dangling transitions           — pruning contract (see known debt below)
//   8. atomicity + input immutability    — applyTimelineOps batch semantics
//
// Known debt encoded (not asserted): deleteClip / rippleDeleteClip do NOT
// prune transitions referencing the removed clip — downstream activeTransitions
// tolerates the dangling id and validateProjectFile reports it as a warning.
// Property 7 therefore excludes those two ops instead of failing the gate.
//
// ponytail: the generator makes PLAUSIBLE batches, not exhaustive ones — a
// fold resolves each intent against the running state so ops usually hit the
// happy path; invalid resolutions just skip. Widen OP_GENERATORS if coverage
// gaps show; do not grow this into a model checker.

const SEED = 20260712;
// Env-overridable for one-off long hunts (FUZZ_RUNS=20000 vitest run …);
// typed via globalThis because core stays browser-safe (no node types).
const RUNS =
	Number(
		(globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
			?.FUZZ_RUNS ?? "",
	) || 400;

const r3 = (n: number): number => Math.round(n * 1000) / 1000;
const lerp = (a: number, b: number, f: number): number => a + (b - a) * f;

/** Raw random material one op is resolved from (state-aware, deterministic). */
interface Intent {
	pick: number;
	sel: number;
	alt: number;
	f1: number;
	f2: number;
	f3: number;
	flag: boolean;
	flag2: boolean;
}

const unit = () => fc.double({ min: 0, max: 1, noNaN: true, noDefaultInfinity: true });
const arbIntent: fc.Arbitrary<Intent> = fc.record({
	pick: fc.nat(10_000),
	sel: fc.nat(10_000),
	alt: fc.nat(10_000),
	f1: unit(),
	f2: unit(),
	f3: unit(),
	flag: fc.boolean(),
	flag2: fc.boolean(),
});

interface ClipSpec {
	lane: number;
	start: number;
	src: number;
	dur: number;
	speedPick: number;
}
const arbClipSpec: fc.Arbitrary<ClipSpec> = fc.record({
	lane: fc.nat(10_000),
	start: fc.double({ min: 0, max: 60, noNaN: true, noDefaultInfinity: true }),
	src: fc.double({ min: 0, max: 30, noNaN: true, noDefaultInfinity: true }),
	dur: fc.double({ min: 0.2, max: 20, noNaN: true, noDefaultInfinity: true }),
	speedPick: fc.nat(3),
});

const SPEEDS = [undefined, 0.5, 1, 2] as const;

function buildClip(spec: ClipSpec, k: number, trackCount: number, startSec: number): TimelineClip {
	const speed = SPEEDS[spec.speedPick % SPEEDS.length];
	const inSec = r3(spec.src);
	return {
		id: `c${k}`,
		assetId: "a1",
		name: "src.mp4",
		sourcePath: "/fz/src.mp4",
		trackIndex: spec.lane % trackCount,
		startSec: r3(startSec),
		inSec,
		outSec: r3(inSec + spec.dur),
		...(speed !== undefined && speed !== 1 ? { speed } : {}),
	};
}

interface StateSeed {
	trackCount: number;
	clipSpecs: ClipSpec[];
	markerTimes: number[];
	withTransition: boolean;
}
const arbStateSeed: fc.Arbitrary<StateSeed> = fc.record({
	trackCount: fc.integer({ min: 1, max: 4 }),
	clipSpecs: fc.array(arbClipSpec, { minLength: 1, maxLength: 6 }),
	markerTimes: fc.array(fc.double({ min: 0, max: 120, noNaN: true, noDefaultInfinity: true }), {
		maxLength: 2,
	}),
	withTransition: fc.boolean(),
});

/** Random valid state; clips MAY overlap on a lane (legal — transitions need it). */
function buildState(seed: StateSeed): TimelineState {
	const clips = seed.clipSpecs.map((s, k) => buildClip(s, k, seed.trackCount, s.start));
	const transitions = [];
	if (seed.withTransition) {
		const pair = firstOverlappingPair(clips);
		if (pair) transitions.push({ id: "t0", fromClipId: pair[0].id, toClipId: pair[1].id });
	}
	return {
		clips,
		tracks: Array.from({ length: seed.trackCount }, (_, i) => makeTrack(i)),
		transitions,
		markers: seed.markerTimes.map((t, k) => ({ id: `m${k}`, timeSec: r3(t), name: `m${k}` })),
	};
}

/** Non-overlapping variant: clips laid sequentially per lane (ripple property's precondition). */
function buildSequentialState(seed: StateSeed): TimelineState {
	const cursors = new Array<number>(seed.trackCount).fill(0);
	const clips = seed.clipSpecs.map((s, k) => {
		const lane = s.lane % seed.trackCount;
		const gap = r3((s.start / 60) * 5); // 0..5s gap, derived from the same seed
		const raw = buildClip(s, k, seed.trackCount, cursors[lane] + gap);
		// buildClip rounds startSec to 3 decimals, which can land a hair BEFORE
		// the lane cursor (a sub-ms overlap that would break this property's own
		// precondition) — clamp back to the cursor.
		const clip = { ...raw, startSec: Math.max(raw.startSec, cursors[lane]) };
		cursors[lane] = clipEndSec(clip);
		return clip;
	});
	return {
		clips,
		tracks: Array.from({ length: seed.trackCount }, (_, i) => makeTrack(i)),
		transitions: [],
		markers: [],
	};
}

function firstOverlappingPair(clips: TimelineClip[]): [TimelineClip, TimelineClip] | null {
	for (let a = 0; a < clips.length; a++) {
		for (let b = a + 1; b < clips.length; b++) {
			const ca = clips[a];
			const cb = clips[b];
			if (clipsOverlap(ca, cb)) {
				return ca.startSec <= cb.startSec ? [ca, cb] : [cb, ca];
			}
		}
	}
	return null;
}

const pickClip = (s: TimelineState, sel: number): TimelineClip | null =>
	s.clips.length > 0 ? s.clips[sel % s.clips.length] : null;
const pickVideoClip = (s: TimelineState, sel: number): TimelineClip | null => {
	const vids = s.clips.filter((c) => c.kind === undefined || c.kind === "video");
	return vids.length > 0 ? vids[sel % vids.length] : null;
};
const pickTrack = (s: TimelineState, sel: number): number => s.tracks[sel % s.tracks.length].index;

/**
 * A tiny fixed sequences map threaded through the harness so the addSequence
 * arm has real children to place. `seq-empty` exercises the empty-child reject
 * path; ops must never mutate this object (asserted below).
 */
const FUZZ_SEQS: SequenceMap = {
	"seq-a": {
		id: "seq-a",
		name: "Fuzz A",
		clips: [buildClip({ lane: 0, start: 0, src: 0, dur: 4, speedPick: 2 }, 0, 1, 0)],
		tracks: [makeTrack(0)],
		transitions: [],
	},
	"seq-empty": { id: "seq-empty", name: "Empty", clips: [], tracks: [], transitions: [] },
};
const FUZZ_SEQ_IDS = Object.keys(FUZZ_SEQS);

/**
 * DATA-DRIVEN op surface: one generator per TimelineOp member. A future op is
 * one new entry here. Return null when the op can't be sensibly formed against
 * the current state (empty timeline, no transition to remove, …).
 */
type OpGen = (s: TimelineState, it: Intent) => TimelineOp | null;
const OP_GENERATORS: Array<[TimelineOp["op"], OpGen]> = [
	[
		"addClip",
		(s, it) => {
			const inSec = r3(it.f1 * 10);
			return {
				op: "addClip",
				clip: {
					sourcePath: "/fz/extra.mp4",
					trackIndex: pickTrack(s, it.sel),
					inSec,
					outSec: r3(inSec + 0.2 + it.f2 * 8),
					...(it.flag ? { startSec: r3(it.f3 * 80) } : {}),
				},
			};
		},
	],
	[
		"insertClip",
		(s, it) => {
			const inSec = r3(it.f1 * 10);
			return {
				op: "insertClip",
				atSec: r3(it.f3 * 60),
				clip: {
					sourcePath: "/fz/extra.mp4",
					trackIndex: pickTrack(s, it.sel),
					inSec,
					outSec: r3(inSec + 0.2 + it.f2 * 8),
				},
				...(it.flag2 ? { allTracks: true } : {}),
			};
		},
	],
	[
		"addText",
		(s, it) => {
			const startSec = r3(it.f1 * 60);
			return {
				op: "addText",
				text: "fuzz",
				startSec,
				endSec: r3(startSec + 0.2 + it.f2 * 4),
				trackIndex: pickTrack(s, it.sel),
			};
		},
	],
	[
		"addImage",
		(s, it) => {
			const startSec = r3(it.f1 * 60);
			return {
				op: "addImage",
				sourcePath: "/fz/still.png",
				startSec,
				endSec: r3(startSec + 0.2 + it.f2 * 4),
				trackIndex: pickTrack(s, it.sel),
			};
		},
	],
	[
		"addSequence",
		(s, it) => ({
			op: "addSequence",
			sequenceId: FUZZ_SEQ_IDS[it.alt % FUZZ_SEQ_IDS.length],
			trackIndex: pickTrack(s, it.sel),
			...(it.flag ? { startSec: r3(it.f1 * 40) } : {}),
			...(it.flag2 ? { outSec: r3(0.2 + it.f2 * 6) } : {}),
		}),
	],
	[
		"splitClip",
		(s, it) => {
			const c = pickClip(s, it.sel);
			if (!c || clipDuration(c) < MIN_CLIP_LENGTH * 2 + 0.02) return null;
			const atSec = r3(
				lerp(c.startSec + MIN_CLIP_LENGTH + 0.005, clipEndSec(c) - MIN_CLIP_LENGTH - 0.005, it.f1),
			);
			return { op: "splitClip", clipId: c.id, atSec };
		},
	],
	[
		"trimClip",
		(s, it) => {
			const c = pickClip(s, it.sel);
			if (!c || clipDuration(c) < MIN_CLIP_LENGTH * 2 + 0.02) return null;
			const edge = it.flag ? "start" : "end";
			const toSec =
				edge === "start"
					? r3(lerp(c.startSec, clipEndSec(c) - MIN_CLIP_LENGTH - 0.005, it.f1))
					: r3(lerp(c.startSec + MIN_CLIP_LENGTH + 0.005, clipEndSec(c) + it.f2 * 3, it.f1));
			return { op: "trimClip", clipId: c.id, edge, toSec, ...(it.flag2 ? { ripple: true } : {}) };
		},
	],
	[
		"slipClip",
		(s, it) => {
			const c = pickVideoClip(s, it.sel);
			if (!c) return null;
			const bySec =
				it.flag && c.inSec > 0.2 ? -r3(Math.max(0.05, it.f1 * c.inSec)) : r3(0.1 + it.f1 * 5);
			return { op: "slipClip", clipId: c.id, bySec };
		},
	],
	[
		"moveClip",
		(s, it) => {
			const c = pickClip(s, it.sel);
			if (!c) return null;
			return {
				op: "moveClip",
				clipId: c.id,
				...(it.flag ? { startSec: r3(it.f1 * 80) } : {}),
				...(it.flag2 ? { trackIndex: pickTrack(s, it.alt) } : {}),
			};
		},
	],
	[
		"deleteClip",
		(s, it) => {
			const c = pickClip(s, it.sel);
			return c ? { op: "deleteClip", clipId: c.id } : null;
		},
	],
	[
		"rippleDeleteClip",
		(s, it) => {
			const c = pickClip(s, it.sel);
			return c ? { op: "rippleDeleteClip", clipId: c.id } : null;
		},
	],
	[
		"rippleDeleteRanges",
		(s, it) => {
			const a = r3(it.f1 * 40);
			const ranges: Array<[number, number]> = [[a, r3(a + 0.2 + it.f2 * 5)]];
			if (it.flag2) {
				const b = r3(it.f3 * 40);
				ranges.push([b, r3(b + 0.2 + it.f2 * 3)]);
			}
			return {
				op: "rippleDeleteRanges",
				ranges,
				...(it.flag ? { trackIndex: pickTrack(s, it.sel) } : {}),
			};
		},
	],
	[
		"duplicateClip",
		(s, it) => {
			const c = pickClip(s, it.sel);
			return c ? { op: "duplicateClip", clipId: c.id } : null;
		},
	],
	[
		"setClip",
		(s, it) => {
			const c = pickClip(s, it.sel);
			if (!c) return null;
			const patches = [
				{ opacity: r3(it.f1) },
				{ speed: r3(0.1 + it.f1 * 9.9) },
				{ volume: r3(it.f1 * 4) },
				{ muted: it.flag2 },
				{ posX: r3((it.f1 - 0.5) * 400), rotationDeg: r3((it.f2 - 0.5) * 90) },
				{ reversed: it.flag },
			];
			return { op: "setClip", clipId: c.id, patch: patches[it.alt % patches.length] };
		},
	],
	[
		"freezeFrame",
		(s, it) => {
			const c = pickVideoClip(s, it.sel);
			if (!c || clipDuration(c) < MIN_CLIP_LENGTH * 2 + 0.02) return null;
			const atSec = r3(
				lerp(c.startSec + MIN_CLIP_LENGTH + 0.005, clipEndSec(c) - MIN_CLIP_LENGTH - 0.005, it.f1),
			);
			// imagePath is a synthetic string — the pure op is IO-free (never touches disk).
			return {
				op: "freezeFrame",
				clipId: c.id,
				atSec,
				imagePath: "/fz/freeze.png",
				...(it.flag ? { durationSec: r3(0.1 + it.f2 * 4) } : {}),
			};
		},
	],
	[
		"rampSpeed",
		(s, it) => {
			const c = pickVideoClip(s, it.sel);
			// need source room for at least one MIN-length segment, and no reverse.
			if (!c || c.reversed || c.outSec - c.inSec < MIN_CLIP_LENGTH) return null;
			const points: Array<{ sourceSec: number; speed: number }> = [
				{ sourceSec: c.inSec, speed: r3(0.1 + it.f1 * 9.9) },
			];
			// Optionally add a second boundary if there's room for two MIN segments.
			if (it.flag && c.outSec - c.inSec >= MIN_CLIP_LENGTH * 2 + 0.02) {
				const mid = r3(
					lerp(c.inSec + MIN_CLIP_LENGTH + 0.005, c.outSec - MIN_CLIP_LENGTH - 0.005, it.f2),
				);
				points.push({ sourceSec: mid, speed: r3(0.1 + it.f3 * 9.9) });
			}
			return { op: "rampSpeed", clipId: c.id, points };
		},
	],
	[
		"setKeyframes",
		(s, it) => {
			const c = pickClip(s, it.sel);
			if (!c) return null;
			const property = KEYFRAMABLE_PROPS[it.alt % KEYFRAMABLE_PROPS.length];
			const keyframes: Array<[number, number] | [number, number, string]> = it.flag
				? []
				: [
						[0, r3(it.f1)],
						[r3(0.2 + it.f2 * 5), r3(it.f3), "linear"],
					];
			return { op: "setKeyframes", clipId: c.id, property, keyframes };
		},
	],
	[
		"applyLayout",
		(s, it) => {
			const c = pickClip(s, it.sel);
			if (!c) return null;
			const layout = LAYOUT_NAMES[it.alt % LAYOUT_NAMES.length];
			const slots = Object.fromEntries(
				Object.keys(LAYOUT_TEMPLATES[layout]).map((slot) => [slot, c.id]),
			);
			return { op: "applyLayout", layout, slots, ...(it.flag ? { fit: "fit" as const } : {}) };
		},
	],
	["addTrack", () => ({ op: "addTrack" })],
	[
		"removeTrack",
		(s, it) =>
			s.tracks.length > 1 ? { op: "removeTrack", trackIndex: pickTrack(s, it.sel) } : null,
	],
	[
		"setTrack",
		(s, it) => ({
			op: "setTrack",
			trackIndex: pickTrack(s, it.sel),
			...(it.f1 > 0.5 ? { muted: it.flag } : {}),
			...(it.f2 > 0.7 ? { locked: it.flag2 } : {}),
			...(it.f3 > 0.5 ? { solo: it.flag } : {}),
		}),
	],
	[
		"closeGaps",
		(s, it) => ({
			op: "closeGaps",
			...(it.flag ? { trackIndex: pickTrack(s, it.sel) } : {}),
			...(it.flag2 ? { fromSec: r3(it.f1 * 20), toSec: r3(it.f1 * 20 + 1 + it.f2 * 20) } : {}),
		}),
	],
	[
		"insertGap",
		(s, it) => ({
			op: "insertGap",
			trackIndex: pickTrack(s, it.sel),
			atSec: r3(it.f1 * 40),
			durationSec: r3(0.1 + it.f2 * 4),
		}),
	],
	[
		"reorderTracks",
		(s, it) => {
			const n = s.tracks.length;
			return { op: "reorderTracks", order: Array.from({ length: n }, (_, k) => (k + it.sel) % n) };
		},
	],
	[
		"renameTrack",
		(s, it) => ({
			op: "renameTrack",
			trackIndex: pickTrack(s, it.sel),
			name: it.flag ? "Fuzz lane" : null,
		}),
	],
	[
		"addTransition",
		(s, it) => {
			const pair = firstOverlappingPair(s.clips);
			if (!pair) return null;
			const [from, to] = pair;
			const exists = s.transitions.some(
				(t) =>
					(t.fromClipId === from.id && t.toClipId === to.id) ||
					(t.fromClipId === to.id && t.toClipId === from.id),
			);
			if (exists) return null;
			return {
				op: "addTransition",
				fromClipId: from.id,
				toClipId: to.id,
				...(it.flag ? { kind: TRANSITION_KINDS[it.alt % TRANSITION_KINDS.length] } : {}),
				...(it.flag2 ? { durationSec: r3(0.1 + it.f1 * 2) } : {}),
			};
		},
	],
	[
		"setTransition",
		(s, it) => {
			const t = s.transitions[it.sel % Math.max(1, s.transitions.length)];
			if (!t) return null;
			return {
				op: "setTransition",
				id: t.id,
				kind: TRANSITION_KINDS[it.alt % TRANSITION_KINDS.length],
			};
		},
	],
	[
		"removeTransition",
		(s, it) => {
			const t = s.transitions[it.sel % Math.max(1, s.transitions.length)];
			return t ? { op: "removeTransition", id: t.id } : null;
		},
	],
	[
		"addMarker",
		(_s, it) => ({
			op: "addMarker",
			timeSec: r3(it.f1 * 90),
			name: "mk",
			kind: MARKER_KINDS[it.alt % MARKER_KINDS.length],
			...(it.flag ? { durationSec: r3(it.f2 * 8) } : {}),
		}),
	],
	[
		"setMarker",
		(s, it) => {
			const m = s.markers[it.sel % Math.max(1, s.markers.length)];
			return m ? { op: "setMarker", id: m.id, timeSec: r3(it.f1 * 90) } : null;
		},
	],
	[
		"removeMarker",
		(s, it) => {
			const m = s.markers[it.sel % Math.max(1, s.markers.length)];
			return m ? { op: "removeMarker", id: m.id } : null;
		},
	],
	[
		"linkClips",
		(s, it) => {
			if (s.clips.length < 2) return null;
			const a = s.clips[it.sel % s.clips.length];
			const b = s.clips[(it.sel + 1 + it.alt) % s.clips.length];
			if (a.id === b.id) return null;
			return { op: "linkClips", clipIds: [a.id, b.id] };
		},
	],
	[
		"unlinkClips",
		(s, it) => {
			const groups = linkGroupIds(s.clips);
			const g = groups[it.sel % Math.max(1, groups.length)];
			return g ? { op: "unlinkClips", groupId: g } : null;
		},
	],
	[
		"setClip", // textAnimation variant — exercises the karaoke/entrance surface
		(s, it) => {
			const t = s.clips.find((c) => c.kind === "text");
			if (!t) return null;
			return {
				op: "setClip",
				clipId: t.id,
				patch: it.flag
					? {
							textAnimation: {
								preset: TEXT_ANIM_PRESETS[it.alt % TEXT_ANIM_PRESETS.length],
								// Sometimes attach a wave-3 exit preset so the out slot is fuzzed too.
								...(it.alt % 3 === 0
									? { out: TEXT_ANIM_OUT_PRESETS[it.sel % TEXT_ANIM_OUT_PRESETS.length] }
									: {}),
							},
						}
					: { textAnimation: null },
			};
		},
	],
];

/**
 * Fold intents into applied ops: each intent is resolved against the RUNNING
 * state (matching how an agent reasons), applied through the real executor;
 * unformable (null) or rejected (TimelineOpError) ops are skipped so the
 * surviving batch is a fully valid one.
 */
function foldBatch(
	state0: TimelineState,
	intents: Intent[],
	exclude: ReadonlySet<TimelineOp["op"]> = new Set(),
): { state: TimelineState; ops: TimelineOp[] } {
	// Stage/commit the id counter per op: a REJECTED op must not consume ids, so
	// the surviving `ops` replayed in ONE batch with a fresh `f-` counter mint
	// the exact same id sequence (the atomicity property depends on this).
	let n = 0;
	const table = OP_GENERATORS.filter(([name]) => !exclude.has(name));
	const ctx = { seqs: FUZZ_SEQS };
	let current = applyTimelineOps(state0, [], () => `f-${n++}`, ctx).state;
	const ops: TimelineOp[] = [];
	for (const it of intents) {
		const op = table[it.pick % table.length][1](current, it);
		if (!op) continue;
		let staged = n;
		try {
			current = applyTimelineOps(current, [op], () => `f-${staged++}`, ctx).state;
			ops.push(op);
			n = staged;
		} catch (e) {
			if (!(e instanceof TimelineOpError)) throw e;
		}
	}
	return { state: current, ops };
}

const arbBatch = fc.array(arbIntent, { minLength: 1, maxLength: 8 });
const fcOpts = { seed: SEED, numRuns: RUNS };

/** Half-open overlap check on one lane; touching edges are NOT an overlap. */
function laneOverlaps(clips: TimelineClip[], lane: number): string[] {
	const onLane = clips.filter((c) => c.trackIndex === lane).sort((a, b) => a.startSec - b.startSec);
	const bad: string[] = [];
	for (let k = 1; k < onLane.length; k++) {
		if (onLane[k].startSec < clipEndSec(onLane[k - 1]) - 1e-9) {
			bad.push(`${onLane[k - 1].id}⟷${onLane[k].id}`);
		}
	}
	return bad;
}

describe("applyTimelineOps — fuzzed invariants", () => {
	it("never produces negative or non-finite clip times", () => {
		fc.assert(
			fc.property(arbStateSeed, arbBatch, (seed, intents) => {
				const { state } = foldBatch(buildState(seed), intents);
				for (const c of state.clips) {
					expect(Number.isFinite(c.startSec) && c.startSec >= 0).toBe(true);
					expect(Number.isFinite(c.inSec) && c.inSec >= 0).toBe(true);
					expect(Number.isFinite(c.outSec)).toBe(true);
					if (c.speed !== undefined) expect(Number.isFinite(c.speed)).toBe(true);
				}
				expect(Array.isArray(state.markers)).toBe(true);
				for (const m of state.markers) {
					expect(Number.isFinite(m.timeSec) && m.timeSec >= 0).toBe(true);
				}
			}),
			fcOpts,
		);
	});

	it("every clip span stays valid and >= MIN_CLIP_LENGTH", () => {
		fc.assert(
			fc.property(arbStateSeed, arbBatch, (seed, intents) => {
				const { state, ops } = foldBatch(buildState(seed), intents);
				for (const c of state.clips) {
					if (!(c.inSec < c.outSec) || clipDuration(c) < MIN_CLIP_LENGTH - 1e-9) {
						throw new Error(
							`sub-min clip ${c.id} [${c.inSec}, ${c.outSec}) after ${JSON.stringify(ops)}`,
						);
					}
				}
			}),
			fcOpts,
		);
	});

	it("clip ids stay unique across any batch", () => {
		fc.assert(
			fc.property(arbStateSeed, arbBatch, (seed, intents) => {
				const { state } = foldBatch(buildState(seed), intents);
				expect(new Set(state.clips.map((c) => c.id)).size).toBe(state.clips.length);
			}),
			fcOpts,
		);
	});

	it("ripple ops leave no overlap on the rippled track", () => {
		// Precondition: the lane is overlap-free BEFORE the ripple (a ripple never
		// deduplicates pre-existing overlaps — those are legal transition material).
		fc.assert(
			fc.property(arbStateSeed, arbIntent, (seed, it) => {
				const state0 = buildSequentialState(seed);
				const op: TimelineOp = it.flag2
					? { op: "rippleDeleteClip", clipId: state0.clips[it.sel % state0.clips.length].id }
					: {
							op: "rippleDeleteRanges",
							ranges: [[r3(it.f1 * 40), r3(it.f1 * 40 + 0.2 + it.f2 * 5)]],
							...(it.flag ? { trackIndex: pickTrack(state0, it.sel) } : {}),
						};
				let n = 0;
				let next: TimelineState;
				try {
					next = applyTimelineOps(state0, [op], () => `f-${n++}`).state;
				} catch (e) {
					if (e instanceof TimelineOpError) return; // rejected op: nothing to check
					throw e;
				}
				for (const t of next.tracks) {
					const bad = laneOverlaps(next.clips, t.index);
					if (bad.length > 0) {
						throw new Error(`overlap on lane ${t.index} after ${JSON.stringify(op)}: ${bad}`);
					}
				}
			}),
			fcOpts,
		);
	});

	it("link groups keep ≥2 members; markers stay finite/non-negative; wordTimings stay valid", () => {
		fc.assert(
			fc.property(arbStateSeed, arbBatch, (seed, intents) => {
				const { state, ops } = foldBatch(buildState(seed), intents);
				// A 1-member group silently regrows on the next duplicateClip —
				// every deleting path must dissolve singletons.
				const memberCount = new Map<string, number>();
				for (const c of state.clips) {
					if (c.linkGroupId === "") throw new Error(`empty-string linkGroupId on ${c.id}`);
					if (c.linkGroupId)
						memberCount.set(c.linkGroupId, (memberCount.get(c.linkGroupId) ?? 0) + 1);
				}
				for (const [g, count] of memberCount) {
					if (count < 2) throw new Error(`singleton link group ${g} after ${JSON.stringify(ops)}`);
				}
				for (const m of state.markers) {
					expect(Number.isFinite(m.timeSec) && m.timeSec >= 0).toBe(true);
					if (m.durationSec !== undefined) {
						expect(Number.isFinite(m.durationSec) && m.durationSec >= 0).toBe(true);
					}
				}
				for (const c of state.clips) {
					if (!c.wordTimings) continue;
					for (let k = 0; k < c.wordTimings.length; k++) {
						const w = c.wordTimings[k];
						expect(w.endSec > w.startSec && w.startSec >= 0).toBe(true);
						if (k > 0) expect(w.startSec >= c.wordTimings[k - 1].startSec).toBe(true);
					}
				}
			}),
			fcOpts,
		);
	});

	it("every clip trackIndex references a live track", () => {
		fc.assert(
			fc.property(arbStateSeed, arbBatch, (seed, intents) => {
				const { state } = foldBatch(buildState(seed), intents);
				expect(state.tracks.every((t, k) => t.index === k)).toBe(true);
				for (const c of state.clips) {
					expect(
						Number.isInteger(c.trackIndex) &&
							c.trackIndex >= 0 &&
							c.trackIndex < state.tracks.length,
					).toBe(true);
				}
			}),
			fcOpts,
		);
	});

	it("ripple/removeTrack prune dangling transitions (deleteClip debt excluded)", () => {
		const exclude = new Set<TimelineOp["op"]>(["deleteClip", "rippleDeleteClip"]);
		fc.assert(
			fc.property(arbStateSeed, arbBatch, (seed, intents) => {
				const { state, ops } = foldBatch(buildState(seed), intents, exclude);
				const live = new Set(state.clips.map((c) => c.id));
				for (const t of state.transitions) {
					if (!live.has(t.fromClipId) || !live.has(t.toClipId)) {
						throw new Error(`dangling transition ${t.id} after ${JSON.stringify(ops)}`);
					}
				}
			}),
			fcOpts,
		);
	});

	it("a throwing batch leaves the input state deeply unchanged (atomic + immutable)", () => {
		fc.assert(
			fc.property(arbStateSeed, arbBatch, fc.nat(3), (seed, intents, badPick) => {
				const state0 = buildState(seed);
				const { ops } = foldBatch(state0, intents);
				const badOps: TimelineOp[] = [
					{ op: "deleteClip", clipId: "ghost" },
					{ op: "moveClip", clipId: state0.clips[0].id, startSec: -5 },
					{ op: "addClip", clip: { sourcePath: "/x.mp4", trackIndex: 99, inSec: 0, outSec: 1 } },
					{
						op: "setKeyframes",
						clipId: state0.clips[0].id,
						property: "blur" as never,
						keyframes: [],
					},
				];
				const batch = [...ops, badOps[badPick % badOps.length]];
				const stateSnapshot = structuredClone(state0);
				const batchSnapshot = structuredClone(batch);
				// Same `f-` prefix as the fold so replayed ops that reference minted
				// ids resolve — the appended bad op must be the FIRST failure, or the
				// property silently tests a shorter valid prefix than intended.
				let m = 0;
				let thrown: unknown;
				try {
					// Same seqs context the fold used, so a surviving addSequence op
					// resolves and the appended bad op stays the FIRST failure.
					applyTimelineOps(state0, batch, () => `f-${m++}`, { seqs: FUZZ_SEQS });
				} catch (e) {
					thrown = e;
				}
				expect(thrown).toBeInstanceOf(TimelineOpError);
				expect((thrown as TimelineOpError).opIndex).toBe(ops.length);
				expect(state0).toEqual(stateSnapshot); // no partial apply, no mutation
				expect(batch).toEqual(batchSnapshot); // ops array untouched
			}),
			fcOpts,
		);
	});

	it("ops never mutate the read-only sequences context object", () => {
		fc.assert(
			fc.property(arbStateSeed, arbBatch, (seed, intents) => {
				const snapshot = structuredClone(FUZZ_SEQS);
				foldBatch(buildState(seed), intents);
				expect(FUZZ_SEQS).toEqual(snapshot);
			}),
			fcOpts,
		);
	});
});

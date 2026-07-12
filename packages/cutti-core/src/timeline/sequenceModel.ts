/**
 * Compound clips / nested sequences — pure model helpers.
 *
 * A compound clip is a normal {@link TimelineClip} of `kind:"sequence"` (a
 * "carrier") whose media is a child timeline stored in the PROJECT-LEVEL
 * `sequences` map (a sibling of `mediaLibrary`, NOT part of the pure
 * {@link import("./ops").TimelineState} — exactly the add-media precedent).
 * The carrier's `[inSec, outSec)` windows into the CHILD's TIMELINE seconds
 * with the familiar source-map rule: `childT = inSec + (t − startSec)`
 * (carriers always play at speed 1 — retiming a nest is not supported).
 * Sequences are LIVE references: edit the child once (via
 * `edit apply --sequence <id>`), every carrier instance reflects it; there is
 * no cross-timeline ripple.
 *
 * The geometry of `edit nest` / `edit explode` lives here as pure, tested
 * functions ({@link buildSequenceFromSelection} / {@link explodeCarrier});
 * the CLI subcommands are thin IO wrappers (they mutate the project-level
 * map, which ops never touch).
 */
import {
	clipEndSec,
	clipsInTimeWindow,
	clipsTotalDuration,
	genClipId,
	type TimelineClip,
} from "./clipModel";
import { dissolveSingletons } from "./linkModel";
import { makeTrack, type TimelineTrack } from "./trackModel";
import type { Transition } from "./transitionModel";

/** A stored child timeline — the same three keys as TimelineState (children carry NO markers). */
export interface Sequence {
	id: string;
	name: string;
	/** In-memory key is `clips`; the FILE persists this array as `timelineClips` (see below). */
	clips: TimelineClip[];
	tracks: TimelineTrack[];
	transitions: Transition[];
}

/** Map keyed by {@link Sequence.id}, stored at the project-file root as `sequences`. */
export type SequenceMap = Record<string, Sequence>;

/**
 * On-disk shape of one sequence: the child's clip array is persisted under
 * `timelineClips` for symmetry with the project root (the root has always
 * saved `clips` as `timelineClips`). A wrong key here = silent data loss, so
 * the rename is centralized in {@link toPersistableSequence} /
 * {@link fromPersistableSequence} and round-trip tested.
 */
export interface PersistableSequence {
	id: string;
	name: string;
	timelineClips: TimelineClip[];
	tracks: TimelineTrack[];
	transitions: Transition[];
}

/** In-memory → file shape (`clips` → `timelineClips`). Pure. */
export function toPersistableSequence(seq: Sequence): PersistableSequence {
	return {
		id: seq.id,
		name: seq.name,
		timelineClips: seq.clips,
		tracks: seq.tracks,
		transitions: seq.transitions,
	};
}

/** File → in-memory shape (`timelineClips` → `clips`), defaulting absent arrays. Pure. */
export function fromPersistableSequence(raw: PersistableSequence): Sequence {
	return {
		id: raw.id,
		name: raw.name,
		clips: raw.timelineClips ?? [],
		tracks: raw.tracks ?? [],
		transitions: raw.transitions ?? [],
	};
}

/**
 * Runtime belt-and-suspenders for hand/agent-edited JSON: nests deeper than
 * this are refused by the renderer and linted by the validator. The op-time
 * {@link findCycle} alone is insufficient because project files are editable
 * text (mirrors palmier's NestFlattener.maxDepth).
 */
export const MAX_SEQUENCE_DEPTH = 8;

/**
 * Total CHILD-TIMELINE length of a sequence = the far edge of its last clip
 * (0 for an empty child). The default `outSec` of a freshly placed carrier.
 */
export function sequenceDuration(seq: Pick<Sequence, "clips">): number {
	return clipsTotalDuration(seq.clips);
}

/**
 * A carrier's window must fit inside its child: returns a warning string when
 * `outSec` over-runs the child's current duration (the child was shortened
 * after the carrier was placed — renders black past the end), `null` when fine
 * or the reference dangles (that is its own warning).
 */
export function staleWindowWarning(
	carrier: Pick<TimelineClip, "id" | "outSec" | "sequenceId">,
	seqs: SequenceMap,
): string | null {
	const child = carrier.sequenceId !== undefined ? seqs[carrier.sequenceId] : undefined;
	if (!child) return null;
	const dur = sequenceDuration(child);
	if (carrier.outSec <= dur + 1e-9) return null;
	return `stale sequence window on ${carrier.id}: outSec ${carrier.outSec.toFixed(3)} > child "${carrier.sequenceId}" duration ${dur.toFixed(3)}`;
}

/** Sequence ids referenced by carriers in a clip array, in first-seen order. */
export function referencedSequenceIds(clips: TimelineClip[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const c of clips) {
		if (c.kind !== "sequence" || !c.sequenceId || seen.has(c.sequenceId)) continue;
		seen.add(c.sequenceId);
		out.push(c.sequenceId);
	}
	return out;
}

/**
 * Cycle guard: would placing a carrier that references `childId` inside host
 * `hostSeqId` (undefined = the root timeline, which nothing can reference)
 * create a cycle? Returns the id-path `[host, …chain…, host]` when it would
 * (`[A, A]` for A placed inside itself), `null` when safe. BFS over the
 * sequences reachable from `childId`; unknown ids terminate their branch.
 */
export function findCycle(
	seqs: SequenceMap,
	childId: string,
	hostSeqId: string | undefined,
): string[] | null {
	if (hostSeqId === undefined) return null; // the root timeline is never referenced
	if (childId === hostSeqId) return [hostSeqId, hostSeqId];
	// BFS from childId toward hostSeqId, remembering parents to rebuild the path.
	const parent = new Map<string, string>();
	const queue = [childId];
	const seen = new Set([childId]);
	while (queue.length > 0) {
		const cur = queue.shift() as string;
		const seq = seqs[cur];
		if (!seq) continue;
		for (const next of referencedSequenceIds(seq.clips)) {
			if (seen.has(next)) continue;
			parent.set(next, cur);
			if (next === hostSeqId) {
				const path = [next];
				let walk: string | undefined = next;
				while (walk !== undefined && walk !== childId) {
					walk = parent.get(walk);
					if (walk !== undefined) path.unshift(walk);
				}
				return [hostSeqId, ...path];
			}
			seen.add(next);
			queue.push(next);
		}
	}
	return null;
}

/**
 * Depth of the deepest nest reachable from a set of clips: 0 for flat clips,
 * 1 for a carrier over a flat child, and so on. A cycle in a hand-edited map
 * yields `Infinity` (always past {@link MAX_SEQUENCE_DEPTH} — the render cap
 * and the validator's cycle error both catch it). Pure.
 */
export function sequenceDepth(clips: TimelineClip[], seqs: SequenceMap): number {
	const walk = (cs: TimelineClip[], onPath: Set<string>): number => {
		let depth = 0;
		for (const id of referencedSequenceIds(cs)) {
			if (onPath.has(id)) return Number.POSITIVE_INFINITY;
			const child = seqs[id];
			if (!child) continue; // dangling reference renders black; no depth
			onPath.add(id);
			depth = Math.max(depth, 1 + walk(child.clips, onPath));
			onPath.delete(id);
		}
		return depth;
	};
	return walk(clips, new Set());
}

/** Result of {@link buildSequenceFromSelection}. */
export interface NestResult {
	/** The new child timeline (fresh clip ids, rebased to start 0, dense lanes). */
	seq: Sequence;
	/** The carrier clip to place on the host (spans the selection's extent). */
	carrier: TimelineClip;
	/** Host clips with the originals removed (stranded link singletons dissolved). */
	remainingClips: TimelineClip[];
	/** Host transitions with fully-nested ones moved into the child. */
	remainingTransitions: Transition[];
	/**
	 * True when the selection's host lane still has other material overlapping
	 * the carrier span — the caller must append a track and place the carrier
	 * on it (carrier.trackIndex is already set to `trackCount` in that case).
	 */
	appendTrack: boolean;
}

/**
 * `edit nest` geometry: fold the selected host clips into a NEW child
 * sequence and produce the carrier that replaces them.
 *
 * - Child clips are rebased by `−start` (start = the selection's earliest
 *   left edge) with FRESH ids via `makeId`; lane order is preserved but lanes
 *   are re-packed densely (selected lanes 0,2 → child lanes 0,1).
 * - The carrier spans `[start, end)` (end = the selection's farthest right
 *   edge) on the FIRST selected clip's lane — unless other host material
 *   overlaps that span, in which case `appendTrack` is set and the carrier
 *   targets the next lane index (`trackCount`).
 * - Link groups: a group survives INTO the child only when 2+ of its members
 *   were nested together; a partner left behind on the host is a singleton and
 *   is dissolved (matching every other deletion path).
 * - Host transitions with BOTH endpoints in the selection move into the child
 *   (ids remapped); a half-selected transition is left on the host (it now
 *   dangles — the validator reports it, same as deleteClip's known debt).
 *
 * Callers validate ids/locks first (this function assumes `ids` all exist).
 * Pure — `makeId` injected for determinism.
 */
export function buildSequenceFromSelection(
	clips: TimelineClip[],
	transitions: Transition[],
	ids: string[],
	opts: { seqId: string; name: string; trackCount: number; makeId?: () => string },
): NestResult {
	const makeId = opts.makeId ?? genClipId;
	const want = new Set(ids);
	const selected = clips.filter((c) => want.has(c.id));
	if (selected.length === 0) {
		throw new Error("buildSequenceFromSelection: no matching clips");
	}
	const start = Math.min(...selected.map((c) => c.startSec));
	const end = Math.max(...selected.map((c) => clipEndSec(c)));

	// Dense child lanes in ascending host-lane order.
	const lanes = [...new Set(selected.map((c) => c.trackIndex))].sort((a, b) => a - b);
	const laneRank = new Map(lanes.map((lane, k) => [lane, k]));

	const idMap = new Map<string, string>();
	const childClips = dissolveSingletons(
		selected.map((c) => {
			const fresh = makeId();
			idMap.set(c.id, fresh);
			return {
				...c,
				id: fresh,
				startSec: c.startSec - start,
				trackIndex: laneRank.get(c.trackIndex) as number,
			};
		}),
	);
	const childTracks: TimelineTrack[] = lanes.map((_, k) => makeTrack(k));
	const childTransitions: Transition[] = [];
	const remainingTransitions: Transition[] = [];
	for (const t of transitions) {
		if (want.has(t.fromClipId) && want.has(t.toClipId)) {
			childTransitions.push({
				...t,
				fromClipId: idMap.get(t.fromClipId) as string,
				toClipId: idMap.get(t.toClipId) as string,
			});
		} else {
			remainingTransitions.push(t);
		}
	}
	const seq: Sequence = {
		id: opts.seqId,
		name: opts.name,
		clips: childClips,
		tracks: childTracks,
		transitions: childTransitions,
	};

	const remainingClips = dissolveSingletons(clips.filter((c) => !want.has(c.id)));
	// First selected clip's lane, unless remaining material overlaps the span there.
	const firstSelected = clips.find((c) => want.has(c.id)) as TimelineClip;
	const homeLane = firstSelected.trackIndex;
	const occupied = remainingClips.some(
		(c) => c.trackIndex === homeLane && c.startSec < end && clipEndSec(c) > start,
	);
	const carrier: TimelineClip = {
		id: makeId(),
		kind: "sequence",
		sequenceId: opts.seqId,
		assetId: "",
		name: opts.name,
		sourcePath: "",
		trackIndex: occupied ? opts.trackCount : homeLane,
		startSec: start,
		inSec: 0,
		outSec: end - start,
	};
	return { seq, carrier, remainingClips, remainingTransitions, appendTrack: occupied };
}

/** Result of {@link explodeCarrier}. */
export interface ExplodeResult {
	/** The child's clips flattened into HOST coordinates (fresh ids, no link groups). */
	clips: TimelineClip[];
	/** Child transitions between surviving clips, remapped to the fresh ids. */
	transitions: Transition[];
	/** Lossy-path warnings (discarded carrier look, dropped children, …). */
	warnings: string[];
}

/** Carrier fields whose non-default values are a "group look" explode cannot bake. */
function carrierLookFields(carrier: TimelineClip): string[] {
	const out: string[] = [];
	if (carrier.opacity !== undefined && carrier.opacity !== 1)
		out.push(`opacity ${carrier.opacity}`);
	if (carrier.crop) out.push("crop");
	if (carrier.effects) out.push("effects");
	if (carrier.fadeInSec) out.push("fadeInSec");
	if (carrier.fadeOutSec) out.push("fadeOutSec");
	if (carrier.blendMode && carrier.blendMode !== "normal")
		out.push(`blendMode ${carrier.blendMode}`);
	if (carrier.keyframes && Object.keys(carrier.keyframes).length > 0) out.push("keyframes");
	if (carrier.posX || carrier.posY) out.push("posX/posY");
	if (carrier.scale !== undefined && carrier.scale !== 1) out.push(`scale ${carrier.scale}`);
	if (carrier.rotationDeg) out.push(`rotation ${carrier.rotationDeg}°`);
	return out;
}

/**
 * `edit explode` geometry: flatten ONE carrier back into host clips (one
 * nesting level, palmier `flatten`). The child map entry is NOT consumed —
 * other carrier instances keep their live reference.
 *
 * - Children are windowed to the carrier's `[inSec, outSec)` (child TIMELINE
 *   seconds, half-open): fully-outside clips drop (warned), straddlers trim.
 * - Surviving clips rebase into host time (`startSec += carrier.startSec −
 *   carrier.inSec`, applied via the window rebase + carrier.startSec), land on
 *   `startTrack + childLane`, and get FRESH ids with NO link groups.
 * - The carrier's `volume` multiplies into each child's volume; every other
 *   non-default carrier look (opacity/crop/effects/fades/blend/keyframes/
 *   transform) is DISCARDED with a warning (baking it onto N children is a
 *   later wave).
 *
 * Pure — `makeId` injected for determinism.
 */
export function explodeCarrier(
	carrier: TimelineClip,
	seq: Sequence,
	startTrack: number,
	makeId: () => string = genClipId,
): ExplodeResult {
	const warnings: string[] = [];
	const windowed = clipsInTimeWindow(seq.clips, carrier.inSec, carrier.outSec);
	const dropped = seq.clips.length - windowed.length;
	if (dropped > 0) {
		warnings.push(
			`${dropped} child clip(s) fully outside the carrier window [${carrier.inSec.toFixed(3)}, ${carrier.outSec.toFixed(3)}) dropped`,
		);
	}
	const look = carrierLookFields(carrier);
	if (look.length > 0) {
		warnings.push(`explode discarded carrier look (${look.join(", ")}) — undo to restore`);
	}
	const carrierVolume = carrier.volume ?? 1;
	const idMap = new Map<string, string>();
	const clips = windowed.map((c) => {
		const fresh = makeId();
		idMap.set(c.id, fresh);
		const next: TimelineClip = {
			...c,
			id: fresh,
			startSec: c.startSec + carrier.startSec,
			trackIndex: startTrack + c.trackIndex,
		};
		delete next.linkGroupId; // explode-produced clips carry no link groups
		if (carrierVolume !== 1 && c.kind !== "text") {
			const combined = Math.min(4, (c.volume ?? 1) * carrierVolume);
			if (combined === 1) delete next.volume;
			else next.volume = combined;
		}
		return next;
	});
	const transitions = seq.transitions
		.filter((t) => idMap.has(t.fromClipId) && idMap.has(t.toClipId))
		.map((t) => ({
			...t,
			id: makeId(),
			fromClipId: idMap.get(t.fromClipId) as string,
			toClipId: idMap.get(t.toClipId) as string,
		}));
	const lostTransitions = seq.transitions.length - transitions.length;
	if (lostTransitions > 0) {
		warnings.push(`${lostTransitions} child transition(s) referenced dropped clips — not carried`);
	}
	return { clips, transitions, warnings };
}

/**
 * Timeline markers — a named, colored point or range pinned to a TIMELINE
 * second. Markers are the fourth first-class project key (alongside clips /
 * tracks / transitions): durable, cross-invocation memory an agent writes to
 * ("beat @ 42.1", "chapter: Intro") and the substrate chapter export reads.
 *
 * ponytail: markers are TIMELINE-anchored only, never source-/clip-anchored.
 * Source anchoring would need remap logic in EVERY op (split picks a half,
 * speed rescales, ripple shifts-or-drops); timeline markers need exactly ONE
 * behavior in the two ops that already move time (rippleDeleteRanges + rippled
 * insertClip). If a "marker travels with the clip" workflow ever appears it's an
 * additive second marker kind, not a rework of this one.
 */

/** Fixed color enum — small, self-documenting in agent output (Resolve/Premiere colors are labels too). */
export const MARKER_COLORS = [
	"blue",
	"green",
	"red",
	"yellow",
	"purple",
	"cyan",
	"orange",
] as const;
export type MarkerColor = (typeof MARKER_COLORS)[number];

export const MARKER_KINDS = ["comment", "chapter", "todo", "beat"] as const;
export type MarkerKind = (typeof MARKER_KINDS)[number];

/** A point (durationSec omitted/0) or range ([timeSec, timeSec+durationSec)) pin in TIMELINE seconds. */
export interface TimelineMarker {
	id: string;
	/** TIMELINE seconds, absolute, >= 0. */
	timeSec: number;
	/** omit/0 = point; > 0 = ranged, half-open [timeSec, timeSec+durationSec). */
	durationSec?: number;
	/** may be "" (unnamed pin); chapter export warns on empty names. */
	name: string;
	/** longer free text; agent scratch / human comment. */
	note?: string;
	/** default "blue". */
	color?: MarkerColor;
	/** default "comment". */
	kind?: MarkerKind;
}

/** Defaults resolved once, so render/inspect/export never re-derive them. */
export interface ResolvedMarker {
	id: string;
	timeSec: number;
	durationSec: number;
	name: string;
	note: string;
	color: MarkerColor;
	kind: MarkerKind;
}

export function resolveMarker(m: TimelineMarker): ResolvedMarker {
	return {
		id: m.id,
		timeSec: m.timeSec,
		durationSec: m.durationSec ?? 0,
		name: m.name,
		note: m.note ?? "",
		color: m.color ?? "blue",
		kind: m.kind ?? "comment",
	};
}

/** Marker end (half-open upper bound). Point marker: end === timeSec. */
export function markerEndSec(m: TimelineMarker): number {
	return m.timeSec + (m.durationSec ?? 0);
}

let markerCounter = 0;
export function genMarkerId(): string {
	markerCounter += 1;
	return `mk-${markerCounter}`;
}

/** Total deleted timeline seconds strictly before `t` across normalized ranges. */
function deletedBefore(normalizedRanges: Array<[number, number]>, t: number): number {
	let sum = 0;
	for (const [a, b] of normalizedRanges) {
		if (b <= t) sum += b - a;
		else if (a < t) sum += t - a; // range straddles t: only the portion before t counts
	}
	return sum;
}

/** Deleted seconds overlapping the marker's own [start, end) span (for range shrink). */
function deletedWithin(
	normalizedRanges: Array<[number, number]>,
	start: number,
	end: number,
): number {
	let sum = 0;
	for (const [a, b] of normalizedRanges) {
		const lo = Math.max(a, start);
		const hi = Math.min(b, end);
		if (hi > lo) sum += hi - lo;
	}
	return sum;
}

/**
 * Shift/drop markers across a set of deleted, gap-closed TIMELINE ranges — the
 * same edit rippleDeleteRanges applies to clips. `normalizedRanges` must already
 * be sorted + non-overlapping (pass `normalizeTimeRanges(...)` output).
 *
 * Rules (by marker START = timeSec):
 *  - start strictly inside any deleted range  -> DROPPED (returned in `removed`);
 *  - surviving marker shifts left by total deleted time strictly before its start;
 *  - a RANGED marker straddling cuts keeps its (shifted) start, and its durationSec
 *    loses the overlap with the cuts (collapses to a point / durationSec 0 if fully
 *    consumed), never dropped unless its own start was inside a cut.
 */
export function shiftMarkersForDeletedRanges(
	markers: TimelineMarker[],
	normalizedRanges: Array<[number, number]>,
): { markers: TimelineMarker[]; removed: TimelineMarker[] } {
	const kept: TimelineMarker[] = [];
	const removed: TimelineMarker[] = [];
	for (const m of markers) {
		const start = m.timeSec;
		// A marker START strictly inside a deleted range is dropped (its anchor was cut out).
		const insideCut = normalizedRanges.some(([a, b]) => start >= a && start < b);
		if (insideCut) {
			removed.push(m);
			continue;
		}
		const shift = deletedBefore(normalizedRanges, start);
		const next: TimelineMarker = { ...m, timeSec: start - shift };
		if (m.durationSec !== undefined && m.durationSec > 0) {
			const end = start + m.durationSec;
			const shrink = deletedWithin(normalizedRanges, start, end);
			const dur = m.durationSec - shrink;
			// ponytail: dur<=0 only if float rounding eats the whole body (a body fully
			// inside a cut also puts the start inside → already dropped above), but guard
			// it so a range never persists as durationSec 0/negative.
			if (dur > 0) next.durationSec = dur;
			else delete next.durationSec;
		}
		kept.push(next);
	}
	return { markers: kept, removed };
}

/**
 * Shift markers at/after an insertion point right by `deltaSec` (rippled insertClip).
 * A marker exactly at `atSec` moves right (content inserted before it). Point + range alike.
 */
export function shiftMarkersForInsert(
	markers: TimelineMarker[],
	atSec: number,
	deltaSec: number,
): TimelineMarker[] {
	return markers.map((m) => (m.timeSec >= atSec ? { ...m, timeSec: m.timeSec + deltaSec } : m));
}

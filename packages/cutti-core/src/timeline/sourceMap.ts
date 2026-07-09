/**
 * Source-time ↔ timeline-time mapping — the bridge from transcript words
 * (which live in SOURCE seconds of a media file) to timeline ranges an op like
 * `rippleDeleteRanges` can consume.
 *
 * A clip plays source window `[inSec, outSec)` at `speed`, so a source moment
 * `s` inside the window appears on the timeline at
 * `startSec + (s − inSec) / speed`. One source range can surface on the
 * timeline multiple times (several clips cut from the same file) or not at all
 * (the moment was already cut away) — the mapping returns every on-timeline
 * occurrence, intersected with each clip's window.
 */
import { clipSpeed, normalizeTimeRanges, type TimelineClip } from "./clipModel";

/** Timeline position of a SOURCE moment inside one clip, or `null` if trimmed away. */
export function sourceTimeToTimeline(clip: TimelineClip, sourceSec: number): number | null {
	if (sourceSec < clip.inSec || sourceSec >= clip.outSec) return null;
	return clip.startSec + (sourceSec - clip.inSec) / clipSpeed(clip);
}

/**
 * Map SOURCE-time ranges (half-open `[startSec, endSec)`, e.g. transcript word
 * spans) onto TIMELINE ranges, across every clip that plays that source.
 *
 * Only clips whose `sourcePath` matches are considered (pass `sourcePath:
 * undefined` to match all clips — single-source projects). Each source range
 * is intersected with each clip's `[inSec, outSec)` window and converted at
 * that clip's speed; the resulting timeline ranges are normalised (sorted +
 * merged). Ranges that fall entirely in already-cut source are simply absent
 * from the result.
 */
export function sourceRangesToTimeline(
	clips: TimelineClip[],
	sourceRanges: Array<[number, number]>,
	sourcePath?: string,
): Array<[number, number]> {
	const normalized = normalizeTimeRanges(sourceRanges);
	const out: Array<[number, number]> = [];
	for (const clip of clips) {
		if (sourcePath !== undefined && clip.sourcePath !== sourcePath) continue;
		const speed = clipSpeed(clip);
		for (const [a, b] of normalized) {
			const lo = Math.max(a, clip.inSec);
			const hi = Math.min(b, clip.outSec);
			if (hi <= lo) continue;
			out.push([
				clip.startSec + (lo - clip.inSec) / speed,
				clip.startSec + (hi - clip.inSec) / speed,
			]);
		}
	}
	return normalizeTimeRanges(out);
}

/**
 * Grow each SOURCE range by `padSec` on both sides, then merge overlaps —
 * the "cut aggressiveness" knob for word removal (a negative pad shrinks,
 * keeping a natural beat of the surrounding pause).
 */
export function padRanges(
	ranges: Array<[number, number]>,
	padSec: number,
): Array<[number, number]> {
	return normalizeTimeRanges(ranges.map(([a, b]) => [a - padSec, b + padSec]));
}

/**
 * Transcript-driven word editing — the pure logic behind the GUI transcript
 * panel (Descript-style word-level cutting) and the CLI `edit remove-words`.
 *
 * A transcript is `CaptionSegment[]` in SOURCE seconds of one media file. This
 * module owns the three pure pieces the panel and the CLI both need:
 *   - {@link parseCaptions}   tolerant loader for a transcript.json sidecar,
 *   - {@link normalizeWord} / {@link matchesFillerWords}   case/punctuation-
 *     insensitive word-face matching (the same semantics `remove-words --match`
 *     uses), plus a default filler-word list,
 *   - {@link computeWordLiveness}   per-word survival on the current timeline,
 *     computed in ONE batched pass over the clips (not per-word-per-render).
 *
 * Everything here is render-agnostic and side-effect free; React/IO lives in the
 * desktop panel, transcript reading in the CLI.
 */

import type { CaptionSegment } from "../captionSegment";
import { normalizeTimeRanges, type TimelineClip } from "./clipModel";

export type { CaptionSegment } from "../captionSegment";

/**
 * Parse a transcript.json (`CaptionSegment[]` or `{ segments: [...] }`) with
 * validation. Tolerant of a missing `text` (coerced to ""), strict on the time
 * fields. `sourceLabel` is only used to make errors point at the file.
 */
export function parseCaptions(raw: string, sourceLabel = "transcript"): CaptionSegment[] {
	const data: unknown = JSON.parse(raw);
	const arr = Array.isArray(data) ? data : (data as { segments?: unknown })?.segments;
	if (!Array.isArray(arr)) {
		throw new Error(`${sourceLabel}: expected CaptionSegment[] or { segments: [...] }`);
	}
	return arr.map((c, i) => {
		const seg = c as Partial<CaptionSegment>;
		if (typeof seg.startSec !== "number" || typeof seg.endSec !== "number") {
			throw new Error(`${sourceLabel}: segment #${i} missing numeric startSec/endSec`);
		}
		return { startSec: seg.startSec, endSec: seg.endSec, text: String(seg.text ?? "") };
	});
}

/** Lowercased, punctuation/whitespace-stripped token for word-face matching. */
export function normalizeWord(text: string): string {
	return text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, "");
}

/**
 * Default filler / crutch words removed by the "clear all fillers" chip and the
 * CLI's typical `--match`. English disfluencies + common Mandarin crutch words
 * (呃/嗯/那个/就是/然后…). Matching is by normalized word-face, so punctuation
 * and case never matter.
 */
export const DEFAULT_FILLER_WORDS: readonly string[] = [
	// English
	"um",
	"uh",
	"uhh",
	"umm",
	"er",
	"erm",
	"ah",
	"eh",
	"hmm",
	"mm",
	"like",
	"basically",
	"literally",
	"actually",
	"honestly",
	// Mandarin crutch words
	"呃",
	"嗯",
	"那个",
	"这个",
	"就是",
	"然后",
	"其实",
	"反正",
];

/** Normalized set built from a comma list or the default fillers. */
export function fillerWordSet(words: readonly string[] = DEFAULT_FILLER_WORDS): Set<string> {
	return new Set(words.map(normalizeWord).filter(Boolean));
}

/** Whether a segment's text matches one of `wanted` (already-normalized set). */
export function matchesFillerWords(text: string, wanted: Set<string>): boolean {
	return wanted.has(normalizeWord(text));
}

/**
 * Per-word survival on the current timeline, computed in ONE pass.
 *
 * A transcript word (SOURCE span `[startSec, endSec)`) is "live" if any clip
 * that plays this `sourcePath` still keeps part of that span — i.e. the span
 * intersects some clip's `[inSec, outSec)` window. That is exactly the
 * condition under which `sourceRangesToTimeline` would return a non-empty
 * result, but computed here without allocating a range array per word.
 *
 * Passing `sourcePath: undefined` matches all clips (single-source projects).
 * Zero-length words (`endSec <= startSec`) test their start instant.
 * Returns a boolean per segment, index-aligned with `segments`.
 */
export function computeWordLiveness(
	clips: TimelineClip[],
	segments: CaptionSegment[],
	sourcePath?: string,
): boolean[] {
	const windows: Array<[number, number]> = [];
	for (const clip of clips) {
		if (sourcePath !== undefined && clip.sourcePath !== sourcePath) continue;
		if (clip.outSec > clip.inSec) windows.push([clip.inSec, clip.outSec]);
	}
	// Merge windows so the overlap test is a simple scan (few clips → linear is fine).
	const merged = normalizeTimeRanges(windows);
	return segments.map((seg) => {
		const a = seg.startSec;
		const b = Math.max(seg.endSec, seg.startSec);
		for (const [lo, hi] of merged) {
			// half-open intersection for spans, point-in-window for zero-length words.
			if (b > a ? Math.max(a, lo) < Math.min(b, hi) : a >= lo && a < hi) return true;
		}
		return false;
	});
}

/** SOURCE spans `[startSec, endSec)` for the given segment indices. */
export function segmentSourceRanges(
	segments: CaptionSegment[],
	indices: Iterable<number>,
): Array<[number, number]> {
	const out: Array<[number, number]> = [];
	for (const i of indices) {
		const seg = segments[i];
		if (seg) out.push([seg.startSec, seg.endSec]);
	}
	return normalizeTimeRanges(out);
}

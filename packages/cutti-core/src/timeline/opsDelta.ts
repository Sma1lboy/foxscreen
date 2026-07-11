/**
 * Wire-format projections over the timeline for the editing agent's read/verify
 * loop — NOT persisted model. `diffClips` lets `apply --json` echo exactly which
 * clip ids an op batch touched, so the agent re-inspects only those instead of
 * re-dumping the whole timeline; `foldCaptionGroups` collapses baked caption
 * runs into one summary so a 40-caption project doesn't blow the context budget.
 *
 * Pure — the single source of truth for both projections; unit-tested here and
 * reusable by the desktop inspector later.
 */
import { clipEndSec, type TimelineClip } from "./clipModel";
import { isTextClip } from "./textModel";

/** Machine-readable summary of what an op batch changed, keyed by clip id. */
export interface ClipsDelta {
	/** ids present after but not before. */
	added: string[];
	/** ids present before but not after. */
	removed: string[];
	/** ids in both whose clip object differs in any field. */
	changed: string[];
}

/**
 * Order-insensitive canonical string of a value: object keys sorted recursively,
 * `undefined` members skipped (matching JSON) — so field insertion order and
 * array-position jitter never register as a change.
 */
function canonical(v: unknown): string {
	if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
	if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
	const obj = v as Record<string, unknown>;
	const keys = Object.keys(obj)
		.filter((k) => obj[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`).join(",")}}`;
}

/**
 * Pure structural diff of two clip arrays by `id`. A clip that only moved array
 * position but is value-identical is NOT "changed"; deep canonical equality
 * covers every field (no enum to maintain, the inverse of `slimClip`'s omit list).
 */
export function diffClips(before: TimelineClip[], after: TimelineClip[]): ClipsDelta {
	const beforeById = new Map(before.map((c) => [c.id, c]));
	const afterById = new Map(after.map((c) => [c.id, c]));
	const added: string[] = [];
	const removed: string[] = [];
	const changed: string[] = [];
	for (const c of after) if (!beforeById.has(c.id)) added.push(c.id);
	for (const c of before) {
		const a = afterById.get(c.id);
		if (!a) removed.push(c.id);
		else if (canonical(a) !== canonical(c)) changed.push(c.id);
	}
	return { added, removed, changed };
}

/** One folded run of contiguous same-track text clips. */
export interface CaptionGroup {
	track: number;
	startSec: number;
	endSec: number;
	count: number;
	clipIds: string[];
	/** first text " … " last (never every string — that's the token win). */
	textPreview: string;
	/** false when the run mixes `textStyle` (fold still happens, agent can un-fold). */
	sameStyle: boolean;
}

function buildGroup(track: number, run: TimelineClip[]): CaptionGroup {
	const first = run[0];
	const last = run[run.length - 1];
	const styleKey = (c: TimelineClip) => canonical(c.textStyle ?? null);
	const sameStyle = run.every((c) => styleKey(c) === styleKey(first));
	const firstText = (first.text ?? "").trim();
	const lastText = (last.text ?? "").trim();
	const textPreview = firstText === lastText ? firstText : `${firstText} … ${lastText}`;
	return {
		track,
		startSec: first.startSec,
		endSec: clipEndSec(last),
		count: run.length,
		clipIds: run.map((c) => c.id),
		textPreview,
		sameStyle,
	};
}

/**
 * Collapse maximal runs of adjacent same-track text clips (each within `gapSec`
 * of the prior's end) into group summaries; a run of one stays a normal clip.
 * Detects `add-captions` output structurally — baked captions ARE adjacent
 * same-track text clips, so no new model metadata is needed.
 */
export function foldCaptionGroups(
	clips: TimelineClip[],
	gapSec: number,
): { groups: CaptionGroup[]; ungrouped: TimelineClip[] } {
	const byTrack = new Map<number, TimelineClip[]>();
	for (const c of clips) {
		if (!isTextClip(c)) continue;
		const arr = byTrack.get(c.trackIndex) ?? [];
		arr.push(c);
		byTrack.set(c.trackIndex, arr);
	}
	const groups: CaptionGroup[] = [];
	const grouped = new Set<string>();
	for (const [track, arr] of byTrack) {
		arr.sort((a, b) => a.startSec - b.startSec);
		let run: TimelineClip[] = [];
		let prevEnd = 0;
		const flush = () => {
			if (run.length >= 2) {
				groups.push(buildGroup(track, run));
				for (const c of run) grouped.add(c.id);
			}
			run = [];
		};
		for (const c of arr) {
			if (run.length > 0 && c.startSec - prevEnd > gapSec) flush();
			run.push(c);
			prevEnd = clipEndSec(c);
		}
		flush();
	}
	groups.sort((a, b) => a.track - b.track || a.startSec - b.startSec);
	const ungrouped = clips.filter((c) => !grouped.has(c.id));
	return { groups, ungrouped };
}

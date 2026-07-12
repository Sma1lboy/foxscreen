/**
 * Clip link groups (A-V linking / generic grouping) — pure helpers.
 *
 * A link group is nothing but a shared opaque `linkGroupId` on 2+ clips:
 * membership lives distributed on the clips (like `trackIndex`), groups are
 * DERIVED, never stored — no registry to desync, and `{...clip}` spreads in
 * split/duplicate carry membership for free. The ops executor (ops.ts) fans
 * moveClip/deleteClip/rippleDeleteClip/trimClip out to a target's link
 * partners; these helpers answer "who is in the group" and mutate membership.
 */
import { genClipId, type TimelineClip } from "./clipModel";

/** True when the clip has a non-empty linkGroupId. Cheap-skip guard. */
export function isLinked(clip: Pick<TimelineClip, "linkGroupId">): boolean {
	return typeof clip.linkGroupId === "string" && clip.linkGroupId.length > 0;
}

/**
 * Members of the same link group as `clipId` (INCLUDING it). Ungrouped →
 * just that clip; unknown id → `[]`. Pure.
 */
export function linkedClips(clips: TimelineClip[], clipId: string): TimelineClip[] {
	const target = clips.find((c) => c.id === clipId);
	if (!target) return [];
	if (!isLinked(target)) return [target];
	return clips.filter((c) => c.linkGroupId === target.linkGroupId);
}

/** Every distinct non-empty linkGroupId, in first-seen order. For inspect summaries. */
export function linkGroupIds(clips: TimelineClip[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const c of clips) {
		const g = c.linkGroupId;
		if (!g || seen.has(g)) continue;
		seen.add(g);
		out.push(g);
	}
	return out;
}

/**
 * Set linkGroupId on all `clipIds` to a shared id (or `null` to clear).
 * Returns a NEW clips array. A member already in a DIFFERENT group is re-homed
 * into this one (a clip is in at most one group; the old group's other members
 * are left where they were — run {@link dissolveSingletons} after to clear a
 * stranded survivor). Omit `groupId` to mint a fresh one via `makeId`. Pure.
 */
export function setLinkGroup(
	clips: TimelineClip[],
	clipIds: string[],
	groupId: string | null | undefined,
	makeId: () => string = genClipId,
): TimelineClip[] {
	const want = new Set(clipIds);
	const id = groupId === null ? null : (groupId ?? makeId());
	return clips.map((c) => {
		if (!want.has(c.id)) return c;
		if (id === null) {
			if (c.linkGroupId === undefined) return c;
			const next = { ...c };
			delete next.linkGroupId;
			return next;
		}
		return { ...c, linkGroupId: id };
	});
}

/**
 * Clear linkGroupId on any group left with <2 members (a group of one is
 * meaningless and would silently "re-link" future copies). Returns the input
 * array unchanged when nothing dissolves. Pure — run at the tail of every
 * group-mutating op.
 */
export function dissolveSingletons(clips: TimelineClip[]): TimelineClip[] {
	const counts = new Map<string, number>();
	for (const c of clips) {
		const g = c.linkGroupId;
		if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
	}
	let touched = false;
	const out = clips.map((c) => {
		const g = c.linkGroupId;
		if (!g || (counts.get(g) ?? 0) >= 2) return c;
		touched = true;
		const next = { ...c };
		delete next.linkGroupId;
		return next;
	});
	return touched ? out : clips;
}

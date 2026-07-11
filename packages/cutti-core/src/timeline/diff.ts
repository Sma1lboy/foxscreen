/**
 * Structural diff of two whole timeline states — powers `edit snapshot diff`
 * (live-vs-checkpoint or checkpoint-vs-checkpoint). Unlike `opsDelta.diffClips`
 * (id-level added/removed/changed for the mutate→verify echo), this reports
 * per-FIELD before/after so an agent can see exactly what an edit moved. Pure:
 * order-independent (matches clips by id, tracks by index, transitions by id),
 * default-equivalent (a stored `speed:1` equals an omitted one — the inverse of
 * `slimClip`'s omission), and identical fields are dropped (token-lean).
 */
import { clipsTotalDuration, type TimelineClip } from "./clipModel";
import type { TimelineTrack } from "./trackModel";
import type { Transition } from "./transitionModel";

export interface ClipFieldDiff {
	id: string;
	fields: Record<string, { a: unknown; b: unknown }>;
}
export interface TrackFieldDiff {
	index: number;
	fields: Record<string, { a: unknown; b: unknown }>;
}
export interface TimelineDiff {
	clips: { added: string[]; removed: string[]; changed: ClipFieldDiff[] };
	tracks: { added: number[]; removed: number[]; changed: TrackFieldDiff[] };
	/** transitions carry no diffable payload beyond identity; a changed one = removed + added. */
	transitions: { added: string[]; removed: string[] };
	durationSec: { a: number; b: number };
}

interface TimelineState3 {
	clips: TimelineClip[];
	tracks: TimelineTrack[];
	transitions: Transition[];
}

/** Field defaults so a stored value equal to its default reads the same as an omitted field. */
const CLIP_DEFAULTS: Record<string, unknown> = {
	speed: 1,
	volume: 1,
	opacity: 1,
	scale: 1,
	muted: false,
	fadeInSec: 0,
	fadeOutSec: 0,
	posX: 0,
	posY: 0,
	rotationDeg: 0,
	exposure: 0,
	contrast: 0,
	saturation: 0,
	temperature: 0,
	blendMode: "normal",
	flipH: false,
	flipV: false,
};
const TRACK_DEFAULTS: Record<string, unknown> = { muted: false, locked: false, solo: false };

function normVal(
	obj: Record<string, unknown>,
	key: string,
	defaults: Record<string, unknown>,
): unknown {
	const v = obj[key];
	return v === undefined ? defaults[key] : v;
}

function changedFields(
	a: Record<string, unknown>,
	b: Record<string, unknown>,
	defaults: Record<string, unknown>,
): Record<string, { a: unknown; b: unknown }> {
	const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
	const fields: Record<string, { a: unknown; b: unknown }> = {};
	for (const k of keys) {
		if (JSON.stringify(normVal(a, k, defaults)) !== JSON.stringify(normVal(b, k, defaults))) {
			fields[k] = { a: a[k], b: b[k] };
		}
	}
	return fields;
}

export function diffTimelines(a: TimelineState3, b: TimelineState3): TimelineDiff {
	const aClips = new Map(a.clips.map((c) => [c.id, c]));
	const bClips = new Map(b.clips.map((c) => [c.id, c]));
	const clipsAdded: string[] = [];
	const clipsRemoved: string[] = [];
	const clipsChanged: ClipFieldDiff[] = [];
	for (const c of b.clips) if (!aClips.has(c.id)) clipsAdded.push(c.id);
	for (const c of a.clips) {
		const bc = bClips.get(c.id);
		if (!bc) {
			clipsRemoved.push(c.id);
			continue;
		}
		const fields = changedFields(
			c as unknown as Record<string, unknown>,
			bc as unknown as Record<string, unknown>,
			CLIP_DEFAULTS,
		);
		if (Object.keys(fields).length > 0) clipsChanged.push({ id: c.id, fields });
	}

	const aTracks = new Map(a.tracks.map((t) => [t.index, t]));
	const bTracks = new Map(b.tracks.map((t) => [t.index, t]));
	const tracksAdded: number[] = [];
	const tracksRemoved: number[] = [];
	const tracksChanged: TrackFieldDiff[] = [];
	for (const t of b.tracks) if (!aTracks.has(t.index)) tracksAdded.push(t.index);
	for (const t of a.tracks) {
		const bt = bTracks.get(t.index);
		if (!bt) {
			tracksRemoved.push(t.index);
			continue;
		}
		const fields = changedFields(
			t as unknown as Record<string, unknown>,
			bt as unknown as Record<string, unknown>,
			TRACK_DEFAULTS,
		);
		if (Object.keys(fields).length > 0) tracksChanged.push({ index: t.index, fields });
	}

	// Transitions have no diffable payload beyond identity — a changed one (e.g. a
	// different toClipId under the same id) surfaces as both removed and added.
	const aTr = new Map(a.transitions.map((t) => [t.id, t]));
	const bTr = new Map(b.transitions.map((t) => [t.id, t]));
	const trRemoved: string[] = [];
	const trAdded: string[] = [];
	for (const t of a.transitions) {
		const bt = bTr.get(t.id);
		if (!bt || JSON.stringify(bt) !== JSON.stringify(t)) trRemoved.push(t.id);
	}
	for (const t of b.transitions) {
		const at = aTr.get(t.id);
		if (!at || JSON.stringify(at) !== JSON.stringify(t)) trAdded.push(t.id);
	}

	return {
		clips: { added: clipsAdded, removed: clipsRemoved, changed: clipsChanged },
		tracks: { added: tracksAdded, removed: tracksRemoved, changed: tracksChanged },
		transitions: { added: trAdded, removed: trRemoved },
		durationSec: { a: clipsTotalDuration(a.clips), b: clipsTotalDuration(b.clips) },
	};
}

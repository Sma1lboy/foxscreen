/**
 * Pure schema validator for the timeline slice of a desktop editor project
 * file (the `.foxscreen` JSON the GUI's Save Project writes). Turns any parsed
 * JSON value into either a normalized {@link TimelineState} or a list of
 * precise, agent-readable issues — one shared function behind the CLI's
 * `loadEditorProject` / `edit validate` instead of scattered ad-hoc throws.
 *
 * Intentionally PARTIAL: only the keys ops may touch (`timelineClips`,
 * `tracks`, `transitions`, `markers`) plus the editor-project presence gate
 * are validated. Everything else (`editor`, `mediaLibrary`, unknown keys) is
 * not inspected — it round-trips untouched, exactly as the edit commands
 * already guarantee.
 *
 * Severity: `error` = the file would break `applyTimelineOps`' structural
 * assumptions (never load it); `warning` = quirky but loadable (dangling
 * transition, off-lane clip, non-contiguous track indices) — mirrors what the
 * renderer already tolerates rather than rejecting old projects.
 */
import { CLIP_BLEND_MODES, MAX_CLIP_SPEED, MIN_CLIP_SPEED, type TimelineClip } from "./clipModel";
import type { TimelineMarker } from "./markerModel";
import type { TimelineState } from "./ops";
import {
	findCycle,
	MAX_SEQUENCE_DEPTH,
	type Sequence,
	type SequenceMap,
	sequenceDepth,
} from "./sequenceModel";
import { defaultTracksForClips, type TimelineTrack } from "./trackModel";
import type { Transition } from "./transitionModel";

/** A single schema problem, addressed to the agent/human who wrote the file. */
export interface ProjectFileIssue {
	/** JSON-pointer-ish path, e.g. "timelineClips[3].outSec" or "tracks". */
	path: string;
	/** One-line human message with the offending value and the fix. */
	message: string;
	severity: "error" | "warning";
}

export interface ValidateResult {
	/** false iff any severity:"error" issue exists (warnings never block). */
	ok: boolean;
	/** Errors + warnings, in file order. */
	issues: ProjectFileIssue[];
	/** Present iff ok — the normalized TimelineState (defaults-derived tracks, etc.). */
	state?: TimelineState;
}

const CLIP_KINDS = ["video", "text", "image", "sequence"] as const;
/** Required clip fields holding strings (empty is legal — text clips carry ""). */
const CLIP_STRING_FIELDS = ["id", "assetId", "name", "sourcePath"] as const;
/** Required clip fields holding finite numbers. */
const CLIP_NUMBER_FIELDS = ["trackIndex", "startSec", "inSec", "outSec"] as const;

const show = (v: unknown): string => (typeof v === "string" ? JSON.stringify(v) : String(v));

type Reporter = (path: string, message: string) => void;

/**
 * Validate one clip object's shape (shared by root `timelineClips` and each
 * sequence-map child array, so the error paths only differ by prefix, e.g.
 * `timelineClips[3]` vs `sequences[seq-x].timelineClips[3]`). A `kind:"sequence"`
 * CARRIER requires a non-empty `sequenceId`, and its empty sourcePath/assetId are
 * LEGAL (it has no source file). Returns nothing; issues are reported through the
 * injected `err`/`warn`.
 */
function validateOneClip(raw: unknown, at: string, err: Reporter): void {
	if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
		err(at, `must be an object, got ${raw === null ? "null" : typeof raw}`);
		return;
	}
	const c = raw as Record<string, unknown>;
	for (const f of [...CLIP_STRING_FIELDS, ...CLIP_NUMBER_FIELDS]) {
		if (c[f] === undefined) err(at, `missing required field "${f}"`);
	}
	for (const f of CLIP_STRING_FIELDS) {
		if (c[f] !== undefined && typeof c[f] !== "string") {
			err(`${at}.${f}`, `must be a string, got ${show(c[f])}`);
		}
	}
	for (const f of CLIP_NUMBER_FIELDS) {
		if (c[f] !== undefined && !Number.isFinite(c[f])) {
			err(`${at}.${f}`, `must be a finite number, got ${show(c[f])}`);
		}
	}
	const num = (f: string): number | undefined =>
		Number.isFinite(c[f]) ? (c[f] as number) : undefined;
	const inSec = num("inSec");
	const outSec = num("outSec");
	const startSec = num("startSec");
	const trackIndex = num("trackIndex");
	if (inSec !== undefined && outSec !== undefined && outSec <= inSec) {
		err(`${at}.outSec`, `outSec (${outSec}) must be > inSec (${inSec})`);
	}
	if (inSec !== undefined && inSec < 0) err(`${at}.inSec`, `inSec (${inSec}) must be >= 0`);
	if (startSec !== undefined && startSec < 0) {
		err(`${at}.startSec`, `startSec (${startSec}) must be >= 0`);
	}
	if (trackIndex !== undefined && (!Number.isInteger(trackIndex) || trackIndex < 0)) {
		err(`${at}.trackIndex`, `trackIndex (${trackIndex}) must be a non-negative integer`);
	}
	if (c.speed !== undefined) {
		if (!Number.isFinite(c.speed)) {
			err(`${at}.speed`, `must be a finite number, got ${show(c.speed)}`);
		} else if ((c.speed as number) < MIN_CLIP_SPEED || (c.speed as number) > MAX_CLIP_SPEED) {
			err(`${at}.speed`, `speed (${c.speed}) out of range [${MIN_CLIP_SPEED}, ${MAX_CLIP_SPEED}]`);
		}
	}
	if (c.kind !== undefined && !(CLIP_KINDS as readonly unknown[]).includes(c.kind)) {
		err(`${at}.kind`, `kind ${show(c.kind)} unknown (${CLIP_KINDS.join(", ")})`);
	}
	if (c.kind === "sequence" && (typeof c.sequenceId !== "string" || c.sequenceId === "")) {
		err(
			`${at}.sequenceId`,
			`kind:"sequence" requires a non-empty sequenceId, got ${show(c.sequenceId)}`,
		);
	}
	if (
		c.blendMode !== undefined &&
		!(CLIP_BLEND_MODES as readonly unknown[]).includes(c.blendMode)
	) {
		err(
			`${at}.blendMode`,
			`blendMode ${show(c.blendMode)} unknown (${CLIP_BLEND_MODES.join(", ")})`,
		);
	}
}

/** Pure. Validates the timeline slice of a parsed project file (any JSON value). */
export function validateProjectFile(data: unknown): ValidateResult {
	const issues: ProjectFileIssue[] = [];
	const err = (path: string, message: string) => issues.push({ path, message, severity: "error" });
	const warn = (path: string, message: string) =>
		issues.push({ path, message, severity: "warning" });
	const fail = (): ValidateResult => ({ ok: false, issues });

	if (data === null || typeof data !== "object" || Array.isArray(data)) {
		const got = data === null ? "null" : Array.isArray(data) ? "an array" : typeof data;
		err("(root)", `not a JSON object (got ${got})`);
		return fail();
	}
	const d = data as Record<string, unknown>;
	// Same gate loadEditorProject has always enforced (typeof null === "object" included).
	if (typeof d.editor !== "object" && !Array.isArray(d.timelineClips)) {
		err(
			"(root)",
			'not a desktop editor project (no "editor" state or "timelineClips") — ' +
				"segment projects from firstcut/ai use `foxscreen inspect/apply` instead",
		);
		return fail();
	}

	// --- timelineClips -------------------------------------------------------
	let clips: TimelineClip[] = [];
	if (d.timelineClips !== undefined) {
		if (!Array.isArray(d.timelineClips)) {
			err("timelineClips", `must be an array, got ${typeof d.timelineClips}`);
			return fail();
		}
		const firstIndexOfId = new Map<string, number>();
		d.timelineClips.forEach((raw: unknown, k: number) => {
			const at = `timelineClips[${k}]`;
			validateOneClip(raw, at, err);
			const c = raw as Record<string, unknown> | null;
			if (c && typeof c.id === "string") {
				const first = firstIndexOfId.get(c.id);
				if (first !== undefined) {
					err(
						`${at}.id`,
						`duplicate clip id "${c.id}" at timelineClips[${first}] and timelineClips[${k}]`,
					);
				} else {
					firstIndexOfId.set(c.id, k);
				}
			}
		});
		clips = d.timelineClips as TimelineClip[];
	}

	// --- tracks --------------------------------------------------------------
	let tracks: TimelineTrack[] | undefined;
	if (d.tracks !== undefined) {
		if (!Array.isArray(d.tracks)) {
			err("tracks", `must be an array, got ${typeof d.tracks}`);
			return fail();
		}
		(d.tracks as unknown[]).forEach((raw, k) => {
			if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
				err(`tracks[${k}]`, `must be an object, got ${raw === null ? "null" : typeof raw}`);
				return;
			}
			const t = raw as Record<string, unknown>;
			if (!Number.isInteger(t.index) || (t.index as number) < 0) {
				err(`tracks[${k}].index`, `must be a non-negative integer, got ${show(t.index)}`);
			}
		});
		if (issues.some((i) => i.severity === "error")) return fail();
		tracks = d.tracks as TimelineTrack[];
		const indices = tracks.map((t) => t?.index);
		const contiguous = indices.every((idx, k) => idx === k);
		if (tracks.length > 0 && !contiguous) {
			warn(
				"tracks",
				`track indices not contiguous 0..${tracks.length - 1} (got ${indices.map(show).join(", ")}) — track-0-on-top rendering assumes contiguity`,
			);
		}
		if (tracks.length > 0) {
			const laneSet = new Set(indices);
			(d.timelineClips as unknown[] | undefined)?.forEach((raw, k) => {
				const c = raw as Record<string, unknown> | null;
				const lane = c?.trackIndex;
				if (typeof lane === "number" && Number.isInteger(lane) && lane >= 0 && !laneSet.has(lane)) {
					warn(
						`timelineClips[${k}].trackIndex`,
						`trackIndex ${lane} has no matching track (will not preview; add a track)`,
					);
				}
			});
		}
	}

	// --- transitions ----------------------------------------------------------
	let transitions: Transition[] | undefined;
	if (d.transitions !== undefined) {
		if (!Array.isArray(d.transitions)) {
			err("transitions", `must be an array, got ${typeof d.transitions}`);
			return fail();
		}
		transitions = d.transitions as Transition[];
		const liveIds = new Set(
			(d.timelineClips as Array<Record<string, unknown>> | undefined)
				?.map((c) => c?.id)
				.filter((id): id is string => typeof id === "string") ?? [],
		);
		(d.transitions as unknown[]).forEach((t, k) => {
			for (const f of ["fromClipId", "toClipId"] as const) {
				const id = (t as Record<string, unknown> | null)?.[f];
				if (typeof id !== "string") {
					err(`transitions[${k}].${f}`, `must be a string, got ${show(id)}`);
				} else if (!liveIds.has(id)) {
					warn(`transitions[${k}]`, `references missing clip id "${id}"`);
				}
			}
		});
	}

	// --- markers ---------------------------------------------------------------
	let markers: TimelineMarker[] | undefined;
	if (d.markers !== undefined) {
		if (!Array.isArray(d.markers)) {
			err("markers", `must be an array, got ${typeof d.markers}`);
			return fail();
		}
		(d.markers as unknown[]).forEach((raw, k) => {
			if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
				err(`markers[${k}]`, `must be an object, got ${raw === null ? "null" : typeof raw}`);
				return;
			}
			const m = raw as Record<string, unknown>;
			if (typeof m.id !== "string" || m.id === "") {
				err(`markers[${k}].id`, `must be a non-empty string, got ${show(m.id)}`);
			}
			if (!Number.isFinite(m.timeSec) || (m.timeSec as number) < 0) {
				err(`markers[${k}].timeSec`, `must be a finite number >= 0, got ${show(m.timeSec)}`);
			}
		});
		if (issues.some((i) => i.severity === "error")) return fail();
		markers = d.markers as TimelineMarker[];
	}

	// --- sequences (compound-clip children) -----------------------------------
	// A project-level map (sibling of mediaLibrary). Each entry is validated with
	// the SAME clip/track/transition checks the root uses (path prefix
	// "sequences[id].timelineClips[k]"); plus a cycle check (error) and a
	// depth > MAX_SEQUENCE_DEPTH lint (warning). Persisted key is `timelineClips`.
	let seqMap: SequenceMap = {};
	if (d.sequences !== undefined) {
		if (d.sequences === null || typeof d.sequences !== "object" || Array.isArray(d.sequences)) {
			err(
				"sequences",
				`must be an object map, got ${Array.isArray(d.sequences) ? "an array" : typeof d.sequences}`,
			);
			return fail();
		}
		const rawSeqs = d.sequences as Record<string, unknown>;
		const built: SequenceMap = {};
		for (const [id, rawSeq] of Object.entries(rawSeqs)) {
			const at = `sequences[${id}]`;
			if (rawSeq === null || typeof rawSeq !== "object" || Array.isArray(rawSeq)) {
				err(at, `must be an object, got ${rawSeq === null ? "null" : typeof rawSeq}`);
				continue;
			}
			const s = rawSeq as Record<string, unknown>;
			if (typeof s.id !== "string" || s.id === "")
				err(`${at}.id`, `must be a non-empty string, got ${show(s.id)}`);
			if (typeof s.name !== "string") err(`${at}.name`, `must be a string, got ${show(s.name)}`);
			const rawClips = Array.isArray(s.timelineClips) ? (s.timelineClips as unknown[]) : [];
			if (s.timelineClips !== undefined && !Array.isArray(s.timelineClips)) {
				err(`${at}.timelineClips`, `must be an array, got ${typeof s.timelineClips}`);
			}
			const childFirstIndexOfId = new Map<string, number>();
			rawClips.forEach((raw, k) => {
				validateOneClip(raw, `${at}.timelineClips[${k}]`, err);
				const c = raw as Record<string, unknown> | null;
				if (c && typeof c.id === "string") {
					const first = childFirstIndexOfId.get(c.id);
					if (first !== undefined) {
						err(
							`${at}.timelineClips[${k}].id`,
							`duplicate clip id "${c.id}" at ${at}.timelineClips[${first}] and ${at}.timelineClips[${k}]`,
						);
					} else {
						childFirstIndexOfId.set(c.id, k);
					}
				}
			});
			if (s.tracks !== undefined && !Array.isArray(s.tracks)) {
				err(`${at}.tracks`, `must be an array, got ${typeof s.tracks}`);
			}
			(Array.isArray(s.tracks) ? (s.tracks as unknown[]) : []).forEach((raw, k) => {
				const t = raw as Record<string, unknown> | null;
				if (t === null || typeof t !== "object" || Array.isArray(t)) {
					err(`${at}.tracks[${k}]`, `must be an object, got ${t === null ? "null" : typeof t}`);
				} else if (!Number.isInteger(t.index) || (t.index as number) < 0) {
					err(`${at}.tracks[${k}].index`, `must be a non-negative integer, got ${show(t.index)}`);
				}
			});
			built[id] = {
				id: typeof s.id === "string" ? s.id : id,
				name: typeof s.name === "string" ? s.name : id,
				clips: rawClips as TimelineClip[],
				tracks: (Array.isArray(s.tracks) ? s.tracks : []) as TimelineTrack[],
				transitions: (Array.isArray(s.transitions) ? s.transitions : []) as Transition[],
			} satisfies Sequence;
		}
		// Cycle check per entry (a carrier inside seq-x that references back to it).
		for (const id of Object.keys(built)) {
			for (const c of built[id].clips) {
				if (c.kind === "sequence" && typeof c.sequenceId === "string") {
					const cycle = findCycle(built, c.sequenceId, id);
					if (cycle) {
						err(
							`sequences[${id}]`,
							`cycle: ${cycle.join(" → ")} (a sequence cannot contain itself)`,
						);
					}
				}
			}
		}
		if (issues.some((i) => i.severity === "error")) return fail();
		// Depth lint (renderer caps at MAX_SEQUENCE_DEPTH; deeper renders black).
		const depth = sequenceDepth(clips, built);
		if (depth > MAX_SEQUENCE_DEPTH) {
			warn(
				"sequences",
				`nesting depth ${depth === Number.POSITIVE_INFINITY ? "∞" : depth} exceeds MAX_SEQUENCE_DEPTH (${MAX_SEQUENCE_DEPTH}) — deeper nests render black`,
			);
		}
		seqMap = built;
	}
	// Dangling carrier references (renderer tolerates: black). Warn, never block.
	for (const [k, c] of clips.entries()) {
		if (c.kind === "sequence" && typeof c.sequenceId === "string" && !(c.sequenceId in seqMap)) {
			warn(
				`timelineClips[${k}].sequenceId`,
				`references missing sequence "${c.sequenceId}" (renders black; add it to the sequences map)`,
			);
		}
	}

	if (issues.some((i) => i.severity === "error")) return fail();

	// Same normalization timelineStateOf has always applied.
	const state: TimelineState = {
		clips,
		tracks: tracks && tracks.length > 0 ? tracks : defaultTracksForClips(clips),
		transitions: transitions ?? [],
		markers: markers ?? [],
	};
	return { ok: true, issues, state };
}

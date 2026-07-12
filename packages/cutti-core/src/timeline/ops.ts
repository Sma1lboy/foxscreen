/**
 * Atomic timeline operations — the editing agent's write API.
 *
 * Mirrors the segment engine's `AIActionExecutor` pattern for the clip
 * timeline: a batch of declarative {@link TimelineOp}s is validated and applied
 * to an immutable {@link TimelineState} via the SAME pure functions the editor
 * UI uses (splitClipAt / rippleDeleteClip / addTrack / …), so an agent editing
 * headless and a human dragging clips produce identical results.
 *
 * Batch semantics are ATOMIC + FAIL-FAST: the first invalid op throws
 * {@link TimelineOpError} (naming the op index, the reason, and the valid ids
 * when relevant) and the input state is returned unchanged to the caller —
 * an agent gets one precise error to fix instead of a half-applied batch.
 *
 * Locked lanes are respected exactly like the editor: any op that edits a clip
 * on a locked track is rejected.
 */
import {
	CLIP_BLEND_MODES,
	type ClipBlendMode,
	clipDuration,
	clipEndSec,
	clipReversed,
	clipSourceTimeAt,
	duplicateClip,
	genClipId,
	insertClipAt,
	MAX_CLIP_SPEED,
	MIN_CLIP_LENGTH,
	MIN_CLIP_SPEED,
	normalizeTimeRanges,
	type RampPoint,
	rampClipSpeed,
	rippleDeleteClip,
	rippleDeleteRanges,
	shiftClipsAfter,
	slipClipSource,
	splitClipAt,
	type TimelineClip,
	trackEndSec,
	trackGaps,
} from "./clipModel";
import {
	KEYFRAMABLE_PROPS,
	type KeyframableProp,
	type Keyframe,
	normalizeKeyframes,
} from "./keyframeModel";
import {
	LAYOUT_NAMES,
	LAYOUT_TEMPLATES,
	type LayoutFit,
	type LayoutName,
	layoutPatchForSlot,
	type SlotRect,
} from "./layouts";
import { dissolveSingletons, linkedClips, linkGroupIds, setLinkGroup } from "./linkModel";
import {
	MARKER_COLORS,
	MARKER_KINDS,
	type MarkerColor,
	type MarkerKind,
	shiftMarkersForDeletedRanges,
	shiftMarkersForInsert,
	type TimelineMarker,
} from "./markerModel";
import { findCycle, type SequenceMap, sequenceDuration } from "./sequenceModel";
import {
	karaokeMissingTimings,
	normalizeTextAnimation,
	normalizeWordTimings,
	TEXT_ANIM_MAX_RAMP_SEC,
	TEXT_ANIM_MIN_RAMP_SEC,
	TEXT_ANIM_OUT_PRESETS,
	TEXT_ANIM_PRESETS,
	type TextAnimation,
	type WordTiming,
} from "./textAnimation";
import type { TextStyle } from "./textModel";
import {
	addTrack,
	defaultTracksForClips,
	insertGapOnTrack,
	isTrackLocked,
	reindexClipsForRemovedTrack,
	remapClipTracks,
	removeTrack,
	reorderTracks,
	type TimelineTrack,
	trackAtIndex,
	trackDisplayName,
} from "./trackModel";
import {
	clipsOverlap,
	overlapWindow,
	TRANSITION_KINDS,
	type Transition,
	type TransitionKind,
} from "./transitionModel";

/** The full editable timeline: clips + lanes + crossfades + markers. */
export interface TimelineState {
	clips: TimelineClip[];
	tracks: TimelineTrack[];
	transitions: Transition[];
	/** Timeline-anchored pins (points/ranges); always present (default []). */
	markers: TimelineMarker[];
}

/** Clip fields an agent may patch via `setClip` (audio + v2 visual + speed + label). */
export interface ClipPatch {
	name?: string;
	volume?: number;
	muted?: boolean;
	fadeInSec?: number;
	fadeOutSec?: number;
	/**
	 * Playback rate (MIN_CLIP_SPEED…MAX_CLIP_SPEED). The source window is kept;
	 * the clip's TIMELINE length rescales, so its right edge moves.
	 */
	speed?: number;
	/**
	 * Play the source window backwards (video clips only). Timeline span and
	 * source window are unchanged — only the mapping flips (see clipReversed).
	 * Audio is muted while reversed; `false` (or omit) plays forward again.
	 */
	reversed?: boolean;
	posX?: number;
	posY?: number;
	scale?: number;
	rotationDeg?: number;
	opacity?: number;
	blendMode?: ClipBlendMode;
	exposure?: number;
	contrast?: number;
	saturation?: number;
	temperature?: number;
	/** Source-edge crop insets (0–1 fractions of each source dimension); `null` clears. */
	crop?: { top?: number; right?: number; bottom?: number; left?: number } | null;
	/** Mirror horizontally / vertically (default false). */
	flipH?: boolean;
	flipV?: boolean;
	/** Canvas effects: blur px (0–100), vignette 0–1, grain 0–1; `null` clears. */
	effects?: { blur?: number; vignette?: number; grain?: number } | null;
	/** New content for a text clip (rejected on video clips). */
	text?: string;
	/** Style patch for a text clip; `null` clears back to defaults. */
	textStyle?: TextStyle | null;
	/** Entrance/karaoke animation for a text clip; `null` clears it. */
	textAnimation?: TextAnimation | null;
	/** Word timings for karaoke (clip-relative sec); `null` clears. Rejected on non-text clips. */
	wordTimings?: WordTiming[] | null;
}

const CLIP_PATCH_NUMERIC_KEYS = [
	"volume",
	"fadeInSec",
	"fadeOutSec",
	"speed",
	"posX",
	"posY",
	"scale",
	"rotationDeg",
	"opacity",
	"exposure",
	"contrast",
	"saturation",
	"temperature",
] as const;

/** Everything needed to place a new clip; `startSec` defaults to the lane's end. */
export interface NewClipSpec {
	sourcePath: string;
	trackIndex: number;
	inSec: number;
	outSec: number;
	startSec?: number;
	/** Playback rate (default 1; MIN_CLIP_SPEED…MAX_CLIP_SPEED). */
	speed?: number;
	assetId?: string;
	name?: string;
	id?: string;
}

/** One declarative timeline edit. */
export type TimelineOp =
	| { op: "addClip"; clip: NewClipSpec }
	| {
			/**
			 * Splice a clip in at a TIMELINE point: material on the rippled lanes at
			 * or after `atSec` shifts right by the new clip's timeline duration; a
			 * straddling clip is split there. Default ripples only the new clip's
			 * own lane; `allTracks: true` keeps every lane in sync. `clip.startSec`
			 * is ignored — the clip lands at `atSec`.
			 */
			op: "insertClip";
			atSec: number;
			clip: NewClipSpec;
			allTracks?: boolean;
	  }
	| {
			/**
			 * Place a text/caption overlay spanning `[startSec, endSec)` TIMELINE
			 * seconds. Text clips draw ON TOP of the picture (no video compositing
			 * needed) and are excluded from video sequencing/audio. Position with
			 * setClip posX/posY (+ textStyle.anchorV band); style via textStyle.
			 */
			op: "addText";
			text: string;
			startSec: number;
			endSec: number;
			/** Lane for the overlay (default 1). */
			trackIndex?: number;
			textStyle?: TextStyle;
			/** Entrance/karaoke animation (see timeline/textAnimation.ts). */
			textAnimation?: TextAnimation;
			/** Clip-relative word timings for karaoke presets. */
			wordTimings?: WordTiming[];
			id?: string;
	  }
	| {
			/**
			 * Place a still-image clip spanning `[startSec, endSec)` TIMELINE seconds.
			 * `sourcePath` is an image file. An image is PICTURE: it sequences and
			 * composites like a video clip (transform / crop / colour / effects all
			 * apply via setClip) but has no audio and no source timeline — the span is
			 * just how long the still shows. Default lands full-frame on the bottom
			 * video track (`trackIndex` 1), i.e. a background; footage on track 0
			 * composites above it. Raise the track / add transform to use it as an
			 * overlay instead.
			 */
			op: "addImage";
			sourcePath: string;
			startSec: number;
			endSec: number;
			/** Lane for the still (default 1 = under track-0 footage). */
			trackIndex?: number;
			/** Display name in the bin/timeline (default: the file's basename). */
			name?: string;
			id?: string;
	  }
	| {
			/**
			 * Place an EXISTING child sequence (project-level `sequences` map) as a
			 * compound-clip carrier. `[inSec, outSec)` are CHILD-TIMELINE seconds
			 * (half-open; `childT = inSec + (t − startSec)`); `inSec` defaults to 0
			 * and `outSec` to the child's duration (an over-run clamps with a ⚠).
			 * `startSec` defaults to the lane's end. Carriers always play at speed 1
			 * — retiming a nest is not supported. Validated against the read-only
			 * `seqs` context handed to applyTimelineOps (existence, non-empty child,
			 * no cycle with the current host scope).
			 */
			op: "addSequence";
			sequenceId: string;
			trackIndex: number;
			startSec?: number;
			inSec?: number;
			outSec?: number;
			/** Rejected unless 1 (kept in the schema so agents get a precise error). */
			speed?: number;
			id?: string;
	  }
	| { op: "splitClip"; clipId: string; atSec: number }
	| {
			/**
			 * Move one edge of a clip to an absolute TIMELINE second. The source
			 * window follows at source rate (delta × speed). Without `ripple`, only
			 * this clip changes (a shorter end-trim leaves a gap). With
			 * `ripple: true`, later material closes up / pushes out: every clip on
			 * every unlocked track whose `startSec >= the clip's OLD right edge (E)`
			 * shifts by (newDuration − oldDuration) — for BOTH edges, because a
			 * ripple start-trim holds the clip's LEFT edge in place (content is
			 * consumed from the head; `startSec` does not move) so it is always the
			 * right edge that migrates, and E = the old right edge for both edges. A
			 * clip on another lane that merely STRADDLES E does not shift (the
			 * `startSec >= E` predicate, same family as rippleDeleteClip). Extending
			 * an edge needs source handle room: head room (inSec >= 0) is enforced;
			 * tail room can't be validated here (media duration is unknown to the
			 * core) — the CLI warns post-apply. Check `handles` in inspect --json
			 * before extending.
			 */
			op: "trimClip";
			clipId: string;
			edge: "start" | "end";
			toSec: number;
			ripple?: boolean;
			/**
			 * Fan the trim out to link partners sharing the edit point (default
			 * true); false = trim this member alone. See linkClips.
			 */
			linked?: boolean;
	  }
	| {
			/**
			 * Slide a clip's SOURCE window by `bySec` SOURCE seconds (+ = show later
			 * content, − = earlier) while `startSec`, timeline duration, and speed
			 * stay fixed — same slot, different content. `bySec` is SOURCE time
			 * (speed does not scale it). Keyframes are clip-relative and
			 * intentionally do NOT move: slip changes the content under a fixed
			 * layout/animation. Bounded by handles: inSec >= 0 is enforced; the tail
			 * bound is the CLI's post-apply warning (media duration unknown here).
			 * Rejected for text/image clips (no source timeline).
			 */
			op: "slipClip";
			clipId: string;
			bySec: number;
	  }
	| {
			/**
			 * Reposition a clip. When the clip is in a link group (linkClips) the
			 * `startSec` DELTA (and, with `trackIndex`, the track delta) fans out
			 * to every member — offsets between members are preserved, and the
			 * delta clamps so no member's left edge goes below 0. Pass
			 * `linked: false` to move this member alone.
			 */
			op: "moveClip";
			clipId: string;
			startSec?: number;
			trackIndex?: number;
			linked?: boolean;
	  }
	| {
			/** Delete a clip — and every link partner (default; `linked: false` = just this one). */
			op: "deleteClip";
			clipId: string;
			linked?: boolean;
	  }
	| {
			/**
			 * Delete a clip and close its gap (same-track later clips shift left).
			 * Link partners ripple-delete too, each within its own lane (default;
			 * `linked: false` = just this one).
			 */
			op: "rippleDeleteClip";
			clipId: string;
			linked?: boolean;
	  }
	| {
			/**
			 * Delete TIMELINE time ranges (half-open `[startSec, endSec)`, absolute
			 * timeline seconds) and close the gaps. Omit `trackIndex` to cut the
			 * slice out of EVERY track (lanes stay in sync); set it to scope the
			 * cut + ripple to one lane. Overlapping ranges are merged first.
			 */
			op: "rippleDeleteRanges";
			ranges: Array<[number, number]>;
			trackIndex?: number;
	  }
	| { op: "duplicateClip"; clipId: string }
	| { op: "setClip"; clipId: string; patch: ClipPatch }
	| {
			/**
			 * Freeze a moment as a still image clip (FCP "Add Freeze Frame"). Splits
			 * the target VIDEO clip at TIMELINE `atSec` and inserts a still `image`
			 * clip of `durationSec` on the SAME track, rippling later same-track
			 * material right by `durationSec`. TIMELINE seconds; the still spans the
			 * half-open `[atSec, atSec+durationSec)`.
			 *
			 * The frame PNG must already exist on disk — the CLI `edit freeze-frame`
			 * extracts it with ffmpeg (speed/trim/REVERSE-aware via clipSourceTimeAt)
			 * and passes `imagePath`; the pure op is IO-free (node+browser safe,
			 * unit-testable) and only places the clip. When the target is in a link
			 * group, partners' later same-track material ripples by the same delta
			 * (a locked partner aborts the whole batch); markers do NOT move (a
			 * single-lane ripple leaves global time in place).
			 */
			op: "freezeFrame";
			clipId: string;
			/** TIMELINE seconds; must fall strictly inside the clip (the split point). */
			atSec: number;
			/** Absolute path to the extracted still (the image clip's sourcePath). */
			imagePath: string;
			/** Held duration in TIMELINE seconds (default 3, FCP's default). */
			durationSec?: number;
	  }
	| {
			/**
			 * Speed ramp = piecewise-constant stepped speeds inside one clip (FCP
			 * "Blade Speed"). Splits `clipId` at each SOURCE point, sets each
			 * segment's `speed`, then ripples later same-track material so the
			 * timeline stays abutted. HONEST APPROXIMATION: segment boundaries are
			 * hard rate cuts, not eased curves (the smooth-curve timeMap is a
			 * deliberately-deferred later project).
			 *
			 * Coordinate note: `points[].sourceSec` are SOURCE seconds (clip media
			 * time, source = inSec + (t−startSec)×speed), NOT timeline — called out
			 * because speed makes them differ. Ascending; the first MUST equal the
			 * clip's `inSec` (the segment before it is the clip's head), and each
			 * segment carries the constant speed for the run STARTING at that point.
			 * Because speed rescales timeline length, the op reports the net delta.
			 * Link partners' later same-track material ripples by the same net delta
			 * (a locked partner aborts). Video clips only.
			 */
			op: "rampSpeed";
			clipId: string;
			/** Ascending SOURCE-second boundaries with the speed for the segment at each. */
			points: RampPoint[];
	  }
	| {
			/**
			 * Animate ONE property of a clip. Keyframe times are CLIP-RELATIVE
			 * timeline seconds (0 = the clip's left edge, so animations follow the
			 * clip); rows are [t, value] or [t, value, "linear"|"hold"|"smooth"]
			 * (default smooth easing into the next keyframe). The track REPLACES
			 * any existing one; an empty array clears it. While a track exists it
			 * overrides the static field; setClip on that field clears the track.
			 */
			op: "setKeyframes";
			clipId: string;
			property: KeyframableProp;
			keyframes: Array<[number, number] | [number, number, string]>;
	  }
	| {
			/**
			 * Arrange clips into a multi-video layout template (PIP/split/grid) by
			 * assigning each named slot the clip ids to place there — the macro
			 * computes posX/posY/scale/crop so the agent never hand-derives a
			 * transform. `fill` (default) cover-crops each picture to its slot;
			 * `fit` letterboxes it whole. Remember: track 0 renders ON TOP, so the
			 * PIP `inset` clip belongs on a lower track index than `main`.
			 */
			op: "applyLayout";
			layout: LayoutName;
			/** Every slot of the template → the clip id(s) it patches. */
			slots: Record<string, string | string[]>;
			/** Output canvas the pixel offsets are computed for (default 1920×1080). */
			canvasWidth?: number;
			canvasHeight?: number;
			fit?: LayoutFit;
	  }
	| { op: "addTrack" }
	| { op: "removeTrack"; trackIndex: number }
	| { op: "setTrack"; trackIndex: number; muted?: boolean; locked?: boolean; solo?: boolean }
	| {
			/**
			 * Remove empty spans (gaps) and pull later clips left to close them.
			 * Omit `trackIndex` to close gaps on EVERY unlocked lane independently
			 * (each lane ripples within itself — lanes are NOT kept in sync, unlike
			 * rippleDeleteRanges, because a gap is per-lane). `fromSec`/`toSec` (both
			 * optional, half-open `[fromSec, toSec)`) scope closure to a timeline
			 * window; default = the whole track. Trailing empty space past the last
			 * clip is never "closed" (there's nothing after it to pull). Idempotent.
			 */
			op: "closeGaps";
			trackIndex?: number;
			fromSec?: number;
			toSec?: number;
	  }
	| {
			/**
			 * Open an empty gap of `durationSec` at timeline `atSec` on ONE track:
			 * every clip on that track starting at/after `atSec` shifts right by
			 * `durationSec`. A clip STRADDLING `atSec` stays put (its content isn't
			 * torn) — split it first to open a gap mid-clip. Other lanes untouched.
			 */
			op: "insertGap";
			trackIndex: number;
			atSec: number;
			durationSec: number;
	  }
	| {
			/**
			 * Reorder the lanes. `order` is a permutation of the CURRENT lane indices:
			 * order[k] is the old index that moves to new index k. Clip trackIndexes
			 * are remapped automatically, so every clip stays on its lane. Flags +
			 * custom names travel with the lane; kind (poster vs waveform glyph)
			 * re-derives from the new index and is cosmetic only (never changes what
			 * renders/plays). Remember track 0 renders ON TOP.
			 */
			op: "reorderTracks";
			order: number[];
	  }
	| {
			/**
			 * Set (or clear) a lane's display name. `name: null` (or "") restores the
			 * derived default `Track ${index+1}`. Purely cosmetic — for agent memory /
			 * legibility ("A-roll", "B-roll", "SFX"); does not affect kind/audio/render.
			 */
			op: "renameTrack";
			trackIndex: number;
			name: string | null;
	  }
	| {
			op: "addTransition";
			fromClipId: string;
			toClipId: string;
			/** Blend style; default "crossfade" (omitted). */
			kind?: TransitionKind;
			/** Explicit length in TIMELINE sec, centered on + clamped to the overlap. Must be > 0. */
			durationSec?: number;
			id?: string;
	  }
	| {
			/** Change an existing transition in place. `durationSec: null` clears the override. */
			op: "setTransition";
			id: string;
			kind?: TransitionKind;
			durationSec?: number | null;
	  }
	| { op: "removeTransition"; id: string }
	| {
			/**
			 * Pin a marker at a TIMELINE second. Point marker by default; set
			 * durationSec > 0 for a ranged marker spanning [timeSec, timeSec+durationSec).
			 * kind "chapter" markers feed `edit export-chapters`. Markers are anchored
			 * to GLOBAL timeline time: only edits that move global time move them — a
			 * GLOBAL rippleDeleteRanges (no trackIndex) shifts markers left / drops those
			 * inside the cut, and an ALL-TRACKS insertClip shifts them right. Lane-scoped
			 * ripples and plain move/trim/split leave markers where they are.
			 */
			op: "addMarker";
			timeSec: number;
			durationSec?: number;
			name?: string;
			note?: string;
			color?: MarkerColor;
			kind?: MarkerKind;
			id?: string;
	  }
	| {
			/**
			 * Patch an existing marker by id. Only listed fields change; omit the rest.
			 * Pass durationSec: 0 to convert a range back to a point.
			 */
			op: "setMarker";
			id: string;
			timeSec?: number;
			durationSec?: number;
			name?: string;
			note?: string;
			color?: MarkerColor;
			kind?: MarkerKind;
	  }
	| { op: "removeMarker"; id: string }
	| {
			/**
			 * Bind `clipIds` (2+) into ONE link group. Grouped clips MOVE, TRIM,
			 * RIPPLE-DELETE and DELETE together: any later op targeting one member
			 * fans the same timeline change out to its partners. A clip is in at
			 * most one group — members already grouped elsewhere are moved into
			 * this group. Pass `groupId` to join/extend an existing group; omit to
			 * mint a fresh one. Idempotent.
			 */
			op: "linkClips";
			clipIds: string[];
			groupId?: string;
	  }
	| {
			/**
			 * Remove clips from their link group. Give `clipIds` to unlink specific
			 * members, OR `groupId` to dissolve a whole group at once. If unlinking
			 * leaves a group with a single member, that member is auto-unlinked too.
			 */
			op: "unlinkClips";
			clipIds?: string[];
			groupId?: string;
	  };

/** Validation failure for one op in a batch; the batch is not applied. */
export class TimelineOpError extends Error {
	/** Index of the failing op within the submitted batch. */
	readonly opIndex: number;
	constructor(opIndex: number, message: string) {
		super(`op[${opIndex}]: ${message}`);
		this.name = "TimelineOpError";
		this.opIndex = opIndex;
	}
}

/** Result of a successfully applied batch. */
export interface TimelineOpsResult {
	state: TimelineState;
	/** One human-readable line per applied op (agent-facing change log). */
	applied: string[];
}

function findClip(state: TimelineState, opIndex: number, clipId: string): TimelineClip {
	const clip = state.clips.find((c) => c.id === clipId);
	if (!clip) {
		const ids = state.clips.map((c) => c.id).join(", ") || "(timeline is empty)";
		throw new TimelineOpError(opIndex, `no clip "${clipId}" — existing clip ids: ${ids}`);
	}
	return clip;
}

function findMarker(state: TimelineState, opIndex: number, id: string): TimelineMarker {
	const marker = state.markers.find((m) => m.id === id);
	if (!marker) {
		const ids = state.markers.map((m) => m.id).join(", ") || "(none)";
		throw new TimelineOpError(opIndex, `no marker "${id}" — existing marker ids: ${ids}`);
	}
	return marker;
}

/** Reject an unknown transition kind with the enum-listing message. */
function assertTransitionKind(opIndex: number, kind: string): asserts kind is TransitionKind {
	if (!TRANSITION_KINDS.includes(kind as TransitionKind)) {
		throw new TimelineOpError(
			opIndex,
			`unknown transition kind "${kind}" — valid: ${TRANSITION_KINDS.join(", ")}`,
		);
	}
}

/** Validate a non-null {@link TextAnimation} (shared by setClip and addText). */
function validateTextAnimation(i: number, anim: TextAnimation): void {
	if (
		!anim ||
		typeof anim !== "object" ||
		!(TEXT_ANIM_PRESETS as readonly string[]).includes(anim.preset)
	) {
		throw new TimelineOpError(
			i,
			`textAnimation.preset must be one of: ${TEXT_ANIM_PRESETS.join(", ")} (got ${JSON.stringify(
				anim && typeof anim === "object" ? anim.preset : anim,
			)})`,
		);
	}
	if (
		anim.rampSec !== undefined &&
		(!Number.isFinite(anim.rampSec) ||
			anim.rampSec < TEXT_ANIM_MIN_RAMP_SEC ||
			anim.rampSec > TEXT_ANIM_MAX_RAMP_SEC)
	) {
		throw new TimelineOpError(
			i,
			`textAnimation.rampSec must be within [${TEXT_ANIM_MIN_RAMP_SEC}, ${TEXT_ANIM_MAX_RAMP_SEC}], got ${anim.rampSec}`,
		);
	}
	if (
		anim.highlightColor !== undefined &&
		(typeof anim.highlightColor !== "string" || !/^#[0-9a-fA-F]{3,8}$/.test(anim.highlightColor))
	) {
		throw new TimelineOpError(
			i,
			`textAnimation.highlightColor must be a CSS hex colour like "#FFD900", got ${JSON.stringify(anim.highlightColor)}`,
		);
	}
	if (anim.out !== undefined && !(TEXT_ANIM_OUT_PRESETS as readonly string[]).includes(anim.out)) {
		throw new TimelineOpError(
			i,
			`textAnimation.out must be one of: ${TEXT_ANIM_OUT_PRESETS.join(", ")} (got ${JSON.stringify(anim.out)})`,
		);
	}
}

/** Validate a non-null wordTimings array (shared by setClip and addText). */
function validateWordTimings(i: number, w: WordTiming[]): void {
	if (!Array.isArray(w)) {
		throw new TimelineOpError(i, `wordTimings must be an array, got ${JSON.stringify(w)}`);
	}
	w.forEach((t, n) => {
		const ok =
			t &&
			typeof t === "object" &&
			typeof t.text === "string" &&
			Number.isFinite(t.startSec) &&
			Number.isFinite(t.endSec) &&
			t.startSec >= 0 &&
			t.endSec > t.startSec;
		if (!ok) {
			throw new TimelineOpError(
				i,
				`wordTimings[${n}] must be { text, startSec>=0, endSec>startSec }, got ${JSON.stringify(t)}`,
			);
		}
	});
}

/** The karaoke-without-timings plain-text-fallback warning (allowed, never fatal). */
const KARAOKE_NO_TIMINGS_WARNING = " ⚠ karaoke preset with no wordTimings — renders as plain text";

function assertUnlocked(state: TimelineState, opIndex: number, clip: TimelineClip): void {
	if (isTrackLocked(state.tracks, clip.trackIndex)) {
		throw new TimelineOpError(
			opIndex,
			`clip "${clip.id}" is on locked track ${clip.trackIndex} — unlock it first (setTrack)`,
		);
	}
}

function assertFinite(opIndex: number, label: string, value: number): void {
	if (!Number.isFinite(value)) {
		throw new TimelineOpError(opIndex, `${label} must be a finite number, got ${value}`);
	}
}

function replaceClip(clips: TimelineClip[], next: TimelineClip): TimelineClip[] {
	return clips.map((c) => (c.id === next.id ? next : c));
}

/**
 * Fan a net-timeline-delta ripple out to a target's link partners (the
 * freezeFrame / rampSpeed twin of trimClip's ripple fan-out): each partner's
 * later same-lane material — every clip on the partner's lane whose
 * `startSec >= editPointSec`, on OTHER lanes than the target's own — shifts by
 * the same `deltaSec` the target lane already moved. A partner on a locked lane
 * that would move aborts the whole batch (silent skips desync A/V, mirroring
 * insertClip / ripple trim). Returns the shifted clips array; a no-op when the
 * target is ungrouped or `delta === 0`.
 */
function rippleLinkPartners(
	state: TimelineState,
	i: number,
	target: TimelineClip,
	editPointSec: number,
	deltaSec: number,
	clips: TimelineClip[],
): TimelineClip[] {
	if (deltaSec === 0) return clips;
	const partners = linkedClips(state.clips, target.id).filter((c) => c.id !== target.id);
	if (partners.length === 0) return clips;
	const partnerLanes = new Set(partners.map((p) => p.trackIndex));
	partnerLanes.delete(target.trackIndex); // the target lane already rippled
	if (partnerLanes.size === 0) return clips;
	for (const lane of partnerLanes) {
		if (!isTrackLocked(state.tracks, lane)) continue;
		const blocked = state.clips.find(
			(c) => c.trackIndex === lane && c.startSec >= editPointSec && c.id !== target.id,
		);
		if (blocked) {
			throw new TimelineOpError(
				i,
				`link fan-out would shift clip "${blocked.id}" on locked track ${lane} — unlock it first (setTrack) or pass linked:false`,
			);
		}
	}
	return shiftClipsAfter(clips, editPointSec, deltaSec, partnerLanes, target.id);
}

/** Edit-point tolerance for trimClip's link fan-out (TIMELINE seconds). */
const LINK_EDIT_POINT_EPS = 1e-4;

/**
 * Trim one edge of a link PARTNER to an absolute TIMELINE second — the fan-out
 * half of trimClip. Same per-edge math as the target's inline trim; every
 * error names the partner so an atomic abort points at the blocking member.
 */
function trimLinkedPartner(
	i: number,
	partner: TimelineClip,
	edge: "start" | "end",
	toSec: number,
	ripple: boolean,
): TimelineClip {
	let next: TimelineClip;
	if (edge === "start") {
		const inSec = clipSourceTimeAt(partner, toSec);
		if (inSec < 0 || toSec < 0) {
			throw new TimelineOpError(
				i,
				`trimClip fan-out: linked partner "${partner.id}" start → ${toSec}s is out of bounds (inSec ${inSec.toFixed(3)}) — pass linked:false to trim the target alone`,
			);
		}
		next = ripple ? { ...partner, inSec } : { ...partner, startSec: toSec, inSec };
	} else {
		next = { ...partner, outSec: clipSourceTimeAt(partner, toSec) };
	}
	if (clipDuration(next) < MIN_CLIP_LENGTH) {
		throw new TimelineOpError(
			i,
			`trimClip fan-out: trimming linked partner "${partner.id}" ${edge} → ${toSec}s leaves it < ${MIN_CLIP_LENGTH}s — pass linked:false to trim the target alone`,
		);
	}
	return next;
}

/** basename without directories, for a default clip display name. */
function baseName(path: string): string {
	const parts = path.split("/");
	return parts[parts.length - 1] || path;
}

/** Validate a {@link NewClipSpec} (shared by addClip/insertClip) and build the clip. */
function buildNewClip(
	state: TimelineState,
	i: number,
	spec: NewClipSpec,
	makeId: () => string,
	opName: string,
): TimelineClip {
	if (!spec || typeof spec.sourcePath !== "string" || spec.sourcePath.length === 0) {
		throw new TimelineOpError(i, `${opName} requires clip.sourcePath`);
	}
	assertFinite(i, "inSec", spec.inSec);
	assertFinite(i, "outSec", spec.outSec);
	if (spec.outSec - spec.inSec < MIN_CLIP_LENGTH) {
		throw new TimelineOpError(
			i,
			`source window [${spec.inSec}, ${spec.outSec}] is shorter than MIN_CLIP_LENGTH (${MIN_CLIP_LENGTH}s)`,
		);
	}
	if (spec.inSec < 0) throw new TimelineOpError(i, `inSec must be >= 0, got ${spec.inSec}`);
	if (!trackAtIndex(state.tracks, spec.trackIndex)) {
		throw new TimelineOpError(
			i,
			`no track ${spec.trackIndex} — existing lanes 0..${state.tracks.length - 1} (use addTrack to append one)`,
		);
	}
	if (isTrackLocked(state.tracks, spec.trackIndex)) {
		throw new TimelineOpError(i, `track ${spec.trackIndex} is locked`);
	}
	const startSec = spec.startSec ?? trackEndSec(state.clips, spec.trackIndex);
	assertFinite(i, "startSec", startSec);
	if (startSec < 0) throw new TimelineOpError(i, `startSec must be >= 0, got ${startSec}`);
	if (spec.speed !== undefined) {
		assertFinite(i, "speed", spec.speed);
		if (spec.speed < MIN_CLIP_SPEED || spec.speed > MAX_CLIP_SPEED) {
			throw new TimelineOpError(
				i,
				`speed must be within [${MIN_CLIP_SPEED}, ${MAX_CLIP_SPEED}], got ${spec.speed}`,
			);
		}
	}
	return {
		id: spec.id ?? makeId(),
		assetId: spec.assetId ?? spec.sourcePath,
		name: spec.name ?? baseName(spec.sourcePath),
		sourcePath: spec.sourcePath,
		trackIndex: spec.trackIndex,
		startSec,
		inSec: spec.inSec,
		outSec: spec.outSec,
		...(spec.speed !== undefined && spec.speed !== 1 ? { speed: spec.speed } : {}),
	};
}

function applyOne(
	state: TimelineState,
	op: TimelineOp,
	i: number,
	makeId: () => string,
	seqs: SequenceMap,
	hostSeqId: string | undefined,
): { state: TimelineState; note: string } {
	switch (op.op) {
		case "addClip": {
			const clip = buildNewClip(state, i, op.clip, makeId, "addClip");
			return {
				state: { ...state, clips: [...state.clips, clip] },
				note: `addClip ${clip.id} (${clip.name}) on track ${clip.trackIndex} at ${clip.startSec}s`,
			};
		}
		case "insertClip": {
			assertFinite(i, "atSec", op.atSec);
			if (op.atSec < 0) throw new TimelineOpError(i, `atSec must be >= 0, got ${op.atSec}`);
			const clip = buildNewClip(state, i, { ...op.clip, startSec: op.atSec }, makeId, "insertClip");
			const lanes = op.allTracks
				? new Set(state.tracks.map((t) => t.index))
				: new Set([clip.trackIndex]);
			// A locked lane must not be silently shifted or split.
			for (const existing of state.clips) {
				if (!lanes.has(existing.trackIndex)) continue;
				if (!isTrackLocked(state.tracks, existing.trackIndex)) continue;
				if (clipEndSec(existing) > op.atSec) {
					throw new TimelineOpError(
						i,
						`insert at ${op.atSec}s would shift clip "${existing.id}" on locked track ${existing.trackIndex} — unlock it first (setTrack) or drop allTracks`,
					);
				}
			}
			const clips = insertClipAt(state.clips, clip, op.atSec, lanes, makeId);
			// Markers are anchored to GLOBAL timeline time. Only an all-tracks insert
			// opens global time at atSec; a single-lane insert ripples just that lane,
			// leaving every other lane — and thus global marker positions — in place
			// (matches sequence-marker behavior in Premiere/Resolve).
			const markers = op.allTracks
				? shiftMarkersForInsert(state.markers, op.atSec, clipDuration(clip))
				: state.markers;
			return {
				state: { ...state, clips, markers },
				note:
					`insertClip ${clip.id} (${clip.name}) at ${op.atSec}s on track ${clip.trackIndex}, ` +
					`later material shifted +${clipDuration(clip).toFixed(3)}s` +
					`${op.allTracks ? " (all tracks)" : ""}`,
			};
		}
		case "addText": {
			if (typeof op.text !== "string" || op.text.length === 0) {
				throw new TimelineOpError(i, "addText requires non-empty text");
			}
			assertFinite(i, "startSec", op.startSec);
			assertFinite(i, "endSec", op.endSec);
			if (op.startSec < 0)
				throw new TimelineOpError(i, `startSec must be >= 0, got ${op.startSec}`);
			if (op.endSec - op.startSec < MIN_CLIP_LENGTH) {
				throw new TimelineOpError(
					i,
					`text span [${op.startSec}, ${op.endSec}) is shorter than MIN_CLIP_LENGTH (${MIN_CLIP_LENGTH}s)`,
				);
			}
			const trackIndex = op.trackIndex ?? 1;
			if (!trackAtIndex(state.tracks, trackIndex)) {
				throw new TimelineOpError(i, `no track ${trackIndex} (use addTrack first)`);
			}
			if (isTrackLocked(state.tracks, trackIndex)) {
				throw new TimelineOpError(i, `track ${trackIndex} is locked`);
			}
			if (op.textAnimation !== undefined) validateTextAnimation(i, op.textAnimation);
			if (op.wordTimings !== undefined) validateWordTimings(i, op.wordTimings);
			const duration = op.endSec - op.startSec;
			const preview = op.text.length > 24 ? `${op.text.slice(0, 24)}…` : op.text;
			const clip: TimelineClip = {
				id: op.id ?? makeId(),
				kind: "text",
				assetId: "",
				name: `T: ${preview}`,
				sourcePath: "",
				trackIndex,
				startSec: op.startSec,
				inSec: 0,
				outSec: duration,
				text: op.text,
				...(op.textStyle ? { textStyle: op.textStyle } : {}),
				...(op.textAnimation ? { textAnimation: normalizeTextAnimation(op.textAnimation) } : {}),
				...(op.wordTimings && op.wordTimings.length > 0
					? { wordTimings: normalizeWordTimings(op.wordTimings) }
					: {}),
			};
			const animNote = op.textAnimation
				? ` +anim:${op.textAnimation.preset}${op.textAnimation.out ? `+out:${op.textAnimation.out}` : ""}`
				: "";
			const karaokeWarn = karaokeMissingTimings(clip) ? KARAOKE_NO_TIMINGS_WARNING : "";
			return {
				state: { ...state, clips: [...state.clips, clip] },
				note: `addText ${clip.id} [${op.startSec}s→${op.endSec}s) ${JSON.stringify(preview)} on track ${trackIndex}${animNote}${karaokeWarn}`,
			};
		}
		case "addImage": {
			if (typeof op.sourcePath !== "string" || op.sourcePath.length === 0) {
				throw new TimelineOpError(i, "addImage requires a non-empty sourcePath");
			}
			assertFinite(i, "startSec", op.startSec);
			assertFinite(i, "endSec", op.endSec);
			if (op.startSec < 0)
				throw new TimelineOpError(i, `startSec must be >= 0, got ${op.startSec}`);
			if (op.endSec - op.startSec < MIN_CLIP_LENGTH) {
				throw new TimelineOpError(
					i,
					`image span [${op.startSec}, ${op.endSec}) is shorter than MIN_CLIP_LENGTH (${MIN_CLIP_LENGTH}s)`,
				);
			}
			const trackIndex = op.trackIndex ?? 1;
			if (!trackAtIndex(state.tracks, trackIndex)) {
				throw new TimelineOpError(i, `no track ${trackIndex} (use addTrack first)`);
			}
			if (isTrackLocked(state.tracks, trackIndex)) {
				throw new TimelineOpError(i, `track ${trackIndex} is locked`);
			}
			const basename = op.sourcePath.split(/[\\/]/).pop() || op.sourcePath;
			const clip: TimelineClip = {
				id: op.id ?? makeId(),
				kind: "image",
				assetId: "",
				name: op.name ?? basename,
				sourcePath: op.sourcePath,
				trackIndex,
				startSec: op.startSec,
				// The source window is read as DISPLAY DURATION for a still (no source timeline).
				inSec: 0,
				outSec: op.endSec - op.startSec,
			};
			return {
				state: { ...state, clips: [...state.clips, clip] },
				note: `addImage ${clip.id} [${op.startSec}s→${op.endSec}s) ${JSON.stringify(clip.name)} on track ${trackIndex}`,
			};
		}
		case "addSequence": {
			if (typeof op.sequenceId !== "string" || op.sequenceId.length === 0) {
				throw new TimelineOpError(i, "addSequence requires a non-empty sequenceId");
			}
			const child = seqs[op.sequenceId];
			if (!child) {
				const ids = Object.keys(seqs).join(", ") || "(no sequences)";
				throw new TimelineOpError(i, `no sequence "${op.sequenceId}" — existing: ${ids}`);
			}
			const childDur = sequenceDuration(child);
			if (childDur <= 0) {
				throw new TimelineOpError(i, `sequence "${op.sequenceId}" is empty (0s) — cannot place`);
			}
			// Cycle guard: placing this carrier inside `hostSeqId` (the scope this
			// batch edits; undefined = root) must not make the sequence contain itself.
			const cycle = findCycle(seqs, op.sequenceId, hostSeqId);
			if (cycle) {
				throw new TimelineOpError(
					i,
					`sequence "${op.sequenceId}" would contain itself: ${cycle.join(" → ")}`,
				);
			}
			if (!trackAtIndex(state.tracks, op.trackIndex)) {
				throw new TimelineOpError(
					i,
					`no track ${op.trackIndex} — existing lanes 0..${state.tracks.length - 1} (use addTrack to append one)`,
				);
			}
			if (isTrackLocked(state.tracks, op.trackIndex)) {
				throw new TimelineOpError(i, `track ${op.trackIndex} is locked`);
			}
			if (op.speed !== undefined && op.speed !== 1) {
				throw new TimelineOpError(
					i,
					`speed must be 1 on sequence clips (retiming a nest is not supported), got ${op.speed}`,
				);
			}
			const startSec = op.startSec ?? trackEndSec(state.clips, op.trackIndex);
			assertFinite(i, "startSec", startSec);
			if (startSec < 0) throw new TimelineOpError(i, `startSec must be >= 0, got ${startSec}`);
			const inSec = op.inSec ?? 0;
			assertFinite(i, "inSec", inSec);
			if (inSec < 0) throw new TimelineOpError(i, `inSec must be >= 0, got ${inSec}`);
			let outSec = op.outSec ?? childDur;
			assertFinite(i, "outSec", outSec);
			if (outSec <= inSec) {
				throw new TimelineOpError(i, `outSec (${outSec}) must be > inSec (${inSec})`);
			}
			// Over-run clamps to the child duration with a ⚠ (never store a stale window).
			let clampNote = "";
			if (outSec > childDur + 1e-9) {
				clampNote = ` ⚠ clamped outSec ${outSec}→${childDur} (child duration)`;
				outSec = childDur;
			}
			if (outSec - inSec < MIN_CLIP_LENGTH) {
				throw new TimelineOpError(
					i,
					`sequence window [${inSec}, ${outSec}) is shorter than MIN_CLIP_LENGTH (${MIN_CLIP_LENGTH}s)`,
				);
			}
			const clip: TimelineClip = {
				id: op.id ?? makeId(),
				kind: "sequence",
				sequenceId: op.sequenceId,
				assetId: "",
				name: child.name,
				sourcePath: "",
				trackIndex: op.trackIndex,
				startSec,
				inSec,
				outSec,
			};
			return {
				state: { ...state, clips: [...state.clips, clip] },
				note: `addSequence ${JSON.stringify(child.name)} → ${clip.id} @ track ${op.trackIndex} [${startSec.toFixed(1)}, ${(startSec + (outSec - inSec)).toFixed(1)})${clampNote}`,
			};
		}
		case "splitClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			assertFinite(i, "atSec", op.atSec);
			const halves = splitClipAt(clip, op.atSec, makeId);
			if (!halves) {
				throw new TimelineOpError(
					i,
					`cannot split "${clip.id}" at ${op.atSec}s — the cut must fall inside [${clip.startSec}, ${clipEndSec(clip)}] leaving both halves >= ${MIN_CLIP_LENGTH}s`,
				);
			}
			const [left, right] = halves;
			// Clip-relative word timings no longer line up on either half — clear
			// with a warning rather than silently misalign (a pure sliceWordTimings
			// re-shifter is the wave2 upgrade path).
			let wordTimingsWarn = "";
			if (clip.wordTimings) {
				delete left.wordTimings;
				delete right.wordTimings;
				wordTimingsWarn =
					" ⚠ wordTimings cleared (split/trim invalidates clip-relative word times)";
			}
			const clips = state.clips.flatMap((c) => (c.id === clip.id ? [left, right] : [c]));
			return {
				state: { ...state, clips },
				note: `splitClip ${clip.id} at ${op.atSec}s → ${right.id}${wordTimingsWarn}`,
			};
		}
		case "trimClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			assertFinite(i, "toSec", op.toSec);
			// The edit point E (old right edge) anchors the ripple for BOTH edges.
			const oldEnd = clipEndSec(clip);
			const oldDuration = clipDuration(clip);
			let trimWarn = "";
			let next: TimelineClip;
			if (op.edge === "start") {
				// Move the left edge: inSec follows at source rate (timeline delta ×
				// speed). Non-ripple physically moves startSec to op.toSec; ripple
				// HOLDS the left edge (startSec stays) and consumes source from the
				// head, so only the right edge migrates.
				const inSec = clipSourceTimeAt(clip, op.toSec);
				if (inSec < 0) {
					throw new TimelineOpError(
						i,
						`trim start to ${op.toSec}s would need source before 0 (inSec ${inSec})`,
					);
				}
				if (op.toSec < 0) throw new TimelineOpError(i, `left edge must be >= 0, got ${op.toSec}`);
				next = op.ripple ? { ...clip, inSec } : { ...clip, startSec: op.toSec, inSec };
				if (clipDuration(next) < MIN_CLIP_LENGTH) {
					throw new TimelineOpError(
						i,
						`trim start to ${op.toSec}s leaves clip < ${MIN_CLIP_LENGTH}s`,
					);
				}
				// A start trim shifts content under the clip's left edge, so clip-relative
				// word timings misalign — clear + warn (end trims keep them valid).
				if (clip.wordTimings) {
					delete next.wordTimings;
					trimWarn = " ⚠ wordTimings cleared (split/trim invalidates clip-relative word times)";
				}
			} else if (op.edge === "end") {
				const outSec = clipSourceTimeAt(clip, op.toSec);
				next = { ...clip, outSec };
				if (clipDuration(next) < MIN_CLIP_LENGTH) {
					throw new TimelineOpError(
						i,
						`trim end to ${op.toSec}s leaves clip < ${MIN_CLIP_LENGTH}s`,
					);
				}
			} else {
				throw new TimelineOpError(i, `trimClip edge must be "start" or "end"`);
			}
			// Link fan-out (§linkClips): a partner sharing the OLD edit point (same
			// start or same end within EPS — a stacked/abutting A/V pair) gets the
			// same-edge trim by the same TIMELINE delta; a partner elsewhere is left
			// alone with a warning, never silently stretched.
			const partners =
				op.linked === false
					? []
					: linkedClips(state.clips, clip.id).filter((c) => c.id !== clip.id);
			const trimmedPartners: TimelineClip[] = [];
			let skippedPartners = 0;
			if (partners.length > 0) {
				const trimDelta = op.edge === "end" ? op.toSec - oldEnd : op.toSec - clip.startSec;
				for (const p of partners) {
					const aligned =
						Math.abs(p.startSec - clip.startSec) < LINK_EDIT_POINT_EPS ||
						Math.abs(clipEndSec(p) - oldEnd) < LINK_EDIT_POINT_EPS;
					if (!aligned) {
						skippedPartners++;
						continue;
					}
					if (isTrackLocked(state.tracks, p.trackIndex)) {
						throw new TimelineOpError(
							i,
							`trimClip fan-out: linked partner "${p.id}" is on locked track ${p.trackIndex} — unlock it first (setTrack) or pass linked:false`,
						);
					}
					const pTo = op.edge === "end" ? clipEndSec(p) + trimDelta : p.startSec + trimDelta;
					trimmedPartners.push(trimLinkedPartner(i, p, op.edge, pTo, op.ripple === true));
				}
			}
			const fanNote =
				(trimmedPartners.length > 0
					? ` (+${trimmedPartners.length} linked partner${trimmedPartners.length === 1 ? "" : "s"} trimmed)`
					: "") +
				(skippedPartners > 0
					? ` ⚠ trimClip: ${skippedPartners} linked partner(s) not at the edit point — trimmed target only`
					: "");
			if (!op.ripple) {
				let clips = replaceClip(state.clips, next);
				for (const p of trimmedPartners) clips = replaceClip(clips, p);
				return {
					state: { ...state, clips },
					note: `trimClip ${clip.id} ${op.edge} → ${op.toSec}s${trimWarn}${fanNote}`,
				};
			}
			// Ripple: later material on every unlocked lane closes up / pushes out
			// by the clip's duration delta, measured from E (the old right edge).
			const delta = clipEndSec(next) - oldEnd;
			const lanes = new Set<number>();
			for (const t of state.tracks) if (!isTrackLocked(state.tracks, t.index)) lanes.add(t.index);
			if (delta !== 0) {
				// Refuse rather than silently skip a clip on a locked lane that would
				// have to move — silent skips desync A/V (mirrors insertClip).
				for (const existing of state.clips) {
					if (existing.id === clip.id) continue;
					if (!isTrackLocked(state.tracks, existing.trackIndex)) continue;
					if (existing.startSec >= oldEnd) {
						throw new TimelineOpError(
							i,
							`ripple trim would shift clip "${existing.id}" on locked track ${existing.trackIndex} — unlock it first (setTrack) or drop ripple`,
						);
					}
				}
			}
			const shifted = shiftClipsAfter(state.clips, oldEnd, delta, lanes, clip.id);
			// A zero delta (edge landed where it already was) moves nothing, so the
			// note must not claim clips "shifted +0.000s".
			const shiftedCount =
				delta === 0
					? 0
					: state.clips.filter(
							(c) => c.id !== clip.id && lanes.has(c.trackIndex) && c.startSec >= oldEnd,
						).length;
			// Trimmed partners share the target's edit point, so their startSec is
			// always < oldEnd — never in the shift set; replacing after the shift is safe.
			let clips = replaceClip(shifted, next);
			for (const p of trimmedPartners) clips = replaceClip(clips, p);
			return {
				state: { ...state, clips },
				note: `trimClip ${clip.id} ${op.edge} → ${op.toSec}s (ripple: ${shiftedCount} clip${
					shiftedCount === 1 ? "" : "s"
				} shifted ${delta >= 0 ? "+" : ""}${delta.toFixed(3)}s, ${oldDuration.toFixed(
					3,
				)}s→${clipDuration(next).toFixed(3)}s)${trimWarn}${fanNote}`,
			};
		}
		case "slipClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			assertFinite(i, "bySec", op.bySec);
			if (op.bySec === 0) throw new TimelineOpError(i, "slipClip bySec must be non-zero");
			if (clip.kind === "text" || clip.kind === "image") {
				throw new TimelineOpError(
					i,
					`clip "${clip.id}" is a ${clip.kind} clip — slip needs a source timeline (video clips only)`,
				);
			}
			const next = slipClipSource(clip, op.bySec);
			if (!next) {
				throw new TimelineOpError(
					i,
					`slip by ${op.bySec}s would need source before 0 (inSec ${(clip.inSec + op.bySec).toFixed(3)}) — head handle is ${clip.inSec}s`,
				);
			}
			return {
				state: { ...state, clips: replaceClip(state.clips, next) },
				note: `slipClip ${clip.id} by ${op.bySec >= 0 ? "+" : ""}${op.bySec.toFixed(3)}s: src[${clip.inSec.toFixed(1)}→${clip.outSec.toFixed(1)}] → src[${next.inSec.toFixed(1)}→${next.outSec.toFixed(1)}]`,
			};
		}
		case "moveClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			if (op.startSec !== undefined) {
				assertFinite(i, "startSec", op.startSec);
				if (op.startSec < 0)
					throw new TimelineOpError(i, `startSec must be >= 0, got ${op.startSec}`);
			}
			if (op.trackIndex !== undefined) {
				if (!trackAtIndex(state.tracks, op.trackIndex)) {
					throw new TimelineOpError(i, `no track ${op.trackIndex} (use addTrack first)`);
				}
				if (isTrackLocked(state.tracks, op.trackIndex)) {
					throw new TimelineOpError(i, `target track ${op.trackIndex} is locked`);
				}
			}
			const members = op.linked === false ? [clip] : linkedClips(state.clips, clip.id);
			if (members.length <= 1) {
				let next = clip;
				if (op.startSec !== undefined) next = { ...next, startSec: op.startSec };
				if (op.trackIndex !== undefined) next = { ...next, trackIndex: op.trackIndex };
				return {
					state: { ...state, clips: replaceClip(state.clips, next) },
					note: `moveClip ${clip.id} → track ${next.trackIndex} @ ${next.startSec}s`,
				};
			}
			// Link fan-out: the same TIMELINE delta (and track delta) applies to
			// every member so offsets between them (a J-cut's audio lead) survive.
			for (const m of members) assertUnlocked(state, i, m);
			let delta = 0;
			if (op.startSec !== undefined) {
				// Clamp so NO member's left edge goes below 0 — the whole group
				// shifts by the achievable delta (offsetClips' earliest-clamp).
				const earliest = members.reduce(
					(min, c) => Math.min(min, c.startSec),
					Number.POSITIVE_INFINITY,
				);
				delta = Math.max(op.startSec - clip.startSec, -earliest);
			}
			let trackDelta = 0;
			if (op.trackIndex !== undefined) {
				trackDelta = op.trackIndex - clip.trackIndex;
				for (const m of members) {
					const dest = m.trackIndex + trackDelta;
					if (!trackAtIndex(state.tracks, dest)) {
						throw new TimelineOpError(
							i,
							`moveClip fan-out: linked partner "${m.id}" would land on missing track ${dest} (use addTrack first, or pass linked:false)`,
						);
					}
					if (isTrackLocked(state.tracks, dest)) {
						throw new TimelineOpError(
							i,
							`moveClip fan-out: linked partner "${m.id}" would land on locked track ${dest} — unlock it first (setTrack) or pass linked:false`,
						);
					}
				}
			}
			const memberIds = new Set(members.map((m) => m.id));
			const clips = state.clips.map((c) =>
				memberIds.has(c.id)
					? { ...c, startSec: c.startSec + delta, trackIndex: c.trackIndex + trackDelta }
					: c,
			);
			const parts: string[] = [];
			if (op.startSec !== undefined) parts.push(`${delta >= 0 ? "+" : ""}${delta.toFixed(3)}s`);
			if (op.trackIndex !== undefined)
				parts.push(`track ${trackDelta >= 0 ? "+" : ""}${trackDelta}`);
			return {
				state: { ...state, clips },
				note: `moveClip ${members.length} linked clips${parts.length > 0 ? ` → ${parts.join(", ")}` : ": no change (neither startSec nor trackIndex given)"}`,
			};
		}
		case "deleteClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			const members = op.linked === false ? [clip] : linkedClips(state.clips, clip.id);
			for (const m of members) assertUnlocked(state, i, m);
			const gone = new Set(members.map((m) => m.id));
			// dissolveSingletons: a linked:false delete can strand a 1-member group.
			const clips = dissolveSingletons(state.clips.filter((c) => !gone.has(c.id)));
			return {
				state: { ...state, clips },
				note:
					members.length === 1
						? `deleteClip ${clip.id}`
						: `deleteClip ${members.length} linked clips (${members.map((m) => m.id).join(", ")})`,
			};
		}
		case "rippleDeleteClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			const members = op.linked === false ? [clip] : linkedClips(state.clips, clip.id);
			if (members.length <= 1) {
				return {
					state: { ...state, clips: dissolveSingletons(rippleDeleteClip(state.clips, clip.id)) },
					note: `rippleDeleteClip ${clip.id} (later clips on track ${clip.trackIndex} shifted left ${clipDuration(clip)}s)`,
				};
			}
			// Link fan-out: members may sit on different lanes, so compose one
			// per-lane ripple per member, back-to-front by startSec so an earlier
			// member's shift never invalidates a later target's position.
			for (const m of members) assertUnlocked(state, i, m);
			let clips = state.clips;
			const shifts: string[] = [];
			for (const m of [...members].sort((a, b) => b.startSec - a.startSec)) {
				clips = rippleDeleteClip(clips, m.id);
				shifts.push(`${m.id} (track ${m.trackIndex} −${clipDuration(m).toFixed(3)}s)`);
			}
			return {
				state: { ...state, clips: dissolveSingletons(clips) },
				note: `rippleDeleteClip ${members.length} linked clips: ${shifts.join(", ")}`,
			};
		}
		case "rippleDeleteRanges": {
			if (!Array.isArray(op.ranges) || op.ranges.length === 0) {
				throw new TimelineOpError(i, "rippleDeleteRanges requires ranges: [[startSec, endSec), …]");
			}
			for (const r of op.ranges) {
				if (!Array.isArray(r) || r.length !== 2) {
					throw new TimelineOpError(
						i,
						`each range must be [startSec, endSec), got ${JSON.stringify(r)}`,
					);
				}
				assertFinite(i, "range start", r[0]);
				assertFinite(i, "range end", r[1]);
				if (r[1] <= r[0]) {
					throw new TimelineOpError(i, `range end must be > start, got [${r[0]}, ${r[1]})`);
				}
			}
			if (op.trackIndex !== undefined && !trackAtIndex(state.tracks, op.trackIndex)) {
				throw new TimelineOpError(i, `no track ${op.trackIndex}`);
			}
			// Locked lanes: refuse when the cut would touch clips on a locked track
			// (a global cut with a locked lane would silently desync it).
			const merged = normalizeTimeRanges(op.ranges);
			const scoped = (c: TimelineClip) =>
				op.trackIndex === undefined || c.trackIndex === op.trackIndex;
			for (const clip of state.clips) {
				if (!scoped(clip) || !isTrackLocked(state.tracks, clip.trackIndex)) continue;
				const hit = merged.some(([a, b]) => clip.startSec < b && clipEndSec(clip) > a);
				if (hit) {
					throw new TimelineOpError(
						i,
						`range intersects clip "${clip.id}" on locked track ${clip.trackIndex} — unlock it first (setTrack) or scope with trackIndex`,
					);
				}
			}
			const result = rippleDeleteRanges(state.clips, op.ranges, op.trackIndex, makeId);
			const gone = new Set(result.removedClipIds);
			const survivingIds = new Set(result.clips.map((c) => c.id));
			const transitions = state.transitions.filter(
				(t) =>
					survivingIds.has(t.fromClipId) &&
					survivingIds.has(t.toClipId) &&
					!gone.has(t.fromClipId) &&
					!gone.has(t.toClipId),
			);
			// Markers are anchored to GLOBAL timeline time: a global cut (no trackIndex)
			// compresses every lane, so markers shift left / drop inside the cut; a
			// per-lane cut leaves the other lanes — and thus global marker positions —
			// untouched, so markers do not move.
			const { markers, removed } =
				op.trackIndex === undefined
					? shiftMarkersForDeletedRanges(state.markers, merged)
					: { markers: state.markers, removed: [] as TimelineMarker[] };
			return {
				// dissolveSingletons: a range cut can consume one member of a link
				// group, and a stranded 1-member group would silently regrow on the
				// next duplicateClip.
				state: { ...state, clips: dissolveSingletons(result.clips), transitions, markers },
				note:
					`rippleDeleteRanges removed ${result.removedSec.toFixed(3)}s across ${merged.length} range(s)` +
					`${op.trackIndex === undefined ? " (all tracks)" : ` (track ${op.trackIndex})`}` +
					`${result.removedClipIds.length > 0 ? `, dropped clips: ${result.removedClipIds.join(", ")}` : ""}` +
					`${removed.length > 0 ? `, dropped ${removed.length} marker(s): ${removed.map((m) => m.name || m.id).join(", ")}` : ""}`,
			};
		}
		case "duplicateClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			const copy = duplicateClip(clip, makeId);
			return {
				state: { ...state, clips: [...state.clips, copy] },
				note: `duplicateClip ${clip.id} → ${copy.id} @ ${copy.startSec}s`,
			};
		}
		case "setClip": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			const patch = op.patch;
			if (!patch || typeof patch !== "object") {
				throw new TimelineOpError(i, "setClip requires a patch object");
			}
			for (const key of Object.keys(patch)) {
				const isKnown =
					key === "name" ||
					key === "muted" ||
					key === "reversed" ||
					key === "blendMode" ||
					key === "crop" ||
					key === "flipH" ||
					key === "flipV" ||
					key === "effects" ||
					key === "text" ||
					key === "textStyle" ||
					key === "textAnimation" ||
					key === "wordTimings" ||
					(CLIP_PATCH_NUMERIC_KEYS as readonly string[]).includes(key);
				if (!isKnown) {
					throw new TimelineOpError(
						i,
						`setClip does not accept "${key}" — patchable fields: name, muted, reversed, blendMode, crop, flipH, flipV, effects, text, textStyle, textAnimation, wordTimings, ${CLIP_PATCH_NUMERIC_KEYS.join(", ")} (use trimClip/moveClip for edges & position)`,
					);
				}
			}
			for (const key of CLIP_PATCH_NUMERIC_KEYS) {
				const v = patch[key];
				if (v !== undefined) assertFinite(i, key, v);
			}
			if (
				patch.blendMode !== undefined &&
				!(CLIP_BLEND_MODES as readonly string[]).includes(patch.blendMode)
			) {
				throw new TimelineOpError(
					i,
					`unknown blendMode "${patch.blendMode}" — one of: ${CLIP_BLEND_MODES.join(", ")}`,
				);
			}
			if (
				patch.speed !== undefined &&
				(patch.speed < MIN_CLIP_SPEED || patch.speed > MAX_CLIP_SPEED)
			) {
				throw new TimelineOpError(
					i,
					`speed must be within [${MIN_CLIP_SPEED}, ${MAX_CLIP_SPEED}], got ${patch.speed}`,
				);
			}
			// Speed rescales the TIMELINE span ((outSec−inSec)/speed) — the same
			// MIN_CLIP_LENGTH floor trim/split enforce must hold here too, or a
			// fast clip silently degenerates below the model's minimum span.
			if (patch.speed !== undefined && (clip.outSec - clip.inSec) / patch.speed < MIN_CLIP_LENGTH) {
				throw new TimelineOpError(
					i,
					`speed ${patch.speed} leaves clip "${clip.id}" ${((clip.outSec - clip.inSec) / patch.speed).toFixed(3)}s on the timeline — below the ${MIN_CLIP_LENGTH}s minimum (trim less or slow down)`,
				);
			}
			if (
				patch.reversed !== undefined &&
				patch.reversed !== false &&
				(clip.kind === "text" || clip.kind === "image")
			) {
				// Reverse only means anything for a source timeline; a still/overlay
				// has none. Clearing (reversed:false) is always allowed.
				throw new TimelineOpError(
					i,
					`clip "${clip.id}" is a ${clip.kind} clip — reversed only applies to video clips (no source timeline to run backwards)`,
				);
			}
			if (patch.effects !== undefined && patch.effects !== null) {
				const FX_MAX: Record<string, number> = { blur: 100, vignette: 1, grain: 1 };
				for (const [k, v] of Object.entries(patch.effects) as Array<[string, number | undefined]>) {
					if (!(k in FX_MAX)) {
						throw new TimelineOpError(i, `effects only accepts blur/vignette/grain, got "${k}"`);
					}
					if (v !== undefined && (!Number.isFinite(v) || v < 0 || v > (FX_MAX[k] as number))) {
						throw new TimelineOpError(i, `effects.${k} must be within [0, ${FX_MAX[k]}], got ${v}`);
					}
				}
			}
			if (patch.crop !== undefined && patch.crop !== null) {
				const CROP_KEYS = ["top", "right", "bottom", "left"];
				for (const [k, v] of Object.entries(patch.crop) as Array<[string, number | undefined]>) {
					if (!CROP_KEYS.includes(k)) {
						throw new TimelineOpError(i, `crop only accepts ${CROP_KEYS.join("/")}, got "${k}"`);
					}
					if (v !== undefined && (!Number.isFinite(v) || v < 0 || v >= 1)) {
						throw new TimelineOpError(i, `crop.${k} must be a fraction in [0, 1), got ${v}`);
					}
				}
			}
			if ((patch.text !== undefined || patch.textStyle !== undefined) && clip.kind !== "text") {
				throw new TimelineOpError(
					i,
					`clip "${clip.id}" is not a text clip — text/textStyle only apply to kind "text" (addText)`,
				);
			}
			if (patch.text !== undefined && (typeof patch.text !== "string" || patch.text.length === 0)) {
				throw new TimelineOpError(i, "text must be a non-empty string");
			}
			if (
				(patch.textAnimation !== undefined || patch.wordTimings !== undefined) &&
				clip.kind !== "text"
			) {
				throw new TimelineOpError(
					i,
					`clip "${clip.id}" is not a text clip — textAnimation/wordTimings only apply to kind "text" (addText)`,
				);
			}
			if (patch.textAnimation !== undefined && patch.textAnimation !== null) {
				validateTextAnimation(i, patch.textAnimation);
			}
			if (patch.wordTimings !== undefined && patch.wordTimings !== null) {
				validateWordTimings(i, patch.wordTimings);
			}
			const next: TimelineClip = {
				...clip,
				...patch,
				crop: patch.crop ?? clip.crop,
				textStyle: patch.textStyle ?? clip.textStyle,
				textAnimation: patch.textAnimation
					? normalizeTextAnimation(patch.textAnimation)
					: clip.textAnimation,
				wordTimings:
					patch.wordTimings !== undefined && patch.wordTimings !== null
						? normalizeWordTimings(patch.wordTimings)
						: clip.wordTimings,
				effects: patch.effects ?? clip.effects,
			};
			if (patch.crop === null) delete next.crop;
			if (patch.textStyle === null) delete next.textStyle;
			if (patch.textAnimation === null) delete next.textAnimation;
			if (patch.wordTimings === null || next.wordTimings?.length === 0) delete next.wordTimings;
			if (patch.effects === null) delete next.effects;
			// reversed serializes only when true (the speed-omitted-when-1 idiom).
			if (next.reversed === false) delete next.reversed;
			// Writing a static value takes the property back off its animation.
			if (clip.keyframes) {
				const kfs = { ...clip.keyframes };
				let touched = false;
				for (const prop of KEYFRAMABLE_PROPS) {
					if (patch[prop] !== undefined && kfs[prop]) {
						delete kfs[prop];
						touched = true;
					}
				}
				if (touched) {
					if (Object.keys(kfs).length === 0) delete next.keyframes;
					else next.keyframes = kfs;
				}
			}
			// Karaoke preset with no timings is allowed (agent may add-captions the
			// timings next) but warned — plain-text fallback, never silent.
			const karaokeWarn =
				patch.textAnimation !== undefined || patch.wordTimings !== undefined
					? karaokeMissingTimings(next)
						? KARAOKE_NO_TIMINGS_WARNING
						: ""
					: "";
			return {
				state: { ...state, clips: replaceClip(state.clips, next) },
				note: `setClip ${clip.id} { ${Object.keys(patch).join(", ")} }${karaokeWarn}`,
			};
		}
		case "freezeFrame": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			if (clip.kind === "text") {
				throw new TimelineOpError(
					i,
					`cannot freeze a text clip "${clip.id}" — freezeFrame needs a video/image clip`,
				);
			}
			assertFinite(i, "atSec", op.atSec);
			if (typeof op.imagePath !== "string" || op.imagePath.length === 0) {
				throw new TimelineOpError(
					i,
					"freezeFrame requires a non-empty imagePath (the extracted still)",
				);
			}
			const durationSec = op.durationSec ?? 3;
			if (op.durationSec !== undefined) {
				assertFinite(i, "durationSec", op.durationSec);
				if (op.durationSec < MIN_CLIP_LENGTH) {
					throw new TimelineOpError(
						i,
						`durationSec must be >= ${MIN_CLIP_LENGTH}s, got ${op.durationSec}`,
					);
				}
			}
			// Split the source clip at atSec (validates the interior cut point).
			const halves = splitClipAt(clip, op.atSec, makeId);
			if (!halves) {
				throw new TimelineOpError(
					i,
					`cannot freeze "${clip.id}" at ${op.atSec}s — the cut must fall inside [${clip.startSec}, ${clipEndSec(clip)}] leaving both halves >= ${MIN_CLIP_LENGTH}s`,
				);
			}
			const [left, right] = halves;
			if (clip.wordTimings) {
				delete left.wordTimings;
				delete right.wordTimings;
			}
			const withSplit = state.clips.flatMap((c) => (c.id === clip.id ? [left, right] : [c]));
			const imgName = op.imagePath.split(/[\\/]/).pop() || op.imagePath;
			const still: TimelineClip = {
				id: makeId(),
				kind: "image",
				assetId: "",
				name: imgName,
				sourcePath: op.imagePath,
				trackIndex: clip.trackIndex,
				startSec: op.atSec,
				inSec: 0,
				outSec: durationSec,
			};
			// Insert on the clip's own lane: the split right-half + downstream shift
			// right by durationSec. Markers stay put (single-lane insert).
			let clips = insertClipAt(withSplit, still, op.atSec, new Set([clip.trackIndex]), makeId);
			// Link partners: their later same-lane material shifts by the same delta.
			clips = rippleLinkPartners(state, i, clip, op.atSec, durationSec, clips);
			return {
				state: { ...state, clips },
				note: `freezeFrame ${still.id} held ${durationSec.toFixed(2)}s at ${op.atSec}s (split ${clip.id}, later material +${durationSec.toFixed(2)}s)`,
			};
		}
		case "rampSpeed": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			if (clip.kind !== undefined && clip.kind !== "video") {
				throw new TimelineOpError(
					i,
					`rampSpeed needs a video clip; "${clip.id}" is kind ${clip.kind}`,
				);
			}
			if (clipReversed(clip)) {
				throw new TimelineOpError(
					i,
					`cannot ramp reversed clip "${clip.id}" — un-reverse it first (setClip reversed:false)`,
				);
			}
			if (!Array.isArray(op.points) || op.points.length === 0) {
				throw new TimelineOpError(i, "rampSpeed requires at least one {sourceSec, speed} point");
			}
			// Pass 1: each point is well-formed, in range, in the window, and strictly
			// ascending (with the first anchored at inSec). Ascending is checked here
			// so a duplicate/decreasing point reports "not ascending", never a
			// downstream segment-length symptom.
			let prevSource = Number.NEGATIVE_INFINITY;
			op.points.forEach((pt, n) => {
				if (!pt || typeof pt !== "object") {
					throw new TimelineOpError(
						i,
						`points[${n}] must be { sourceSec, speed }, got ${JSON.stringify(pt)}`,
					);
				}
				assertFinite(i, `points[${n}].speed`, pt.speed);
				if (pt.speed < MIN_CLIP_SPEED || pt.speed > MAX_CLIP_SPEED) {
					throw new TimelineOpError(
						i,
						`speed must be within [${MIN_CLIP_SPEED}, ${MAX_CLIP_SPEED}], got ${pt.speed}`,
					);
				}
				assertFinite(i, `points[${n}].sourceSec`, pt.sourceSec);
				if (n === 0 && pt.sourceSec !== clip.inSec) {
					throw new TimelineOpError(
						i,
						`first ramp point sourceSec ${pt.sourceSec} must equal the clip's inSec ${clip.inSec}`,
					);
				}
				if (
					pt.sourceSec <= prevSource ||
					pt.sourceSec < clip.inSec ||
					pt.sourceSec >= clip.outSec
				) {
					throw new TimelineOpError(
						i,
						`ramp point ${pt.sourceSec} out of source window [${clip.inSec}, ${clip.outSec}) or not ascending`,
					);
				}
				prevSource = pt.sourceSec;
			});
			// Pass 2: every segment is >= MIN in BOTH source and timeline seconds
			// (a fast speed rescales sourceLen/speed below the floor — the same trap
			// the fuzzer already caught for setClip{speed}).
			op.points.forEach((pt, n) => {
				const segEnd = n + 1 < op.points.length ? op.points[n + 1].sourceSec : clip.outSec;
				const srcLen = segEnd - pt.sourceSec;
				if (srcLen < MIN_CLIP_LENGTH) {
					throw new TimelineOpError(
						i,
						`ramp point ${pt.sourceSec} leaves a segment shorter than MIN_CLIP_LENGTH (${MIN_CLIP_LENGTH}s)`,
					);
				}
				if (srcLen / pt.speed < MIN_CLIP_LENGTH) {
					throw new TimelineOpError(
						i,
						`ramp point ${pt.sourceSec} at ${pt.speed}x leaves a ${(srcLen / pt.speed).toFixed(3)}s timeline segment — below the ${MIN_CLIP_LENGTH}s minimum (slow it down or widen the segment)`,
					);
				}
			});
			const oldLen = clipDuration(clip);
			const oldEnd = clipEndSec(clip);
			const segments = rampClipSpeed(clip, op.points, makeId);
			const newLen = segments.reduce((sum, s) => sum + clipDuration(s), 0);
			const delta = newLen - oldLen;
			// Replace the clip with its segments, then ripple ONLY the pre-existing
			// downstream (later same-lane clips) by the net timeline delta. The new
			// segments partition the old span so none has startSec >= oldEnd — but we
			// exclude them by id anyway to stay robust to the last segment landing on
			// the old right edge.
			const segIds = new Set(segments.map((s) => s.id));
			let clips = state.clips
				.flatMap((c) => (c.id === clip.id ? segments : [c]))
				.map((c) =>
					!segIds.has(c.id) && c.trackIndex === clip.trackIndex && c.startSec >= oldEnd
						? { ...c, startSec: Math.max(0, c.startSec + delta) }
						: c,
				);
			clips = rippleLinkPartners(state, i, clip, oldEnd, delta, clips);
			return {
				state: { ...state, clips },
				note: `rampSpeed ${clip.id} → ${segments.length} segments, timeline ${oldLen.toFixed(2)}s → ${newLen.toFixed(2)}s`,
			};
		}
		case "applyLayout": {
			const template = LAYOUT_TEMPLATES[op.layout] as Record<string, SlotRect> | undefined;
			if (!template) {
				throw new TimelineOpError(
					i,
					`unknown layout "${op.layout}" — one of: ${LAYOUT_NAMES.join(", ")}`,
				);
			}
			if (!op.slots || typeof op.slots !== "object") {
				throw new TimelineOpError(i, "applyLayout requires slots: { <slotName>: clipId(s) }");
			}
			const slotNames = Object.keys(template);
			for (const name of Object.keys(op.slots)) {
				if (!slotNames.includes(name)) {
					throw new TimelineOpError(
						i,
						`layout "${op.layout}" has no slot "${name}" — slots: ${slotNames.join(", ")}`,
					);
				}
			}
			const missing = slotNames.filter((name) => op.slots[name] === undefined);
			if (missing.length > 0) {
				throw new TimelineOpError(
					i,
					`layout "${op.layout}" needs every slot assigned — missing: ${missing.join(", ")}`,
				);
			}
			const canvas = { width: op.canvasWidth ?? 1920, height: op.canvasHeight ?? 1080 };
			if (
				!Number.isFinite(canvas.width) ||
				!Number.isFinite(canvas.height) ||
				canvas.width <= 0 ||
				canvas.height <= 0
			) {
				throw new TimelineOpError(i, "canvasWidth/canvasHeight must be positive numbers");
			}
			const fit: LayoutFit = op.fit ?? "fill";
			if (fit !== "fill" && fit !== "fit") {
				throw new TimelineOpError(i, `fit must be "fill" or "fit", got "${op.fit}"`);
			}
			let clips = state.clips;
			const placed: string[] = [];
			for (const [slotName, rect] of Object.entries(template)) {
				const ids = op.slots[slotName];
				const idList = Array.isArray(ids) ? ids : [ids];
				const patch = layoutPatchForSlot(rect, canvas, fit);
				for (const clipId of idList) {
					const clip = findClip({ ...state, clips }, i, clipId);
					assertUnlocked(state, i, clip);
					const next: TimelineClip = { ...clip, ...patch, crop: patch.crop ?? undefined };
					if (patch.crop === null) delete next.crop;
					clips = replaceClip(clips, next);
					placed.push(`${clipId}→${slotName}`);
				}
			}
			return {
				state: { ...state, clips },
				note: `applyLayout ${op.layout} (${fit}, ${canvas.width}×${canvas.height}): ${placed.join(", ")}`,
			};
		}
		case "setKeyframes": {
			const clip = findClip(state, i, op.clipId);
			assertUnlocked(state, i, clip);
			if (!(KEYFRAMABLE_PROPS as readonly string[]).includes(op.property)) {
				throw new TimelineOpError(
					i,
					`cannot animate "${op.property}" — keyframable: ${KEYFRAMABLE_PROPS.join(", ")}`,
				);
			}
			if (!Array.isArray(op.keyframes)) {
				throw new TimelineOpError(i, "keyframes must be an array of [t, value(, interp)] rows");
			}
			const track: Keyframe[] = op.keyframes.map((row, r) => {
				if (!Array.isArray(row) || row.length < 2 || row.length > 3) {
					throw new TimelineOpError(i, `keyframes[${r}] must be [t, value] or [t, value, interp]`);
				}
				const [t, v, interp] = row;
				assertFinite(i, `keyframes[${r}].t`, t);
				assertFinite(i, `keyframes[${r}].value`, v);
				if (t < 0) throw new TimelineOpError(i, `keyframes[${r}].t must be >= 0 (clip-relative)`);
				if (interp !== undefined && !["linear", "hold", "smooth"].includes(interp)) {
					throw new TimelineOpError(
						i,
						`keyframes[${r}] interp must be linear|hold|smooth, got "${interp}"`,
					);
				}
				return interp !== undefined ? { t, v, interp: interp as Keyframe["interp"] } : { t, v };
			});
			const keyframes = { ...clip.keyframes };
			if (track.length === 0) delete keyframes[op.property];
			else keyframes[op.property] = normalizeKeyframes(track);
			const next: TimelineClip = { ...clip, keyframes };
			if (Object.keys(keyframes).length === 0) delete next.keyframes;
			return {
				state: { ...state, clips: replaceClip(state.clips, next) },
				note:
					track.length === 0
						? `setKeyframes ${clip.id} ${op.property} cleared`
						: `setKeyframes ${clip.id} ${op.property} (${track.length} keys, [${track[0]?.t}s→${track[track.length - 1]?.t}s])`,
			};
		}
		case "addTrack": {
			const tracks = addTrack(state.tracks);
			return { state: { ...state, tracks }, note: `addTrack → track ${tracks.length - 1}` };
		}
		case "removeTrack": {
			if (!trackAtIndex(state.tracks, op.trackIndex)) {
				throw new TimelineOpError(i, `no track ${op.trackIndex}`);
			}
			if (state.tracks.length <= 1) {
				throw new TimelineOpError(i, "cannot remove the last track");
			}
			const removedClipIds = state.clips
				.filter((c) => c.trackIndex === op.trackIndex)
				.map((c) => c.id);
			// dissolveSingletons: dropping a lane can consume one member of a link
			// group, stranding the survivor (found by the fuzz harness).
			const clips = dissolveSingletons(reindexClipsForRemovedTrack(state.clips, op.trackIndex));
			const tracks = removeTrack(state.tracks, op.trackIndex);
			const transitions = state.transitions.filter(
				(t) => !removedClipIds.includes(t.fromClipId) && !removedClipIds.includes(t.toClipId),
			);
			return {
				// Forward markers explicitly: this case rebuilds state without a spread,
				// so a missing `markers` here would silently drop every marker.
				state: { clips, tracks, transitions, markers: state.markers },
				note: `removeTrack ${op.trackIndex} (dropped ${removedClipIds.length} clips)`,
			};
		}
		case "setTrack": {
			const track = trackAtIndex(state.tracks, op.trackIndex);
			if (!track) throw new TimelineOpError(i, `no track ${op.trackIndex}`);
			const next = {
				...track,
				...(op.muted !== undefined ? { muted: op.muted } : {}),
				...(op.locked !== undefined ? { locked: op.locked } : {}),
				...(op.solo !== undefined ? { solo: op.solo } : {}),
			};
			return {
				state: {
					...state,
					tracks: state.tracks.map((t) => (t.index === op.trackIndex ? next : t)),
				},
				note: `setTrack ${op.trackIndex} muted=${next.muted} locked=${next.locked} solo=${next.solo}`,
			};
		}
		case "closeGaps": {
			if (op.fromSec !== undefined) assertFinite(i, "fromSec", op.fromSec);
			if (op.toSec !== undefined) assertFinite(i, "toSec", op.toSec);
			if (op.fromSec !== undefined && op.toSec !== undefined && op.toSec <= op.fromSec) {
				throw new TimelineOpError(i, `toSec must be > fromSec, got [${op.fromSec}, ${op.toSec})`);
			}
			const winLo = op.fromSec ?? 0;
			const winHi = op.toSec ?? Number.POSITIVE_INFINITY;
			let lanes: number[];
			const skippedLocked: number[] = [];
			if (op.trackIndex !== undefined) {
				if (!trackAtIndex(state.tracks, op.trackIndex)) {
					throw new TimelineOpError(
						i,
						`no track ${op.trackIndex} — existing lanes 0..${state.tracks.length - 1}`,
					);
				}
				if (isTrackLocked(state.tracks, op.trackIndex)) {
					throw new TimelineOpError(
						i,
						`track ${op.trackIndex} is locked — unlock it first (setTrack)`,
					);
				}
				lanes = [op.trackIndex];
			} else {
				lanes = [];
				for (const t of state.tracks) {
					if (isTrackLocked(state.tracks, t.index)) skippedLocked.push(t.index);
					else lanes.push(t.index);
				}
			}
			let clips = state.clips;
			let removedSec = 0;
			let closedLanes = 0;
			for (const lane of lanes) {
				const gaps = trackGaps(clips, lane)
					.map(([a, b]): [number, number] => [Math.max(a, winLo), Math.min(b, winHi)])
					.filter(([a, b]) => b - a > 1e-6);
				if (gaps.length === 0) continue;
				const result = rippleDeleteRanges(clips, gaps, lane, makeId);
				clips = result.clips;
				removedSec += result.removedSec;
				closedLanes++;
			}
			const scope = op.trackIndex !== undefined ? ` (track ${op.trackIndex})` : " (all tracks)";
			const skipNote = skippedLocked.length ? `, skipped locked: ${skippedLocked.join(",")}` : "";
			const note =
				removedSec <= 1e-6
					? `closeGaps: no gaps to close${skipNote}`
					: `closeGaps removed ${removedSec.toFixed(3)}s of gaps across ${closedLanes} lane(s)${scope}${skipNote}`;
			return { state: { ...state, clips }, note };
		}
		case "insertGap": {
			if (!trackAtIndex(state.tracks, op.trackIndex)) {
				throw new TimelineOpError(
					i,
					`no track ${op.trackIndex} — existing lanes 0..${state.tracks.length - 1} (use addTrack)`,
				);
			}
			if (isTrackLocked(state.tracks, op.trackIndex)) {
				throw new TimelineOpError(
					i,
					`track ${op.trackIndex} is locked — unlock it first (setTrack)`,
				);
			}
			assertFinite(i, "atSec", op.atSec);
			if (op.atSec < 0) throw new TimelineOpError(i, `atSec must be >= 0, got ${op.atSec}`);
			assertFinite(i, "durationSec", op.durationSec);
			if (op.durationSec <= 0) {
				throw new TimelineOpError(i, `durationSec must be > 0, got ${op.durationSec}`);
			}
			const before = state.clips.filter(
				(c) => c.trackIndex === op.trackIndex && c.startSec >= op.atSec,
			).length;
			const clips = insertGapOnTrack(state.clips, op.trackIndex, op.atSec, op.durationSec);
			return {
				state: { ...state, clips },
				note: `insertGap ${op.durationSec}s at ${op.atSec}s on track ${op.trackIndex} (shifted ${before} clips right)`,
			};
		}
		case "reorderTracks": {
			// Validate against the ACTUAL lane indices, not 0..n-1: a project may carry
			// a non-contiguous `tracks` array (legacy/hand-authored), and reorderTracks
			// keys off each track's own `.index`. Requiring a permutation of the real
			// indices both rejects bad input and normalizes the result to 0..n-1.
			const existing = state.tracks.map((t) => t.index);
			const existingSet = new Set(existing);
			const isPermutation =
				Array.isArray(op.order) &&
				op.order.length === existing.length &&
				new Set(op.order).size === op.order.length &&
				op.order.every((x) => existingSet.has(x));
			if (!isPermutation) {
				throw new TimelineOpError(
					i,
					`order must contain each current lane index (${existing.join(", ")}) exactly once — got ${JSON.stringify(op.order)}`,
				);
			}
			if (op.order.every((oldIndex, newIndex) => oldIndex === newIndex)) {
				return { state, note: "reorderTracks: no change" };
			}
			const { tracks, remap } = reorderTracks(state.tracks, op.order);
			const clips = remapClipTracks(state.clips, remap);
			const changed = clips.filter(
				(c, idx) => c.trackIndex !== state.clips[idx]?.trackIndex,
			).length;
			return {
				state: { ...state, tracks, clips },
				note: `reorderTracks [${op.order.join(",")}] → lanes renumbered (${changed} clips remapped)`,
			};
		}
		case "renameTrack": {
			const track = trackAtIndex(state.tracks, op.trackIndex);
			if (!track) {
				throw new TimelineOpError(
					i,
					`no track ${op.trackIndex} — existing lanes 0..${state.tracks.length - 1}`,
				);
			}
			if (op.name !== null && typeof op.name !== "string") {
				throw new TimelineOpError(i, "name must be a string or null");
			}
			const trimmed = op.name === null ? "" : op.name.trim();
			if (trimmed.length > 64) {
				throw new TimelineOpError(i, `track name must be ≤ 64 chars, got ${trimmed.length}`);
			}
			const customName = trimmed.length > 0 ? trimmed : undefined;
			const next: TimelineTrack = { ...track, name: trackDisplayName(op.trackIndex, customName) };
			if (customName === undefined) delete next.customName;
			else next.customName = customName;
			const note =
				customName === undefined
					? `renameTrack ${op.trackIndex} → default "Track ${op.trackIndex + 1}"`
					: `renameTrack ${op.trackIndex} → ${JSON.stringify(customName)}`;
			return {
				state: {
					...state,
					tracks: state.tracks.map((t) => (t.index === op.trackIndex ? next : t)),
				},
				note,
			};
		}
		case "addTransition": {
			const from = findClip(state, i, op.fromClipId);
			const to = findClip(state, i, op.toClipId);
			if (!clipsOverlap(from, to)) {
				throw new TimelineOpError(
					i,
					`clips "${from.id}" and "${to.id}" do not overlap on the same track — a crossfade needs an overlap (moveClip one of them first)`,
				);
			}
			const exists = state.transitions.some(
				(t) =>
					(t.fromClipId === from.id && t.toClipId === to.id) ||
					(t.fromClipId === to.id && t.toClipId === from.id),
			);
			if (exists) {
				throw new TimelineOpError(
					i,
					`a transition between "${from.id}" and "${to.id}" already exists`,
				);
			}
			if (op.kind !== undefined) assertTransitionKind(i, op.kind);
			if (op.durationSec !== undefined && !(op.durationSec > 0)) {
				throw new TimelineOpError(i, `durationSec must be > 0 (got ${op.durationSec})`);
			}
			const transition: Transition = {
				// Mint via the batch's makeId — genTransitionId() is time-based, and a
				// wall-clock id inside the executor breaks applyTimelineOps' determinism
				// contract (same input + same makeId ⇒ same output; the fuzz suite
				// replays recorded batches and caught this).
				id: op.id ?? makeId(),
				fromClipId: from.id,
				toClipId: to.id,
			};
			// Defaults omitted: never store kind:"crossfade" nor an absent durationSec.
			if (op.kind !== undefined && op.kind !== "crossfade") transition.kind = op.kind;
			if (op.durationSec !== undefined) transition.durationSec = op.durationSec;
			let note = `addTransition ${transition.id} (${from.id} ⇢ ${to.id})`;
			if (transition.kind !== undefined) note += ` kind=${transition.kind}`;
			if (op.durationSec !== undefined) {
				note += ` dur=${op.durationSec.toFixed(2)}s`;
				// Over-wide durationSec clamps silently via effectiveWindow — warn, don't abort.
				const overlap = overlapWindow(from, to);
				const width = overlap ? overlap.endSec - overlap.startSec : 0;
				if (op.durationSec > width) {
					note = `⚠ ${note} (durationSec ${op.durationSec.toFixed(2)}s clamped to overlap ${width.toFixed(2)}s)`;
				}
			}
			return {
				state: { ...state, transitions: [...state.transitions, transition] },
				note,
			};
		}
		case "setTransition": {
			const t = state.transitions.find((x) => x.id === op.id);
			if (!t) {
				const ids = state.transitions.map((x) => x.id).join(", ") || "(none)";
				throw new TimelineOpError(i, `no transition "${op.id}" — existing: ${ids}`);
			}
			if (op.kind === undefined && op.durationSec === undefined) {
				throw new TimelineOpError(
					i,
					`setTransition ${op.id}: nothing to change (pass kind and/or durationSec)`,
				);
			}
			if (op.kind !== undefined) assertTransitionKind(i, op.kind);
			if (typeof op.durationSec === "number" && !(op.durationSec > 0)) {
				throw new TimelineOpError(i, `durationSec must be > 0 (got ${op.durationSec})`);
			}
			const next: Transition = { ...t };
			const changes: string[] = [];
			if (op.kind !== undefined) {
				// crossfade written back to undefined keeps the "default omitted" invariant.
				if (op.kind === "crossfade") delete next.kind;
				else next.kind = op.kind;
				changes.push(`kind=${op.kind}`);
			}
			let clampNote = "";
			if (op.durationSec === null) {
				delete next.durationSec;
				changes.push("durationSec cleared");
			} else if (op.durationSec !== undefined) {
				next.durationSec = op.durationSec;
				changes.push(`dur=${op.durationSec.toFixed(2)}s`);
				const from = state.clips.find((c) => c.id === t.fromClipId);
				const to = state.clips.find((c) => c.id === t.toClipId);
				const overlap = from && to ? overlapWindow(from, to) : null;
				const width = overlap ? overlap.endSec - overlap.startSec : 0;
				if (op.durationSec > width) {
					clampNote = ` ⚠ durationSec ${op.durationSec.toFixed(2)}s clamped to overlap ${width.toFixed(2)}s`;
				}
			}
			return {
				state: {
					...state,
					transitions: state.transitions.map((x) => (x.id === op.id ? next : x)),
				},
				note: `setTransition ${op.id} ${changes.join(" ")}${clampNote}`,
			};
		}
		case "removeTransition": {
			const found = state.transitions.find((t) => t.id === op.id);
			if (!found) {
				const ids = state.transitions.map((t) => t.id).join(", ") || "(none)";
				throw new TimelineOpError(i, `no transition "${op.id}" — existing: ${ids}`);
			}
			return {
				state: { ...state, transitions: state.transitions.filter((t) => t.id !== op.id) },
				note: `removeTransition ${op.id}`,
			};
		}
		case "addMarker": {
			assertFinite(i, "timeSec", op.timeSec);
			if (op.timeSec < 0) throw new TimelineOpError(i, `timeSec must be >= 0, got ${op.timeSec}`);
			if (op.durationSec !== undefined) {
				assertFinite(i, "durationSec", op.durationSec);
				if (op.durationSec < 0) {
					throw new TimelineOpError(
						i,
						`durationSec must be >= 0 (0 = point marker), got ${op.durationSec}`,
					);
				}
			}
			if (op.color !== undefined && !(MARKER_COLORS as readonly string[]).includes(op.color)) {
				throw new TimelineOpError(
					i,
					`unknown marker color "${op.color}" — one of: ${MARKER_COLORS.join(", ")}`,
				);
			}
			if (op.kind !== undefined && !(MARKER_KINDS as readonly string[]).includes(op.kind)) {
				throw new TimelineOpError(
					i,
					`unknown marker kind "${op.kind}" — one of: ${MARKER_KINDS.join(", ")}`,
				);
			}
			const marker: TimelineMarker = {
				id: op.id ?? makeId(),
				timeSec: op.timeSec,
				name: op.name ?? "",
				...(op.durationSec !== undefined && op.durationSec > 0
					? { durationSec: op.durationSec }
					: {}),
				...(op.note !== undefined ? { note: op.note } : {}),
				...(op.color !== undefined ? { color: op.color } : {}),
				...(op.kind !== undefined ? { kind: op.kind } : {}),
			};
			const rangePart =
				marker.durationSec !== undefined ? `, ${marker.durationSec.toFixed(3)}s range` : "";
			return {
				state: { ...state, markers: [...state.markers, marker] },
				note: `addMarker ${JSON.stringify(marker.name || "(unnamed)")} @ ${op.timeSec.toFixed(3)}s (${op.kind ?? "comment"}${rangePart})`,
			};
		}
		case "setMarker": {
			const marker = findMarker(state, i, op.id);
			const changed: string[] = [];
			const next: TimelineMarker = { ...marker };
			if (op.timeSec !== undefined) {
				assertFinite(i, "timeSec", op.timeSec);
				if (op.timeSec < 0) throw new TimelineOpError(i, `timeSec must be >= 0, got ${op.timeSec}`);
				next.timeSec = op.timeSec;
				changed.push("timeSec");
			}
			if (op.durationSec !== undefined) {
				assertFinite(i, "durationSec", op.durationSec);
				if (op.durationSec < 0) {
					throw new TimelineOpError(
						i,
						`durationSec must be >= 0 (0 = point marker), got ${op.durationSec}`,
					);
				}
				if (op.durationSec > 0) next.durationSec = op.durationSec;
				else delete next.durationSec;
				changed.push("durationSec");
			}
			if (op.name !== undefined) {
				next.name = op.name;
				changed.push("name");
			}
			if (op.note !== undefined) {
				next.note = op.note;
				changed.push("note");
			}
			if (op.color !== undefined) {
				if (!(MARKER_COLORS as readonly string[]).includes(op.color)) {
					throw new TimelineOpError(
						i,
						`unknown marker color "${op.color}" — one of: ${MARKER_COLORS.join(", ")}`,
					);
				}
				next.color = op.color;
				changed.push("color");
			}
			if (op.kind !== undefined) {
				if (!(MARKER_KINDS as readonly string[]).includes(op.kind)) {
					throw new TimelineOpError(
						i,
						`unknown marker kind "${op.kind}" — one of: ${MARKER_KINDS.join(", ")}`,
					);
				}
				next.kind = op.kind;
				changed.push("kind");
			}
			if (changed.length === 0) {
				throw new TimelineOpError(i, "setMarker requires at least one field to change");
			}
			return {
				state: { ...state, markers: state.markers.map((m) => (m.id === op.id ? next : m)) },
				note: `setMarker ${op.id} { ${changed.join(", ")} }`,
			};
		}
		case "removeMarker": {
			findMarker(state, i, op.id);
			return {
				state: { ...state, markers: state.markers.filter((m) => m.id !== op.id) },
				note: `removeMarker ${op.id}`,
			};
		}
		case "linkClips": {
			const ids = [...new Set(op.clipIds ?? [])];
			if (ids.length < 2) {
				throw new TimelineOpError(i, "linkClips requires at least 2 distinct clip ids");
			}
			for (const id of ids) {
				const c = findClip(state, i, id);
				assertUnlocked(state, i, c);
			}
			if (op.groupId !== undefined && (typeof op.groupId !== "string" || op.groupId === "")) {
				// "" would persist as linkGroupId:"" — which every link helper treats
				// as UNGROUPED — so the op would "succeed" while forming no group.
				throw new TimelineOpError(i, "groupId must be a non-empty string (or omit it to mint one)");
			}
			const groupId = op.groupId ?? makeId();
			// Re-homing may strand a lone survivor in a member's OLD group — dissolve it.
			const clips = dissolveSingletons(setLinkGroup(state.clips, ids, groupId));
			return {
				state: { ...state, clips },
				note: `linkClips ${ids.length} clips → group ${groupId}`,
			};
		}
		case "unlinkClips": {
			const wantIds = Array.isArray(op.clipIds) && op.clipIds.length > 0;
			const wantGroup = typeof op.groupId === "string" && op.groupId.length > 0;
			if (wantIds === wantGroup) {
				throw new TimelineOpError(i, "unlinkClips requires clipIds or groupId");
			}
			let ids: string[];
			if (wantGroup && op.groupId !== undefined) {
				const present = linkGroupIds(state.clips);
				if (!present.includes(op.groupId)) {
					throw new TimelineOpError(
						i,
						`no link group "${op.groupId}" (present: ${present.join(", ") || "none"})`,
					);
				}
				const groupId = op.groupId;
				ids = state.clips.filter((c) => c.linkGroupId === groupId).map((c) => c.id);
			} else {
				ids = [...new Set(op.clipIds ?? [])];
			}
			for (const id of ids) {
				const c = findClip(state, i, id);
				assertUnlocked(state, i, c);
			}
			const before = linkGroupIds(state.clips);
			const clips = dissolveSingletons(setLinkGroup(state.clips, ids, null));
			const after = new Set(linkGroupIds(clips));
			const dissolved = before.filter((g) => !after.has(g));
			return {
				state: { ...state, clips },
				note: `unlinkClips ${ids.length} clip${ids.length === 1 ? "" : "s"}${
					dissolved.length > 0 ? ` (group ${dissolved.join(", ")} dissolved)` : ""
				}`,
			};
		}
		default:
			throw new TimelineOpError(
				i,
				`unknown op "${(op as { op?: string }).op}" — see TimelineOp for the supported set`,
			);
	}
}

/**
 * Read-only context for {@link applyTimelineOps}. `seqs` is the project-level
 * `sequences` map — used ONLY by `addSequence` for validation (existence, non-
 * empty child, cycle guard, outSec clamp); ops NEVER mutate it. `hostSeqId` is
 * the sequence being edited when this batch is `--sequence`-scoped (undefined =
 * the root timeline) so the cycle guard knows the current host.
 */
export interface OpsContext {
	seqs?: SequenceMap;
	hostSeqId?: string;
}

/**
 * Apply a batch of {@link TimelineOp}s to a state. Atomic + fail-fast: throws
 * {@link TimelineOpError} on the first invalid op and never partially applies.
 * `makeId` is injectable for deterministic tests; defaults to {@link genClipId}.
 *
 * When `state.tracks` is empty the lanes are derived from the clips
 * ({@link defaultTracksForClips}) so a minimal project file still validates.
 *
 * `ctx` supplies the read-only `sequences` map + host scope for `addSequence`
 * (default `{}` — every existing caller compiles unchanged; only agents placing
 * compound clips need to pass the project's sequences).
 */
export function applyTimelineOps(
	state: TimelineState,
	ops: TimelineOp[],
	makeId: () => string = genClipId,
	ctx: OpsContext = {},
): TimelineOpsResult {
	const seqs = ctx.seqs ?? {};
	let current: TimelineState = {
		clips: state.clips,
		tracks: state.tracks.length > 0 ? state.tracks : defaultTracksForClips(state.clips),
		transitions: state.transitions,
		markers: state.markers ?? [],
	};
	const applied: string[] = [];
	ops.forEach((op, i) => {
		const { state: next, note } = applyOne(current, op, i, makeId, seqs, ctx.hostSeqId);
		current = next;
		applied.push(note);
	});
	return { state: current, applied };
}

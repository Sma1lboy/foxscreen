/**
 * Clip-based multi-track timeline model — the standard-NLE foundation.
 *
 * A {@link TimelineClip} is one trimmed slice of a source asset placed on a
 * track at a position on the timeline. Its on-timeline span is
 * `[startSec, startSec + (outSec - inSec)]`; the `[inSec, outSec]` window picks
 * which part of the source plays. This is intentionally render-agnostic — the
 * preview today plays a single active clip's source; multi-clip compositing is
 * a later phase.
 */

import { animatedValueAt } from "./keyframeModel";

/** One trimmed slice of a source asset placed on a track. */
export interface TimelineClip {
	id: string;
	/** Id of the source MediaAsset this clip was cut from. */
	assetId: string;
	/** Display name (asset basename). */
	name: string;
	/** Absolute source path on disk (drives the preview when selected). */
	sourcePath: string;
	/** Which track lane this clip lives on (0-based). */
	trackIndex: number;
	/** Timeline position of the clip's left edge, in seconds. */
	startSec: number;
	/** Source in-point (trim from the head of the source), in seconds. */
	inSec: number;
	/** Source out-point (trim from the tail of the source), in seconds. */
	outSec: number;
	/** Linear playback gain, 0–1 (default 1). */
	volume?: number;
	/** Silence the clip regardless of {@link volume}/fades (default false). */
	muted?: boolean;
	/** Fade-in ramp length at the clip head, in timeline seconds (default 0). */
	fadeInSec?: number;
	/** Fade-out ramp length at the clip tail, in timeline seconds (default 0). */
	fadeOutSec?: number;
	/**
	 * Playback rate (default 1; clamped to {@link MIN_CLIP_SPEED}…{@link MAX_CLIP_SPEED}).
	 * The source window `[inSec, outSec)` is fixed; speed rescales the TIMELINE
	 * span: `timeline duration = (outSec − inSec) / speed`. 2 = twice as fast /
	 * half as long on the timeline.
	 */
	speed?: number;
	/**
	 * Play the source window backwards (default false). The source window
	 * `[inSec, outSec)` and the TIMELINE span are unchanged — only the mapping
	 * flips: at timeline time t, source = reversed
	 *   ? outSec − (t − startSec) × speed
	 *   : inSec + (t − startSec) × speed.
	 * Audio is muted while reversed (b-roll flourish; sample-reversal is a later
	 * export-path buffer flip — see gainAt). Preview CANNOT play through a
	 * reversed clip (browsers reject playbackRate < 0); scrub/still is correct.
	 * Video clips only (text/image have no source timeline to run backwards).
	 */
	reversed?: boolean;

	// --- v2 visual adjustments (Properties / Color inspector tabs) ---
	// All optional + defaulted so older projects load unchanged. Applied in the
	// canvas EXPORT (sequenceExporter.drawClipFrame) and the live Pixi preview
	// (VideoPlayback.applyClipVisuals) from these same pure helpers.
	/** Horizontal offset from canvas center, in output pixels (default 0). */
	posX?: number;
	/** Vertical offset from canvas center, in output pixels (default 0). */
	posY?: number;
	/** Uniform scale multiplier (default 1; clamped to {@link MIN_CLIP_SCALE}…{@link MAX_CLIP_SCALE}). */
	scale?: number;
	/** Clockwise rotation in degrees (default 0; clamped to ±180). */
	rotationDeg?: number;
	/** Layer opacity 0–1 (default 1). */
	opacity?: number;
	/** Canvas blend mode (default "normal"). */
	blendMode?: ClipBlendMode;
	/** Exposure adjustment −100…100 (default 0) → CSS `brightness`. */
	exposure?: number;
	/** Contrast adjustment −100…100 (default 0) → CSS `contrast`. */
	contrast?: number;
	/** Saturation adjustment −100…100 (default 0) → CSS `saturate`. */
	saturation?: number;
	/** Colour temperature −100 (cool) … 100 (warm), default 0. */
	temperature?: number;
	/**
	 * Source-edge crop insets, each a 0–1 fraction of that source dimension
	 * (default 0 = no crop). The remaining picture stays at its natural place in
	 * the frame (crop trims, it does not re-fit).
	 */
	crop?: { top?: number; right?: number; bottom?: number; left?: number };
	/** Mirror the picture horizontally (default false). */
	flipH?: boolean;
	/** Mirror the picture vertically (default false). */
	flipV?: boolean;
	/**
	 * Canvas-feasible effects (defaults off). blur in output px (0–100);
	 * vignette 0–1 darkened-corner strength; grain 0–1 film-noise strength.
	 * Convolution/pixel effects (glow, sharpen, chroma-key) need the planned
	 * WebGL pipeline and are not modelled yet.
	 */
	effects?: { blur?: number; vignette?: number; grain?: number };

	// --- text clips (kind "text") — overlays drawn on top of the picture ---
	/**
	 * Clip kind (default "video").
	 * - "video": decoded footage; drives the single `<video>` preview + audio.
	 * - "text": overlay drawn on top of the picture; no picture sequencing, no audio.
	 * - "image": a still that IS part of the picture (sequences + composites like a
	 *   video clip) but has no audio and no source timeline — its `[inSec, outSec)`
	 *   window is read purely as display DURATION (inSec 0, outSec = seconds shown).
	 *   The NLE-correct way to place a background: a full-frame image on the bottom
	 *   video track, footage composited above it.
	 * - "sequence": a compound-clip CARRIER — picture whose "media" is a child
	 *   timeline in the project-level `sequences` map (see timeline/sequenceModel.ts).
	 *   `[inSec, outSec)` windows into the CHILD's TIMELINE seconds
	 *   (`childT = inSec + (t − startSec)`; carriers always play at speed 1);
	 *   `sourcePath`/`assetId` are "". Live reference: editing the child updates
	 *   every carrier instance.
	 */
	kind?: "video" | "text" | "image" | "sequence";
	/** For kind "sequence": id into the project-level `sequences` map. */
	sequenceId?: string;
	/** Text content for kind "text" (`\n` allowed). */
	text?: string;
	/** Styling for kind "text" (see timeline/textModel.ts for defaults). */
	textStyle?: import("./textModel").TextStyle;
	/** Entrance/karaoke animation for kind "text" (see timeline/textAnimation.ts). */
	textAnimation?: import("./textAnimation").TextAnimation;
	/**
	 * Clip-relative word timings for karaoke presets (sorted, non-overlapping;
	 * 0 = the clip's left edge). INVARIANT: any edit that moves a piece's LEFT
	 * source edge (split right-half, start-edge trim, range-cut survivor) drops
	 * the timings — enforced in the pure split paths here plus the splitClip /
	 * trimClip op handlers (which additionally print a ⚠ warning).
	 */
	wordTimings?: import("./textAnimation").WordTiming[];
	/**
	 * Keyframe tracks (volume/opacity/scale/rotationDeg/posX/posY) in
	 * CLIP-RELATIVE timeline seconds; an existing track overrides the static
	 * field. See timeline/keyframeModel.ts.
	 */
	keyframes?: import("./keyframeModel").ClipKeyframes;
	/**
	 * Link-group membership. Clips sharing a non-empty `linkGroupId` move, ripple,
	 * delete, and trim TOGETHER: an edit op targeting one member fans the SAME
	 * timeline change out to every sibling (see ops.ts group-aware cases). A clip
	 * belongs to at most one group; absent/empty = ungrouped (the default). The id
	 * is an opaque token (a GROUP id, not a clip id) — mint with `genClipId()`.
	 * See timeline/linkModel.ts for the derived-group helpers.
	 */
	linkGroupId?: string;
}

export type TrackKind = "video" | "audio";

/** Blend modes offered in the Composite inspector (subset of canvas modes). */
export const CLIP_BLEND_MODES = [
	"normal",
	"multiply",
	"screen",
	"overlay",
	"darken",
	"lighten",
	"difference",
] as const;
export type ClipBlendMode = (typeof CLIP_BLEND_MODES)[number];

/** Scale clamp bounds (also the Transform slider range, expressed as ×). */
export const MIN_CLIP_SCALE = 0.1;
export const MAX_CLIP_SCALE = 2;
/** Playback-rate clamp bounds (0.1× extreme slow-mo … 10× hyperlapse). */
export const MIN_CLIP_SPEED = 0.1;
export const MAX_CLIP_SPEED = 10;
/** Volume clamp bounds — 1 = unity, 4 ≈ +12 dB ceiling (headroom for ducking/normalize). */
export const MIN_CLIP_VOLUME = 0;
export const MAX_CLIP_VOLUME = 4;
/** Colour-adjustment slider range (exposure/contrast/saturation/temperature). */
export const CLIP_COLOR_MIN = -100;
export const CLIP_COLOR_MAX = 100;

/** The four crop insets, defaulted/clamped (see {@link clipCrop}). */
export interface ClipCrop {
	top: number;
	right: number;
	bottom: number;
	left: number;
}

const cropInset = (v: number | undefined): number =>
	v !== undefined && Number.isFinite(v) ? Math.max(0, Math.min(0.95, v)) : 0;

/**
 * Defaulted + clamped crop insets. Each inset is clamped to [0, 0.95]; if an
 * opposing pair still sums ≥ 1 (nothing left to show), both are rescaled to a
 * 0.95 total so a sliver always survives.
 */
export function clipCrop(clip: Pick<TimelineClip, "crop">): ClipCrop {
	let top = cropInset(clip.crop?.top);
	let bottom = cropInset(clip.crop?.bottom);
	let left = cropInset(clip.crop?.left);
	let right = cropInset(clip.crop?.right);
	if (top + bottom >= 1) {
		const k = 0.95 / (top + bottom);
		top *= k;
		bottom *= k;
	}
	if (left + right >= 1) {
		const k = 0.95 / (left + right);
		left *= k;
		right *= k;
	}
	return { top, right, bottom, left };
}

/** Defaulted + clamped effects (see {@link TimelineClip.effects}). */
export interface ClipEffects {
	blur: number;
	vignette: number;
	grain: number;
}

export function clipEffects(clip: Pick<TimelineClip, "effects">): ClipEffects {
	const clamp = (v: number | undefined, max: number) =>
		v !== undefined && Number.isFinite(v) ? Math.max(0, Math.min(max, v)) : 0;
	return {
		blur: clamp(clip.effects?.blur, 100),
		vignette: clamp(clip.effects?.vignette, 1),
		grain: clamp(clip.effects?.grain, 1),
	};
}

/** True when any effect is active. */
export function hasEffects(fx: ClipEffects): boolean {
	return fx.blur > 0 || fx.vignette > 0 || fx.grain > 0;
}

/** True when any inset is non-zero (callers can skip crop work entirely). */
export function hasCrop(crop: ClipCrop): boolean {
	return crop.top > 0 || crop.right > 0 || crop.bottom > 0 || crop.left > 0;
}

/** Defaulted + clamped opacity (0–1). */
export function clipOpacity(clip: Pick<TimelineClip, "opacity">): number {
	const o = clip.opacity ?? 1;
	return Number.isFinite(o) ? Math.max(0, Math.min(1, o)) : 1;
}

/** Defaulted + clamped uniform scale. */
export function clipScale(clip: Pick<TimelineClip, "scale">): number {
	const s = clip.scale ?? 1;
	return Number.isFinite(s) ? Math.max(MIN_CLIP_SCALE, Math.min(MAX_CLIP_SCALE, s)) : 1;
}

/** Defaulted + clamped rotation, in degrees (±180). */
export function clipRotationDeg(clip: Pick<TimelineClip, "rotationDeg">): number {
	const r = clip.rotationDeg ?? 0;
	return Number.isFinite(r) ? Math.max(-180, Math.min(180, r)) : 0;
}

/** The clip's blend mode, falling back to "normal" for unknown/missing values. */
export function clipBlendMode(clip: Pick<TimelineClip, "blendMode">): ClipBlendMode {
	const b = clip.blendMode;
	return b && (CLIP_BLEND_MODES as readonly string[]).includes(b) ? b : "normal";
}

/** Canvas `globalCompositeOperation` for the clip ("normal" → "source-over"). */
export function clipCompositeOperation(
	clip: Pick<TimelineClip, "blendMode">,
): GlobalCompositeOperation {
	const b = clipBlendMode(clip);
	return b === "normal" ? "source-over" : (b as GlobalCompositeOperation);
}

/** The four colour-grade amounts, defaulted to 0 and clamped to ±100. */
export interface ClipColor {
	exposure: number;
	contrast: number;
	saturation: number;
	temperature: number;
}

function clampColorAmount(v: number | undefined): number {
	const n = v ?? 0;
	return Number.isFinite(n) ? Math.max(CLIP_COLOR_MIN, Math.min(CLIP_COLOR_MAX, n)) : 0;
}

/** Extract a defaulted/clamped {@link ClipColor} from a clip. */
export function clipColor(
	clip: Pick<TimelineClip, "exposure" | "contrast" | "saturation" | "temperature">,
): ClipColor {
	return {
		exposure: clampColorAmount(clip.exposure),
		contrast: clampColorAmount(clip.contrast),
		saturation: clampColorAmount(clip.saturation),
		temperature: clampColorAmount(clip.temperature),
	};
}

/**
 * A CSS/canvas `filter` string from a {@link ClipColor}: exposure→`brightness`,
 * contrast→`contrast`, saturation→`saturate`, and temperature→a warm `sepia`
 * (positive) or cool `hue-rotate` (negative) tint. Each amount is `±100` mapped
 * to a `1 ± amount/100` multiplier; only non-default terms are emitted, so an
 * untouched clip yields `"none"` (a no-op). Pure — the single source of truth
 * for "how is this clip colour-graded" (export today, preview later).
 */
export function buildClipCanvasFilter(color: ClipColor): string {
	const parts: string[] = [];
	if (color.exposure !== 0) parts.push(`brightness(${(1 + color.exposure / 100).toFixed(3)})`);
	if (color.contrast !== 0) parts.push(`contrast(${(1 + color.contrast / 100).toFixed(3)})`);
	if (color.saturation !== 0) parts.push(`saturate(${(1 + color.saturation / 100).toFixed(3)})`);
	if (color.temperature > 0) parts.push(`sepia(${(color.temperature / 100).toFixed(3)})`);
	else if (color.temperature < 0)
		parts.push(`hue-rotate(${Math.round(color.temperature * 0.6)}deg)`);
	return parts.length > 0 ? parts.join(" ") : "none";
}

/**
 * The same colour grade as {@link buildClipCanvasFilter}, expressed as a Pixi
 * `ColorMatrixFilter` 4×5 matrix (20 elements, row-major, offsets in 0–1 colour
 * space) — the live WebGL preview can't consume CSS filter strings. Each CSS
 * function is its Filter Effects spec colour matrix (brightness/contrast/
 * saturate/sepia/hue-rotate), composed in the exact order the string emits them
 * so preview and export grade identically. Returns `null` for an untouched
 * grade (= `"none"`), so callers can skip attaching a filter. Pure.
 */
export function clipColorMatrix(color: ClipColor): number[] | null {
	if (
		color.exposure === 0 &&
		color.contrast === 0 &&
		color.saturation === 0 &&
		color.temperature === 0
	) {
		return null;
	}
	// Affine RGB op: 3×3 matrix `m` (row-major) + offset column `o` (0–1 space).
	type Affine = { m: number[]; o: number[] };
	const compose = (after: Affine, before: Affine): Affine => {
		const m = new Array(9).fill(0);
		for (let r = 0; r < 3; r++)
			for (let c = 0; c < 3; c++)
				for (let k = 0; k < 3; k++) m[r * 3 + c] += after.m[r * 3 + k] * before.m[k * 3 + c];
		const o = [0, 1, 2].map(
			(r) =>
				after.m[r * 3] * before.o[0] +
				after.m[r * 3 + 1] * before.o[1] +
				after.m[r * 3 + 2] * before.o[2] +
				after.o[r],
		);
		return { m, o };
	};
	let acc: Affine = { m: [1, 0, 0, 0, 1, 0, 0, 0, 1], o: [0, 0, 0] };
	const apply = (op: Affine) => {
		acc = compose(op, acc);
	};
	if (color.exposure !== 0) {
		const b = 1 + color.exposure / 100;
		apply({ m: [b, 0, 0, 0, b, 0, 0, 0, b], o: [0, 0, 0] });
	}
	if (color.contrast !== 0) {
		const c = 1 + color.contrast / 100;
		const off = 0.5 * (1 - c);
		apply({ m: [c, 0, 0, 0, c, 0, 0, 0, c], o: [off, off, off] });
	}
	if (color.saturation !== 0) {
		const s = 1 + color.saturation / 100;
		apply({
			m: [
				0.213 + 0.787 * s,
				0.715 - 0.715 * s,
				0.072 - 0.072 * s,
				0.213 - 0.213 * s,
				0.715 + 0.285 * s,
				0.072 - 0.072 * s,
				0.213 - 0.213 * s,
				0.715 - 0.715 * s,
				0.072 + 0.928 * s,
			],
			o: [0, 0, 0],
		});
	}
	if (color.temperature > 0) {
		// sepia(a) = lerp(identity, full-sepia, a) — same as the CSS function.
		const a = color.temperature / 100;
		const k = 1 - a;
		apply({
			m: [
				0.393 + 0.607 * k,
				0.769 - 0.769 * k,
				0.189 - 0.189 * k,
				0.349 - 0.349 * k,
				0.686 + 0.314 * k,
				0.168 - 0.168 * k,
				0.272 - 0.272 * k,
				0.534 - 0.534 * k,
				0.131 + 0.869 * k,
			],
			o: [0, 0, 0],
		});
	} else if (color.temperature < 0) {
		// Match buildClipCanvasFilter's cool tint: hue-rotate(round(t * 0.6)deg).
		const rad = (Math.round(color.temperature * 0.6) * Math.PI) / 180;
		const cos = Math.cos(rad);
		const sin = Math.sin(rad);
		apply({
			m: [
				0.213 + cos * 0.787 - sin * 0.213,
				0.715 - cos * 0.715 - sin * 0.715,
				0.072 - cos * 0.072 + sin * 0.928,
				0.213 - cos * 0.213 + sin * 0.143,
				0.715 + cos * 0.285 + sin * 0.14,
				0.072 - cos * 0.072 - sin * 0.283,
				0.213 - cos * 0.213 - sin * 0.787,
				0.715 - cos * 0.715 + sin * 0.715,
				0.072 + cos * 0.928 + sin * 0.072,
			],
			o: [0, 0, 0],
		});
	}
	return [
		acc.m[0],
		acc.m[1],
		acc.m[2],
		0,
		acc.o[0],
		acc.m[3],
		acc.m[4],
		acc.m[5],
		0,
		acc.o[1],
		acc.m[6],
		acc.m[7],
		acc.m[8],
		0,
		acc.o[2],
		0,
		0,
		0,
		1,
		0,
	];
}

/** A clip's geometric transform: pixel offset, scale, and rotation in radians. */
export interface ClipTransform {
	tx: number;
	ty: number;
	scale: number;
	rotateRad: number;
}

/**
 * Defaulted/clamped {@link ClipTransform} for a clip — `posX`/`posY` pixel
 * offsets, {@link clipScale}, and `rotationDeg` converted to radians. Pure — the
 * compositor multiplies these about the canvas centre.
 */
export function clipTransform(
	clip: Pick<TimelineClip, "posX" | "posY" | "scale" | "rotationDeg">,
): ClipTransform {
	const px = clip.posX ?? 0;
	const py = clip.posY ?? 0;
	return {
		tx: Number.isFinite(px) ? px : 0,
		ty: Number.isFinite(py) ? py : 0,
		scale: clipScale(clip),
		rotateRad: (clipRotationDeg(clip) * Math.PI) / 180,
	};
}

/**
 * Per-track lane state ({@link TimelineTrack}, mute/solo/lock) lives in the
 * sibling `./trackModel` module so this file stays purely about clips.
 */

/** Smallest allowed clip length (source window and timeline span), in seconds. */
export const MIN_CLIP_LENGTH = 0.1;

/** Defaulted + clamped playback rate. */
export function clipSpeed(clip: Pick<TimelineClip, "speed">): number {
	const s = clip.speed ?? 1;
	return Number.isFinite(s) && s > 0 ? Math.max(MIN_CLIP_SPEED, Math.min(MAX_CLIP_SPEED, s)) : 1;
}

/** Length of the clip's source window `[inSec, outSec)`, in SOURCE seconds. */
export function clipSourceDuration(clip: TimelineClip): number {
	return Math.max(0, clip.outSec - clip.inSec);
}

/** TIMELINE duration of a clip: source window length rescaled by speed. */
export function clipDuration(clip: TimelineClip): number {
	return clipSourceDuration(clip) / clipSpeed(clip);
}

/** Timeline position of a clip's right edge. */
export function clipEndSec(clip: TimelineClip): number {
	return clip.startSec + clipDuration(clip);
}

/** Whether the clip plays its source window backwards (default false). */
export function clipReversed(clip: Pick<TimelineClip, "reversed">): boolean {
	return clip.reversed === true;
}

/**
 * SOURCE time playing at an absolute TIMELINE time inside the clip:
 * `inSec + (timelineSec − startSec) × speed` — mirrored to
 * `outSec − (timelineSec − startSec) × speed` for a {@link clipReversed} clip.
 * Not clamped — callers decide how to treat times outside
 * `[startSec, clipEndSec)`. The single source of truth for the timeline→source
 * mapping (split/trim/ripple/export/inspect-color all route through it).
 */
export function clipSourceTimeAt(clip: TimelineClip, timelineSec: number): number {
	const span = (timelineSec - clip.startSec) * clipSpeed(clip);
	return clipReversed(clip) ? clip.outSec - span : clip.inSec + span;
}

/**
 * The SOURCE window `{inSec, outSec}` of the PIECE of `clip` spanning the
 * TIMELINE range `[tlStartSec, tlEndSec)` — the write-side twin of
 * {@link clipSourceTimeAt}, so every cut/trim path (split, trim, ripple-range,
 * insert-straddle, window render) mirrors correctly for a reversed clip: the
 * piece nearer the timeline LEFT edge holds the LATER source range when
 * reversed. An endpoint exactly on the clip's own edge reuses the stored bound
 * (no float drift on untouched edges). Always returns inSec < outSec.
 */
export function clipSourceWindow(
	clip: TimelineClip,
	tlStartSec: number,
	tlEndSec: number,
): { inSec: number; outSec: number } {
	const startsAtEdge = tlStartSec === clip.startSec;
	const endsAtEdge = tlEndSec === clipEndSec(clip);
	if (clipReversed(clip)) {
		return {
			inSec: endsAtEdge ? clip.inSec : clipSourceTimeAt(clip, tlEndSec),
			outSec: startsAtEdge ? clip.outSec : clipSourceTimeAt(clip, tlStartSec),
		};
	}
	return {
		inSec: startsAtEdge ? clip.inSec : clipSourceTimeAt(clip, tlStartSec),
		outSec: endsAtEdge ? clip.outSec : clipSourceTimeAt(clip, tlEndSec),
	};
}

/**
 * The clips overlapping the TIMELINE window `[fromSec, toSec)`, each trimmed to
 * the window and rebased so `fromSec` becomes timeline 0 — the render-range
 * primitive (`edit render --from/--to`). Speed-aware: a clip straddling an edge
 * keeps its `speed`, and its source in/out points move to match the trimmed
 * span (`clipSourceTimeAt` at each overlap edge). Clips fully outside the
 * window are dropped. Pure — order preserved.
 */
export function clipsInTimeWindow(
	clips: TimelineClip[],
	fromSec: number,
	toSec: number,
): TimelineClip[] {
	const out: TimelineClip[] = [];
	for (const c of clips) {
		const overlapStart = Math.max(c.startSec, fromSec);
		const overlapEnd = Math.min(clipEndSec(c), toSec);
		if (overlapEnd - overlapStart <= 1e-6) continue;
		out.push({
			...c,
			startSec: overlapStart - fromSec,
			...clipSourceWindow(c, overlapStart, overlapEnd),
		});
	}
	return out;
}

/**
 * Playback gain (0–1) for a clip at an absolute timeline time. Returns `0`
 * outside the clip span or when muted; otherwise the clip's `volume`
 * (default 1) shaped by a linear fade envelope — ramping 0→1 across the
 * `fadeInSec` head and 1→0 across the `fadeOutSec` tail, flat `1` in between.
 * Each fade is clamped to at most half the clip duration so the two ramps
 * never overlap. Pure — the single source of truth for "how loud is this clip
 * right now" (preview today, export later).
 */
export function gainAt(clip: TimelineClip, timelineSec: number): number {
	// Text overlays and still images carry no audio — the single-source-of-truth
	// guard so audio planning never picks up phantom gain from a non-audio clip.
	if (clip.kind === "text" || clip.kind === "image") return 0;
	// Reversed clips are MUTED (reverse audio = a later export buffer flip);
	// colocated here so preview and export both go silent from one guard.
	if (clipReversed(clip)) return 0;
	const start = clip.startSec;
	const end = clipEndSec(clip);
	if (timelineSec < start || timelineSec >= end) return 0;
	if (clip.muted) return 0;

	// Volume keyframes override the static value (clip-relative track).
	const volume = animatedValueAt(clip, "volume", timelineSec);
	const duration = clipDuration(clip);
	if (duration <= 0) return Math.max(MIN_CLIP_VOLUME, Math.min(MAX_CLIP_VOLUME, volume));

	const half = duration / 2;
	const fadeIn = Math.max(0, Math.min(clip.fadeInSec ?? 0, half));
	const fadeOut = Math.max(0, Math.min(clip.fadeOutSec ?? 0, half));

	let envelope = 1;
	const sinceStart = timelineSec - start;
	const untilEnd = end - timelineSec;
	if (fadeIn > 0 && sinceStart < fadeIn) {
		envelope = Math.min(envelope, sinceStart / fadeIn);
	}
	if (fadeOut > 0 && untilEnd < fadeOut) {
		envelope = Math.min(envelope, untilEnd / fadeOut);
	}

	return Math.max(MIN_CLIP_VOLUME, Math.min(MAX_CLIP_VOLUME, volume * envelope));
}

let clipCounter = 0;

/** Stable-ish unique id for a new clip. */
export function genClipId(): string {
	clipCounter += 1;
	return `clip-${Date.now().toString(36)}-${clipCounter}`;
}

/**
 * Right edge (timeline seconds) of the last clip on a track — where a freshly
 * appended clip should land. Returns 0 for an empty track.
 */
export function trackEndSec(clips: TimelineClip[], trackIndex: number): number {
	let end = 0;
	for (const clip of clips) {
		if (clip.trackIndex !== trackIndex) continue;
		end = Math.max(end, clipEndSec(clip));
	}
	return end;
}

/**
 * Empty spans on one track, as half-open `[startSec, endSec)` ranges over
 * `[0, horizonSec)` (default: the track's own end — pass
 * {@link clipsTotalDuration} to measure against the whole timeline). An empty
 * track is one gap spanning the horizon; a contiguous track yields `[]`.
 */
export function trackGaps(
	clips: TimelineClip[],
	trackIndex: number,
	horizonSec?: number,
): Array<[number, number]> {
	const horizon = horizonSec ?? trackEndSec(clips, trackIndex);
	if (horizon <= 0) return [];
	const spans = clips
		.filter((c) => c.trackIndex === trackIndex)
		.map((c) => [c.startSec, clipEndSec(c)] as [number, number])
		.sort((a, b) => a[0] - b[0]);
	const gaps: Array<[number, number]> = [];
	let cursor = 0;
	for (const [start, end] of spans) {
		if (start > cursor) gaps.push([cursor, Math.min(start, horizon)]);
		cursor = Math.max(cursor, end);
		if (cursor >= horizon) break;
	}
	if (cursor < horizon) gaps.push([cursor, horizon]);
	return gaps;
}

/** Overall timeline length across every clip on every track. */
export function clipsTotalDuration(clips: TimelineClip[]): number {
	let end = 0;
	for (const clip of clips) end = Math.max(end, clipEndSec(clip));
	return end;
}

/** Track indices that carry picture (drive the single-source preview). */
const VIDEO_TRACK_INDICES = new Set([0, 1]);

/** A still-image clip (`kind: "image"`) — picture, but no `<video>` / audio. */
export function isImageClip(clip: Pick<TimelineClip, "kind">): boolean {
	return clip.kind === "image";
}

/**
 * A compound-clip carrier (`kind: "sequence"`) — picture windowing into a child
 * timeline. Its `sourcePath` is "" so EVERY consumer that feeds a path to a
 * `<video>` / ffmpeg / `new URL` must gate on this predicate first (the same
 * discipline image clips forced on the preview).
 */
export function isSequenceClip(clip: Pick<TimelineClip, "kind">): boolean {
	return clip.kind === "sequence";
}

/**
 * A "picture" clip that the preview/export decode loop can SOURCE from — footage
 * OR a still image on a video track. Text overlays are excluded (drawn on top),
 * and so are `kind:"sequence"` CARRIERS: they have no source file (`sourcePath`
 * ""), so wave1 never routes them into the decode loop — a carrier span renders
 * black-with-warning (flatten with `edit explode` first). (Named "video" for
 * history; images ride the same picture path, distinguished by {@link isImageClip}.)
 */
function isVideoClip(clip: TimelineClip): boolean {
	return (
		clip.kind !== "text" && clip.kind !== "sequence" && VIDEO_TRACK_INDICES.has(clip.trackIndex)
	);
}

/**
 * The video clip under the playhead, i.e. whose half-open timeline span
 * `[startSec, clipEndSec)` contains `timelineSec`. Only video tracks (0/1) are
 * considered; on overlap the topmost track wins (trackIndex 0 over 1). The end
 * boundary is exclusive, so a playhead exactly on a clip's right edge belongs to
 * the next clip (or a gap), never the one that just ended. Returns `null` for a
 * gap or empty timeline. Pure — this is the single source of truth for "which
 * source should the preview be showing right now".
 */
export function clipAtTime(clips: TimelineClip[], timelineSec: number): TimelineClip | null {
	let best: TimelineClip | null = null;
	for (const clip of clips) {
		if (!isVideoClip(clip)) continue;
		if (clip.kind === "text") continue; // overlays, not the picture
		if (timelineSec < clip.startSec || timelineSec >= clipEndSec(clip)) continue;
		if (best === null || clip.trackIndex < best.trackIndex) best = clip;
	}
	return best;
}

/**
 * The smallest video-clip `startSec` strictly greater than `timelineSec`, used to
 * skip a gap (or hop to the next clip) during sequence playback. Returns `null`
 * when nothing starts later — i.e. the playhead is at/after the last clip.
 */
/**
 * Every VIDEO clip visible at an absolute timeline time, stacked for
 * compositing: bottom layer first, track 0 LAST (track 0 renders on top —
 * same priority {@link clipAtTime} uses to pick the single top clip). Text
 * clips and audio lanes are excluded.
 */
export function videoClipsAt(clips: TimelineClip[], timelineSec: number): TimelineClip[] {
	return clips
		.filter((c) => isVideoClip(c) && timelineSec >= c.startSec && timelineSec < clipEndSec(c))
		.sort((a, b) => b.trackIndex - a.trackIndex);
}

export function nextClipStart(clips: TimelineClip[], timelineSec: number): number | null {
	let next: number | null = null;
	for (const clip of clips) {
		if (!isVideoClip(clip)) continue;
		if (clip.startSec <= timelineSec) continue;
		if (next === null || clip.startSec < next) next = clip.startSec;
	}
	return next;
}

/**
 * A copy of a clip placed immediately after the original on the same track
 * (its left edge lands on the original's right edge), keeping the same source
 * window, track and audio. The copy gets a fresh id. Pure — used by the
 * "duplicate" shortcut/command.
 */
export function duplicateClip(clip: TimelineClip, makeId: () => string = genClipId): TimelineClip {
	return { ...clip, id: makeId(), startSec: clipEndSec(clip) };
}

/**
 * Shift a clip along the timeline by `deltaSec`, clamped so its left edge never
 * goes negative. Pure — the single source of truth for keyboard nudging.
 */
export function nudgeClip(clip: TimelineClip, deltaSec: number): TimelineClip {
	return { ...clip, startSec: Math.max(0, clip.startSec + deltaSec) };
}

/**
 * Clone a set of clips with fresh ids, every `startSec` shifted by `deltaSec`
 * while preserving the clips' relative offsets. The shift is clamped so the
 * earliest clip's left edge never goes below 0 (the whole set moves together).
 * Pure — the engine behind paste.
 */
export function offsetClips(
	clips: TimelineClip[],
	deltaSec: number,
	makeId: () => string = genClipId,
): TimelineClip[] {
	if (clips.length === 0) return [];
	const earliest = clips.reduce((min, c) => Math.min(min, c.startSec), Number.POSITIVE_INFINITY);
	// Never push the earliest clip before 0; the rest keep their relative spacing.
	const clampedDelta = Math.max(deltaSec, -earliest);
	return clips.map((c) => ({ ...c, id: makeId(), startSec: c.startSec + clampedDelta }));
}

/**
 * Paste a clipboard of clips so the earliest one lands at `atSec`, relative
 * offsets preserved and ids freshly minted. Returns `[]` for an empty
 * clipboard. Pure — wraps {@link offsetClips}.
 */
export function pasteClipsAt(
	clipboard: TimelineClip[],
	atSec: number,
	makeId: () => string = genClipId,
): TimelineClip[] {
	if (clipboard.length === 0) return [];
	const earliest = clipboard.reduce(
		(min, c) => Math.min(min, c.startSec),
		Number.POSITIVE_INFINITY,
	);
	return offsetClips(clipboard, atSec - earliest, makeId);
}

/**
 * Remove the clip with `clipId` and close the gap it leaves: every later clip on
 * the same track shifts left by the removed clip's duration (clamped at 0).
 * Clips before it, and clips on other tracks, are untouched. Returns the input
 * unchanged when the id isn't found. Pure — the shared engine for ripple-delete
 * (toolbar button + keyboard Shift+Delete).
 */
export function rippleDeleteClip(clips: TimelineClip[], clipId: string): TimelineClip[] {
	const target = clips.find((c) => c.id === clipId);
	if (!target) return clips;
	const gap = clipDuration(target);
	const cutEnd = clipEndSec(target);
	return clips
		.filter((c) => c.id !== clipId)
		.map((c) =>
			c.trackIndex === target.trackIndex && c.startSec >= cutEnd
				? { ...c, startSec: Math.max(0, c.startSec - gap) }
				: c,
		);
}

/**
 * Splice a clip in at a TIMELINE point, shifting later material right by the
 * new clip's timeline duration (the insert counterpart of
 * {@link rippleDeleteRanges}). A clip straddling `atSec` is split there and its
 * right half shifts — unless the cut would leave a sub-{@link MIN_CLIP_LENGTH}
 * sliver, in which case the straddler snaps whole to whichever side holds most
 * of it (content is never dropped on insert). `trackIndexes` picks which lanes
 * ripple (the new clip's own lane must be among them); the new clip lands at
 * `startSec = atSec`.
 */
export function insertClipAt(
	clips: TimelineClip[],
	newClip: TimelineClip,
	atSec: number,
	trackIndexes: Set<number>,
	makeId: () => string = genClipId,
): TimelineClip[] {
	const shift = clipDuration(newClip);
	const next: TimelineClip[] = [];
	for (const clip of clips) {
		if (!trackIndexes.has(clip.trackIndex)) {
			next.push(clip);
			continue;
		}
		const end = clipEndSec(clip);
		if (end <= atSec) {
			next.push(clip);
		} else if (clip.startSec >= atSec) {
			next.push({ ...clip, startSec: clip.startSec + shift });
		} else {
			// Straddles the insert point.
			const leftLen = atSec - clip.startSec;
			const rightLen = end - atSec;
			if (leftLen < MIN_CLIP_LENGTH) {
				// Too little on the left to split — the whole clip snaps to after the
				// inserted clip (shifting by `shift` alone would overlap it).
				next.push({ ...clip, startSec: atSec + shift });
			} else if (rightLen < MIN_CLIP_LENGTH) {
				// Too little on the right — the clip stays put.
				next.push(clip);
			} else {
				next.push({ ...clip, ...clipSourceWindow(clip, clip.startSec, atSec) });
				next.push(
					dropStaleWordTimings(
						{
							...clip,
							id: makeId(),
							...clipSourceWindow(clip, atSec, end),
							startSec: atSec + shift,
						},
						clip,
					),
				);
			}
		}
	}
	next.push({ ...newClip, startSec: atSec });
	return next;
}

/** Normalise ranges: drop invalid, clamp to t>=0, sort, merge overlapping/touching. */
export function normalizeTimeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
	const valid = ranges
		.filter(
			(r) =>
				Array.isArray(r) &&
				Number.isFinite(r[0]) &&
				Number.isFinite(r[1]) &&
				r[1] > r[0] &&
				r[1] > 0,
		)
		.map(([a, b]) => [Math.max(0, a), b] as [number, number])
		.sort((x, y) => x[0] - y[0]);
	const merged: Array<[number, number]> = [];
	for (const [a, b] of valid) {
		const prev = merged[merged.length - 1];
		if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
		else merged.push([a, b]);
	}
	return merged;
}

/** Result of {@link rippleDeleteRanges}. */
export interface RippleRangesResult {
	clips: TimelineClip[];
	/** Ids of clips that vanished entirely (fully inside a range, or left as sub-MIN slivers). */
	removedClipIds: string[];
	/** Total timeline seconds removed (sum of merged range lengths). */
	removedSec: number;
}

/**
 * Delete TIMELINE time ranges and close the gaps (range-level ripple — the
 * primitive under remove-words / remove-silence).
 *
 * `ranges` are half-open `[startSec, endSec)` absolute timeline windows; they
 * are normalised (merged when overlapping) first. Clips fully inside a range
 * are removed; clips straddling an edge are trimmed at source rate (speed-
 * aware); a clip spanning a whole range is split into two (the right piece
 * gets a new id via `makeId`). Everything after a range shifts left by its
 * length. Kept pieces shorter than {@link MIN_CLIP_LENGTH} are dropped and
 * reported in `removedClipIds` rather than left as unplayable slivers.
 *
 * `trackIndex` scopes both the cutting and the ripple to one lane; omitted =
 * every track (a slice of the whole timeline is removed — the talking-head
 * case, keeps lanes in sync).
 */
export function rippleDeleteRanges(
	clips: TimelineClip[],
	ranges: Array<[number, number]>,
	trackIndex?: number,
	makeId: () => string = genClipId,
): RippleRangesResult {
	const merged = normalizeTimeRanges(ranges);
	const inScope = (c: TimelineClip) => trackIndex === undefined || c.trackIndex === trackIndex;
	let current = clips;
	const removedClipIds: string[] = [];
	let removedSec = 0;

	// Back to front so earlier ranges' coordinates are unaffected by later shifts.
	for (let r = merged.length - 1; r >= 0; r--) {
		const [a, b] = merged[r] as [number, number];
		const len = b - a;
		removedSec += len;
		const next: TimelineClip[] = [];
		for (const clip of current) {
			if (!inScope(clip)) {
				next.push(clip);
				continue;
			}
			const start = clip.startSec;
			const end = clipEndSec(clip);
			if (end <= a) {
				// Entirely before the cut.
				next.push(clip);
			} else if (start >= b) {
				// Entirely after: shift left to close the gap.
				next.push({ ...clip, startSec: start - len });
			} else if (start >= a && end <= b) {
				// Swallowed whole.
				removedClipIds.push(clip.id);
			} else {
				// Straddles one or both edges: keep the piece(s) outside the range.
				// The first surviving piece inherits the clip's id; a second gets a new one.
				const pieces: TimelineClip[] = [];
				if (start < a) {
					pieces.push({ ...clip, ...clipSourceWindow(clip, start, a) });
				}
				if (end > b) {
					// The right remainder resumes where the cut closed.
					pieces.push(
						dropStaleWordTimings({ ...clip, ...clipSourceWindow(clip, b, end), startSec: a }, clip),
					);
				}
				const kept = pieces.filter((p) => clipDuration(p) >= MIN_CLIP_LENGTH);
				kept.forEach((piece, idx) => {
					next.push(idx === 0 ? { ...piece, id: clip.id } : { ...piece, id: makeId() });
				});
				if (kept.length === 0) removedClipIds.push(clip.id);
			}
		}
		current = next;
	}
	return { clips: current, removedClipIds, removedSec };
}

/**
 * Ids of every clip whose timeline span and track fall inside a marquee
 * rectangle. The marquee is `[t0, t1]` seconds × `[trackLo, trackHi]` track
 * indices; both ranges are normalised here so callers may pass the bounds in
 * any order. A clip is included when its `[startSec, clipEndSec]` span overlaps
 * the time window (inclusive — touching edges count) AND its `trackIndex` sits
 * within the inclusive track range. Pure — the engine behind marquee
 * drag-select.
 */
export function clipsInMarquee(
	clips: TimelineClip[],
	t0: number,
	t1: number,
	trackLo: number,
	trackHi: number,
): string[] {
	const lo = Math.min(t0, t1);
	const hi = Math.max(t0, t1);
	const trackMin = Math.min(trackLo, trackHi);
	const trackMax = Math.max(trackLo, trackHi);
	const out: string[] = [];
	for (const clip of clips) {
		if (clip.trackIndex < trackMin || clip.trackIndex > trackMax) continue;
		// Inclusive time overlap: clip start at/before the window's right edge and
		// clip end at/after its left edge.
		if (clip.startSec <= hi && clipEndSec(clip) >= lo) out.push(clip.id);
	}
	return out;
}

/**
 * Split a clip at an absolute timeline position into a left/right pair.
 * Returns `null` if the cut lands outside the clip (or too close to an edge to
 * leave both halves at least {@link MIN_CLIP_LENGTH} long).
 */
/**
 * Drop clip-relative `wordTimings` from a split/cut piece whose LEFT source
 * edge moved (`inSec` differs from the original) — timings are anchored to the
 * clip's left edge, so shifting content under it silently misaligns every
 * karaoke word. Pieces that keep their left edge keep their timings.
 */
function dropStaleWordTimings(piece: TimelineClip, original: TimelineClip): TimelineClip {
	if (!piece.wordTimings || piece.inSec === original.inSec) return piece;
	const next = { ...piece };
	delete next.wordTimings;
	return next;
}

export function splitClipAt(
	clip: TimelineClip,
	atSec: number,
	makeId: () => string = genClipId,
): [TimelineClip, TimelineClip] | null {
	const offset = atSec - clip.startSec;
	if (offset < MIN_CLIP_LENGTH) return null;
	if (clipDuration(clip) - offset < MIN_CLIP_LENGTH) return null;
	// clipSourceWindow mirrors for a reversed clip: the LEFT piece carries the
	// LATER source range `[cutSource, outSec)` (both halves stay reversed), so
	// playback through the cut is seamless in either direction.
	const left: TimelineClip = { ...clip, ...clipSourceWindow(clip, clip.startSec, atSec) };
	const right: TimelineClip = dropStaleWordTimings(
		{
			...clip,
			id: makeId(),
			...clipSourceWindow(clip, atSec, clipEndSec(clip)),
			startSec: clip.startSec + offset,
		},
		clip,
	);
	return [left, right];
}

/** One speed-ramp boundary: the segment STARTING at `sourceSec` plays at `speed`. */
export interface RampPoint {
	/** SOURCE seconds within the clip's `[inSec, outSec)` window, ascending. */
	sourceSec: number;
	/** Constant playback rate for the segment starting here. */
	speed: number;
}

/**
 * Expand a clip into N abutting stepped-speed segments (the engine under the
 * `rampSpeed` op — FCP "Blade Speed"). `points` are ascending SOURCE-second
 * boundaries partitioning `[inSec, outSec)`; the first must equal `inSec` and
 * each carries the constant speed of the segment it starts. Segments are laid
 * end-to-end on the TIMELINE from `clip.startSec` (each timeline length =
 * sourceLen / speed); the first segment INHERITS the clip's id, the rest mint
 * via `makeId`. Assumes validated input (the op layer rejects bad points);
 * reversed clips are rejected upstream (segment order would flip). Pure.
 */
export function rampClipSpeed(
	clip: TimelineClip,
	points: RampPoint[],
	makeId: () => string = genClipId,
): TimelineClip[] {
	const segments: TimelineClip[] = [];
	let cursorSec = clip.startSec;
	for (let k = 0; k < points.length; k++) {
		const from = (points[k] as RampPoint).sourceSec;
		const to = k + 1 < points.length ? (points[k + 1] as RampPoint).sourceSec : clip.outSec;
		const speed = (points[k] as RampPoint).speed;
		const piece: TimelineClip = {
			...clip,
			id: k === 0 ? clip.id : makeId(),
			startSec: cursorSec,
			inSec: from,
			outSec: to,
		};
		if (speed !== 1) piece.speed = speed;
		else delete piece.speed;
		segments.push(k === 0 ? piece : dropStaleWordTimings(piece, clip));
		cursorSec += (to - from) / clipSpeed(piece);
	}
	return segments;
}

/**
 * Slip a clip's SOURCE window by `bySec` SOURCE seconds (+ = show later
 * content). `startSec`, timeline duration, and speed are untouched by
 * construction — same slot, different content underneath. Returns `null` when
 * the clip has no source timeline (kind text/image) or when `inSec` would go
 * below 0. `bySec` is SOURCE time (speed does not scale it). Keyframes are
 * intentionally left in place (clip-relative animation over fixed content).
 */
export function slipClipSource(clip: TimelineClip, bySec: number): TimelineClip | null {
	if (clip.kind === "text" || clip.kind === "image") return null;
	const inSec = clip.inSec + bySec;
	if (inSec < 0) return null;
	return { ...clip, inSec, outSec: clip.outSec + bySec };
}

/**
 * Shift every clip whose `startSec >= editPointSec` by `deltaSec` (left edge
 * clamped at 0), on every track in `trackIndexes`. Half-open convention: a clip
 * starting exactly at the edit point shifts. `excludeClipId` (the clip being
 * trimmed) is never moved. Pure — the ripple engine behind
 * `trimClip{ripple:true}`; same `startSec >= E` predicate family as
 * {@link rippleDeleteClip}.
 */
export function shiftClipsAfter(
	clips: TimelineClip[],
	editPointSec: number,
	deltaSec: number,
	trackIndexes: Set<number>,
	excludeClipId?: string,
): TimelineClip[] {
	return clips.map((c) =>
		c.id !== excludeClipId && trackIndexes.has(c.trackIndex) && c.startSec >= editPointSec
			? { ...c, startSec: Math.max(0, c.startSec + deltaSec) }
			: c,
	);
}

/**
 * Source media unused beyond the clip's window: `headSec = inSec` (always
 * knowable), `tailSec = sourceDurationSec − outSec` (undefined when the media
 * duration is unknown). A negative `tailSec` means the window already over-runs
 * the media (report it, don't hide it — it freezes/blacks at export). Both are
 * SOURCE seconds. Returns `null` for clips with no source timeline (text/image).
 */
export function clipHandles(
	clip: TimelineClip,
	sourceDurationSec?: number,
): { headSec: number; tailSec?: number } | null {
	if (clip.kind === "text" || clip.kind === "image") return null;
	return {
		headSec: clip.inSec,
		...(sourceDurationSec !== undefined ? { tailSec: sourceDurationSec - clip.outSec } : {}),
	};
}

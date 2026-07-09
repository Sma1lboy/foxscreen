/**
 * Keyframe animation for clip properties — six 1-D tracks: volume, opacity,
 * scale, rotationDeg, posX, posY.
 *
 * Keyframe times are CLIP-RELATIVE timeline seconds (0 = the clip's left
 * edge), so an animation follows its clip when moved or rippled. Between two
 * keyframes the LEFT keyframe's `interp` governs the segment: "linear" lerps,
 * "hold" keeps the left value until the next keyframe, "smooth" (default)
 * eases with smoothstep. Before the first / after the last keyframe the track
 * clamps to that keyframe's value. An animated property overrides the clip's
 * static field while the track exists.
 */
import type { TimelineClip } from "./clipModel";

export type KeyframeInterp = "linear" | "hold" | "smooth";

export interface Keyframe {
	/** Clip-relative timeline seconds (>= 0). */
	t: number;
	v: number;
	/** Easing INTO the next keyframe (default "smooth"). */
	interp?: KeyframeInterp;
}

export const KEYFRAMABLE_PROPS = [
	"volume",
	"opacity",
	"scale",
	"rotationDeg",
	"posX",
	"posY",
] as const;
export type KeyframableProp = (typeof KEYFRAMABLE_PROPS)[number];

export type ClipKeyframes = Partial<Record<KeyframableProp, Keyframe[]>>;

/** Sort by time and drop duplicate times (the LAST keyframe at a time wins). */
export function normalizeKeyframes(track: Keyframe[]): Keyframe[] {
	const sorted = [...track].sort((a, b) => a.t - b.t);
	const out: Keyframe[] = [];
	for (const kf of sorted) {
		const prev = out[out.length - 1];
		if (prev && Math.abs(prev.t - kf.t) < 1e-9) out[out.length - 1] = kf;
		else out.push(kf);
	}
	return out;
}

/** Track value at a clip-relative time; `fallback` when the track is empty. */
export function keyframeValueAt(
	track: Keyframe[] | undefined,
	tSec: number,
	fallback: number,
): number {
	if (!track || track.length === 0) return fallback;
	const kfs = normalizeKeyframes(track);
	const first = kfs[0] as Keyframe;
	if (tSec <= first.t) return first.v;
	for (let i = 0; i < kfs.length - 1; i++) {
		const a = kfs[i] as Keyframe;
		const b = kfs[i + 1] as Keyframe;
		if (tSec >= b.t) continue;
		const interp = a.interp ?? "smooth";
		if (interp === "hold") return a.v;
		let u = (tSec - a.t) / (b.t - a.t);
		if (interp === "smooth") u = u * u * (3 - 2 * u);
		return a.v + (b.v - a.v) * u;
	}
	return (kfs[kfs.length - 1] as Keyframe).v;
}

/**
 * Effective animated value of a clip property at an ABSOLUTE timeline time:
 * the keyframe track when one exists, else the clip's static field, else the
 * property default. This is the single read every renderer uses.
 */
export function animatedValueAt(
	clip: TimelineClip,
	prop: KeyframableProp,
	timelineSec: number,
): number {
	const defaults: Record<KeyframableProp, number> = {
		volume: 1,
		opacity: 1,
		scale: 1,
		rotationDeg: 0,
		posX: 0,
		posY: 0,
	};
	const statics = clip[prop];
	const fallback = statics !== undefined && Number.isFinite(statics) ? statics : defaults[prop];
	return keyframeValueAt(clip.keyframes?.[prop], timelineSec - clip.startSec, fallback);
}

/** True when the clip animates any property (renderers can skip work otherwise). */
export function hasKeyframes(clip: Pick<TimelineClip, "keyframes">): boolean {
	const kfs = clip.keyframes;
	return !!kfs && KEYFRAMABLE_PROPS.some((p) => (kfs[p]?.length ?? 0) > 0);
}

/**
 * Caption-preset catalog + Motion-Graphics op-batch builders — the pure,
 * render-agnostic backing for the GUI style gallery (desktop S4). Two jobs:
 *
 *  1. `representativeSampleTime(preset, lifespanSec)` picks the clip-relative
 *     second at which a preset "reads" for a static preview card (mid-entrance
 *     for entrance/typewriter, mid-word for karaoke). The card then draws that
 *     one frame with the SAME evaluators the exporter uses
 *     (`clipBlockState` / `typewriterVisibleChars` / `wordState`), so a card is
 *     never a hand-drawn mock of an animation — it is the animation, frozen.
 *
 *  2. `motionGraphicsBatch(templateId, atSec, id?)` returns a pure
 *     {@link TimelineOp}[] placing a styled text clip (title card / lower-third
 *     / chapter page) at a playhead time. Engine-zero-coupling: the caller runs
 *     it through {@link applyTimelineOps} exactly like any other edit.
 */
import type { TimelineOp } from "./ops";
import {
	TEXT_ANIM_DEFAULT_RAMP_SEC,
	type TextAnimation,
	type TextAnimOutPreset,
	type TextAnimPreset,
} from "./textAnimation";
import type { TextStyle } from "./textModel";

/** Sample word timings (clip-relative sec) for karaoke preview cards. */
export interface SampleWord {
	text: string;
	startSec: number;
	endSec: number;
}

/** A three-word karaoke sample; the middle word is mid-reveal at the sample time. */
export const SAMPLE_KARAOKE_WORDS: readonly SampleWord[] = [
	{ text: "make", startSec: 0, endSec: 0.5 },
	{ text: "every", startSec: 0.5, endSec: 1.0 },
	{ text: "word", startSec: 1.0, endSec: 1.5 },
] as const;

const KARAOKE = new Set<TextAnimPreset>([
	"wordReveal",
	"wordPop",
	"wordCycle",
	"highlightPop",
	"highlightBlock",
]);

/**
 * Clip-relative second at which `preset` reads best on a static card, given the
 * card's `lifespanSec` window. Entrance/typewriter → mid-ramp (the transition
 * caught in motion); karaoke → mid-word on the SECOND sample word (something
 * already revealed, something highlighting, something still to come). A card
 * showcasing an EXIT (`out` set) samples mid-way through the exit window
 * instead — otherwise every out card would freeze the same entrance frame.
 * Clamped into `(0, lifespanSec)`.
 */
export function representativeSampleTime(
	preset: TextAnimPreset,
	lifespanSec: number,
	rampSec: number = TEXT_ANIM_DEFAULT_RAMP_SEC,
	out?: TextAnimOutPreset | null,
): number {
	const span = Math.max(0.01, lifespanSec);
	if (out) {
		// Exit window is the LAST ramp (clamped to half the clip, mirroring
		// clipExitState) — sit mid-fade-out so the ramp is visibly partway.
		const ramp = Math.min(rampSec, span / 2);
		return Math.max(span / 2 + 0.001, span - ramp * 0.45);
	}
	if (KARAOKE.has(preset)) {
		// Middle sample word is [0.5, 1.0); sit at 0.75s so it is mid-highlight
		// while "make" is done and "word" is pending — but never past the clip.
		return Math.min(span * 0.6, 0.75);
	}
	// Entrance / typewriter: land inside the ramp so the reveal is visibly partway.
	const ramp = Math.min(rampSec, span / 2);
	return Math.min(span - 0.001, ramp * 0.55);
}

/** Lifespan (sec) each preview card pretends its sample clip lasts. */
export const SAMPLE_LIFESPAN = 1.2;

// ---- Motion Graphics templates -------------------------------------------

export type MotionGraphicsTemplateId = "titleCard" | "lowerThird" | "chapterPage";

export const MOTION_GRAPHICS_TEMPLATES: readonly MotionGraphicsTemplateId[] = [
	"titleCard",
	"lowerThird",
	"chapterPage",
] as const;

/** Per-template default clip duration (seconds). */
const MG_DURATION: Record<MotionGraphicsTemplateId, number> = {
	titleCard: 3,
	lowerThird: 4,
	chapterPage: 2.5,
};

/**
 * The concrete text/style/animation each MG template lays down. `text` is a
 * placeholder the user edits in the inspector; styles use TextStyle defaults
 * (white fill) + a pill where the design calls for one. Pure data so a test can
 * pin every field.
 */
export function motionGraphicsSpec(templateId: MotionGraphicsTemplateId): {
	text: string;
	trackIndex: number;
	textStyle: TextStyle;
	textAnimation: TextAnimation;
	durationSec: number;
} {
	switch (templateId) {
		case "lowerThird":
			return {
				text: "Name\nRole · Company",
				trackIndex: 1,
				textStyle: {
					fontSize: 40,
					anchorV: "bottom",
					bold: true,
					backgroundColor: "#000000",
				},
				textAnimation: { preset: "slideUp", out: "slideDown" },
				durationSec: MG_DURATION.lowerThird,
			};
		case "chapterPage":
			return {
				text: "Chapter One",
				trackIndex: 1,
				textStyle: { fontSize: 96, anchorV: "center", bold: true },
				textAnimation: { preset: "fadeIn", out: "fadeOut" },
				durationSec: MG_DURATION.chapterPage,
			};
		default: // titleCard
			return {
				text: "Title",
				trackIndex: 1,
				textStyle: { fontSize: 120, anchorV: "center", bold: true },
				textAnimation: { preset: "popIn", out: "fadeOut" },
				durationSec: MG_DURATION.titleCard,
			};
	}
}

/**
 * A pure op batch placing template `templateId` at `atSec` (TIMELINE seconds).
 * Prepends as many `addTrack` ops as needed so the template's target lane
 * exists (mirrors the CLI add-captions "缺轨自动 addTrack" behaviour), then one
 * `addText` op whose animation/style come from {@link motionGraphicsSpec}. Feed
 * the result straight to {@link applyTimelineOps}.
 *
 * @param trackCount current lane count (`tracks.length`) so we only add the
 *   lanes actually missing; defaults to 0 (bare project → build up from track 0).
 * @param id pins the new clip id (deterministic for tests / undo grouping).
 */
export function motionGraphicsBatch(
	templateId: MotionGraphicsTemplateId,
	atSec: number,
	trackCount = 0,
	id?: string,
): TimelineOp[] {
	const spec = motionGraphicsSpec(templateId);
	const start = Math.max(0, atSec);
	const ops: TimelineOp[] = [];
	// addTrack appends the next lane; add until the target index is reachable.
	for (let n = Math.max(0, trackCount); n <= spec.trackIndex; n++) {
		ops.push({ op: "addTrack" });
	}
	ops.push({
		op: "addText",
		text: spec.text,
		startSec: start,
		endSec: start + spec.durationSec,
		trackIndex: spec.trackIndex,
		textStyle: spec.textStyle,
		textAnimation: spec.textAnimation,
		...(id ? { id } : {}),
	});
	return ops;
}

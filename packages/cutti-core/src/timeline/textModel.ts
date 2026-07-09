/**
 * Text/caption clips — timeline overlays drawn ON TOP of the picture.
 *
 * A text clip is a {@link TimelineClip} with `kind: "text"`: it occupies a
 * span like any clip (same startSec/duration semantics; `sourcePath` is empty,
 * the source window is just `[0, duration)`), but it is EXCLUDED from video
 * sequencing and audio — renderers draw every active text clip over the frame,
 * so text needs no cross-track video compositing.
 *
 * Position reuses the clip transform (`posX`/`posY` offsets in output pixels,
 * `opacity`); `textStyle.anchorV` picks the vertical band the block starts
 * from (captions default "bottom" = lower third) so placement doesn't depend
 * on knowing the canvas size at edit time.
 */
import type { TimelineClip } from "./clipModel";

/** Styling for a text clip; every field optional (see {@link textStyleOf} for defaults). */
export interface TextStyle {
	/** Font size in output pixels at 1080p canvas height; scales with the canvas. */
	fontSize?: number;
	/** Fill colour, CSS hex (default "#FFFFFF"). */
	color?: string;
	/** Optional pill behind the text, CSS hex or rgba() (default none). */
	backgroundColor?: string;
	/** Vertical band the text block anchors to (default "bottom"). */
	anchorV?: "top" | "center" | "bottom";
	bold?: boolean;
	italic?: boolean;
	/** CSS font family (default "sans-serif"). */
	fontFamily?: string;
}

/** {@link TextStyle} with every field defaulted. */
export interface ResolvedTextStyle {
	fontSize: number;
	color: string;
	backgroundColor: string | null;
	anchorV: "top" | "center" | "bottom";
	bold: boolean;
	italic: boolean;
	fontFamily: string;
}

/** Reference canvas height {@link TextStyle.fontSize} is expressed against. */
export const TEXT_REFERENCE_HEIGHT = 1080;

export function isTextClip(clip: Pick<TimelineClip, "kind">): boolean {
	return clip.kind === "text";
}

/** Defaulted + sanitised style for rendering. */
export function textStyleOf(clip: Pick<TimelineClip, "textStyle">): ResolvedTextStyle {
	const s = clip.textStyle ?? {};
	const size = s.fontSize;
	return {
		fontSize: size !== undefined && Number.isFinite(size) && size > 0 ? size : 48,
		color: s.color || "#FFFFFF",
		backgroundColor: s.backgroundColor || null,
		anchorV: s.anchorV === "top" || s.anchorV === "center" ? s.anchorV : "bottom",
		bold: Boolean(s.bold),
		italic: Boolean(s.italic),
		fontFamily: s.fontFamily || "sans-serif",
	};
}

/**
 * The text clips visible at an absolute timeline time (half-open spans),
 * bottom lane first so higher lanes draw later = on top.
 */
export function activeTextClips(clips: TimelineClip[], timelineSec: number): TimelineClip[] {
	return clips
		.filter(
			(c) =>
				isTextClip(c) &&
				timelineSec >= c.startSec &&
				timelineSec < c.startSec + Math.max(0, c.outSec - c.inSec),
		)
		.sort((a, b) => a.trackIndex - b.trackIndex);
}

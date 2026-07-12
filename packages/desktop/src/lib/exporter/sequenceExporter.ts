/**
 * Renders the clip-based timeline as a single output video by *sequencing* the
 * top video track's clips (with trims + per-clip audio gain), instead of the
 * legacy single-source export. This is the clip-timeline counterpart to
 * {@link VideoExporter}: same WebCodecs encoder + mediabunny muxer + export
 * dialog settings, but the frame/audio source is a {@link TimelineRenderPlan}.
 *
 * Pipeline per export:
 *  - {@link buildTimelineRenderPlan} flattens the clips into ordered segments.
 *  - VIDEO: for each segment, decode the clip's `[sourceStartSec, sourceEndSec]`
 *    window (via {@link StreamingVideoDecoder}, keeping only that range), draw it
 *    "contain"-scaled onto a black compositor canvas, and encode exactly the
 *    segment's frame count so the output tiles to `totalFrames` with no drift.
 *    Gaps render black frames.
 *  - AUDIO: an OfflineAudioContext mixdown places each clip's source audio at its
 *    timeline position, scaled per-sample by the active clip's gain envelope
 *    ({@link planAudioGainAt} → volume/mute/fade), then re-encodes via WebCodecs.
 *
 * Crossfade transitions over same-track clip overlaps ARE supported: within an
 * active transition window the compositor decodes both clips and alpha-blends them
 * (outgoing fades out, incoming fades in). Audio stays a single-source mixdown for
 * the MVP. Cross-track compositing IS supported: when several video clips are
 * active in a span, every layer draws bottom-to-top (track 0 on top) via
 * lockstep FramePump streams. Remaining limits: no per-clip openscreen effects
 * (zoom/padding/wallpaper/cursor) — those remain on the legacy single-source path.
 */

import {
	activeTextClips,
	animatedValueAt,
	clipBlockState,
	hasKeyframes,
	isTextClip,
	KARAOKE_PRESETS,
	matchWordTimings,
	TEXT_REFERENCE_HEIGHT,
	textAnimationOf,
	textStyleOf,
	typewriterVisibleChars,
	wordState,
} from "@foxscreen/cutti-core/timeline";
import {
	buildClipCanvasFilter,
	clipColor,
	clipCompositeOperation,
	clipCrop,
	clipEffects,
	clipOpacity,
	clipSourceTimeAt,
	clipSpeed,
	clipTransform,
	hasCrop,
	isImageClip,
	type TimelineClip,
	videoClipsAt,
} from "@/components/video-editor/timeline/clipModel";
import type { TimelineTrack } from "@/components/video-editor/timeline/trackModel";
import {
	type ActiveTransition,
	activeTransitions,
	type Transition,
	transitionDraw,
	transitionKind,
} from "@/components/video-editor/timeline/transitionModel";
import type { TrimRegion } from "@/components/video-editor/types";
import { getPlatform } from "@/utils/platformUtils";
import {
	buildTimelineRenderPlan,
	planAudioGainAt,
	type RenderSegment,
	segmentFrameCount,
	type TimelineRenderPlan,
} from "../timelineRender";
import { AudioProcessor } from "./audioEncoder";
import { VideoMuxer } from "./muxer";
import { loadFileAsArrayBuffer, StreamingVideoDecoder } from "./streamingDecoder";
import type { ExportConfig, ExportProgress, ExportResult } from "./types";

const ENCODER_FLUSH_TIMEOUT_MS = 20_000;
const AUDIO_SAMPLE_RATE = 48_000;
const AUDIO_CHANNELS = 2;
const AUDIO_ENCODE_CHUNK_FRAMES = 1024;

/** Resolves a clip's source path to the URL form the decoders/loaders accept. */
export type SourceUrlResolver = (clip: TimelineClip) => string;

export interface SequenceVideoExporterConfig extends ExportConfig {
	/** The timeline to render (top video track is sequenced). */
	clips: TimelineClip[];
	/**
	 * Per-track lane state (mute/solo/lock). Optional: when supplied the audio
	 * mixdown gates each clip by its lane's audibility; omitting it keeps every
	 * lane audible (legacy behaviour).
	 */
	tracks?: TimelineTrack[];
	/**
	 * Crossfade transitions over same-track clip overlaps. Within an active
	 * transition's window the exporter draws BOTH clips alpha-blended (outgoing
	 * fades out, incoming fades in); outside, behaviour is unchanged. Inert
	 * transitions (clips gone / no longer overlapping) are ignored.
	 */
	transitions?: Transition[];
	/** Maps a clip to a readable source URL (e.g. `toFileUrl(clip.sourcePath)`). */
	resolveSourceUrl: SourceUrlResolver;
	onProgress?: (progress: ExportProgress) => void;
}

interface DecodedAudio {
	sampleRate: number;
	channels: Float32Array[];
	durationSec: number;
}

/** Black RGBA frame used to render gaps and pad short segments. */
function clearToBlack(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D) {
	ctx.fillStyle = "black";
	ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
}

/**
 * "contain"-fit a clip's source frame, then apply its v2 visual adjustments
 * (Properties/Color inspector tabs): transform (translate + scale + rotate about
 * the canvas centre), layer `opacity`, `blendMode`, and the colour-grade `filter`.
 * The black background is cleared first and is UNAFFECTED by the clip's
 * alpha/filter/composite — those shape only the drawn frame. Defaults are no-ops,
 * so an untouched clip renders as a plain centered "contain" fit on black.
 *
 * The live Pixi preview (VideoPlayback.applyClipVisuals) mirrors these from the
 * same clipModel helpers (colour via clipColorMatrix, the ColorMatrixFilter
 * twin of buildClipCanvasFilter). Crossfade transitions remain export-only.
 */
/**
 * Draw ONE clip layer (a decoded frame or bitmap) WITHOUT clearing first — the
 * unit the cross-track compositor stacks bottom-to-top. Same transform/crop/
 * flip/opacity/blend/colour pipeline as the single-clip path.
 */
function drawClipLayer(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	frame: VideoFrame | ImageBitmap,
	outWidth: number,
	outHeight: number,
	baseClip: TimelineClip,
	timelineSec?: number,
) {
	// Keyframed properties override statics per frame; identity when unanimated.
	const clip =
		timelineSec !== undefined && hasKeyframes(baseClip)
			? {
					...baseClip,
					posX: animatedValueAt(baseClip, "posX", timelineSec),
					posY: animatedValueAt(baseClip, "posY", timelineSec),
					scale: animatedValueAt(baseClip, "scale", timelineSec),
					rotationDeg: animatedValueAt(baseClip, "rotationDeg", timelineSec),
					opacity: animatedValueAt(baseClip, "opacity", timelineSec),
				}
			: baseClip;
	const isBitmap = typeof (frame as ImageBitmap).width === "number";
	const srcW = isBitmap
		? (frame as ImageBitmap).width
		: (frame as VideoFrame).displayWidth || (frame as VideoFrame).codedWidth;
	const srcH = isBitmap
		? (frame as ImageBitmap).height
		: (frame as VideoFrame).displayHeight || (frame as VideoFrame).codedHeight;
	if (srcW <= 0 || srcH <= 0) return;
	const baseScale = Math.min(outWidth / srcW, outHeight / srcH);
	const drawW = srcW * baseScale;
	const drawH = srcH * baseScale;
	const { tx, ty, scale, rotateRad } = clipTransform(clip);
	const fx = clipEffects(clip);
	ctx.save();
	ctx.globalAlpha = clipOpacity(clip);
	ctx.globalCompositeOperation = clipCompositeOperation(clip);
	const colorFilter = buildClipCanvasFilter(clipColor(clip));
	ctx.filter =
		fx.blur > 0
			? `${colorFilter === "none" ? "" : `${colorFilter} `}blur(${fx.blur.toFixed(1)}px)`
			: colorFilter;
	ctx.translate(outWidth / 2 + tx, outHeight / 2 + ty);
	ctx.rotate(rotateRad);
	// Flip mirrors the (possibly cropped) picture around the clip's own centre.
	ctx.scale(scale * (clip.flipH ? -1 : 1), scale * (clip.flipV ? -1 : 1));
	const crop = clipCrop(clip);
	if (hasCrop(crop)) {
		// Crop trims the source; the surviving region keeps its natural place in
		// the contain-fit frame (no re-fit), mirroring palmier's crop semantics.
		const sx = srcW * crop.left;
		const sy = srcH * crop.top;
		const sw = srcW * (1 - crop.left - crop.right);
		const sh = srcH * (1 - crop.top - crop.bottom);
		ctx.drawImage(
			frame,
			sx,
			sy,
			sw,
			sh,
			-drawW / 2 + drawW * crop.left,
			-drawH / 2 + drawH * crop.top,
			drawW * (sw / srcW),
			drawH * (sh / srcH),
		);
	} else {
		ctx.drawImage(frame, -drawW / 2, -drawH / 2, drawW, drawH);
	}
	if (fx.vignette > 0 || fx.grain > 0) {
		ctx.filter = "none";
		ctx.globalCompositeOperation = "source-over";
		if (fx.vignette > 0) {
			// Darkened corners over the drawn frame (still in the clip's local space).
			const rInner = Math.min(drawW, drawH) * 0.35;
			const rOuter = Math.sqrt(drawW * drawW + drawH * drawH) / 2;
			const grad = ctx.createRadialGradient(0, 0, rInner, 0, 0, rOuter);
			grad.addColorStop(0, "rgba(0,0,0,0)");
			grad.addColorStop(1, `rgba(0,0,0,${(fx.vignette * 0.85).toFixed(3)})`);
			ctx.fillStyle = grad;
			ctx.fillRect(-drawW / 2, -drawH / 2, drawW, drawH);
		}
		if (fx.grain > 0) {
			const pattern = ctx.createPattern(grainTile(), "repeat");
			if (pattern) {
				ctx.globalAlpha = clipOpacity(clip) * fx.grain * 0.35;
				// Shift the tile per call so the noise "boils" instead of looking
				// like a dirty lens (frame-to-frame variation via a rolling offset).
				grainPhase = (grainPhase + 37) % GRAIN_TILE_SIZE;
				ctx.translate(grainPhase, GRAIN_TILE_SIZE - grainPhase);
				ctx.fillStyle = pattern;
				ctx.fillRect(
					-drawW / 2 - grainPhase,
					-drawH / 2 - (GRAIN_TILE_SIZE - grainPhase),
					drawW + GRAIN_TILE_SIZE,
					drawH + GRAIN_TILE_SIZE,
				);
			}
		}
	}
	ctx.restore();
}

const GRAIN_TILE_SIZE = 128;
let grainCanvas: OffscreenCanvas | null = null;
let grainPhase = 0;

/** Lazily build one monochrome noise tile; tiled + offset per frame for grain. */
function grainTile(): OffscreenCanvas {
	if (grainCanvas) return grainCanvas;
	grainCanvas = new OffscreenCanvas(GRAIN_TILE_SIZE, GRAIN_TILE_SIZE);
	const gctx = grainCanvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
	const img = gctx.createImageData(GRAIN_TILE_SIZE, GRAIN_TILE_SIZE);
	for (let i = 0; i < img.data.length; i += 4) {
		const v = Math.floor(Math.random() * 256);
		img.data[i] = v;
		img.data[i + 1] = v;
		img.data[i + 2] = v;
		img.data[i + 3] = 255;
	}
	gctx.putImageData(img, 0, 0);
	return grainCanvas;
}

/**
 * "contain"-fit a pre-decoded bitmap into the output canvas at a given alpha,
 * WITHOUT clearing first (so two crossfade layers composite). Restores the
 * context's previous `globalAlpha`.
 */
function drawContainBitmap(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	bitmap: ImageBitmap,
	outWidth: number,
	outHeight: number,
	alpha: number,
	/** Horizontal offset in output pixels (for slide transitions). Defaults to 0. */
	offsetX = 0,
) {
	const srcW = bitmap.width;
	const srcH = bitmap.height;
	if (srcW <= 0 || srcH <= 0) return;
	const scale = Math.min(outWidth / srcW, outHeight / srcH);
	const drawW = srcW * scale;
	const drawH = srcH * scale;
	const dx = (outWidth - drawW) / 2 + offsetX;
	const dy = (outHeight - drawH) / 2;
	const prevAlpha = ctx.globalAlpha;
	ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
	ctx.drawImage(bitmap, dx, dy, drawW, drawH);
	ctx.globalAlpha = prevAlpha;
}

/**
 * Draw every text clip active at `timelineSec` ON TOP of whatever is on the
 * canvas (text needs no cross-track video compositing — it's painted per
 * frame). Font size is expressed against a 1080p-high canvas and scales with
 * the real output; posX/posY are output-pixel offsets from the anchor band
 * (textStyle.anchorV: top 14% / center 50% / bottom 86% of the height).
 */
function drawTextOverlays(
	ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
	clips: TimelineClip[],
	timelineSec: number,
	outWidth: number,
	outHeight: number,
) {
	const active = activeTextClips(clips, timelineSec);
	if (active.length === 0) return;
	const k = outHeight / TEXT_REFERENCE_HEIGHT;
	for (const clip of active) {
		const style = textStyleOf(clip);
		const fontSize = style.fontSize * k;
		const lineHeight = fontSize * 1.3;
		const lines = (clip.text ?? "").split("\n");
		const bandY = style.anchorV === "top" ? 0.14 : style.anchorV === "center" ? 0.5 : 0.86;
		const cx = outWidth / 2 + (clip.posX ?? 0);
		const blockCenterY = outHeight * bandY + (clip.posY ?? 0);
		const firstLineY = blockCenterY - ((lines.length - 1) * lineHeight) / 2;
		const anim = textAnimationOf(clip);
		const tRel = timelineSec - clip.startSec;
		// A text clip's on-screen lifespan is its raw window (activeTextClips
		// ignores speed — overlays have no source timeline), so animation
		// windows must use the same span, not the speed-rescaled clipDuration.
		const lifespanSec = Math.max(0, clip.outSec - clip.inSec);
		ctx.save();
		ctx.globalAlpha = clipOpacity(clip);
		ctx.globalCompositeOperation = "source-over";
		ctx.filter = "none";
		ctx.font = `${style.italic ? "italic " : ""}${style.bold ? "bold " : ""}${fontSize}px ${style.fontFamily}`;
		ctx.textAlign = "center";
		ctx.textBaseline = "middle";
		if (anim) {
			// Entrance × exit ramps: fade/scale/slide the WHOLE block about its
			// centre (entrance is identity for karaoke/typewriter presets, the exit
			// applies to every preset — the pure evaluator decides; windows are
			// clamped so they never cross the clip midpoint).
			const block = clipBlockState(anim, tRel, lifespanSec);
			ctx.globalAlpha *= block.opacity;
			if (block.scale !== 1 || block.dy !== 0) {
				ctx.translate(cx, blockCenterY + block.dy * lineHeight);
				ctx.scale(block.scale, block.scale);
				ctx.translate(-cx, -blockCenterY);
			}
		}
		if (anim?.preset === "typewriter") {
			// Per-character progressive reveal: draw each line's revealed prefix
			// left-anchored at the FULL line's start so text doesn't recenter as it
			// types; the background pill stays full-size for a stable backdrop.
			// ponytail: measureText per line per frame; cache per clip if profiling shows it.
			const totalChars = lines.reduce((n, l) => n + l.length, 0);
			const shown = typewriterVisibleChars(anim, totalChars, tRel, lifespanSec);
			let taken = 0;
			lines.forEach((line, idx) => {
				const y = firstLineY + idx * lineHeight;
				const part = line.slice(0, Math.max(0, Math.min(line.length, shown - taken)));
				taken += line.length;
				const fullW = ctx.measureText(line).width;
				if (style.backgroundColor) {
					const padX = fontSize * 0.4;
					const padY = fontSize * 0.1;
					ctx.fillStyle = style.backgroundColor;
					ctx.fillRect(
						cx - fullW / 2 - padX,
						y - lineHeight / 2 - padY,
						fullW + padX * 2,
						lineHeight + padY * 2,
					);
				}
				if (part.length > 0) {
					const prevAlign = ctx.textAlign;
					ctx.textAlign = "left";
					ctx.fillStyle = style.color;
					ctx.fillText(part, cx - fullW / 2, y);
					ctx.textAlign = prevAlign;
				}
			});
			ctx.restore();
			continue;
		}
		// Karaoke = per-word draw pass; without wordTimings it degrades to the
		// plain line path (karaokeMissingTimings — warned at edit time).
		const karaoke =
			anim && KARAOKE_PRESETS.has(anim.preset) && clip.wordTimings && clip.wordTimings.length > 0;
		if (!karaoke) {
			lines.forEach((line, idx) => {
				const y = firstLineY + idx * lineHeight;
				if (style.backgroundColor) {
					const w = ctx.measureText(line).width;
					const padX = fontSize * 0.4;
					const padY = fontSize * 0.1;
					ctx.fillStyle = style.backgroundColor;
					ctx.fillRect(
						cx - w / 2 - padX,
						y - lineHeight / 2 - padY,
						w + padX * 2,
						lineHeight + padY * 2,
					);
				}
				ctx.fillStyle = style.color;
				ctx.fillText(line, cx, y);
			});
			ctx.restore();
			continue;
		}
		// ponytail: measureText per word per frame; cache per clip if profiling shows it.
		const lineWords = lines.map((line) => line.split(/\s+/).filter(Boolean));
		const timings = matchWordTimings(lineWords.flat(), clip.wordTimings ?? []);
		let wordBase = 0;
		lineWords.forEach((words, idx) => {
			const y = firstLineY + idx * lineHeight;
			if (words.length === 0) return;
			if (style.backgroundColor) {
				const w = ctx.measureText(lines[idx] ?? "").width;
				const padX = fontSize * 0.4;
				const padY = fontSize * 0.1;
				ctx.fillStyle = style.backgroundColor;
				ctx.fillRect(
					cx - w / 2 - padX,
					y - lineHeight / 2 - padY,
					w + padX * 2,
					lineHeight + padY * 2,
				);
			}
			const spaceW = ctx.measureText(" ").width;
			const widths = words.map((w) => ctx.measureText(w).width);
			const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * (words.length - 1);
			let x = cx - totalW / 2;
			words.forEach((word, n) => {
				const w = widths[n];
				const timing = timings[wordBase + n];
				// A layout word with no surviving timing (it was cut from the edit)
				// draws fully-on — the pure evaluator handles everything timed.
				const st = timing
					? wordState(anim, timing, tRel, style.color)
					: { visible: true, opacity: 1, scale: 1, dy: 0, color: style.color, bgColor: null };
				if (st.visible && st.opacity > 0) {
					const wcx = x + w / 2;
					ctx.save();
					ctx.globalAlpha *= st.opacity;
					if (st.scale !== 1 || st.dy !== 0) {
						ctx.translate(wcx, y + st.dy * lineHeight);
						ctx.scale(st.scale, st.scale);
						ctx.translate(-wcx, -y);
					}
					if (st.bgColor) {
						const padX = fontSize * 0.18;
						ctx.fillStyle = st.bgColor;
						ctx.fillRect(wcx - w / 2 - padX, y - lineHeight / 2, w + padX * 2, lineHeight);
					}
					ctx.fillStyle = st.color;
					ctx.fillText(word, wcx, y);
					ctx.restore();
				}
				x += w + spaceW;
			});
			wordBase += words.length;
		});
		ctx.restore();
	}
}

/**
 * Pull-based frame stream for ONE clip's source window, decoded at the output
 * frame rate. `StreamingVideoDecoder.decodeAll` awaits its onFrame callback,
 * so holding that promise until the consumer takes the frame gives natural
 * backpressure — the cross-track compositor can pull several clips in
 * lockstep with O(1) frames in memory (vs buffering a whole window to
 * bitmaps, which the short crossfade path can afford but long PIP overlaps
 * cannot).
 */
class FramePump {
	private queued: VideoFrame | null = null;
	private release: (() => void) | null = null;
	private taker: ((f: VideoFrame | null) => void) | null = null;
	private ended = false;
	private closed = false;

	/** Reversed clips buffer the decoded window, then emit it back-to-front. */
	private reverseBuffer: VideoFrame[] | null = null;

	constructor(
		url: string,
		sourceStartSec: number,
		sourceEndSec: number,
		frameRate: number,
		onWarning: (message: string) => void,
		reversed = false,
	) {
		// A reversed clip's clipSourceTimeAt returns start > end; normalise the
		// decode window and mark it so frames emit back-to-front (bounded buffer —
		// forward clips stay O(1) streaming).
		const sourceLo = Math.min(sourceStartSec, sourceEndSec);
		const sourceHi = Math.max(sourceStartSec, sourceEndSec);
		if (reversed) this.reverseBuffer = [];
		void (async () => {
			const decoder = new StreamingVideoDecoder();
			try {
				const info = await decoder.loadMetadata(url);
				const sourceStart = Math.max(0, sourceLo);
				const sourceEnd = Math.min(info.duration, sourceHi);
				const trimRegions: TrimRegion[] = [];
				if (sourceStart > 0.0001) {
					trimRegions.push({ id: "head", startMs: 0, endMs: sourceStart * 1000 });
				}
				if (sourceEnd < info.duration - 0.0001) {
					trimRegions.push({ id: "tail", startMs: sourceEnd * 1000, endMs: info.duration * 1000 });
				}
				await decoder.decodeAll(
					frameRate,
					trimRegions.length > 0 ? trimRegions : undefined,
					undefined,
					(frame) => this.push(frame),
					onWarning,
				);
			} catch (error) {
				onWarning(
					`Layer failed to decode (${error instanceof Error ? error.message : String(error)}); rendered without it.`,
				);
			} finally {
				this.finish();
				try {
					decoder.destroy();
				} catch {
					/* already disposed */
				}
			}
		})();
	}

	/** Producer side: park the frame until the consumer takes it. */
	private push(frame: VideoFrame): Promise<void> {
		if (this.closed) {
			frame.close();
			return Promise.resolve();
		}
		// Reversed: collect the whole window; it's emitted back-to-front at finish.
		if (this.reverseBuffer) {
			this.reverseBuffer.push(frame);
			return Promise.resolve();
		}
		if (this.taker) {
			const take = this.taker;
			this.taker = null;
			take(frame);
			return Promise.resolve();
		}
		this.queued = frame;
		return new Promise<void>((resolve) => {
			this.release = resolve;
		});
	}

	private finish(): void {
		// Reversed: hand the buffered frames to the consumer newest-first.
		if (this.reverseBuffer) {
			this.reverseBuffer.reverse();
		}
		this.ended = true;
		if (this.taker) {
			const take = this.taker;
			this.taker = null;
			take(this.reverseBuffer?.shift() ?? null);
		}
	}

	/** Next decoded frame (caller owns/closes it), or null at end of window. */
	next(): Promise<VideoFrame | null> {
		// Reversed window: nothing is emitted until the whole window is decoded and
		// finish() has reversed the buffer; then it drains newest-first.
		if (this.reverseBuffer) {
			if (this.closed) return Promise.resolve(null);
			if (this.ended) return Promise.resolve(this.reverseBuffer.shift() ?? null);
			return new Promise((resolve) => {
				this.taker = resolve;
			});
		}
		if (this.queued) {
			const frame = this.queued;
			this.queued = null;
			this.release?.();
			this.release = null;
			return Promise.resolve(frame);
		}
		if (this.ended || this.closed) return Promise.resolve(null);
		return new Promise((resolve) => {
			this.taker = resolve;
		});
	}

	/** Stop consuming: discard anything parked and let the producer drain. */
	close(): void {
		this.closed = true;
		this.queued?.close();
		this.queued = null;
		if (this.reverseBuffer) {
			for (const f of this.reverseBuffer) f.close();
			this.reverseBuffer = [];
		}
		this.release?.();
		this.release = null;
		if (this.taker) {
			const take = this.taker;
			this.taker = null;
			take(null);
		}
	}
}

export class SequenceVideoExporter {
	private config: SequenceVideoExporterConfig;
	private plan: TimelineRenderPlan;
	private encoder: VideoEncoder | null = null;
	private muxer: VideoMuxer | null = null;
	private activeDecoder: StreamingVideoDecoder | null = null;
	private cancelled = false;
	private muxingPromises: Promise<void>[] = [];
	private chunkCount = 0;
	private videoDescription: Uint8Array | undefined;
	private videoColorSpace: VideoColorSpaceInit | undefined;
	private fatalEncoderError: Error | null = null;
	/** Decoded source audio, cached by source URL (one decode per unique file). */
	private audioCache = new Map<string, DecodedAudio | null>();
	/** Decoded still-image bitmaps, cached by source URL (one decode per unique file). */
	private imageCache = new Map<string, ImageBitmap | null>();
	/** Live crossfade transitions resolved against the clips (inert ones dropped). */
	private activeTransitions: ActiveTransition[];

	constructor(config: SequenceVideoExporterConfig) {
		this.config = config;
		this.plan = buildTimelineRenderPlan(config.clips, config.frameRate);
		this.activeTransitions = activeTransitions(config.transitions ?? [], config.clips);
	}

	/**
	 * The active transition that fully contains a render segment's span on the same
	 * track, or `null`. Render-plan boundaries fall on every clip edge, so the
	 * overlap window `[max(start), min(end)]` always tiles into whole segments —
	 * each lies entirely inside (or entirely outside) a transition window.
	 */
	private transitionForSegment(segment: RenderSegment): ActiveTransition | null {
		if (this.activeTransitions.length === 0 || !segment.clip) return null;
		const EPS = 1e-6;
		const mid = (segment.startSec + segment.endSec) / 2;
		for (const active of this.activeTransitions) {
			if (active.window.startSec - EPS <= mid && mid <= active.window.endSec + EPS) {
				// Confirm this segment belongs to the transition's overlapping pair.
				if (segment.clip.id === active.from.id || segment.clip.id === active.to.id) {
					return active;
				}
			}
		}
		return null;
	}

	cancel(): void {
		this.cancelled = true;
		this.activeDecoder?.cancel();
	}

	async export(): Promise<ExportResult> {
		if (this.plan.segments.length === 0 || this.plan.totalFrames <= 0) {
			return { success: false, error: "Timeline has no clips to export" };
		}

		const warnings: string[] = [];
		const onWarning = (message: string) => warnings.push(message);

		// Compound-clip carriers have no source file: wave1 renders their span
		// black (they're excluded from the picture path by isVideoClip). Warn once
		// per carrier so the loss is never silent (flatten with `edit explode`).
		for (const c of this.config.clips) {
			if (c.kind === "sequence") {
				onWarning(
					`sequence clip "${c.name}" not composited in export yet — flatten with "edit explode" first`,
				);
			}
		}

		try {
			const platform = await getPlatform();

			// Build the audio mixdown first so the muxer can be configured with/without
			// an audio track up front, and so audio failures degrade to video-only.
			const audioMix = await this.buildAudioMix(onWarning);
			const audioCodec = audioMix
				? await AudioProcessor.selectSupportedExportCodec(
						audioMix.sampleRate,
						audioMix.numberOfChannels,
					)
				: null;
			const hasAudio = Boolean(audioMix && audioCodec);

			await this.initializeEncoder();
			const muxer = new VideoMuxer(this.config, hasAudio, audioCodec?.muxerCodec);
			this.muxer = muxer;
			await muxer.initialize();

			const canvas =
				typeof OffscreenCanvas !== "undefined"
					? new OffscreenCanvas(this.config.width, this.config.height)
					: Object.assign(document.createElement("canvas"), {
							width: this.config.width,
							height: this.config.height,
						});
			const ctx = (canvas as HTMLCanvasElement | OffscreenCanvas).getContext("2d") as
				| CanvasRenderingContext2D
				| OffscreenCanvasRenderingContext2D
				| null;
			if (!ctx) throw new Error("Failed to create 2D compositor context");

			const frameDurationUs = 1_000_000 / this.config.frameRate;
			let globalFrame = 0;

			const encodeCanvasFrame = async () => {
				const timestamp = globalFrame * frameDurationUs;
				const exportFrame = this.canvasToVideoFrame(
					canvas as HTMLCanvasElement | OffscreenCanvas,
					ctx,
					timestamp,
					frameDurationUs,
					platform,
				);
				await this.waitForEncoderCapacity();
				if (this.encoder && this.encoder.state === "configured") {
					this.encoder.encode(exportFrame, { keyFrame: globalFrame % 150 === 0 });
				}
				exportFrame.close();
				globalFrame++;
				this.reportProgress({
					currentFrame: globalFrame,
					totalFrames: this.plan.totalFrames,
					percentage: (globalFrame / this.plan.totalFrames) * 100,
					estimatedTimeRemaining: 0,
				});
			};

			for (const segment of this.plan.segments) {
				if (this.cancelled) return { success: false, error: "Export cancelled" };
				if (this.fatalEncoderError) throw this.fatalEncoderError;

				const expected = segmentFrameCount(segment);
				if (expected <= 0) continue;
				let emitted = 0;

				const transition = this.transitionForSegment(segment);
				if (transition) {
					emitted = await this.renderTransitionSegment(
						segment,
						transition,
						expected,
						ctx,
						encodeCanvasFrame,
						onWarning,
					);
				} else if (segment.clip) {
					const segmentClip = segment.clip;
					// Layers under the top clip (constant within a segment — plan
					// boundaries include every video clip edge). Bottom-first.
					const underlays = videoClipsAt(
						this.config.clips,
						segment.startSec + Math.min(1e-6, (segment.endSec - segment.startSec) / 2),
					).filter((c) => c.id !== segmentClip.id);
					if (isImageClip(segmentClip) && underlays.length === 0) {
						// A lone still image: draw its bitmap for every frame in the span
						// (no source to decode). Transform/crop/colour/effects + text apply.
						const bitmap = await this.loadImageBitmap(segmentClip, onWarning);
						while (emitted < expected && !this.cancelled) {
							if (this.fatalEncoderError) throw this.fatalEncoderError;
							clearToBlack(ctx);
							const frameSec = (segment.startFrame + emitted) / this.config.frameRate;
							if (bitmap) {
								drawClipLayer(
									ctx,
									bitmap,
									this.config.width,
									this.config.height,
									segmentClip,
									frameSec,
								);
							}
							drawTextOverlays(
								ctx,
								this.config.clips,
								frameSec,
								this.config.width,
								this.config.height,
							);
							await encodeCanvasFrame();
							emitted++;
						}
					} else if (underlays.length > 0) {
						emitted = await this.renderCompositedSegment(
							segment,
							underlays,
							expected,
							ctx,
							encodeCanvasFrame,
							onWarning,
						);
					} else {
						// The decoder delivers the SOURCE window at the output frame rate; the
						// clip's speed decides how source frames map to output frames — output
						// frame i shows source frame floor(i × speed), so >1 skips source
						// frames and <1 repeats them (frame-hold slow motion).
						const speed = clipSpeed(segmentClip);
						let delivered = 0;
						await this.decodeSegment(
							segment,
							async (frame) => {
								if (emitted >= expected || this.cancelled) {
									frame.close();
									return;
								}
								try {
									while (emitted < expected && Math.floor(emitted * speed) <= delivered) {
										// Apply the clip's v2 transform/composite/colour (no-op at defaults).
										// Crossfade segments keep their own dual-clip alpha blend above.
										clearToBlack(ctx);
										drawClipLayer(
											ctx,
											frame,
											this.config.width,
											this.config.height,
											segmentClip,
											(segment.startFrame + emitted) / this.config.frameRate,
										);
										drawTextOverlays(
											ctx,
											this.config.clips,
											(segment.startFrame + emitted) / this.config.frameRate,
											this.config.width,
											this.config.height,
										);
										await encodeCanvasFrame();
										emitted++;
									}
								} finally {
									frame.close();
									delivered++;
								}
							},
							onWarning,
						);
					}
				}

				// Pad (or fully fill a gap) with the last drawn content / black so the
				// segment contributes exactly its planned frame count. Gap frames redraw
				// text overlays per frame (their windows can start/end mid-gap); padding
				// a short decode keeps the last frame's baked overlay (sub-second case).
				const overlayGap = segment.clip === null && this.config.clips.some(isTextClip);
				if (emitted === 0) clearToBlack(ctx);
				while (emitted < expected && !this.cancelled) {
					if (overlayGap) {
						clearToBlack(ctx);
						drawTextOverlays(
							ctx,
							this.config.clips,
							(segment.startFrame + emitted) / this.config.frameRate,
							this.config.width,
							this.config.height,
						);
					}
					await encodeCanvasFrame();
					emitted++;
				}
			}

			if (this.cancelled) return { success: false, error: "Export cancelled" };
			if (this.fatalEncoderError) throw this.fatalEncoderError;

			if (this.encoder && this.encoder.state === "configured") {
				await this.withTimeout(
					this.encoder.flush(),
					ENCODER_FLUSH_TIMEOUT_MS,
					"The video encoder stopped responding while finalizing the export.",
				);
			}
			await Promise.all(this.muxingPromises);

			this.reportProgress({
				currentFrame: this.plan.totalFrames,
				totalFrames: this.plan.totalFrames,
				percentage: 100,
				estimatedTimeRemaining: 0,
				phase: "finalizing",
			});

			if (hasAudio && audioMix && audioCodec && !this.cancelled) {
				await this.encodeAudioMix(muxer, audioMix, audioCodec);
			}

			const blob = await muxer.finalize();
			return { success: true, blob, warnings: warnings.length > 0 ? warnings : undefined };
		} catch (error) {
			if (this.cancelled) return { success: false, error: "Export cancelled" };
			const message = error instanceof Error ? error.message : String(error);
			return { success: false, error: message };
		} finally {
			this.cleanup();
		}
	}

	/**
	 * Render one segment with cross-track compositing: every video clip active
	 * in the span draws bottom-to-top (track 0 last = on top) through the same
	 * drawClipLayer pipeline, each layer pulled from its own FramePump in
	 * lockstep (speed-aware frame stepping, last frame held past a short
	 * decode). Text overlays and the frame encode happen per output frame.
	 */
	private async renderCompositedSegment(
		segment: RenderSegment,
		underlays: TimelineClip[],
		expected: number,
		ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
		encodeCanvasFrame: () => Promise<void>,
		onWarning: (message: string) => void,
	): Promise<number> {
		const top = segment.clip as TimelineClip;
		const layers = [...underlays, top]; // draw order: bottom → top
		// A still-image layer has no source to decode: pre-load its bitmap and hold it
		// for the whole segment. Video layers pull frames from a FramePump in lockstep.
		const pumps = layers.map((clip) =>
			isImageClip(clip)
				? null
				: new FramePump(
						this.config.resolveSourceUrl(clip),
						clipSourceTimeAt(clip, segment.startSec),
						clipSourceTimeAt(clip, segment.endSec),
						this.config.frameRate,
						onWarning,
						clip.reversed === true,
					),
		);
		const imageBitmaps = await Promise.all(
			layers.map((clip) => (isImageClip(clip) ? this.loadImageBitmap(clip, onWarning) : null)),
		);
		const held: (VideoFrame | ImageBitmap | null)[] = layers.map((_, i) => imageBitmaps[i]);
		const delivered: number[] = layers.map(() => 0);
		let emitted = 0;
		try {
			while (emitted < expected && !this.cancelled) {
				if (this.fatalEncoderError) throw this.fatalEncoderError;
				for (let i = 0; i < layers.length; i++) {
					const pump = pumps[i];
					if (!pump) continue; // image layer: bitmap is already held, never advances
					const want = Math.floor(emitted * clipSpeed(layers[i]));
					while (delivered[i] <= want) {
						const frame = await pump.next();
						if (!frame) break; // window exhausted → hold the last frame
						(held[i] as VideoFrame | null)?.close();
						held[i] = frame;
						delivered[i]++;
					}
				}
				clearToBlack(ctx);
				const frameSec = (segment.startFrame + emitted) / this.config.frameRate;
				for (let i = 0; i < layers.length; i++) {
					const frame = held[i];
					if (frame) {
						drawClipLayer(ctx, frame, this.config.width, this.config.height, layers[i], frameSec);
					}
				}
				drawTextOverlays(
					ctx,
					this.config.clips,
					(segment.startFrame + emitted) / this.config.frameRate,
					this.config.width,
					this.config.height,
				);
				await encodeCanvasFrame();
				emitted++;
			}
		} finally {
			for (const pump of pumps) pump?.close();
			// Close held VIDEO frames only; cached image bitmaps are freed in cleanup().
			for (let i = 0; i < held.length; i++) {
				if (pumps[i]) (held[i] as VideoFrame | null)?.close();
			}
		}
		return emitted;
	}

	/**
	 * Decode a still image to an ImageBitmap (cached per source URL). Returns null
	 * on failure — callers render black + warn, matching the video decode path.
	 */
	private async loadImageBitmap(
		clip: TimelineClip,
		onWarning: (message: string) => void,
	): Promise<ImageBitmap | null> {
		const url = this.config.resolveSourceUrl(clip);
		const cached = this.imageCache.get(url);
		if (cached !== undefined) return cached;
		try {
			const blob = await (await fetch(url)).blob();
			const bitmap = await createImageBitmap(blob);
			this.imageCache.set(url, bitmap);
			return bitmap;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			onWarning(`Image "${clip.name}" failed to load (${message}); rendered black.`);
			this.imageCache.set(url, null);
			return null;
		}
	}

	/** Decode one segment's source window, delivering kept frames in order. */
	private async decodeSegment(
		segment: RenderSegment,
		onFrame: (frame: VideoFrame) => Promise<void>,
		onWarning: (message: string) => void,
	): Promise<void> {
		const clip = segment.clip;
		if (!clip) return;
		const url = this.config.resolveSourceUrl(clip);

		const decoder = new StreamingVideoDecoder();
		this.activeDecoder = decoder;
		try {
			const info = await decoder.loadMetadata(url);
			// Keep only [sourceStartSec, sourceEndSec] by trimming everything else away.
			const sourceStart = Math.max(0, segment.sourceStartSec);
			const sourceEnd = Math.min(info.duration, segment.sourceEndSec);
			const trimRegions: TrimRegion[] = [];
			if (sourceStart > 0.0001) {
				trimRegions.push({ id: "head", startMs: 0, endMs: sourceStart * 1000 });
			}
			if (sourceEnd < info.duration - 0.0001) {
				trimRegions.push({ id: "tail", startMs: sourceEnd * 1000, endMs: info.duration * 1000 });
			}

			await decoder.decodeAll(
				this.config.frameRate,
				trimRegions.length > 0 ? trimRegions : undefined,
				undefined,
				async (frame) => {
					await onFrame(frame);
				},
				onWarning,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			onWarning(`Clip "${clip.name}" failed to decode (${message}); rendered black.`);
		} finally {
			try {
				decoder.destroy();
			} catch {
				/* already disposed */
			}
			if (this.activeDecoder === decoder) this.activeDecoder = null;
		}
	}

	/**
	 * Render a crossfade segment: decode BOTH the outgoing and incoming clips'
	 * source windows for this span into frame bitmaps, then for each output frame
	 * draw them alpha-blended per {@link crossfadeAlpha} (outgoing 1→0, incoming
	 * 0→1 across the window). Returns the number of frames emitted (the loop always
	 * emits exactly `expected` so the segment tiles without drift; a short/failed
	 * decode repeats its last frame, or black when neither clip decoded).
	 */
	private async renderTransitionSegment(
		segment: RenderSegment,
		transition: ActiveTransition,
		expected: number,
		ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
		encodeCanvasFrame: () => Promise<void>,
		onWarning: (message: string) => void,
	): Promise<number> {
		const { from, to, window } = transition;
		const fromStart = clipSourceTimeAt(from, segment.startSec);
		const fromEnd = clipSourceTimeAt(from, segment.endSec);
		const toStart = clipSourceTimeAt(to, segment.startSec);
		const toEnd = clipSourceTimeAt(to, segment.endSec);

		const outBitmaps = await this.decodeWindowToBitmaps(
			from,
			fromStart,
			fromEnd,
			expected,
			onWarning,
		);
		const inBitmaps = await this.decodeWindowToBitmaps(to, toStart, toEnd, expected, onWarning);

		let emitted = 0;
		try {
			const kind = transitionKind(transition.transition);
			const span = window.endSec - window.startSec;
			const { width: w, height: h } = this.config;
			for (let i = 0; i < expected && !this.cancelled; i++) {
				if (this.fatalEncoderError) throw this.fatalEncoderError;
				clearToBlack(ctx);
				const timelineSec = (segment.startFrame + i) / this.config.frameRate;
				const progress = span > 0 ? (timelineSec - window.startSec) / span : 1;
				const draw = transitionDraw(kind, progress);
				const ob = outBitmaps.length > 0 ? outBitmaps[Math.min(i, outBitmaps.length - 1)] : null;
				const ib = inBitmaps.length > 0 ? inBitmaps[Math.min(i, inBitmaps.length - 1)] : null;
				const outDx = draw.slide ? draw.slide.outgoingDx * w : 0;
				const inDx = draw.slide ? draw.slide.incomingDx * w : 0;
				if (ob && draw.outgoingAlpha > 0) {
					drawContainBitmap(ctx, ob, w, h, draw.outgoingAlpha, outDx);
				}
				if (ib && draw.incomingAlpha > 0) {
					if (draw.wipe) {
						// Reveal the incoming layer only on the grown side of the sweeping edge.
						// wipe-left (edgeX=p): incoming grows from the LEFT → reveal x ≤ edge.
						// wipe-right (edgeX=1-p): incoming grows from the RIGHT → reveal x ≥ edge.
						const edge = draw.wipe.edgeX * w;
						ctx.save();
						ctx.beginPath();
						if (draw.wipe.dir === "left") ctx.rect(0, 0, edge, h);
						else ctx.rect(edge, 0, w - edge, h);
						ctx.clip();
						drawContainBitmap(ctx, ib, w, h, draw.incomingAlpha);
						ctx.restore();
					} else {
						drawContainBitmap(ctx, ib, w, h, draw.incomingAlpha, inDx);
					}
				}
				if (draw.blackAlpha && draw.blackAlpha > 0) {
					const prev = ctx.globalAlpha;
					ctx.globalAlpha = Math.max(0, Math.min(1, draw.blackAlpha));
					ctx.fillStyle = "black";
					ctx.fillRect(0, 0, w, h);
					ctx.globalAlpha = prev;
				}
				drawTextOverlays(
					ctx,
					this.config.clips,
					timelineSec,
					this.config.width,
					this.config.height,
				);
				await encodeCanvasFrame();
				emitted++;
			}
		} finally {
			for (const b of outBitmaps) b.close();
			for (const b of inBitmaps) b.close();
		}
		return emitted;
	}

	/**
	 * Decode a clip's `[sourceStartSec, sourceEndSec]` window into up to `expected`
	 * frame bitmaps (in order), trimming everything outside the window away. Used by
	 * the crossfade compositor, which needs random access to two clips' frames at
	 * once. Failures degrade to an empty array (rendered black by the caller).
	 */
	private async decodeWindowToBitmaps(
		clip: TimelineClip,
		sourceStartSec: number,
		sourceEndSec: number,
		expected: number,
		onWarning: (message: string) => void,
	): Promise<ImageBitmap[]> {
		const bitmaps: ImageBitmap[] = [];
		if (expected <= 0) return bitmaps;
		const url = this.config.resolveSourceUrl(clip);

		const decoder = new StreamingVideoDecoder();
		this.activeDecoder = decoder;
		try {
			const info = await decoder.loadMetadata(url);
			const sourceStart = Math.max(0, sourceStartSec);
			const sourceEnd = Math.min(info.duration, sourceEndSec);
			const trimRegions: TrimRegion[] = [];
			if (sourceStart > 0.0001) {
				trimRegions.push({ id: "head", startMs: 0, endMs: sourceStart * 1000 });
			}
			if (sourceEnd < info.duration - 0.0001) {
				trimRegions.push({ id: "tail", startMs: sourceEnd * 1000, endMs: info.duration * 1000 });
			}

			await decoder.decodeAll(
				this.config.frameRate,
				trimRegions.length > 0 ? trimRegions : undefined,
				undefined,
				async (frame) => {
					if (bitmaps.length >= expected || this.cancelled) {
						frame.close();
						return;
					}
					try {
						bitmaps.push(await createImageBitmap(frame));
					} catch {
						/* skip an undecodable frame */
					} finally {
						frame.close();
					}
				},
				onWarning,
			);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			onWarning(`Clip "${clip.name}" failed to decode (${message}); crossfade rendered black.`);
		} finally {
			try {
				decoder.destroy();
			} catch {
				/* already disposed */
			}
			if (this.activeDecoder === decoder) this.activeDecoder = null;
		}
		return bitmaps;
	}

	/**
	 * Build the per-sample audio mixdown for the whole timeline. Each clip's source
	 * audio is decoded once (cached by URL), placed at its timeline position, and
	 * scaled by the active clip's gain ({@link planAudioGainAt}). Returns `null`
	 * when no clip contributes any audio.
	 */
	private async buildAudioMix(
		onWarning: (message: string) => void,
	): Promise<{ sampleRate: number; numberOfChannels: number; channels: Float32Array[] } | null> {
		if (typeof OfflineAudioContext === "undefined") return null;
		const sampleRate = AUDIO_SAMPLE_RATE;
		const numberOfChannels = AUDIO_CHANNELS;
		const totalSamples = Math.ceil(this.plan.totalDuration * sampleRate);
		if (totalSamples <= 0) return null;

		const mix: Float32Array[] = Array.from(
			{ length: numberOfChannels },
			() => new Float32Array(totalSamples),
		);
		let anyAudio = false;

		for (const segment of this.plan.segments) {
			if (this.cancelled) break;
			const clip = segment.clip;
			if (!clip) continue;
			const url = this.config.resolveSourceUrl(clip);
			const decoded = await this.getDecodedAudio(url, sampleRate, onWarning);
			if (!decoded) continue;
			anyAudio = true;

			const segStartSample = Math.floor(segment.startSec * sampleRate);
			const segEndSample = Math.min(totalSamples, Math.floor(segment.endSec * sampleRate));
			for (let i = segStartSample; i < segEndSample; i++) {
				const timelineSec = i / sampleRate;
				const gain = planAudioGainAt(this.config.clips, timelineSec, this.config.tracks);
				if (gain <= 0) continue;
				const sourceSec = clipSourceTimeAt(clip, timelineSec);
				const srcIndex = Math.round(sourceSec * decoded.sampleRate);
				for (let ch = 0; ch < numberOfChannels; ch++) {
					const srcChannel = decoded.channels[Math.min(ch, decoded.channels.length - 1)];
					const sample = srcChannel[srcIndex];
					if (sample) mix[ch][i] += sample * gain;
				}
			}
		}

		if (!anyAudio) return null;
		return { sampleRate, numberOfChannels, channels: mix };
	}

	/** Decode (and cache) a source file's audio to planar PCM at `sampleRate`. */
	private async getDecodedAudio(
		url: string,
		sampleRate: number,
		onWarning: (message: string) => void,
	): Promise<DecodedAudio | null> {
		const cached = this.audioCache.get(url);
		if (cached !== undefined) return cached;

		let result: DecodedAudio | null = null;
		try {
			const { data } = await loadFileAsArrayBuffer(url);
			const ctx = new OfflineAudioContext(1, 1, sampleRate);
			const buffer = await ctx.decodeAudioData(data.slice(0));
			const channels: Float32Array[] = [];
			for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
				channels.push(buffer.getChannelData(ch));
			}
			if (channels.length > 0) {
				result = { sampleRate: buffer.sampleRate, channels, durationSec: buffer.duration };
			}
		} catch {
			// No decodable audio track (or unsupported); treat as silent.
			onWarning(
				`Source "${url.split("/").pop()}" has no usable audio; muxed silent for its clips.`,
			);
			result = null;
		}

		this.audioCache.set(url, result);
		return result;
	}

	/** Encode the mixed PCM buffer and append it to the muxer's audio track. */
	private async encodeAudioMix(
		muxer: VideoMuxer,
		mix: { sampleRate: number; numberOfChannels: number; channels: Float32Array[] },
		codec: { encoderCodec: string; numberOfChannels: number; sampleRate: number },
	): Promise<void> {
		const outChannels = codec.numberOfChannels || mix.numberOfChannels;
		const sampleRate = codec.sampleRate || mix.sampleRate;
		const encodeConfig: AudioEncoderConfig = {
			codec: codec.encoderCodec,
			sampleRate,
			numberOfChannels: outChannels,
			bitrate: 128_000,
		};
		const support = await AudioEncoder.isConfigSupported(encodeConfig);
		if (!support.supported) return;

		const encodedChunks: { chunk: EncodedAudioChunk; meta?: EncodedAudioChunkMetadata }[] = [];
		const encoder = new AudioEncoder({
			output: (chunk, meta) => encodedChunks.push({ chunk, meta }),
			error: (e) => console.error("[SequenceVideoExporter] Audio encode error:", e),
		});
		encoder.configure(encodeConfig);

		const totalSamples = mix.channels[0]?.length ?? 0;
		for (let start = 0; start < totalSamples; start += AUDIO_ENCODE_CHUNK_FRAMES) {
			if (this.cancelled) break;
			const frames = Math.min(AUDIO_ENCODE_CHUNK_FRAMES, totalSamples - start);
			// f32-planar: all of channel 0, then channel 1, ... (downmix/up-map as needed).
			const planar = new Float32Array(frames * outChannels);
			for (let ch = 0; ch < outChannels; ch++) {
				const src = mix.channels[Math.min(ch, mix.channels.length - 1)];
				for (let i = 0; i < frames; i++) planar[ch * frames + i] = src[start + i] ?? 0;
			}
			const audioData = new AudioData({
				format: "f32-planar",
				sampleRate,
				numberOfFrames: frames,
				numberOfChannels: outChannels,
				timestamp: Math.round((start / sampleRate) * 1_000_000),
				data: planar,
			});
			encoder.encode(audioData);
			audioData.close();
			while (encoder.encodeQueueSize > 20 && !this.cancelled) {
				await new Promise((resolve) => setTimeout(resolve, 1));
			}
		}

		if (encoder.state === "configured") {
			await encoder.flush();
			encoder.close();
		}
		for (const { chunk, meta } of encodedChunks) {
			if (this.cancelled) break;
			await muxer.addAudioChunk(chunk, meta);
		}
	}

	private canvasToVideoFrame(
		canvas: HTMLCanvasElement | OffscreenCanvas,
		ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
		timestamp: number,
		duration: number,
		platform: string,
	): VideoFrame {
		// On Linux the GPU shared-image path can yield empty frames; force a CPU readback.
		if (platform === "linux") {
			const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
			return new VideoFrame(imageData.data.buffer, {
				format: "RGBA",
				codedWidth: canvas.width,
				codedHeight: canvas.height,
				timestamp,
				duration,
				colorSpace: {
					primaries: "bt709",
					transfer: "iec61966-2-1",
					matrix: "rgb",
					fullRange: true,
				},
			});
		}
		return new VideoFrame(canvas as CanvasImageSource, { timestamp, duration });
	}

	private async waitForEncoderCapacity(): Promise<void> {
		while (this.encoder && this.encoder.encodeQueueSize >= 120 && !this.cancelled) {
			if (this.fatalEncoderError) throw this.fatalEncoderError;
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	}

	private async initializeEncoder(): Promise<void> {
		this.muxingPromises = [];
		this.chunkCount = 0;
		this.fatalEncoderError = null;
		let videoDescription: Uint8Array | undefined;

		this.encoder = new VideoEncoder({
			output: (chunk, meta) => {
				if (meta?.decoderConfig?.description && !videoDescription) {
					const desc = meta.decoderConfig.description;
					if (desc instanceof ArrayBuffer || desc instanceof SharedArrayBuffer) {
						videoDescription = new Uint8Array(desc);
					} else if (ArrayBuffer.isView(desc)) {
						videoDescription = new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
					}
					this.videoDescription = videoDescription;
				}
				if (meta?.decoderConfig?.colorSpace && !this.videoColorSpace) {
					this.videoColorSpace = meta.decoderConfig.colorSpace;
				}

				const isFirstChunk = this.chunkCount === 0;
				this.chunkCount++;

				const muxingPromise = (async () => {
					try {
						if (isFirstChunk && this.videoDescription) {
							const colorSpace = this.videoColorSpace || {
								primaries: "bt709",
								transfer: "iec61966-2-1",
								matrix: "rgb",
								fullRange: true,
							};
							const metadata: EncodedVideoChunkMetadata = {
								decoderConfig: {
									codec: this.config.codec || "avc1.640033",
									codedWidth: this.config.width,
									codedHeight: this.config.height,
									description: this.videoDescription,
									colorSpace,
								},
							};
							await this.muxer!.addVideoChunk(chunk, metadata);
						} else {
							await this.muxer!.addVideoChunk(chunk, meta);
						}
					} catch (error) {
						console.error("[SequenceVideoExporter] Muxing error:", error);
					}
				})();
				this.muxingPromises.push(muxingPromise);
			},
			error: (error) => {
				this.fatalEncoderError =
					error instanceof Error ? error : new Error(`Video encoder error: ${String(error)}`);
				this.activeDecoder?.cancel();
			},
		});

		const encoderConfig: VideoEncoderConfig = {
			codec: this.config.codec || "avc1.640033",
			width: this.config.width,
			height: this.config.height,
			bitrate: this.config.bitrate,
			framerate: this.config.frameRate,
			latencyMode: "quality",
			bitrateMode: "variable",
		};
		const support = await VideoEncoder.isConfigSupported(encoderConfig);
		if (!support.supported) {
			throw new Error("Video encoding is not supported on this system.");
		}
		this.encoder.configure(encoderConfig);
	}

	private cleanup(): void {
		if (this.encoder) {
			try {
				if (this.encoder.state === "configured") this.encoder.close();
			} catch {
				/* ignore */
			}
			this.encoder = null;
		}
		if (this.activeDecoder) {
			try {
				this.activeDecoder.destroy();
			} catch {
				/* ignore */
			}
			this.activeDecoder = null;
		}
		this.muxer = null;
		this.muxingPromises = [];
		this.chunkCount = 0;
		this.videoDescription = undefined;
		this.videoColorSpace = undefined;
		this.audioCache.clear();
		for (const bitmap of this.imageCache.values()) bitmap?.close();
		this.imageCache.clear();
	}

	private reportProgress(progress: ExportProgress): void {
		this.config.onProgress?.(progress);
	}

	private withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
			promise.then(
				(value) => {
					window.clearTimeout(timer);
					resolve(value);
				},
				(error) => {
					window.clearTimeout(timer);
					reject(error);
				},
			);
		});
	}
}

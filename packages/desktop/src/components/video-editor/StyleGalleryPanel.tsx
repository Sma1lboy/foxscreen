import {
	clipBlockState,
	KARAOKE_PRESETS,
	MOTION_GRAPHICS_TEMPLATES,
	type MotionGraphicsTemplateId,
	representativeSampleTime,
	SAMPLE_KARAOKE_WORDS,
	SAMPLE_LIFESPAN,
	TEXT_ANIM_DEFAULT_HIGHLIGHT,
	TEXT_ANIM_DEFAULT_RAMP_SEC,
	TEXT_ANIM_OUT_PRESETS,
	TEXT_ANIM_PRESETS,
	type TextAnimation,
	type TextAnimOutPreset,
	type TextAnimPreset,
	typewriterVisibleChars,
	wordState,
} from "@foxscreen/cutti-core/timeline";
import { Sparkles, Type } from "lucide-react";
import { useEffect, useRef } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { cn } from "@/lib/utils";

/**
 * Caption-style gallery + Motion-Graphics preset cards (media-library tab, S4).
 *
 * Each caption card draws ONE representative frame of a `textAnimation` preset
 * on a mini canvas using the SAME pure evaluators the exporter uses
 * ({@link clipBlockState}/{@link typewriterVisibleChars}/{@link wordState}) — a
 * card is the animation frozen at the moment it reads (mid-entrance / mid-word,
 * per {@link representativeSampleTime}), never a hand-drawn mock. Clicking a
 * card applies `{ textAnimation }` to the selected text clip (one undo step) or,
 * with none selected, sets it as the session default for add-captions.
 *
 * MG cards drop a styled text clip at the playhead via a pure op batch
 * (the editor builds `motionGraphicsBatch` → `onApplyMotionGraphics`) —
 * engine-zero-coupling.
 *
 * Headless-safe: pure canvas + core math, no Tauri calls.
 */
export interface StyleGalleryPanelProps {
	/** True when exactly one text clip is selected (cards then apply to it). */
	hasTextClipSelected: boolean;
	/** The selected text clip's current animation, to mark the active card. */
	selectedTextAnimation?: TextAnimation | null;
	/** Session add-captions default when no clip is selected. */
	sessionCaptionAnimation?: TextAnimation | null;
	/** Apply `{ textAnimation }` to the selected text clip (one undo step). */
	onApplyTextAnimation: (anim: TextAnimation) => void;
	/** Store the session default caption animation for future add-captions. */
	onSetSessionCaptionAnimation: (anim: TextAnimation) => void;
	/**
	 * Place an MG template at the current playhead. The editor owns the playhead
	 * time + track count, so it builds the {@link motionGraphicsBatch} and runs it
	 * through its undo channel — one step.
	 */
	onApplyMotionGraphics: (templateId: MotionGraphicsTemplateId) => void;
}

/** The canvas backdrop is always a dark "video frame" — captions sit on footage. */
const PREVIEW_BG = "#141416";
const PREVIEW_FG = "#ffffff";
const SAMPLE_TEXT = "make every word";

/** Draw one representative frame of `anim` centred on the canvas. */
function drawSampleFrame(canvas: HTMLCanvasElement, anim: TextAnimation) {
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	const dpr = Math.min(2, window.devicePixelRatio || 1);
	const cssW = canvas.clientWidth || 168;
	const cssH = canvas.clientHeight || 72;
	if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
		canvas.width = cssW * dpr;
		canvas.height = cssH * dpr;
	}
	ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	ctx.clearRect(0, 0, cssW, cssH);
	ctx.fillStyle = PREVIEW_BG;
	ctx.fillRect(0, 0, cssW, cssH);

	const ramp = anim.rampSec ?? TEXT_ANIM_DEFAULT_RAMP_SEC;
	const tRel = representativeSampleTime(anim.preset, SAMPLE_LIFESPAN, ramp, anim.out ?? null);
	const fontSize = Math.round(cssH * 0.26);
	const lineHeight = fontSize * 1.3;
	const cx = cssW / 2;
	const cy = cssH / 2;
	ctx.font = `700 ${fontSize}px sans-serif`;
	ctx.textAlign = "center";
	ctx.textBaseline = "middle";

	const resolved = {
		preset: anim.preset,
		rampSec: ramp,
		highlightColor: anim.highlightColor || TEXT_ANIM_DEFAULT_HIGHLIGHT,
		out: anim.out ?? null,
	};
	const block = clipBlockState(resolved, tRel, SAMPLE_LIFESPAN);
	ctx.save();
	ctx.globalAlpha = block.opacity;
	if (block.scale !== 1 || block.dy !== 0) {
		ctx.translate(cx, cy + block.dy * lineHeight);
		ctx.scale(block.scale, block.scale);
		ctx.translate(-cx, -cy);
	}

	if (resolved.preset === "typewriter") {
		const shown = typewriterVisibleChars(resolved, SAMPLE_TEXT.length, tRel, SAMPLE_LIFESPAN);
		const part = SAMPLE_TEXT.slice(0, shown);
		const fullW = ctx.measureText(SAMPLE_TEXT).width;
		if (part.length > 0) {
			ctx.textAlign = "left";
			ctx.fillStyle = PREVIEW_FG;
			ctx.fillText(part, cx - fullW / 2, cy);
		}
		ctx.restore();
		return;
	}

	if (!KARAOKE_PRESETS.has(resolved.preset)) {
		ctx.fillStyle = PREVIEW_FG;
		ctx.fillText(SAMPLE_TEXT, cx, cy);
		ctx.restore();
		return;
	}

	// Karaoke: draw the three sample words with per-word state at tRel.
	const words = SAMPLE_KARAOKE_WORDS;
	const spaceW = ctx.measureText(" ").width;
	const widths = words.map((w) => ctx.measureText(w.text).width);
	const totalW = widths.reduce((a, b) => a + b, 0) + spaceW * (words.length - 1);
	let x = cx - totalW / 2;
	words.forEach((w, i) => {
		const width = widths[i];
		const st = wordState(resolved, w, tRel, PREVIEW_FG);
		if (st.visible && st.opacity > 0) {
			const wcx = x + width / 2;
			ctx.save();
			ctx.globalAlpha *= st.opacity;
			if (st.scale !== 1) {
				ctx.translate(wcx, cy);
				ctx.scale(st.scale, st.scale);
				ctx.translate(-wcx, -cy);
			}
			if (st.bgColor) {
				const padX = fontSize * 0.18;
				ctx.fillStyle = st.bgColor;
				ctx.fillRect(wcx - width / 2 - padX, cy - lineHeight / 2, width + padX * 2, lineHeight);
			}
			ctx.fillStyle = st.color;
			ctx.fillText(w.text, wcx, cy);
			ctx.restore();
		}
		x += width + spaceW;
	});
	ctx.restore();
}

/** One caption preset card: mini canvas preview + label. */
function CaptionCard({
	anim,
	label,
	active,
	onClick,
}: {
	anim: TextAnimation;
	label: string;
	active: boolean;
	onClick: () => void;
}) {
	const canvasRef = useRef<HTMLCanvasElement>(null);
	// biome-ignore lint/correctness/useExhaustiveDependencies: preset+out are the only inputs.
	useEffect(() => {
		if (canvasRef.current) drawSampleFrame(canvasRef.current, anim);
	}, [anim.preset, anim.out, anim.highlightColor]);
	return (
		<button
			type="button"
			onClick={onClick}
			className={cn(
				"group flex flex-col overflow-hidden rounded-lg border text-left transition-colors",
				active
					? "border-[hsl(var(--textclip))] ring-1 ring-[hsl(var(--textclip)/0.5)]"
					: "border-border hover:border-[hsl(var(--textclip)/0.6)]",
			)}
		>
			<canvas ref={canvasRef} className="h-[72px] w-full" />
			<span className="truncate px-2 py-1.5 text-[11px] font-medium text-foreground">{label}</span>
		</button>
	);
}

/** One MG template card. */
function MgCard({ label, onClick }: { label: string; onClick: () => void }) {
	return (
		<button
			type="button"
			onClick={onClick}
			className="flex items-center gap-2.5 rounded-lg border border-border bg-accent/30 px-3 py-2.5 text-left transition-colors hover:border-[hsl(var(--textclip)/0.6)] hover:bg-accent/50"
		>
			<span className="flex h-8 w-8 flex-none items-center justify-center rounded-md bg-[hsl(var(--textclip)/0.15)] text-[hsl(var(--textclip))]">
				<Sparkles className="h-4 w-4" />
			</span>
			<span className="truncate text-[13px] font-medium text-foreground">{label}</span>
		</button>
	);
}

export function StyleGalleryPanel({
	hasTextClipSelected,
	selectedTextAnimation,
	sessionCaptionAnimation,
	onApplyTextAnimation,
	onSetSessionCaptionAnimation,
	onApplyMotionGraphics,
}: StyleGalleryPanelProps) {
	const t = useScopedT("editor");
	const activeAnim = hasTextClipSelected ? selectedTextAnimation : sessionCaptionAnimation;

	const applyPreset = (anim: TextAnimation) => {
		if (hasTextClipSelected) onApplyTextAnimation(anim);
		else onSetSessionCaptionAnimation(anim);
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-y-auto custom-scrollbar bg-panel">
			<div className="flex items-center gap-2 px-4 h-[46px] flex-none border-b border-border">
				<Type className="h-3.5 w-3.5 text-[hsl(var(--textclip))]" />
				<span className="text-[13px] font-bold text-foreground">{t("styleGallery.title")}</span>
			</div>

			<div className="px-4 py-3">
				<div className="mb-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
					{t("styleGallery.captionsSection")}
				</div>
				<p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
					{hasTextClipSelected ? t("styleGallery.applyToSelected") : t("styleGallery.setAsDefault")}
				</p>
				<div className="grid grid-cols-2 gap-2">
					{TEXT_ANIM_PRESETS.map((preset: TextAnimPreset) => {
						const anim: TextAnimation = { preset };
						const active = activeAnim?.preset === preset && !activeAnim?.out;
						return (
							<CaptionCard
								key={preset}
								anim={anim}
								label={t(`styleGallery.preset.${preset}`)}
								active={Boolean(active)}
								onClick={() => applyPreset(anim)}
							/>
						);
					})}
					{TEXT_ANIM_OUT_PRESETS.map((out: TextAnimOutPreset) => {
						// Out-slot cards pair a plain fadeIn entrance with the exit so the
						// card shows the exit ramp on its own.
						const anim: TextAnimation = { preset: "fadeIn", out };
						const active = activeAnim?.out === out;
						return (
							<CaptionCard
								key={`out-${out}`}
								anim={anim}
								label={t(`styleGallery.out.${out}`)}
								active={Boolean(active)}
								onClick={() => applyPreset(anim)}
							/>
						);
					})}
				</div>
			</div>

			<div className="px-4 py-3 border-t border-border">
				<div className="mb-1 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
					{t("styleGallery.mgSection")}
				</div>
				<p className="mb-3 text-[11px] leading-relaxed text-muted-foreground">
					{t("styleGallery.mgHint")}
				</p>
				<div className="flex flex-col gap-2">
					{MOTION_GRAPHICS_TEMPLATES.map((id: MotionGraphicsTemplateId) => (
						<MgCard
							key={id}
							label={t(`styleGallery.mg.${id}`)}
							onClick={() => onApplyMotionGraphics(id)}
						/>
					))}
				</div>
			</div>
		</div>
	);
}

/**
 * Text-clip animations — entrance ramps and per-word karaoke, evaluated by
 * pure per-frame functions so every renderer (export today, Pixi preview
 * later) draws the same state. A text clip carries an optional
 * {@link TextAnimation} (one preset + a ramp knob + an optional highlight
 * colour) and, for karaoke presets, optional {@link WordTiming}s in
 * CLIP-RELATIVE timeline seconds (0 = the clip's left edge, half-open
 * `[startSec, endSec)` per word — same convention as clip keyframes).
 *
 * Wave-3 additions: `typewriter` (per-CHARACTER progressive reveal in the
 * entrance slot — needs no wordTimings, and being a `preset` value it can
 * never compose with a karaoke preset) and the optional `out` slot
 * (fadeOut/popOut/slideDown — the entrance math mirrored over the LAST
 * `rampSec` of the clip). COMPOSITION RULE (see {@link clipBlockState}):
 * both ramps share the one `rampSec` knob and each window is clamped to
 * half the clip duration so entrance and exit never cross the midpoint;
 * the combined block state multiplies opacities/scales and sums dy, so on
 * a short clip at most one ramp is ever mid-flight.
 *
 * Still deferred (deliberate scope, not bugs): `wordSlide` (wordReveal + a
 * dy ramp) and a pure `sliceWordTimings` re-shifter — split/trim currently
 * clears wordTimings with a warning instead of silently misaligning them.
 */
import type { TimelineClip } from "./clipModel";

/** One transcript word mapped to CLIP-RELATIVE timeline seconds (0 = clip left edge). */
export interface WordTiming {
	text: string;
	/** Clip-relative timeline seconds, >= 0. */
	startSec: number;
	/** Clip-relative timeline seconds, > startSec. */
	endSec: number;
}

export type TextAnimPreset =
	// entrance (whole block; no wordTimings needed)
	| "fadeIn"
	| "popIn"
	| "slideUp"
	// entrance, per-character progressive reveal (no wordTimings needed either)
	| "typewriter"
	// karaoke (per word; needs wordTimings, degrades to plain text without them)
	| "wordReveal"
	| "wordPop"
	| "wordCycle"
	| "highlightPop"
	| "highlightBlock";

export const TEXT_ANIM_PRESETS: readonly TextAnimPreset[] = [
	"fadeIn",
	"popIn",
	"slideUp",
	"typewriter",
	"wordReveal",
	"wordPop",
	"wordCycle",
	"highlightPop",
	"highlightBlock",
] as const;

/** Exit presets — the entrance math mirrored over the LAST rampSec of the clip. */
export type TextAnimOutPreset = "fadeOut" | "popOut" | "slideDown";

export const TEXT_ANIM_OUT_PRESETS: readonly TextAnimOutPreset[] = [
	"fadeOut",
	"popOut",
	"slideDown",
] as const;

export const ENTRANCE_PRESETS = new Set<TextAnimPreset>(["fadeIn", "popIn", "slideUp"]);
export const KARAOKE_PRESETS = new Set<TextAnimPreset>([
	"wordReveal",
	"wordPop",
	"wordCycle",
	"highlightPop",
	"highlightBlock",
]);

export interface TextAnimation {
	preset: TextAnimPreset;
	/** Ramp duration in seconds, shared by the entrance AND `out` ramps (default 0.25). Clamped [0.05, 2]. */
	rampSec?: number;
	/** Karaoke tint, CSS hex (default "#FFD900"); ignored by entrance presets. */
	highlightColor?: string;
	/**
	 * Optional exit over the LAST rampSec of the clip (fadeOut/popOut/slideDown).
	 * Composes with any `preset` (entrance, typewriter or karaoke). Entrance and
	 * exit windows are each clamped to half the clip duration so they never
	 * cross the midpoint; block states multiply (see {@link clipBlockState}).
	 */
	out?: TextAnimOutPreset;
}

export const TEXT_ANIM_DEFAULT_RAMP_SEC = 0.25;
export const TEXT_ANIM_MIN_RAMP_SEC = 0.05;
export const TEXT_ANIM_MAX_RAMP_SEC = 2;
export const TEXT_ANIM_DEFAULT_HIGHLIGHT = "#FFD900";
/** Highlight presets snap faster: their ramp is additionally capped here. */
const HIGHLIGHT_RAMP_CAP_SEC = 0.15;

/** {@link TextAnimation} with every field defaulted. */
export interface ResolvedTextAnimation {
	preset: TextAnimPreset;
	rampSec: number;
	highlightColor: string;
	/** Exit preset, or null when the clip has none. */
	out: TextAnimOutPreset | null;
}

const clamp01 = (u: number): number => (u < 0 ? 0 : u > 1 ? 1 : u);
/** Same smoothstep as keyframeModel's "smooth" easing. */
const smoothstep = (u: number): number => {
	const c = clamp01(u);
	return c * c * (3 - 2 * c);
};
/** easeOutBack overshoot (s = 1.70158) for the pop presets. */
const easeOutBack = (u: number): number => {
	const c = clamp01(u) - 1;
	const s = 1.70158;
	return 1 + (s + 1) * c * c * c + s * c * c;
};

/**
 * Strip explicitly-passed default values (rampSec 0.25, highlightColor
 * "#FFD900", any case) so storage and `inspect --json` stay defaults-omitted —
 * a default-valued animation serializes as just `{ preset }`.
 */
export function normalizeTextAnimation(anim: TextAnimation): TextAnimation {
	const next: TextAnimation = { preset: anim.preset };
	if (anim.rampSec !== undefined && anim.rampSec !== TEXT_ANIM_DEFAULT_RAMP_SEC) {
		next.rampSec = anim.rampSec;
	}
	if (
		anim.highlightColor !== undefined &&
		anim.highlightColor.toUpperCase() !== TEXT_ANIM_DEFAULT_HIGHLIGHT
	) {
		next.highlightColor = anim.highlightColor;
	}
	if (anim.out !== undefined) next.out = anim.out;
	return next;
}

/** Resolved animation with defaults filled; null when the clip has no animation. */
export function textAnimationOf(
	clip: Pick<TimelineClip, "kind" | "textAnimation">,
): ResolvedTextAnimation | null {
	if (clip.kind !== "text" || !clip.textAnimation) return null;
	const a = clip.textAnimation;
	const ramp =
		a.rampSec !== undefined && Number.isFinite(a.rampSec)
			? Math.min(TEXT_ANIM_MAX_RAMP_SEC, Math.max(TEXT_ANIM_MIN_RAMP_SEC, a.rampSec))
			: TEXT_ANIM_DEFAULT_RAMP_SEC;
	return {
		preset: a.preset,
		rampSec: ramp,
		highlightColor: a.highlightColor || TEXT_ANIM_DEFAULT_HIGHLIGHT,
		out: a.out ?? null,
	};
}

/** Whole-block entrance state at clip-relative sec `tRel`. Identity for non-entrance presets. */
export function clipEntryState(
	anim: { preset: TextAnimPreset; rampSec: number },
	tRel: number,
): { opacity: number; scale: number; dy: number } {
	if (!ENTRANCE_PRESETS.has(anim.preset)) return { opacity: 1, scale: 1, dy: 0 };
	const u = smoothstep(anim.rampSec > 0 ? tRel / anim.rampSec : 1);
	switch (anim.preset) {
		case "popIn":
			return { opacity: u, scale: 0.6 + 0.4 * easeOutBack(clamp01(tRel / anim.rampSec)), dy: 0 };
		case "slideUp":
			return { opacity: u, scale: 1, dy: 0.05 * (1 - u) };
		default: // fadeIn
			return { opacity: u, scale: 1, dy: 0 };
	}
}

/**
 * Whole-block exit state at clip-relative sec `tRel` — the entrance math
 * mirrored over the last `rampSec` of a `durationSec`-long clip. Identity
 * ({1, 1, 0}) when the animation has no `out` or before the exit window.
 * The window is clamped to the clip's second half (never crosses the
 * midpoint — see {@link clipBlockState} for the composition rule).
 */
export function clipExitState(
	anim: { out?: TextAnimOutPreset | null; rampSec: number },
	tRel: number,
	durationSec: number,
): { opacity: number; scale: number; dy: number } {
	if (!anim.out) return { opacity: 1, scale: 1, dy: 0 };
	const ramp = Math.min(anim.rampSec, Math.max(0, durationSec) / 2);
	// Mirror: evaluate "time remaining" against the ramp, like an entrance
	// running backwards from the clip's right edge.
	const remain = durationSec - tRel;
	const u = smoothstep(ramp > 0 ? remain / ramp : remain > 0 ? 1 : 0);
	switch (anim.out) {
		case "popOut":
			return {
				opacity: u,
				scale: 0.6 + 0.4 * easeOutBack(ramp > 0 ? clamp01(remain / ramp) : remain > 0 ? 1 : 0),
				dy: 0,
			};
		case "slideDown":
			return { opacity: u, scale: 1, dy: 0.05 * (1 - u) };
		default: // fadeOut
			return { opacity: u, scale: 1, dy: 0 };
	}
}

/**
 * Combined whole-block state at clip-relative sec `tRel` for a clip lasting
 * `durationSec`: entrance × exit. COMPOSITION RULE — both ramps share the one
 * `rampSec` knob, each window is clamped to `durationSec / 2` (a 0.5s clip
 * with 0.3s ramps gets a [0, 0.25) entrance and a [0.25, 0.5) exit — they
 * never cross the midpoint), opacities and scales multiply and dy sums, so at
 * most one ramp is ever mid-flight. Typewriter's block state is identity here
 * (its per-character reveal is {@link typewriterVisibleChars}); karaoke
 * presets are identity too (their state is per-word) — the exit still applies
 * to both.
 */
export function clipBlockState(
	anim: { preset: TextAnimPreset; rampSec: number; out?: TextAnimOutPreset | null },
	tRel: number,
	durationSec: number,
): { opacity: number; scale: number; dy: number } {
	const ramp = Math.min(anim.rampSec, Math.max(0, durationSec) / 2);
	const entry = clipEntryState({ preset: anim.preset, rampSec: ramp }, tRel);
	const exit = clipExitState({ out: anim.out, rampSec: anim.rampSec }, tRel, durationSec);
	return {
		opacity: entry.opacity * exit.opacity,
		scale: entry.scale * exit.scale,
		dy: entry.dy + exit.dy,
	};
}

/**
 * Typewriter: how many of `totalChars` characters are revealed at
 * clip-relative sec `tRel`. Linear + discrete (no per-char alpha): 0 at the
 * clip's left edge, all of them once the entrance ramp ends. The ramp is
 * clamped to `durationSec / 2` (same midpoint rule as {@link clipBlockState})
 * so a trailing exit never overlaps the reveal. Returns `totalChars`
 * (fully revealed) for every non-typewriter preset.
 */
export function typewriterVisibleChars(
	anim: { preset: TextAnimPreset; rampSec: number },
	totalChars: number,
	tRel: number,
	durationSec: number,
): number {
	if (anim.preset !== "typewriter") return totalChars;
	const ramp = Math.min(anim.rampSec, Math.max(0, durationSec) / 2);
	if (tRel <= 0) return 0;
	if (ramp <= 0 || tRel >= ramp) return totalChars;
	return Math.min(totalChars, Math.floor(totalChars * (tRel / ramp)));
}

/** Per-word render state (see {@link wordState}). */
export interface WordRenderState {
	visible: boolean;
	opacity: number;
	scale: number;
	/** Fraction of line height, downward +. */
	dy: number;
	/** Resolved fill (may be lerped base→highlight). */
	color: string;
	/** highlightBlock pill, alpha-ramped; else null. */
	bgColor: string | null;
}

const WORD_ON: Omit<WordRenderState, "color"> = {
	visible: true,
	opacity: 1,
	scale: 1,
	dy: 0,
	bgColor: null,
};

/** Parse #rgb/#rrggbb/#rrggbbaa → [r,g,b] 0–255, or null when not hex. */
function parseHex(hex: string): [number, number, number] | null {
	const m = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(hex);
	if (!m) return null;
	const h = m[1];
	if (h.length === 3) {
		return [
			Number.parseInt(h[0] + h[0], 16),
			Number.parseInt(h[1] + h[1], 16),
			Number.parseInt(h[2] + h[2], 16),
		];
	}
	return [
		Number.parseInt(h.slice(0, 2), 16),
		Number.parseInt(h.slice(2, 4), 16),
		Number.parseInt(h.slice(4, 6), 16),
	];
}

/** Lerp two CSS colours by u; snaps to the nearer endpoint when either is not hex. */
function lerpColor(base: string, highlight: string, u: number): string {
	if (u <= 0) return base;
	if (u >= 1) return highlight;
	const a = parseHex(base);
	const b = parseHex(highlight);
	if (!a || !b) return u >= 0.5 ? highlight : base;
	const ch = (i: number) => Math.round(a[i] + (b[i] - a[i]) * u);
	return `rgb(${ch(0)}, ${ch(1)}, ${ch(2)})`;
}

/** Hex colour with an alpha ramp, as rgba(); falls back to the raw colour. */
function withAlpha(color: string, alpha: number): string {
	const rgb = parseHex(color);
	if (!rgb) return color;
	return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${clamp01(alpha).toFixed(3)})`;
}

/**
 * Per-word render state at clip-relative sec `tRel`. Returns visible=false to
 * skip drawing (wordCycle outside its window, reveal presets before the word
 * starts). `baseColor` is the resolved textStyle.color. For non-karaoke
 * presets every word returns fully-on. The active-word test is half-open:
 * `startSec <= tRel < endSec`.
 */
export function wordState(
	anim: { preset: TextAnimPreset; rampSec: number; highlightColor: string },
	word: WordTiming,
	tRel: number,
	baseColor: string,
): WordRenderState {
	if (!KARAOKE_PRESETS.has(anim.preset)) return { ...WORD_ON, color: baseColor };
	const span = Math.max(0, word.endSec - word.startSec);
	// Clamp so short words still reach full-on; highlights snap faster.
	let ramp = Math.min(anim.rampSec, span / 2);
	if (anim.preset === "highlightPop" || anim.preset === "highlightBlock") {
		ramp = Math.min(ramp, HIGHLIGHT_RAMP_CAP_SEC);
	}
	const rampIn = ramp > 0 ? clamp01((tRel - word.startSec) / ramp) : tRel >= word.startSec ? 1 : 0;
	const active = tRel >= word.startSec && tRel < word.endSec;
	switch (anim.preset) {
		case "wordReveal": {
			const u = smoothstep(rampIn);
			return { ...WORD_ON, visible: u > 0, opacity: u, color: baseColor };
		}
		case "wordPop": {
			const u = smoothstep(rampIn);
			return {
				...WORD_ON,
				visible: u > 0,
				opacity: u,
				scale: 0.6 + 0.4 * easeOutBack(rampIn),
				color: baseColor,
			};
		}
		case "wordCycle": {
			// Fade in from startSec, fade out over [endSec, endSec + ramp).
			const uIn = smoothstep(rampIn);
			const uOut = smoothstep(
				ramp > 0 ? clamp01((word.endSec + ramp - tRel) / ramp) : tRel < word.endSec ? 1 : 0,
			);
			const opacity = Math.min(uIn, uOut);
			return { ...WORD_ON, visible: opacity > 0, opacity, color: baseColor };
		}
		case "highlightPop": {
			const u = active ? smoothstep(rampIn) : 0;
			return {
				...WORD_ON,
				scale: 1 + 0.15 * u,
				color: lerpColor(baseColor, anim.highlightColor, u),
			};
		}
		default: {
			// highlightBlock: active word gets a highlight-colour bg pill, alpha ramped.
			const u = active ? smoothstep(rampIn) : 0;
			return {
				...WORD_ON,
				color: baseColor,
				bgColor: u > 0 ? withAlpha(anim.highlightColor, u) : null,
			};
		}
	}
}

/** Normalize+validate word timings: sort by startSec, drop non-positive spans. */
export function normalizeWordTimings(w: WordTiming[]): WordTiming[] {
	return w
		.filter(
			(t) =>
				Number.isFinite(t.startSec) &&
				Number.isFinite(t.endSec) &&
				t.startSec >= 0 &&
				t.endSec > t.startSec,
		)
		.slice()
		.sort((a, b) => a.startSec - b.startSec);
}

/** True if the preset needs wordTimings but the clip has none (→ plain-text fallback). */
export function karaokeMissingTimings(
	clip: Pick<TimelineClip, "kind" | "textAnimation" | "wordTimings">,
): boolean {
	const anim = clip.kind === "text" ? clip.textAnimation : undefined;
	if (!anim || !KARAOKE_PRESETS.has(anim.preset)) return false;
	return !clip.wordTimings || clip.wordTimings.length === 0;
}

const normalizeWordText = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");

/**
 * Align a clip's LAYOUT words (whitespace-split text, in draw order) with its
 * wordTimings: two-pointer, punctuation/case-insensitive text match. Timings
 * only exist for words that survived the edit, so the layout words are a
 * superset in order — a layout word with no matching timing gets `null`
 * (renderers draw it fully-on). An orphaned timing (text absent from the
 * remaining layout words — hand-edited/foreign) is skipped rather than left to
 * block every later match. KNOWN LIMIT: text-only matching cannot tell two
 * identical words apart, so a timing can land on an earlier duplicate of its
 * word — the right text still highlights at the right moment, possibly at the
 * wrong occurrence. Pure so the exporter carries no matching math.
 */
export function matchWordTimings(words: string[], timings: WordTiming[]): (WordTiming | null)[] {
	const sorted = normalizeWordTimings(timings);
	const normWords = words.map((w) => normalizeWordText(w));
	let j = 0;
	return normWords.map((w, wi) => {
		// Advance past orphaned timings so one unmatched entry can't null out the
		// rest of the caption (groups are a handful of words; the scan is cheap).
		while (j < sorted.length) {
			const tNorm = normalizeWordText(sorted[j].text);
			if (tNorm === w || normWords.indexOf(tNorm, wi) !== -1) break;
			j++;
		}
		const t = sorted[j];
		if (t && normalizeWordText(t.text) === w) {
			j++;
			return t;
		}
		return null;
	});
}

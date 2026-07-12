/**
 * AI auto-highlights — the `edit highlights` scoring verb: ask a
 * bring-your-own-key OpenAI-compatible model for the most clippable moments
 * in a transcript, then SNAP + sanitize its answer server-side. Sits at the
 * package root beside llm.ts (same endpoint/config, injectable fetch for
 * tests); browser+node safe, zero IO outside `findHighlights`' one fetch.
 *
 * Design laws (AI-assist survey / palmier):
 *   · scores ORDER candidates — they are never calibrated truth, and every
 *     surface that prints them must say so;
 *   · model seconds are never used raw — {@link parseHighlights} snaps them
 *     to transcript segment boundaries;
 *   · `--make` composes existing primitives (rippleDeleteRanges + a static
 *     anchored crop via {@link reframePatch}) — no new ops.
 *
 * All candidate times are SOURCE seconds, ranges half-open [start, end).
 */
import type { CaptionSegment } from "./captionSegment";
import type { CuttiLlmConfig } from "./llm";
import { MAX_CLIP_SCALE, MIN_CLIP_SCALE } from "./timeline/clipModel";

export interface HighlightOptions {
	/** Desired candidate count (the CLI default is 5). */
	count: number;
	/** Minimum clip duration in SOURCE seconds after snapping/padding. */
	minSec: number;
	/** Maximum clip duration in SOURCE seconds after snapping/padding. */
	maxSec: number;
}

/** One ranked highlight candidate. In-memory only — never persisted. */
export interface HighlightCandidate {
	/** SOURCE seconds, half-open [startSec, endSec), snapped to segment boundaries. */
	startSec: number;
	endSec: number;
	/** 0–99, LLM rubric; an ORDERING hint only, not calibrated. */
	score: number;
	/** Short label, e.g. "The one-line pricing pitch". */
	title: string;
	/** The opening line / why it stops the scroll. */
	hook: string;
	/** Why this is self-contained & clippable (agent/human veto signal). */
	reason: string;
}

const fmt = (n: number): string => n.toFixed(3);
const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/** How far a baked cut leads the snapped first word (breath onset). */
const START_PAD_SEC = 0.15;
/** How much room the snapped last word keeps before the cut. */
const END_PAD_SEC = 0.25;

/**
 * Build the chat messages: the scoring rubric + the segment-granularity
 * transcript (`index [start→end)s text`, SOURCE seconds). The rubric IS the
 * product: hook strength, self-containedness, arc, duration fit.
 */
export function buildHighlightMessages(
	segments: CaptionSegment[],
	opts: HighlightOptions,
): Array<{ role: "system" | "user"; content: string }> {
	const numbered = segments
		.map((s, i) => `${i} [${fmt(s.startSec)}→${fmt(s.endSec)})s ${s.text}`)
		.join("\n");
	return [
		{
			role: "system",
			content:
				"You are a short-form video editor finding the most clippable highlights in a talk transcript. " +
				"Score each candidate 0-99 on: hook strength (do the first ~3 seconds pose a question or a bold claim?), " +
				'self-containedness (no dangling references like "as I said before"), arc (setup → payoff inside the ' +
				"window), and duration fit. Scores are ranking hints, not calibrated probabilities. " +
				"Reply with STRICT JSON only — an array: " +
				'[{"startSec": <number>, "endSec": <number>, "score": <0-99>, "title": "<short label>", ' +
				'"hook": "<the opening line / why it stops the scroll>", "reason": "<why it is self-contained and clippable>"}]. ' +
				"Use the transcript's own second values for startSec/endSec (they are snapped to segment boundaries " +
				"afterwards). No prose, no code fences.",
		},
		{
			role: "user",
			content:
				`Transcript segments (SOURCE seconds, half-open [start,end)):\n${numbered}\n` +
				`Pick up to ${opts.count} highlights, each between ${opts.minSec}s and ${opts.maxSec}s long.`,
		},
	];
}

/** Intersection-over-union of two half-open ranges (0 when disjoint). */
function rangeIoU(a: [number, number], b: [number, number]): number {
	const inter = Math.min(a[1], b[1]) - Math.max(a[0], b[0]);
	if (inter <= 0) return 0;
	const union = Math.max(a[1], b[1]) - Math.min(a[0], b[0]);
	return union > 0 ? inter / union : 0;
}

/** The value in `values` nearest to `t` (first wins on ties). `values` non-empty. */
function nearest(values: number[], t: number): number {
	let best = values[0] as number;
	for (const v of values) if (Math.abs(v - t) < Math.abs(best - t)) best = v;
	return best;
}

/**
 * Parse the model reply (tolerant of fences/prose, same discipline as
 * `parseCutIndices`) into candidates, then SNAP + SANITIZE server-side:
 *   · snap startSec to the nearest segment start, endSec to the nearest
 *     segment end — model seconds are never trusted raw;
 *   · pad start −{@link START_PAD_SEC} (breath onset) and end
 *     +{@link END_PAD_SEC}, clamped to [0, media end];
 *   · drop candidates shorter than minSec / longer than maxSec after that;
 *   · drop candidates overlapping an accepted higher-scored one (>50% IoU);
 *   · sort by score descending, take the top `count`.
 * Returns [] (never throws) on an empty/garbage reply.
 */
export function parseHighlights(
	content: string,
	segments: CaptionSegment[],
	opts: HighlightOptions,
): HighlightCandidate[] {
	if (segments.length === 0) return [];
	const match = content.match(/\[[\s\S]*\]/);
	if (!match) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(match[0]);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];

	const starts = segments.map((s) => s.startSec);
	const ends = segments.map((s) => s.endSec);
	const mediaEnd = Math.max(...ends);

	const raw: HighlightCandidate[] = [];
	for (const entry of parsed) {
		if (entry === null || typeof entry !== "object") continue;
		const e = entry as Record<string, unknown>;
		const s0 = Number(e.startSec);
		const e0 = Number(e.endSec);
		if (!Number.isFinite(s0) || !Number.isFinite(e0) || e0 <= s0) continue;
		const start = Math.max(0, nearest(starts, s0) - START_PAD_SEC);
		const end = Math.min(mediaEnd, nearest(ends, e0) + END_PAD_SEC);
		const dur = end - start;
		if (!(dur >= opts.minSec) || dur > opts.maxSec) continue;
		const scoreN = Number(e.score);
		raw.push({
			startSec: round3(start),
			endSec: round3(end),
			score: Number.isFinite(scoreN) ? Math.min(99, Math.max(0, Math.round(scoreN))) : 0,
			title: String(e.title ?? ""),
			hook: String(e.hook ?? ""),
			reason: String(e.reason ?? ""),
		});
	}

	raw.sort((a, b) => b.score - a.score || a.startSec - b.startSec);
	const accepted: HighlightCandidate[] = [];
	for (const c of raw) {
		if (accepted.some((k) => rangeIoU([k.startSec, k.endSec], [c.startSec, c.endSec]) > 0.5)) {
			continue;
		}
		accepted.push(c);
		if (accepted.length >= opts.count) break;
	}
	return accepted;
}

/**
 * Orchestrator: config → one chat/completions POST → {@link parseHighlights}.
 * `fetchImpl` is injectable for tests (defaults to global fetch). Throws on
 * HTTP/network error; an empty transcript short-circuits without a request.
 */
export async function findHighlights(
	segments: CaptionSegment[],
	opts: HighlightOptions,
	config: CuttiLlmConfig,
	fetchImpl: typeof fetch = globalThis.fetch,
): Promise<HighlightCandidate[]> {
	if (segments.length === 0) return [];
	const res = await fetchImpl(`${config.baseUrl.replace(/\/$/, "")}/chat/completions`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${config.apiKey}`,
		},
		body: JSON.stringify({
			model: config.model,
			temperature: 0,
			messages: buildHighlightMessages(segments, opts),
		}),
	});
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		throw new Error(`LLM ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 200)}` : ""}`);
	}
	const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
	return parseHighlights(data.choices?.[0]?.message?.content ?? "", segments, opts);
}

/** The static-reframe patch `--make` bakes (a subset of setClip's patch). */
export interface ReframePatch {
	/** Output-pixel offsets (computed for the given canvas) recentering the kept window. */
	posX: number;
	posY: number;
	/** Cover scale, clamped to the clip model's [MIN, MAX] scale. */
	scale: number;
	/** 0–1 fractions of each source edge; null when source and canvas aspects match. */
	crop: { top: number; right: number; bottom: number; left: number } | null;
	/** true when the true cover scale exceeded MAX_CLIP_SCALE (short letterboxes until export can scale further). */
	clamped: boolean;
}

/**
 * Static anchored reframe: the transform+crop that shows a `sourceAspect`
 * (width/height) picture as a `canvas`-aspect window — e.g. 16:9 footage into
 * a 1080×1920 short. Pure geometry under the exporter's semantics (source
 * contain-fit into the canvas; crop trims the contain-fit picture in place;
 * posX/posY are output pixels; uniform scale). anchorX/anchorY ∈ [0,1] bias
 * which part of the picture survives (0.5 = center). The layout templates
 * assume source aspect ≈ canvas aspect (layouts.ts), so this is the
 * off-aspect complement `applyLayout full` cannot express.
 */
export function reframePatch(
	sourceAspect: number,
	canvas: { width: number; height: number },
	anchorX = 0.5,
	anchorY = 0.5,
): ReframePatch {
	if (!Number.isFinite(sourceAspect) || sourceAspect <= 0) {
		throw new Error(`sourceAspect must be a positive width/height ratio, got ${sourceAspect}`);
	}
	if (!(canvas.width > 0) || !(canvas.height > 0)) {
		throw new Error(`canvas must have positive dimensions, got ${canvas.width}×${canvas.height}`);
	}
	for (const [name, v] of [
		["anchorX", anchorX],
		["anchorY", anchorY],
	] as const) {
		if (!Number.isFinite(v) || v < 0 || v > 1) {
			throw new Error(`${name} must be within [0, 1], got ${v}`);
		}
	}
	const canvasAspect = canvas.width / canvas.height;
	if (Math.abs(sourceAspect - canvasAspect) < 1e-6) {
		return { posX: 0, posY: 0, scale: 1, crop: null, clamped: false };
	}
	// Cover scale: blow the contain-fit picture up until the kept window fills
	// the canvas. Clamped to the model's scale ceiling — the crop still SELECTS
	// the right window either way, the blow-up just stops short.
	const ideal = Math.max(sourceAspect / canvasAspect, canvasAspect / sourceAspect);
	const scale = Math.min(MAX_CLIP_SCALE, Math.max(MIN_CLIP_SCALE, ideal));
	const clamped = ideal > MAX_CLIP_SCALE;
	if (sourceAspect > canvasAspect) {
		// Source wider than the canvas: keep a canvas-aspect window horizontally.
		const keepW = canvasAspect / sourceAspect;
		const left = anchorX * (1 - keepW);
		const right = (1 - anchorX) * (1 - keepW);
		const drawW = canvas.width; // contain-fit is width-limited
		return {
			posX: round3(-((left - right) / 2) * drawW * scale),
			posY: 0,
			scale: round3(scale),
			crop: { top: 0, right: round3(right), bottom: 0, left: round3(left) },
			clamped,
		};
	}
	// Source taller/narrower: keep a canvas-aspect window vertically.
	const keepH = sourceAspect / canvasAspect;
	const top = anchorY * (1 - keepH);
	const bottom = (1 - anchorY) * (1 - keepH);
	const drawH = canvas.height; // contain-fit is height-limited
	return {
		posX: 0,
		posY: round3(-((top - bottom) / 2) * drawH * scale),
		scale: round3(scale),
		crop: { top: round3(top), right: 0, bottom: round3(bottom), left: 0 },
		clamped,
	};
}

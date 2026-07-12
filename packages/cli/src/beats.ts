/**
 * `foxscreen edit detect-beats` — media file → beats.json sidecar, plus the
 * `--snap-beats` glue for the boundary-producing edit commands.
 *
 * The detector is pure core DSP (`timeline/beats.ts`); this file is thin IO:
 * the SAME ffmpeg mono-16k extraction the transcriber and `edit sync` use,
 * then print/write. All emitted times are SOURCE seconds (media-relative),
 * rounded to 2 decimals (sub-10 ms beat precision is noise).
 */
import { readFile, writeFile } from "node:fs/promises";
import { type BeatAnalysis, detectBeats, snapTimesToBeats } from "@foxscreen/cutti-core/timeline";
import { extractMono16k } from "./transcribe";

const SAMPLE_RATE = 16_000;
const r2 = (n: number): number => Math.round(n * 100) / 100;

export async function cmdEditDetectBeats(
	mediaPath: string,
	opts: {
		outPath?: string;
		from?: number;
		to?: number;
		meter: number;
		sensitivity: number;
		json: boolean;
	},
): Promise<void> {
	const pcm = await extractMono16k(mediaPath);
	const raw = detectBeats(pcm, SAMPLE_RATE, {
		from: opts.from,
		to: opts.to,
		meter: opts.meter,
		sensitivity: opts.sensitivity,
	});
	const analysis: BeatAnalysis = {
		bpm: r2(raw.bpm),
		beats: raw.beats.map(r2),
		downbeats: raw.downbeats.map(r2),
		meter: raw.meter,
	};
	if (opts.outPath) {
		await writeFile(opts.outPath, JSON.stringify(analysis, null, 2), "utf8");
	}
	if (opts.json) {
		// pure JSON on stdout — same discipline as `edit render --json`.
		console.log(JSON.stringify(analysis, null, 2));
		return;
	}
	if (analysis.beats.length === 0) {
		console.log("⚠ no beats found — audio may lack rhythmic content (speech/ambience)");
		if (opts.outPath) console.log(`saved: ${opts.outPath}`);
		return;
	}
	const mediaSec = pcm.length / SAMPLE_RATE;
	const spanFrom = Math.min(mediaSec, Math.max(0, opts.from ?? 0));
	const spanSec = Math.max(0, Math.min(opts.to ?? Number.POSITIVE_INFINITY, mediaSec) - spanFrom);
	console.log(
		`✓ ${analysis.bpm.toFixed(1)} bpm · ${analysis.beats.length} beats · ` +
			`${analysis.downbeats.length} downbeats (meter ${analysis.meter}) over ${spanSec.toFixed(1)}s` +
			`${opts.outPath ? ` → ${opts.outPath}` : ""}   (SOURCE seconds)`,
	);
}

/** Parse + validate a beats.json sidecar (from `edit detect-beats`). */
export async function loadBeatAnalysis(path: string): Promise<BeatAnalysis> {
	const raw = JSON.parse(await readFile(path, "utf8")) as Partial<BeatAnalysis>;
	if (!Array.isArray(raw.beats) || raw.beats.some((b) => typeof b !== "number")) {
		throw new Error(
			`${path}: expected BeatAnalysis JSON with a numeric beats[] (from \`edit detect-beats\`)`,
		);
	}
	// snapTimesToBeats binary-searches, so an out-of-order (hand-edited/foreign)
	// sidecar would silently mis-snap — reject it with the offending index.
	for (let i = 1; i < raw.beats.length; i++) {
		if ((raw.beats[i] as number) < (raw.beats[i - 1] as number)) {
			throw new Error(
				`${path}: beats[] must be ascending — beats[${i}] (${raw.beats[i]}) < beats[${i - 1}] (${raw.beats[i - 1]})`,
			);
		}
	}
	return {
		bpm: typeof raw.bpm === "number" ? raw.bpm : 0,
		beats: raw.beats,
		downbeats: Array.isArray(raw.downbeats)
			? raw.downbeats.filter((b): b is number => typeof b === "number")
			: [],
		meter: typeof raw.meter === "number" ? raw.meter : 4,
	};
}

/**
 * Snap SOURCE-second cut ranges to beats (beats are source-time, so snapping
 * happens BEFORE the source→timeline mapping). Prints one delta line per
 * moved edge, drops ranges snapped degenerate, merges ranges whose edges met
 * on the same beat — the caller then runs the same single rippleDeleteRanges.
 */
export function snapRangesToBeats(
	ranges: Array<[number, number]>,
	beats: BeatAnalysis,
	toleranceSec: number,
): Array<[number, number]> {
	if (!Number.isFinite(toleranceSec) || toleranceSec <= 0) {
		throw new Error(`--snap-tol must be > 0 seconds, got ${toleranceSec}`);
	}
	const snapped = snapTimesToBeats(
		ranges.flatMap(([a, b]) => [a, b]),
		beats,
		{ toleranceSec },
	);
	// Decide survival per range FIRST, then log — the change log must only claim
	// snaps that are actually applied (a range collapsed onto one beat is dropped).
	const out: Array<[number, number]> = [];
	for (let i = 0; i + 1 < snapped.length; i += 2) {
		const a = snapped[i];
		const b = snapped[i + 1];
		if (b.to <= a.to) {
			console.log(
				`  ↳ cut [${a.from.toFixed(2)}, ${b.from.toFixed(2)}) collapsed onto one beat — dropped (SOURCE s)`,
			);
			continue;
		}
		for (const s of [a, b]) {
			if (s.deltaSec !== 0) {
				console.log(
					`  ↳ snapped cut ${s.from.toFixed(2)}s → ${s.to.toFixed(2)}s ` +
						`(${s.deltaSec > 0 ? "+" : ""}${s.deltaSec.toFixed(2)}s, beat; SOURCE s)`,
				);
			}
		}
		out.push([a.to, b.to]);
	}
	out.sort((x, y) => x[0] - y[0]);
	const merged: Array<[number, number]> = [];
	for (const r of out) {
		const last = merged[merged.length - 1];
		if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
		else merged.push([r[0], r[1]]);
	}
	return merged;
}

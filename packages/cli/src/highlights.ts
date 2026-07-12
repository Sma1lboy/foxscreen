/**
 * `foxscreen edit highlights` — AI auto-highlights / shorts.
 *
 * Two deliverables, ZERO new TimelineOps:
 *   1. scoring verb: transcript → ranked candidate ranges (SOURCE seconds,
 *      half-open; scores ORDER candidates, they are not ground truth). Human
 *      list by default, `--json` for machines. The product is the rubric — the
 *      agent/skill composes the rest.
 *   2. `--make <n>`: bake candidate n into a standalone 9:16 short by composing
 *      EXISTING machinery — `timelineFromFlat` (raw-transcript mode) or a
 *      complement-range `rippleDeleteRanges` (--project mode), then a static
 *      anchored reframe (`reframePatch` → one `setClip`). Warns loudly: no
 *      captions, static crop only, canvas hint not yet consumed by export.
 *
 * Env config is shared with `ai` (CUTTI_LLM_API_KEY / _BASE_URL / _MODEL),
 * resolved by the caller and passed in as a CuttiLlmConfig.
 */
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import {
	type CuttiLlmConfig,
	type CuttiProject,
	findHighlights,
	type HighlightCandidate,
	type HighlightOptions,
	reframePatch,
} from "@foxscreen/cutti-core";
import {
	applyTimelineOps,
	clipsTotalDuration,
	sourceRangesToTimeline,
	type TimelineOp,
	timelineFromFlat,
	validateProjectFile,
} from "@foxscreen/cutti-core/timeline";
import {
	type EditorProjectFile,
	groupCaptionSegments,
	loadEditorProject,
	resolveSourcePath,
	timelineStateOf,
} from "./edit";
import { probeMedia } from "./probe";
import { parseCaptions } from "./transcribe";

const fmt = (n: number): string => n.toFixed(3);

/** 9:16 short frame `--make` stamps + reframes to. */
const SHORT_CANVAS = { width: 1080, height: 1920 } as const;
/** Fallback aspect when the source cannot be probed (offline). */
const FALLBACK_ASPECT = 16 / 9;

export interface HighlightsCliOptions extends HighlightOptions {
	/** Score against (and, with --make, cut from) an existing edited project. */
	project?: string;
	/** Machine output. */
	json: boolean;
	/** Bake candidate n (1-indexed) into a 9:16 short; requires outPath. */
	make?: number;
	/** Output project path for --make. */
	outPath?: string;
	/** Static crop bias [0,1] (default 0.5). --make only. */
	anchorX: number;
	anchorY: number;
	/** Disambiguate multi-source projects / name the raw source video (--make raw mode). */
	source?: string;
}

/** Rebuild segments from a transcript, grouped into sentence-ish lines for cleaner snap. */
async function loadHighlightSegments(transcriptPath: string) {
	const raw = parseCaptions(await readFile(transcriptPath, "utf8"), transcriptPath);
	if (raw.length === 0) throw new Error(`${transcriptPath}: transcript has no segments`);
	// Coalesce WORD-level transcripts into short sentence-ish lines (break on >1s
	// silence, ~10 words/line) so the model reasons over lines and snaps land on
	// natural boundaries. Sentence-level input (each segment already >cap words)
	// passes through one-line-per-segment, preserving its finer snap boundaries.
	const segments = groupCaptionSegments(raw, 10).map((g) => ({
		startSec: g.startSec,
		endSec: g.endSec,
		text: g.text.join(" "),
	}));
	return segments;
}

/** Print the human-readable ranked list (scores as rank hints). */
function printHuman(candidates: HighlightCandidate[], transcriptPath: string): void {
	console.log(
		`${candidates.length} highlight${candidates.length === 1 ? "" : "s"} ` +
			"(SOURCE seconds, [start,end); scores order candidates, not ground truth):",
	);
	let detailLines = 0;
	candidates.forEach((c, i) => {
		const dur = c.endSec - c.startSec;
		console.log(
			`  ${i + 1}  score ${c.score}  [${fmt(c.startSec)}, ${fmt(c.endSec)})  ${dur.toFixed(1)}s` +
				(c.title ? `  ${JSON.stringify(c.title)}` : ""),
		);
		// Truncate detail after ~12 lines, like remove-words match summaries.
		if (detailLines < 12) {
			if (c.hook) {
				console.log(`        hook: ${c.hook}`);
				detailLines++;
			}
			if (c.reason) {
				console.log(`        why:  ${c.reason}`);
				detailLines++;
			}
		}
	});
	if (candidates.length > 0) {
		console.log(
			`bake one:  foxscreen edit highlights ${transcriptPath} --make 1 --out short.foxscreen`,
		);
	}
}

/** `--json` output — token-lean, self-describing coordinate header. */
function printJson(candidates: HighlightCandidate[]): void {
	console.log(
		JSON.stringify(
			{
				timing:
					"SOURCE seconds; ranges half-open [start,end); score 0-99 orders candidates, not calibrated",
				count: candidates.length,
				candidates,
			},
			null,
			2,
		),
	);
}

/** Source width/height → aspect, probed (with an offline fallback + a flag). */
async function sourceAspect(sourcePath: string): Promise<{ aspect: number; probed: boolean }> {
	const p = await probeMedia(sourcePath).catch(() => ({}) as { width?: number; height?: number });
	if (p.width && p.height && p.width > 0 && p.height > 0) {
		return { aspect: p.width / p.height, probed: true };
	}
	return { aspect: FALLBACK_ASPECT, probed: false };
}

/** The reframe warnings every `--make` prints — never silently lossy. */
function makeWarnings(
	anchorX: number,
	anchorY: number,
	probed: boolean,
	clamped: boolean,
): string[] {
	const w = [
		"short has no captions — chain `edit add-captions`",
		`static crop only (anchorX=${anchorX}, anchorY=${anchorY}) — no subject tracking`,
		`canvas hint ${SHORT_CANVAS.width}×${SHORT_CANVAS.height} written; final export size set by render/GUI`,
	];
	if (!probed) {
		w.push(
			`could not probe source aspect — assumed ${FALLBACK_ASPECT.toFixed(3)} (16:9) for the reframe`,
		);
	}
	if (clamped) {
		w.push(
			"reframe scale hit the clip-model ceiling (2×) — the short letterboxes until export can scale further",
		);
	}
	return w;
}

/** The `setClip` reframe op that fits a clip's source into the 9:16 canvas. */
function reframeOp(
	clipId: string,
	aspect: number,
	anchorX: number,
	anchorY: number,
): { op: TimelineOp; clamped: boolean } {
	const patch = reframePatch(aspect, SHORT_CANVAS, anchorX, anchorY);
	return {
		op: {
			op: "setClip",
			clipId,
			patch: { posX: patch.posX, posY: patch.posY, scale: patch.scale, crop: patch.crop },
		},
		clamped: patch.clamped,
	};
}

const idFn = () => `clip-${randomUUID().slice(0, 8)}`;

/** `--make` from a raw transcript: slice → timelineFromFlat → reframe → 9:16 project. */
async function makeFromTranscript(
	candidate: HighlightCandidate,
	sourcePath: string,
	opts: HighlightsCliOptions,
	outPath: string,
): Promise<void> {
	const assetId = randomUUID();
	// A one-segment flat cut over exactly the candidate window; timelineFromFlat
	// rebases it to t=0 and builds the track — the same bake firstcut --timeline uses.
	const flat: CuttiProject = {
		version: 1,
		tracks: [
			{
				kind: "video",
				segments: [
					{
						id: idFn(),
						sourceVideoID: assetId,
						startSeconds: candidate.startSec,
						endSeconds: candidate.endSec,
						text: candidate.title,
						speedRate: 1,
					},
				],
			},
		],
	};
	const { clips, tracks } = timelineFromFlat(flat, { sourcePath, assetId, makeId: idFn });

	const { aspect, probed } = await sourceAspect(sourcePath);
	const clip = clips[0];
	if (!clip) {
		// Empty window (should not happen post-filter) — write an unchanged skeleton.
		throw new Error("candidate produced no clip — window is empty");
	}
	const { op, clamped } = reframeOp(clip.id, aspect, opts.anchorX, opts.anchorY);
	const { state } = applyTimelineOps({ clips, tracks, transitions: [], markers: [] }, [op], idFn);

	const size = await stat(sourcePath).then(
		(s) => s.size,
		() => undefined,
	);
	const project: EditorProjectFile = {
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		mediaLibrary: [
			{
				id: assetId,
				name: clip.name,
				path: sourcePath,
				type: "video",
				...(size !== undefined ? { size } : {}),
			},
		],
		timelineClips: state.clips,
		tracks: state.tracks,
		transitions: [],
		markers: [],
		canvas: { ...SHORT_CANVAS },
	};
	await writeFile(outPath, JSON.stringify(project, null, 2), "utf8");
	console.log(
		`short: candidate window [${fmt(candidate.startSec)}, ${fmt(candidate.endSec)})s → ` +
			`1 clip, ${fmt(clipsTotalDuration(state.clips))}s @ ${SHORT_CANVAS.width}×${SHORT_CANVAS.height}`,
	);
	for (const w of makeWarnings(opts.anchorX, opts.anchorY, probed, clamped))
		console.log(`  ⚠ ${w}`);
	console.log(`saved: ${outPath}`);
}

/** `--make` from an existing project: keep only the candidate window, then reframe. */
async function makeFromProject(
	candidate: HighlightCandidate,
	projectPath: string,
	opts: HighlightsCliOptions,
	outPath: string,
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const sourcePath = resolveSourcePath(state.clips, opts.source);

	// Map the candidate SOURCE range → TIMELINE, then delete the COMPLEMENT
	// (everything outside it) with one atomic rippleDeleteRanges.
	const keep = sourceRangesToTimeline(
		state.clips,
		[[candidate.startSec, candidate.endSec]],
		sourcePath,
	);
	const total = clipsTotalDuration(state.clips);
	const kept = [...keep].sort((a, b) => a[0] - b[0]);
	const complement: Array<[number, number]> = [];
	let cursor = 0;
	for (const [lo, hi] of kept) {
		if (lo > cursor) complement.push([cursor, lo]);
		cursor = Math.max(cursor, hi);
	}
	if (cursor < total) complement.push([cursor, total]);

	const { aspect, probed } = await sourceAspect(sourcePath);

	if (kept.length === 0) {
		// Candidate maps to nothing on the cut timeline — write an unchanged copy
		// (matching remove-words), plus the canvas hint.
		console.log("candidate maps to no surviving timeline range — nothing to keep");
		await writeFile(
			outPath,
			JSON.stringify({ ...data, canvas: { ...SHORT_CANVAS } }, null, 2),
			"utf8",
		);
		console.log(`saved: ${outPath} (unchanged copy + canvas hint)`);
		return;
	}

	// Apply the delete FIRST (it may split clips → new ids), THEN build the
	// reframe ops against the RESULTING clips so ids always resolve. Both stages
	// run against one evolving state with one idFn, so the final write is atomic
	// and deterministic (no second applyTimelineOps pass that could re-mint ids).
	const deleteOps: TimelineOp[] =
		complement.length > 0 ? [{ op: "rippleDeleteRanges", ranges: complement }] : [];
	const afterDelete = applyTimelineOps(state, deleteOps, idFn);
	let clamped = false;
	let skippedReframe = 0;
	const reframeOps: TimelineOp[] = [];
	for (const c of afterDelete.state.clips) {
		if (c.kind === "text") continue; // overlays are not reframed
		// Only reframe picture clips of the media we probed: a different source
		// has a different aspect, and audio-lane clips carry no picture.
		if (c.sourcePath !== sourcePath || afterDelete.state.tracks[c.trackIndex]?.kind === "audio") {
			skippedReframe++;
			continue;
		}
		const r = reframeOp(c.id, aspect, opts.anchorX, opts.anchorY);
		clamped = clamped || r.clamped;
		reframeOps.push(r.op);
	}
	const final = applyTimelineOps(afterDelete.state, reframeOps, idFn);

	const next: EditorProjectFile = {
		...data,
		timelineClips: final.state.clips,
		tracks: final.state.tracks,
		transitions: final.state.transitions,
		markers: final.state.markers,
		canvas: { ...SHORT_CANVAS },
	};
	await writeFile(outPath, JSON.stringify(next, null, 2), "utf8");
	for (const note of [...afterDelete.applied, ...final.applied]) console.log(`  ✓ ${note}`);
	console.log(
		`short: ${fmt(clipsTotalDuration(state.clips))}s → ${fmt(clipsTotalDuration(final.state.clips))}s @ ${SHORT_CANVAS.width}×${SHORT_CANVAS.height}`,
	);
	console.log(`saved: ${outPath}`);
	if (skippedReframe > 0)
		console.log(
			`  ⚠ ${skippedReframe} clip(s) kept their framing (other source or audio lane) — reframe them with setClip if needed`,
		);
	for (const w of makeWarnings(opts.anchorX, opts.anchorY, probed, clamped))
		console.log(`  ⚠ ${w}`);
}

/**
 * `edit highlights <transcript.json>` — score, or (`--make n`) bake a short.
 * A live run needs `config` (env-resolved); the offline smoke points
 * CUTTI_LLM_BASE_URL at a local stub instead of a hatch, keeping the surface clean.
 */
export async function cmdEditHighlights(
	transcriptPath: string,
	config: CuttiLlmConfig | null,
	opts: HighlightsCliOptions,
): Promise<void> {
	const segments = await loadHighlightSegments(transcriptPath);
	if (!config) {
		throw new Error("set CUTTI_LLM_API_KEY (or OPENAI_API_KEY) for `edit highlights`");
	}
	const candidates = await findHighlights(segments, opts, config);

	if (opts.make !== undefined) {
		const n = opts.make;
		const candidate = candidates[n - 1];
		if (!candidate) {
			throw new Error(
				`--make ${n}: only ${candidates.length} candidate(s) found — pick 1..${candidates.length || 1}`,
			);
		}
		const outPath = opts.outPath;
		if (!outPath) throw new Error("--make requires --out <project.foxscreen>");
		if (opts.project) {
			await makeFromProject(candidate, opts.project, opts, outPath);
		} else {
			if (!opts.source) {
				throw new Error(
					"raw-transcript --make needs --source <video> (the media the transcript is from)",
				);
			}
			await makeFromTranscript(candidate, opts.source, opts, outPath);
		}
		// Sanity: the written short must pass the same schema gate loadEditorProject uses.
		const check = validateProjectFile(JSON.parse(await readFile(outPath, "utf8")));
		if (!check.ok) {
			throw new Error(
				`--make wrote an invalid project: ${check.issues.map((x) => x.message).join("; ")}`,
			);
		}
		return;
	}

	if (opts.json) printJson(candidates);
	else printHuman(candidates, transcriptPath);
}

/**
 * `foxscreen edit` — the NLE half of the headless editing API.
 *
 * Operates on DESKTOP editor project files (the `.foxscreen` JSON the GUI's
 * Save Project writes: `{ version, editor, mediaLibrary?, timelineClips?,
 * tracks?, transitions?, … }`). Only the three clip-timeline keys are read and
 * written; every other key (editor regions/settings, media) round-trips
 * untouched, so an agent can edit a project the user later reopens in the GUI.
 *
 * The write path is `applyTimelineOps` from `@foxscreen/cutti-core/timeline` —
 * the same pure functions the editor UI uses, batch-atomic with fail-fast,
 * agent-readable errors.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { CaptionSegment } from "@foxscreen/cutti-core";
import {
	activeTransitions,
	applyTimelineOps,
	buildSequenceFromSelection,
	type CaptionGroup,
	clipAtTime,
	clipEndSec,
	clipHandles,
	clipSourceTimeAt,
	clipsTotalDuration,
	diffClips,
	explodeCarrier,
	foldCaptionGroups,
	fromPersistableSequence,
	KARAOKE_PRESETS,
	linkGroupIds,
	MAX_CLIP_VOLUME,
	makeTrack,
	markerEndSec,
	type PersistableSequence,
	padRanges,
	resolveMarker,
	type Sequence,
	type SequenceMap,
	sequenceDuration,
	sourceRangesToTimeline,
	staleWindowWarning,
	TEXT_ANIM_OUT_PRESETS,
	TEXT_ANIM_PRESETS,
	type TextAnimation,
	type TextAnimOutPreset,
	type TextAnimPreset,
	type TimelineClip,
	type TimelineMarker,
	type TimelineOp,
	type TimelineState,
	type TimelineTrack,
	type Transition,
	timelineToFcpxml,
	toPersistableSequence,
	trackGaps,
	validateProjectFile,
	type WordTiming,
} from "@foxscreen/cutti-core/timeline";
import { loadBeatAnalysis, snapRangesToBeats } from "./beats";
import { extractPeaks, probeMedia } from "./probe";
import {
	extractStillFrame,
	probeAudioStats,
	probeColorStats,
	type RenderOptions,
	renderFrame,
	renderProxy,
} from "./render";
import { computeAudioOffset } from "./sync";
import { parseCaptions } from "./transcribe";

const fmt = (n: number): string => n.toFixed(3);

/** ffprobe-derived source metadata; whole object omitted when probing failed. */
interface MediaProbe {
	width?: number;
	height?: number;
	fps?: number;
	vCodec?: string;
	aCodec?: string;
	hasAudio?: boolean;
}

/** One entry in a desktop project's media bin (mirrors `MediaBin.tsx`'s `MediaAsset`). */
interface MediaAssetEntry {
	id?: string;
	path?: string;
	name?: string;
	type?: string;
	duration?: number;
	size?: number;
	thumbnail?: string | null;
	peaks?: number[];
	/** ffprobe results the GUI card can't all show but agents want; presence = "was probed". */
	probe?: MediaProbe;
	/**
	 * For GENERATED media (a Remotion/HyperFrames/etc. render): where it came
	 * from. foxscreen never renders these itself — the origin is an index back
	 * to the source composition plus a freshness fingerprint, so tooling can
	 * detect staleness and re-render externally. Engine-agnostic by design.
	 */
	origin?: {
		/** Renderer family, free-form ("hyperframes", "remotion", …). */
		kind: string;
		/** The source composition file the rendered media came from. */
		path: string;
		/** `mtime:size` of the origin at registration — staleness check basis. */
		fingerprint?: string;
	};
	[key: string]: unknown;
}

/** Cheap freshness fingerprint of a file (mtime ms + size). */
async function fileFingerprint(path: string): Promise<string | undefined> {
	return stat(path).then(
		(st) => `${Math.round(st.mtimeMs)}:${st.size}`,
		() => undefined,
	);
}

/** The slice of a desktop editor project file this command reads/writes. */
export interface EditorProjectFile {
	version?: unknown;
	editor?: unknown;
	timelineClips?: TimelineClip[];
	tracks?: TimelineTrack[];
	transitions?: Transition[];
	markers?: TimelineMarker[];
	mediaLibrary?: MediaAssetEntry[];
	/**
	 * Optional output-frame HINT (round-tripped like `editor`/`mediaLibrary`,
	 * NOT a timeline-model type). `edit highlights --make` stamps `{1080,1920}`
	 * so a downstream render/GUI export knows the intended 9:16 frame. Absent =
	 * today's behavior (the exporter's own default/flag wins); wave-3's exporter
	 * does not yet consume it — the honest forward seam for a first-class
	 * `setCanvas` op.
	 */
	canvas?: { width: number; height: number };
	/**
	 * Compound-clip children (a project-level map, sibling of mediaLibrary). Each
	 * child persists its clip array as `timelineClips` (root symmetry); the
	 * in-memory {@link Sequence} uses `clips`. Absent = no compound clips.
	 */
	sequences?: Record<string, PersistableSequence>;
	[key: string]: unknown;
}

/** In-memory {@link SequenceMap} from a project file's persisted `sequences`. Pure. */
export function sequenceMapOf(data: EditorProjectFile): SequenceMap {
	const raw = data.sequences ?? {};
	const out: SequenceMap = {};
	for (const [id, seq] of Object.entries(raw)) out[id] = fromPersistableSequence(seq);
	return out;
}

/** File-shape `sequences` from an in-memory {@link SequenceMap} (`clips` → `timelineClips`). Pure. */
function persistSequenceMap(seqs: SequenceMap): Record<string, PersistableSequence> {
	const out: Record<string, PersistableSequence> = {};
	for (const [id, seq] of Object.entries(seqs)) out[id] = toPersistableSequence(seq);
	return out;
}

const VIDEO_EXT = /\.(mp4|mov|webm|mkv|avi|m4v)$/i;
const AUDIO_EXT = /\.(mp3|wav|aac|m4a|flac|ogg)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;

/** Classify an asset by extension; defaults to "video" for unknown types (mirrors `assetKind`). */
function classifyAsset(nameOrPath: string): string {
	if (AUDIO_EXT.test(nameOrPath)) return "audio";
	if (IMAGE_EXT.test(nameOrPath)) return "image";
	if (VIDEO_EXT.test(nameOrPath)) return "video";
	return "video";
}

function baseName(path: string): string {
	const parts = path.split("/");
	return parts[parts.length - 1] || path;
}

/**
 * Write a FRESH desktop editor project holding just the given timeline —
 * the `firstcut/ai --timeline` output path. Mirrors the GUI's Save Project
 * shape (version 2 + empty editor regions) so it opens via Load Project.
 */
export async function writeFreshEditorProject(
	outPath: string,
	source: { sourcePath: string; assetId: string },
	timeline: { clips: TimelineClip[]; tracks: TimelineTrack[] },
): Promise<void> {
	const size = await stat(source.sourcePath).then(
		(s) => s.size,
		() => undefined,
	);
	const asset: MediaAssetEntry = {
		id: source.assetId,
		name: baseName(source.sourcePath),
		path: source.sourcePath,
		type: classifyAsset(source.sourcePath),
	};
	if (size !== undefined) asset.size = size;
	const project: EditorProjectFile = {
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		mediaLibrary: [asset],
		timelineClips: timeline.clips,
		tracks: timeline.tracks,
		transitions: [],
		markers: [],
	};
	await writeFile(outPath, JSON.stringify(project, null, 2), "utf8");
}

/** Joined error lines of a failed validation, ready to throw. */
function validationErrorText(issues: ReturnType<typeof validateProjectFile>["issues"]): string {
	return issues
		.filter((i) => i.severity === "error")
		.map((i) => `${i.path}: ${i.message}`)
		.join("; ");
}

export async function loadEditorProject(path: string): Promise<EditorProjectFile> {
	const data: unknown = JSON.parse(await readFile(path, "utf8"));
	// One shared, tested schema gate in front of EVERY edit subcommand — a
	// malformed project fails at load with the same precise, path-addressed
	// messages `edit validate` prints (warnings never block loading).
	const res = validateProjectFile(data);
	if (!res.ok) throw new Error(`${path}: ${validationErrorText(res.issues)}`);
	return data as EditorProjectFile;
}

export function timelineStateOf(data: EditorProjectFile, seqId?: string): TimelineState {
	const res = validateProjectFile(data);
	if (!res.ok || !res.state) throw new Error(validationErrorText(res.issues));
	if (seqId === undefined) return res.state;
	// --sequence scope: edit the CHILD timeline's triple (children carry NO markers).
	const seqs = sequenceMapOf(data);
	const child = seqs[seqId];
	if (!child) {
		const ids = Object.keys(seqs).join(", ") || "(none)";
		throw new Error(`no sequence "${seqId}" — existing: ${ids}`);
	}
	// Reuse the shared validator to normalize the child (defaults-derive tracks
	// from clips when the child stored none) — same gate the root goes through.
	const childRes = validateProjectFile({
		editor: {},
		timelineClips: child.clips,
		tracks: child.tracks,
		transitions: child.transitions,
	});
	if (!childRes.ok || !childRes.state) {
		throw new Error(`sequence "${seqId}": ${validationErrorText(childRes.issues)}`);
	}
	return { ...childRes.state, markers: [] };
}

/**
 * `edit validate` — schema-check a project file without loading or writing
 * anything. Prints one line per issue (`✗` error / `⚠` warning) with the
 * agent-addressable path, or `{ ok, errors, warnings }` with `--json`. Exit 1
 * on any error; `--strict` promotes warnings to failures (CI use) while the
 * default keeps quirky-but-loadable projects passing.
 */
export async function cmdEditValidate(
	projectPath: string,
	opts: { json: boolean; strict: boolean },
): Promise<void> {
	let data: unknown;
	try {
		data = JSON.parse(await readFile(projectPath, "utf8"));
	} catch (e) {
		if (e instanceof SyntaxError) {
			const issue = { path: "(file)", message: `invalid JSON: ${e.message}` };
			if (opts.json) {
				console.log(JSON.stringify({ ok: false, errors: [issue], warnings: [] }, null, 2));
			} else {
				console.log(`  ✗ ${issue.path}: ${issue.message}`);
				console.log("1 errors, 0 warnings");
			}
			process.exitCode = 1;
			return;
		}
		throw e; // unreadable file etc. — the normal CLI error path
	}
	const res = validateProjectFile(data);
	const errors = res.issues.filter((i) => i.severity === "error");
	const warnings = res.issues.filter((i) => i.severity === "warning");
	const failed = errors.length > 0 || (opts.strict && warnings.length > 0);
	if (opts.json) {
		console.log(
			JSON.stringify(
				{
					// `ok` mirrors the exit code — under --strict warnings fail too, so
					// a JSON consumer keying off `ok` never misses a strict failure.
					ok: !failed,
					...(opts.strict ? { strict: true } : {}),
					errors: errors.map(({ path, message }) => ({ path, message })),
					warnings: warnings.map(({ path, message }) => ({ path, message })),
				},
				null,
				2,
			),
		);
	} else {
		for (const i of res.issues) {
			console.log(`  ${i.severity === "error" ? "✗" : "⚠"} ${i.path}: ${i.message}`);
		}
		if (res.ok) {
			const state = res.state;
			console.log(
				`  ✓ ${projectPath} — ${state?.clips.length ?? 0} clips, ${state?.tracks.length ?? 0} tracks, ` +
					`${state?.transitions.length ?? 0} transitions, ${state?.markers.length ?? 0} markers`,
			);
		}
		console.log(
			`${errors.length} errors, ${warnings.length} warnings` +
				(failed && errors.length === 0 ? " (--strict: warnings fail)" : ""),
		);
	}
	if (failed) process.exitCode = 1;
}

/**
 * Token-lean clip projection for `inspect --json`: fields equal to their
 * defaults are omitted (volume 1, speed 1, opacity 1, identity transform,
 * zero colour grade, …); `endSec` is precomputed so the agent never has to
 * apply the speed formula itself.
 */
/**
 * Build a clip → source-duration lookup from the media bin: matches by
 * `sourcePath` (path) first, then `assetId` (id). Only entries with a numeric
 * `duration` (probed) contribute; returns `undefined` for anything unknown, so
 * {@link clipHandles} omits `tailSec`.
 */
function mediaDurationLookup(
	library: MediaAssetEntry[] | undefined,
): (c: TimelineClip) => number | undefined {
	const byPath = new Map<string, number>();
	const byId = new Map<string, number>();
	for (const m of library ?? []) {
		if (typeof m.duration !== "number") continue;
		if (m.path) byPath.set(m.path, m.duration);
		if (m.id) byId.set(m.id, m.duration);
	}
	return (c) => byPath.get(c.sourcePath) ?? byId.get(c.assetId);
}

function slimClip(
	c: TimelineClip,
	durationOf?: (c: TimelineClip) => number | undefined,
): Record<string, unknown> {
	const out: Record<string, unknown> = {
		id: c.id,
		trackIndex: c.trackIndex,
		startSec: c.startSec,
		endSec: clipEndSec(c),
		inSec: c.inSec,
		outSec: c.outSec,
		sourcePath: c.sourcePath,
		name: c.name,
	};
	if (c.kind && c.kind !== "video") out.kind = c.kind;
	if (c.sequenceId !== undefined) out.sequenceId = c.sequenceId;
	if (c.text !== undefined) out.text = c.text;
	if (c.textStyle !== undefined) out.textStyle = c.textStyle;
	if (c.textAnimation !== undefined) out.textAnimation = c.textAnimation;
	if (c.wordTimings !== undefined) out.wordTimings = c.wordTimings;
	if (c.speed !== undefined && c.speed !== 1) out.speed = c.speed;
	if (c.reversed) out.reversed = true;
	if (c.volume !== undefined && c.volume !== 1) out.volume = c.volume;
	if (c.muted) out.muted = true;
	if (c.fadeInSec) out.fadeInSec = c.fadeInSec;
	if (c.fadeOutSec) out.fadeOutSec = c.fadeOutSec;
	if (c.posX) out.posX = c.posX;
	if (c.posY) out.posY = c.posY;
	if (c.scale !== undefined && c.scale !== 1) out.scale = c.scale;
	if (c.rotationDeg) out.rotationDeg = c.rotationDeg;
	if (c.opacity !== undefined && c.opacity !== 1) out.opacity = c.opacity;
	if (c.blendMode && c.blendMode !== "normal") out.blendMode = c.blendMode;
	if (c.exposure) out.exposure = c.exposure;
	if (c.contrast) out.contrast = c.contrast;
	if (c.saturation) out.saturation = c.saturation;
	if (c.temperature) out.temperature = c.temperature;
	if (c.keyframes && Object.keys(c.keyframes).length > 0) out.keyframes = c.keyframes;
	if (c.linkGroupId) out.linkGroupId = c.linkGroupId;
	// Source handles (SOURCE seconds of unused media each side) so the agent can
	// plan any extend/slip in one inspect→apply cycle. Omit the whole object when
	// there's nothing to say (headSec 0 and tail unknown); omit tailSec alone when
	// the media duration is unknown; a negative tailSec (window over-runs media)
	// is reported as-is.
	const handles = clipHandles(c, durationOf?.(c));
	if (handles && (handles.headSec !== 0 || handles.tailSec !== undefined)) out.handles = handles;
	return out;
}

/** Token-lean marker projection: omit durationSec 0, note "", color "blue", kind "comment". */
function slimMarker(m: TimelineMarker): Record<string, unknown> {
	const out: Record<string, unknown> = { id: m.id, timeSec: m.timeSec, name: m.name };
	if (m.durationSec) out.durationSec = m.durationSec;
	if (m.note) out.note = m.note;
	if (m.color && m.color !== "blue") out.color = m.color;
	if (m.kind && m.kind !== "comment") out.kind = m.kind;
	return out;
}

/** Scoping/folding options for `edit inspect` (all optional; absent = full dump). */
export interface InspectOpts {
	/** TIMELINE seconds [start, end); `end` may be Infinity for open-ended. */
	range?: [number, number];
	/** keep only these clip ids (validated against the whole project). */
	clips?: string[];
	/** keep only clips on these track indices. */
	tracks?: number[];
	/** collapse runs of adjacent same-track text clips into group summaries. */
	foldCaptions?: boolean;
	/** max gap (s) between folded captions. */
	foldGap?: number;
	/** omit per-track gaps arrays. */
	noGaps?: boolean;
	/** scope to a compound-clip CHILD timeline (project.sequences[id]) instead of root. */
	seqId?: string;
}

/** Apply track → clips → range filters (AND); unknown --clips id throws with valid ids. */
function filterInspectClips(all: TimelineClip[], opts: InspectOpts): TimelineClip[] {
	let out = all;
	if (opts.tracks) {
		const want = new Set(opts.tracks);
		out = out.filter((c) => want.has(c.trackIndex));
	}
	if (opts.clips) {
		const valid = new Set(all.map((c) => c.id));
		for (const id of opts.clips) {
			if (!valid.has(id)) {
				const ids = all.map((c) => c.id).join(", ") || "(no clips)";
				throw new Error(`no clip "${id}" — existing clip ids: ${ids}`);
			}
		}
		const want = new Set(opts.clips);
		out = out.filter((c) => want.has(c.id));
	}
	if (opts.range) {
		const [start, end] = opts.range;
		out = out.filter((c) => c.startSec < end && clipEndSec(c) > start);
	}
	return out;
}

export async function cmdEditInspect(
	path: string,
	asJson: boolean,
	opts: InspectOpts = {},
): Promise<void> {
	const data = await loadEditorProject(path);
	const state = timelineStateOf(data, opts.seqId);
	const seqMap = sequenceMapOf(data);
	const live = activeTransitions(state.transitions, state.clips);
	const total = clipsTotalDuration(state.clips);
	const durationOf = mediaDurationLookup(data.mediaLibrary);
	// A compact per-project sequences summary (agent drills into one with
	// --sequence); the child bodies aren't dumped here. Root scope only.
	const sequencesSummary =
		opts.seqId === undefined
			? Object.values(seqMap).map((s) => ({
					id: s.id,
					name: s.name,
					durationSec: round3(sequenceDuration(s)),
					clips: s.clips.length,
					tracks: s.tracks.length,
				}))
			: [];
	// Carriers whose window over-runs a shortened child render black past the end.
	const staleWindows =
		opts.seqId === undefined
			? state.clips
					.filter((c) => c.kind === "sequence")
					.map((c) => staleWindowWarning(c, seqMap))
					.filter((w): w is string => w !== null)
			: [];

	const filtered = filterInspectClips(state.clips, opts);
	const hasFilter = Boolean(opts.range || opts.clips || opts.tracks);
	const filteredEcho = hasFilter
		? {
				...(opts.range
					? { range: [opts.range[0], Number.isFinite(opts.range[1]) ? opts.range[1] : null] }
					: {}),
				...(opts.clips ? { clips: opts.clips } : {}),
				...(opts.tracks ? { tracks: opts.tracks } : {}),
			}
		: undefined;
	const fold = opts.foldCaptions
		? foldCaptionGroups(filtered, opts.foldGap ?? 0.5)
		: { groups: [] as CaptionGroup[], ungrouped: filtered };
	// Link groups summarized once (whole project, not the filtered view) so the
	// agent sees every grouping in one read instead of scanning per-clip fields.
	const linkGroups = linkGroupIds(state.clips).map((id) => ({
		id,
		clipIds: state.clips.filter((c) => c.linkGroupId === id).map((c) => c.id),
	}));

	if (asJson) {
		console.log(
			JSON.stringify(
				{
					project: path,
					timing: "seconds; ranges half-open [start,end); default-valued clip fields omitted",
					durationSec: total,
					...(opts.seqId !== undefined ? { sequenceScope: opts.seqId } : {}),
					...(filteredEcho ? { filtered: filteredEcho } : {}),
					mediaLibrary: (data.mediaLibrary ?? []).map((m) => ({
						id: m.id,
						name: m.name,
						path: m.path,
						type: m.type,
					})),
					tracks: state.tracks.map((t) => {
						const out: Record<string, unknown> = { index: t.index, kind: t.kind, name: t.name };
						if (t.muted) out.muted = true;
						if (t.solo) out.solo = true;
						if (t.locked) out.locked = true;
						if (!opts.noGaps) {
							const gaps = trackGaps(state.clips, t.index, total);
							if (gaps.length > 0) out.gaps = gaps;
						}
						return out;
					}),
					clips: fold.ungrouped.map((c) => slimClip(c, durationOf)),
					...(linkGroups.length > 0 ? { linkGroups } : {}),
					...(opts.foldCaptions ? { captionGroups: fold.groups } : {}),
					transitions: live.map((t) => ({ ...t.transition, window: t.window })),
					markers: [...state.markers].sort((a, b) => a.timeSec - b.timeSec).map(slimMarker),
					...(sequencesSummary.length > 0 ? { sequences: sequencesSummary } : {}),
					...(staleWindows.length > 0 ? { warnings: staleWindows } : {}),
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(`project: ${path}`);
	if (opts.seqId !== undefined) console.log(`sequence scope: ${opts.seqId}`);
	console.log(`media library: ${(data.mediaLibrary ?? []).length} assets`);
	for (const m of data.mediaLibrary ?? []) {
		console.log(`  ${m.id ?? "?"}  ${m.name ?? m.path ?? "?"}`);
	}
	console.log(`tracks: ${state.tracks.length}`);
	for (const t of state.tracks) {
		const flags = [t.muted && "muted", t.solo && "solo", t.locked && "locked"]
			.filter(Boolean)
			.join(" ");
		console.log(`  [${t.index}] ${t.kind} ${t.name}${flags ? `  (${flags})` : ""}`);
	}
	if (filteredEcho) console.log(`filter: ${JSON.stringify(filteredEcho)}`);
	for (const g of fold.groups) {
		console.log(
			`  captions[${g.track}] ${g.count} clips [${fmt(g.startSec)}→${fmt(g.endSec)}]s ${JSON.stringify(g.textPreview)}`,
		);
	}
	console.log(`clips: ${fold.ungrouped.length}${hasFilter ? ` (of ${state.clips.length})` : ""}`);
	for (const c of fold.ungrouped) {
		const extras: string[] = [];
		if (c.kind === "text") extras.push("text");
		if (c.speed !== undefined && c.speed !== 1) extras.push(`${c.speed}x`);
		if (c.volume !== undefined && c.volume !== 1) extras.push(`vol=${c.volume}`);
		if (c.muted) extras.push("muted");
		if (c.opacity !== undefined && c.opacity !== 1) extras.push(`opacity=${c.opacity}`);
		if (c.blendMode && c.blendMode !== "normal") extras.push(c.blendMode);
		if (c.scale !== undefined && c.scale !== 1) extras.push(`scale=${c.scale}`);
		if (c.rotationDeg) extras.push(`rot=${c.rotationDeg}°`);
		if (c.posX || c.posY) extras.push(`pos=(${c.posX ?? 0},${c.posY ?? 0})`);
		if (c.exposure || c.contrast || c.saturation || c.temperature) extras.push("graded");
		if (c.linkGroupId) extras.push(`link=${c.linkGroupId}`);
		console.log(
			`  ${c.id}  track ${c.trackIndex}  [${fmt(c.startSec)}→${fmt(clipEndSec(c))}]s ` +
				`src[${fmt(c.inSec)}→${fmt(c.outSec)}]  ${JSON.stringify(c.name)}${
					extras.length > 0 ? `  (${extras.join(", ")})` : ""
				}`,
		);
	}
	if (linkGroups.length > 0) {
		console.log(`link groups: ${linkGroups.length}`);
		for (const g of linkGroups) console.log(`  ${g.id}  [${g.clipIds.join(", ")}]`);
	}
	console.log(`transitions: ${live.length} live / ${state.transitions.length} stored`);
	for (const t of live) {
		const kind = t.transition.kind ?? "crossfade";
		const dur = t.transition.durationSec !== undefined ? ` ${fmt(t.transition.durationSec)}s` : "";
		console.log(
			`  ${t.transition.id}  ${t.from.id} ⇢ ${t.to.id}  [${fmt(t.window.startSec)}→${fmt(t.window.endSec)}]s  ${kind}${dur}`,
		);
	}
	console.log(`markers: ${state.markers.length}`);
	for (const m of [...state.markers].sort((a, b) => a.timeSec - b.timeSec)) {
		const r = resolveMarker(m);
		const at =
			r.durationSec > 0 ? `[${fmt(r.timeSec)}→${fmt(markerEndSec(m))}]s` : `@ ${fmt(r.timeSec)}s`;
		const meta = r.color !== "blue" ? `${r.kind}, ${r.color}` : r.kind;
		console.log(`  ${r.id}  ${at.padEnd(22)} ${JSON.stringify(r.name)}  (${meta})`);
	}
	if (sequencesSummary.length > 0) {
		console.log(`sequences: ${sequencesSummary.length}`);
		for (const s of sequencesSummary) {
			console.log(
				`  ${s.id}  ${JSON.stringify(s.name)}  ${fmt(s.durationSec)}s  ${s.clips} clips  ${s.tracks} tracks`,
			);
		}
	}
	for (const w of staleWindows) console.log(`  ⚠ ${w}`);
	console.log(`timeline duration: ${fmt(clipsTotalDuration(state.clips))}s`);
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * Apply an op batch to a loaded project and save. Default: per-op change log +
 * duration delta (human). `asJson`: a single machine object with the clip-id
 * delta (added/removed/changed) so a chaining agent re-inspects only touched
 * ids instead of re-dumping the timeline. Throws before writing on any invalid
 * op (fail-fast; nothing written) regardless of mode.
 */
async function applyOpsAndSave(
	data: EditorProjectFile,
	ops: TimelineOp[],
	outPath: string,
	asJson = false,
	seqId?: string,
): Promise<void> {
	// Markers are a ROOT-timeline concept; a --sequence-scoped batch must reject
	// marker ops rather than silently drop them (children carry no markers).
	if (seqId !== undefined) {
		const bad = ops.find(
			(o) => o.op === "addMarker" || o.op === "setMarker" || o.op === "removeMarker",
		);
		if (bad) {
			throw new Error(
				`op "${bad.op}" is not allowed with --sequence: markers are root-timeline only (children carry none)`,
			);
		}
	}
	const seqs = sequenceMapOf(data);
	const before = timelineStateOf(data, seqId);
	const { state, applied } = applyTimelineOps(
		before,
		ops,
		() => `clip-${randomUUID().slice(0, 8)}`,
		{ seqs, hostSeqId: seqId },
	);

	let next: EditorProjectFile;
	if (seqId !== undefined) {
		// Write back into the child; the root triple is untouched (scope isolation).
		const child = seqs[seqId] as Sequence;
		const nextSeqs: SequenceMap = {
			...seqs,
			[seqId]: {
				...child,
				clips: state.clips,
				tracks: state.tracks,
				transitions: state.transitions,
			},
		};
		next = { ...data, sequences: persistSequenceMap(nextSeqs) };
	} else {
		next = {
			...data,
			timelineClips: state.clips,
			tracks: state.tracks,
			transitions: state.transitions,
			markers: state.markers,
		};
	}
	await writeFile(outPath, JSON.stringify(next, null, 2), "utf8");

	// Tail-handle blindness lives in the core (no media knowledge). When a
	// trimClip/slipClip pushed a source window past the media's real end, warn:
	// the extra frames freeze/black at export. Only reachable when the media bin
	// carries a probed duration for the clip.
	const tailWarnings = tailOverrunWarnings(data.mediaLibrary, ops, state.clips);

	if (asJson) {
		const delta = diffClips(before.clips, state.clips);
		console.log(
			JSON.stringify(
				{
					project: outPath,
					timing: "seconds; ranges half-open [start,end)",
					durationSec: {
						before: round3(clipsTotalDuration(before.clips)),
						after: round3(clipsTotalDuration(state.clips)),
					},
					delta: { ...delta, note: "clip-level only; track/transition diffs not reported" },
					applied,
					...(tailWarnings.length > 0 ? { warnings: tailWarnings } : {}),
					saved: outPath,
				},
				null,
				2,
			),
		);
		return;
	}

	for (const note of applied) console.log(`  ✓ ${note}`);
	for (const w of tailWarnings) console.log(`  ⚠ ${w}`);
	console.log(
		`timeline duration: ${fmt(clipsTotalDuration(before.clips))}s → ${fmt(clipsTotalDuration(state.clips))}s`,
	);
	console.log(`saved: ${outPath}`);
}

/**
 * Warn when a trimClip/slipClip in the batch left a clip's SOURCE window ending
 * past the media's real duration (media bin `duration` known). Those frames
 * freeze/black at export — the core can't see media length, so this closes the
 * loop. One line per offending touched clip; empty when nothing over-runs.
 */
function tailOverrunWarnings(
	library: MediaAssetEntry[] | undefined,
	ops: TimelineOp[],
	clips: TimelineClip[],
): string[] {
	const touched = new Set<string>();
	for (const op of ops) {
		if (op.op === "trimClip" || op.op === "slipClip") touched.add(op.clipId);
	}
	if (touched.size === 0) return [];
	const durationOf = mediaDurationLookup(library);
	const warnings: string[] = [];
	for (const c of clips) {
		if (!touched.has(c.id)) continue;
		const dur = durationOf(c);
		if (dur !== undefined && c.outSec > dur + 1e-6) {
			warnings.push(
				`clip ${c.id} source window ends at ${fmt(c.outSec)}s but media is ${fmt(dur)}s — will freeze/black past the end`,
			);
		}
	}
	return warnings;
}

export async function cmdEditApply(
	projectPath: string,
	opsPath: string,
	outPath: string,
	asJson = false,
	seqId?: string,
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	if (seqId !== undefined && !(seqId in (data.sequences ?? {}))) {
		const ids = Object.keys(data.sequences ?? {}).join(", ") || "(none)";
		throw new Error(`no sequence "${seqId}" — existing: ${ids}`);
	}
	const parsed: unknown = JSON.parse(await readFile(opsPath, "utf8"));
	const ops = Array.isArray(parsed) ? parsed : (parsed as { ops?: unknown })?.ops;
	if (!Array.isArray(ops)) {
		throw new Error(`${opsPath}: expected TimelineOp[] or { ops: [...] }`);
	}
	if (asJson) {
		// Same JSON shape on success and op-failure so a chaining agent parses one thing.
		try {
			await applyOpsAndSave(data, ops as TimelineOp[], outPath, true, seqId);
		} catch (e) {
			console.log(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }, null, 2));
			process.exitCode = 1;
		}
		return;
	}
	await applyOpsAndSave(data, ops as TimelineOp[], outPath, false, seqId);
}

/**
 * The single source file a transcript/silence pass runs against. Explicit
 * `--source` wins; otherwise the project must use exactly one source.
 */
export function resolveSourcePath(clips: TimelineClip[], explicit?: string): string {
	if (explicit) return explicit;
	const paths = [...new Set(clips.map((c) => c.sourcePath))];
	if (paths.length === 1 && paths[0]) return paths[0];
	throw new Error(
		paths.length === 0
			? "the timeline has no clips — nothing to edit"
			: `the timeline uses ${paths.length} sources — pass --source <path>. Sources:\n  ${paths.join("\n  ")}`,
	);
}

/** Lowercased, punctuation/whitespace-stripped token for word-face matching. */
function normalizeWord(text: string): string {
	return text.toLowerCase().replace(/[^\p{L}\p{N}']+/gu, "");
}

/** Parse "3,7,12-18" into segment indices (spans inclusive). */
function parseIndexList(spec: string): number[] {
	const out: number[] = [];
	for (const part of spec.split(",")) {
		const token = part.trim();
		if (!token) continue;
		const m = token.match(/^(\d+)(?:-(\d+))?$/);
		if (!m) throw new Error(`--indices: expected N or N-M, got "${token}"`);
		const a = Number(m[1]);
		const b = m[2] !== undefined ? Number(m[2]) : a;
		if (b < a) throw new Error(`--indices: span ${token} is reversed`);
		for (let i = a; i <= b; i++) out.push(i);
	}
	return out;
}

/**
 * How much of the pause AROUND a removed word to take with it, in source
 * seconds. Positive eats into the surrounding silence (snappier); negative
 * leaves a beat of it. Mirrors palmier's cutAggressiveness.
 */
const WORD_PAD_SEC: Record<string, number> = {
	tight: 0.05,
	balanced: 0,
	loose: -0.04,
};

/**
 * `edit remove-words` — Descript-style word removal on a saved editor project.
 *
 * The transcript is SOURCE-time (`foxscreen transcribe` output for the same
 * media the clips play). Matched segments' spans are padded per `--pad`,
 * mapped onto the timeline (speed/trim-aware; occurrences already cut away
 * are skipped automatically), then removed with one atomic
 * `rippleDeleteRanges` across all tracks.
 */
export async function cmdEditRemoveWords(
	projectPath: string,
	transcriptPath: string,
	opts: {
		match?: string;
		indices?: string;
		source?: string;
		pad: string;
		snapBeats?: string;
		snapTol: number;
		outPath: string;
	},
): Promise<void> {
	if ((opts.match ? 1 : 0) + (opts.indices ? 1 : 0) !== 1) {
		throw new Error('pass exactly one of --match "um,uh,…" or --indices "3,7,12-18"');
	}
	if (!(opts.pad in WORD_PAD_SEC)) {
		throw new Error(
			`--pad must be one of ${Object.keys(WORD_PAD_SEC).join("|")}, got "${opts.pad}"`,
		);
	}
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const sourcePath = resolveSourcePath(state.clips, opts.source);
	const segments = parseCaptions(await readFile(transcriptPath, "utf8"), transcriptPath);

	let picked: Array<{ index: number; text: string; startSec: number; endSec: number }> = [];
	if (opts.match) {
		const wanted = new Set(
			opts.match
				.split(",")
				.map((w) => normalizeWord(w))
				.filter(Boolean),
		);
		if (wanted.size === 0) throw new Error("--match resolved to no tokens");
		picked = segments
			.map((s, index) => ({ index, ...s }))
			.filter((s) => wanted.has(normalizeWord(s.text)));
	} else if (opts.indices) {
		const indices = parseIndexList(opts.indices);
		for (const i of indices) {
			const seg = segments[i];
			if (!seg) {
				throw new Error(
					`--indices: segment #${i} out of range (transcript has ${segments.length})`,
				);
			}
			picked.push({ index: i, ...seg });
		}
	}
	if (picked.length === 0) {
		console.log("no matching segments — nothing removed");
		console.log(`saved: ${opts.outPath} (unchanged copy)`);
		await writeFile(opts.outPath, JSON.stringify(data, null, 2), "utf8");
		return;
	}

	let sourceRanges = padRanges(
		picked.map((s) => [s.startSec, s.endSec] as [number, number]),
		WORD_PAD_SEC[opts.pad] ?? 0,
	);
	console.log(`matched ${picked.length} segment(s):`);
	for (const s of picked.slice(0, 12)) {
		console.log(`  ✂ #${s.index} [${fmt(s.startSec)}→${fmt(s.endSec)}]s ${JSON.stringify(s.text)}`);
	}
	if (picked.length > 12) console.log(`  … ${picked.length - 12} more`);
	if (opts.snapBeats) {
		sourceRanges = snapRangesToBeats(
			sourceRanges,
			await loadBeatAnalysis(opts.snapBeats),
			opts.snapTol,
		);
	}
	const timelineRanges = sourceRangesToTimeline(state.clips, sourceRanges, sourcePath);
	if (timelineRanges.length === 0) {
		console.log("all matched words were already cut from the timeline — nothing removed");
		await writeFile(opts.outPath, JSON.stringify(data, null, 2), "utf8");
		console.log(`saved: ${opts.outPath} (unchanged copy)`);
		return;
	}
	await applyOpsAndSave(data, [{ op: "rippleDeleteRanges", ranges: timelineRanges }], opts.outPath);
}

/**
 * `edit export-fcpxml` — hand the timeline to DaVinci Resolve / Final Cut Pro.
 * Pure XML generation from the clip timeline (core timeline/fcpxml.ts); drops
 * (colour grades, flips, blend modes) are printed as warnings.
 */
export async function cmdEditExportFcpxml(
	projectPath: string,
	opts: { fps: number; width: number; height: number; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	if (state.clips.length === 0) throw new Error("the timeline has no clips — nothing to export");
	const { xml, warnings } = timelineToFcpxml(state.clips, {
		fps: opts.fps,
		width: opts.width,
		height: opts.height,
		name: baseName(projectPath).replace(/\.foxscreen$/, ""),
		sequences: sequenceMapOf(data),
	});
	await writeFile(opts.outPath, xml, "utf8");
	for (const w of warnings) console.log(`  ⚠ ${w}`);
	console.log(
		`fcpxml: ${state.clips.length} clips, ${fmt(clipsTotalDuration(state.clips))}s @ ${opts.fps}fps`,
	);
	console.log(`saved: ${opts.outPath} (import into Resolve/FCP; media links to original paths)`);
}

/**
 * `edit sequences` — list the project's compound-clip children (like the
 * add-media listing). Drill into one with `edit inspect --sequence <id>`.
 */
export async function cmdEditSequences(projectPath: string, asJson: boolean): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const seqs = sequenceMapOf(data);
	const rows = Object.values(seqs).map((s) => ({
		id: s.id,
		name: s.name,
		durationSec: round3(sequenceDuration(s)),
		clips: s.clips.length,
		tracks: s.tracks.length,
	}));
	if (asJson) {
		console.log(JSON.stringify({ project: projectPath, sequences: rows }, null, 2));
		return;
	}
	console.log(`sequences: ${rows.length}`);
	for (const r of rows) {
		console.log(
			`  ${r.id}  ${JSON.stringify(r.name)}  ${fmt(r.durationSec)}s  ${r.clips} clips  ${r.tracks} track${r.tracks === 1 ? "" : "s"}`,
		);
	}
}

/**
 * `edit add-sequence` — place an EXISTING child as a carrier (thin wrapper over
 * the addSequence op, so the op's validation/clamp/cycle checks all apply).
 */
export async function cmdEditAddSequence(
	projectPath: string,
	sequenceId: string,
	opts: {
		trackIndex: number;
		atSec?: number;
		inSec?: number;
		outSec?: number;
		outPath: string;
	},
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(
		data,
		[
			{
				op: "addSequence",
				sequenceId,
				trackIndex: opts.trackIndex,
				...(opts.atSec !== undefined ? { startSec: opts.atSec } : {}),
				...(opts.inSec !== undefined ? { inSec: opts.inSec } : {}),
				...(opts.outSec !== undefined ? { outSec: opts.outSec } : {}),
			},
		],
		opts.outPath,
	);
}

/**
 * `edit nest` — fold a clip selection into a NEW child sequence + carrier
 * (project-level mutation of both `timelineClips` and the `sequences` map, one
 * atomic write). Geometry is the pure {@link buildSequenceFromSelection}; this
 * is the thin IO wrapper (validates ids/locks, mints ids, writes the file).
 */
export async function cmdEditNest(
	projectPath: string,
	clipIds: string[],
	opts: { name?: string; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const byId = new Map(state.clips.map((c) => [c.id, c]));
	for (const id of clipIds) {
		const c = byId.get(id);
		if (!c) {
			const ids = state.clips.map((c) => c.id).join(", ") || "(no clips)";
			throw new Error(`no clip "${id}" — existing clip ids: ${ids}`);
		}
		const track = state.tracks.find((t) => t.index === c.trackIndex);
		if (track?.locked) {
			throw new Error(
				`clip "${id}" is on locked track ${c.trackIndex} — unlock it first (setTrack)`,
			);
		}
	}
	if (clipIds.length === 0) throw new Error("edit nest needs at least one clip id");

	const seqs = sequenceMapOf(data);
	// Fresh, collision-free ids for the child sequence + its clips + the carrier.
	const seqId = `seq-${randomUUID().slice(0, 8)}`;
	const name = opts.name ?? `Sequence ${Object.keys(seqs).length + 1}`;
	const makeId = () => `clip-${randomUUID().slice(0, 8)}`;
	const res = buildSequenceFromSelection(state.clips, state.transitions, clipIds, {
		seqId,
		name,
		trackCount: state.tracks.length,
		makeId,
	});

	// Append a track if the carrier landed on a new lane (its span was occupied).
	const tracks = res.appendTrack ? [...state.tracks, makeTrack(state.tracks.length)] : state.tracks;

	const nextSeqs: SequenceMap = { ...seqs, [seqId]: res.seq };
	const next: EditorProjectFile = {
		...data,
		timelineClips: [...res.remainingClips, res.carrier],
		tracks: tracks as TimelineTrack[],
		transitions: res.remainingTransitions,
		sequences: persistSequenceMap(nextSeqs),
	};
	await writeFile(opts.outPath, JSON.stringify(next, null, 2), "utf8");

	console.log(
		`  ✓ nest → ${seqId} (${res.seq.clips.length} clips) + carrier ${res.carrier.id} @ track ${res.carrier.trackIndex} [${fmt(res.carrier.startSec)}, ${fmt(clipEndSec(res.carrier))})`,
	);
	if (res.appendTrack) console.log(`  ⚠ selection span occupied — carrier placed on a new track`);
	console.log(`sequences: ${Object.keys(seqs).length} → ${Object.keys(nextSeqs).length}`);
	console.log(`saved: ${opts.outPath}`);
}

/**
 * `edit explode` — flatten ONE carrier back into host clips in place (one
 * level). The child map entry is KEPT (live reference for other instances).
 * Geometry is the pure {@link explodeCarrier}.
 */
export async function cmdEditExplode(
	projectPath: string,
	carrierId: string,
	opts: { trackIndex?: number; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const carrier = state.clips.find((c) => c.id === carrierId);
	if (!carrier) {
		const ids = state.clips.map((c) => c.id).join(", ") || "(no clips)";
		throw new Error(`no clip "${carrierId}" — existing clip ids: ${ids}`);
	}
	if (carrier.kind !== "sequence" || !carrier.sequenceId) {
		throw new Error(
			`clip "${carrierId}" is not a sequence carrier (kind "${carrier.kind ?? "video"}")`,
		);
	}
	const seqs = sequenceMapOf(data);
	const child = seqs[carrier.sequenceId];
	if (!child) {
		throw new Error(
			`carrier "${carrierId}" references missing sequence "${carrier.sequenceId}" — nothing to explode`,
		);
	}
	const startTrack = opts.trackIndex ?? carrier.trackIndex;
	const makeId = () => `clip-${randomUUID().slice(0, 8)}`;
	const res = explodeCarrier(carrier, child, startTrack, makeId);

	// The exploded children may land on lanes past the current track count.
	const maxLane = res.clips.reduce((m, c) => Math.max(m, c.trackIndex), state.tracks.length - 1);
	const tracks = [...state.tracks];
	while (tracks.length <= maxLane) tracks.push(makeTrack(tracks.length));

	const next: EditorProjectFile = {
		...data,
		timelineClips: [...state.clips.filter((c) => c.id !== carrierId), ...res.clips],
		tracks,
		transitions: [...state.transitions, ...res.transitions],
		// The map entry is NOT consumed — other carriers keep their live reference.
	};
	await writeFile(opts.outPath, JSON.stringify(next, null, 2), "utf8");

	const laneSpan =
		res.clips.length > 0
			? `tracks ${Math.min(...res.clips.map((c) => c.trackIndex))}..${maxLane}`
			: "(no clips in window)";
	console.log(`  ✓ explode ${carrierId} → ${res.clips.length} clips onto ${laneSpan}`);
	for (const w of res.warnings) console.log(`  ⚠ ${w}`);
	console.log(`saved: ${opts.outPath}`);
}

/** Format seconds as YouTube timestamps: MM:SS, or H:MM:SS past an hour. */
function ytTimestamp(sec: number): string {
	const total = Math.max(0, Math.floor(sec));
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const pad = (n: number) => String(n).padStart(2, "0");
	return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * `edit export-chapters` — turn `kind:"chapter"` markers into a chapter list,
 * either a YouTube description block (default) or an ffmpeg FFMETADATA1 file.
 * Pure string generation; markers are the only substrate. YouTube validation is
 * advisory (warn, never fail) — foxscreen's warnings-over-silent-loss rule.
 */
export async function cmdEditExportChapters(
	projectPath: string,
	opts: { format: "youtube" | "ffmpeg"; outPath?: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const chapters = state.markers
		.filter((m) => resolveMarker(m).kind === "chapter")
		.map(resolveMarker)
		.sort((a, b) => a.timeSec - b.timeSec);

	if (chapters.length === 0) {
		console.log(`⚠ no kind:"chapter" markers in ${projectPath} — nothing to export`);
		return;
	}

	const warnings: string[] = [];
	const emit = async (body: string, label: string) => {
		if (opts.outPath) {
			await writeFile(opts.outPath, `${body}\n`, "utf8");
			console.log(`saved: ${opts.outPath} (${label})`);
		} else {
			console.log(body);
		}
		for (const w of warnings) console.log(`⚠ ${w}`);
	};

	if (opts.format === "youtube") {
		const lines: Array<{ timeSec: number; title: string }> = chapters.map((c, idx) => ({
			timeSec: c.timeSec,
			title: c.name.trim() || `Chapter ${idx + 1}`,
		}));
		for (const [idx, c] of chapters.entries()) {
			if (!c.name.trim()) {
				warnings.push(
					`chapter at ${ytTimestamp(c.timeSec)} has no name — used "Chapter ${idx + 1}"`,
				);
			}
		}
		if (lines.length === 0 || lines[0].timeSec > 0) {
			lines.unshift({ timeSec: 0, title: "Intro" });
			warnings.push(
				'no chapter at 0:00; prepended "00:00 Intro" (YouTube requires the first chapter at 0:00)',
			);
		}
		if (lines.length < 3) {
			warnings.push(`YouTube needs >= 3 chapters to show a chapter list; got ${lines.length}`);
		}
		for (let k = 1; k < lines.length; k++) {
			const gap = lines[k].timeSec - lines[k - 1].timeSec;
			if (gap < 10) {
				warnings.push(
					`chapter "${lines[k].title}" is <10s after the previous one; YouTube may reject the list`,
				);
			}
		}
		const body = lines.map((l) => `${ytTimestamp(l.timeSec)} ${l.title}`).join("\n");
		await emit(body, "YouTube chapters");
		return;
	}

	// ffmpeg FFMETADATA1: one [CHAPTER] block per marker, END = next START (last = total).
	const totalMs = Math.round(clipsTotalDuration(state.clips) * 1000);
	const blocks: string[] = [";FFMETADATA1"];
	for (const [idx, c] of chapters.entries()) {
		const startMs = Math.round(c.timeSec * 1000);
		const endMs =
			idx + 1 < chapters.length ? Math.round(chapters[idx + 1].timeSec * 1000) : totalMs;
		const title = c.name.trim() || `Chapter ${idx + 1}`;
		if (!c.name.trim()) warnings.push(`chapter ${idx + 1} has no name — used "${title}"`);
		blocks.push(
			"[CHAPTER]",
			"TIMEBASE=1/1000",
			`START=${startMs}`,
			`END=${Math.max(endMs, startMs)}`,
			`title=${title}`,
		);
	}
	await emit(blocks.join("\n"), "FFMETADATA1 chapters");
	if (!opts.outPath) {
		console.log(
			"# embed:  ffmpeg -i out.mp4 -i chapters.txt -map_metadata 1 -codec copy out-chapters.mp4",
		);
	}
}

/**
 * `edit add-markers` — batch-place markers from a JSON file. A thin convenience
 * over `apply` with addMarker ops: accepts a bare array or `{ markers: [...] }`
 * of addMarker specs so an agent can pin many at once (chapters from a transcript,
 * beats from a beatmap). Validation is the ops executor's (fail-fast, per-index).
 */
export async function cmdEditAddMarkers(
	projectPath: string,
	markersPath: string,
	opts: { outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const raw = JSON.parse(await readFile(markersPath, "utf8")) as unknown;
	const specs = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object" && Array.isArray((raw as { markers?: unknown }).markers)
			? (raw as { markers: unknown[] }).markers
			: null;
	if (!specs) {
		throw new Error(
			`${markersPath}: expected a JSON array of marker specs or { "markers": [...] }`,
		);
	}
	const ops: TimelineOp[] = specs.map((s) => ({ op: "addMarker", ...(s as object) }) as TimelineOp);
	await applyOpsAndSave(data, ops, opts.outPath);
}

/**
 * `edit render` — headless PROXY mp4 via ffmpeg (see render.ts for what the
 * proxy renders vs. what only the GUI export applies).
 */
export async function cmdEditRender(
	projectPath: string,
	opts: RenderOptions & { json: boolean },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	if (!opts.json && !opts.dryRun) {
		console.log(
			`rendering proxy: ${state.clips.length} clips, ${fmt(clipsTotalDuration(state.clips))}s → ${opts.width}×${opts.height}@${opts.fps}`,
		);
	}
	const result = await renderProxy(state.clips, opts);

	if (opts.dryRun) {
		if (opts.json) {
			console.log(
				JSON.stringify(
					{
						dryRun: true,
						plan: result.plan,
						durationSec: round3(result.durationSec),
						codec: result.codec,
						container: result.container,
						audioOnly: result.audioOnly,
						range: result.range,
						warnings: result.warnings,
					},
					null,
					2,
				),
			);
		} else {
			console.log(`plan: ${result.plan}`);
			for (const w of result.warnings) console.log(`  ⚠ ${w}`);
		}
		return;
	}

	const sizeBytes = await stat(opts.outPath).then(
		(s) => s.size,
		() => undefined,
	);
	if (opts.json) {
		console.log(
			JSON.stringify(
				{
					path: opts.outPath,
					durationSec: round3(result.durationSec),
					width: opts.width,
					height: opts.height,
					fps: opts.fps,
					codec: result.codec,
					container: result.container,
					audioOnly: result.audioOnly,
					range: result.range,
					...(sizeBytes !== undefined ? { sizeBytes } : {}),
					warnings: result.warnings,
				},
				null,
				2,
			),
		);
		return;
	}
	for (const w of result.warnings) console.log(`  ⚠ ${w}`);
	console.log(`saved: ${opts.outPath}`);
}

/**
 * `edit frame` — render one PNG of the top clip at a TIMELINE moment (the agent's
 * SIGHT primitive). Resolves the top clip (like inspect-color), maps to SOURCE
 * time (speed/trim-aware), and burns a `t=…s` label unless `--no-label`.
 */
export async function cmdEditFrame(
	projectPath: string,
	opts: { atSec: number; outPath: string; width: number; height: number; label: boolean },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const clip = clipAtTime(state.clips, opts.atSec);
	if (!clip) {
		throw new Error(
			`no video clip at ${fmt(opts.atSec)}s — timeline is [0, ${fmt(clipsTotalDuration(state.clips))})`,
		);
	}
	const sourceSec = clipSourceTimeAt(clip, opts.atSec);
	await renderFrame(clip.sourcePath, sourceSec, {
		outPath: opts.outPath,
		width: opts.width,
		height: opts.height,
		label: opts.label ? `t=${fmt(opts.atSec)}s` : undefined,
	});
	console.log(
		`  ✓ frame at ${fmt(opts.atSec)}s (clip ${clip.id}, source ${fmt(sourceSec)}s) → ${opts.width}×${opts.height}`,
	);
	console.log("  ⚠ proxy frame: top clip only — no text/transform/grade/lower lanes");
	console.log(`saved: ${opts.outPath}`);
}

/**
 * `edit inspect-color` — quantitative colour readout at a TIMELINE moment:
 * resolves the top clip under the playhead, converts to its SOURCE time
 * (speed/trim-aware) and runs ffmpeg signalstats on that frame. Gives the
 * agent numbers (luma/RGB/saturation/warm-cool) instead of eyes, plus the
 * clip's current grade so it can decide setClip adjustments.
 */
export async function cmdEditInspectColor(projectPath: string, atSec: number): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const clip = clipAtTime(state.clips, atSec);
	if (!clip) {
		throw new Error(
			`no video clip at ${fmt(atSec)}s — timeline is [0, ${fmt(clipsTotalDuration(state.clips))})`,
		);
	}
	const sourceSec = clipSourceTimeAt(clip, atSec);
	const stats = await probeColorStats(clip.sourcePath, sourceSec);
	console.log(
		JSON.stringify(
			{
				timelineSec: atSec,
				clipId: clip.id,
				sourceSec,
				stats,
				currentGrade: {
					exposure: clip.exposure ?? 0,
					contrast: clip.contrast ?? 0,
					saturation: clip.saturation ?? 0,
					temperature: clip.temperature ?? 0,
				},
				hints:
					"luma.avg < 90 → raise exposure; > 170 → lower. warmCool > 0.1 → cool with temperature < 0; < -0.1 → warm it. saturation < 0.15 → raise saturation.",
			},
			null,
			2,
		),
	);
}

/**
 * `edit sync` — align a target clip to a reference clip by their audio
 * (multicam). Reports the source-time offset + confidence; with --apply the
 * target clip is moved so the shared sound co-occurs on the timeline.
 * Assumes both clips play at 1x (retimed clips warn).
 */
export async function cmdEditSync(
	projectPath: string,
	referenceClipId: string,
	targetClipId: string,
	opts: { windowSec: number; apply: boolean; minConfidence: number; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const ref = state.clips.find((c) => c.id === referenceClipId);
	const tgt = state.clips.find((c) => c.id === targetClipId);
	if (!ref || !tgt) {
		const ids = state.clips.map((c) => c.id).join(", ");
		throw new Error(`clip not found — existing clip ids: ${ids}`);
	}
	if (ref.sourcePath === tgt.sourcePath) {
		throw new Error("reference and target play the same source — nothing to sync");
	}
	if ((ref.speed ?? 1) !== 1 || (tgt.speed ?? 1) !== 1) {
		console.log("  ⚠ retimed clip(s): alignment assumes 1x playback");
	}
	const { offsetSec, confidence } = await computeAudioOffset(
		ref.sourcePath,
		tgt.sourcePath,
		opts.windowSec,
	);
	// Event at ref source sA appears in target source at sA + offset; putting the
	// target's left edge here makes the shared sound co-occur on the timeline.
	const rawStart = ref.startSec - ref.inSec + tgt.inSec - offsetSec;
	console.log(
		JSON.stringify(
			{
				offsetSec,
				confidence: Number(confidence.toFixed(3)),
				method: `audio-envelope cross-correlation (100Hz, ±${opts.windowSec}s)`,
				target: {
					clipId: tgt.id,
					currentStartSec: tgt.startSec,
					suggestedStartSec: rawStart,
					...(rawStart < 0
						? {
								note: `negative start: --apply will trim ${(-rawStart).toFixed(3)}s off the target's head and park it at t=0`,
							}
						: {}),
				},
			},
			null,
			2,
		),
	);
	if (!opts.apply) {
		console.log("(dry run — pass --apply to move the target clip)");
		return;
	}
	if (confidence < opts.minConfidence) {
		throw new Error(
			`confidence ${confidence.toFixed(3)} below --min-confidence ${opts.minConfidence} — refusing to move (widen --window or check the sources share audio)`,
		);
	}
	if (rawStart >= 0) {
		await applyOpsAndSave(
			data,
			[{ op: "moveClip", clipId: tgt.id, startSec: rawStart }],
			opts.outPath,
		);
		return;
	}
	// Negative start: the target's audio lags — park the clip at 0 and advance its
	// in-point by the remainder so alignment still holds (loses that much head).
	const advance = -rawStart;
	if (tgt.outSec - (tgt.inSec + advance) < 0.1) {
		throw new Error(
			`aligning would consume the whole target clip (needs ${advance.toFixed(3)}s of head) — check the offset`,
		);
	}
	console.log(`  ⚠ trimming ${advance.toFixed(3)}s off the target's head to align at t=0`);
	await applyOpsAndSave(
		data,
		[
			// trim start at timeline position advances inSec by the same amount…
			{ op: "trimClip", clipId: tgt.id, edge: "start", toSec: tgt.startSec + advance },
			// …then park the (now shorter) clip at t=0 — the shared sound co-occurs.
			{ op: "moveClip", clipId: tgt.id, startSec: 0 },
		],
		opts.outPath,
	);
}

/**
 * `edit media-status` — freshness report for GENERATED assets (those with an
 * `origin` index). foxscreen never re-renders; it only tells the agent which
 * rendered files are stale (source composition changed since registration) or
 * broken (files missing), so the external renderer (HyperFrames/Remotion/…)
 * can be re-run and the asset re-registered via add-media.
 */
export async function cmdEditMediaStatus(projectPath: string): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const assets = data.mediaLibrary ?? [];
	const report = [];
	for (const asset of assets) {
		const rendered = asset.path ? await fileFingerprint(asset.path) : undefined;
		if (!asset.origin) {
			report.push({
				id: asset.id,
				path: asset.path,
				status: rendered ? "plain" : "missing-file",
			});
			continue;
		}
		const originNow = await fileFingerprint(asset.origin.path);
		let status: string;
		if (!rendered) status = "missing-render";
		else if (!originNow) status = "missing-origin";
		else if (!asset.origin.fingerprint) status = "unknown-freshness";
		else if (originNow !== asset.origin.fingerprint) status = "stale";
		else status = "fresh";
		report.push({
			id: asset.id,
			path: asset.path,
			origin: { kind: asset.origin.kind, path: asset.origin.path },
			status,
		});
	}
	const stale = report.filter((r) => r.status === "stale" || r.status.startsWith("missing"));
	console.log(
		JSON.stringify(
			{
				assets: report,
				hint:
					stale.length > 0
						? "stale/missing: re-render with the origin's own tool, then `edit add-media <rendered> --origin <kind>:<path>` to refresh the fingerprint"
						: "all generated assets are fresh",
			},
			null,
			2,
		),
	);
}

/** Break between caption groups when the source gap between segments exceeds this. */
const CAPTION_GAP_BREAK_SEC = 1.0;

/** One grouped caption line: joined text + its source span + per-word source spans. */
export interface CaptionWordGroup {
	text: string[];
	startSec: number;
	endSec: number;
	words: Array<{ text: string; startSec: number; endSec: number }>;
}

/** Subdivide a segment's source span evenly across its words (for karaoke timings). */
function segToWords(seg: {
	text: string;
	startSec: number;
	endSec: number;
}): CaptionWordGroup["words"] {
	const words = seg.text.trim().split(/\s+/).filter(Boolean);
	const span = (seg.endSec - seg.startSec) / Math.max(1, words.length);
	return words.map((text, k) => ({
		text,
		startSec: seg.startSec + k * span,
		endSec: seg.startSec + (k + 1) * span,
	}));
}

/**
 * Group consecutive transcript segments into caption-line groups: append up to
 * `maxWords` words, breaking early when the SOURCE gap to the previous segment
 * exceeds `gapBreakSec`. Shared by `add-captions` (max ~5 words/line) and
 * `highlights` (large maxWords → sentence-ish segments for cleaner snap
 * boundaries). All times are SOURCE seconds.
 */
export function groupCaptionSegments(
	segments: CaptionSegment[],
	maxWords: number,
	gapBreakSec: number = CAPTION_GAP_BREAK_SEC,
): CaptionWordGroup[] {
	const groups: CaptionWordGroup[] = [];
	for (const seg of segments) {
		const word = seg.text.trim();
		if (!word) continue;
		const prev = groups[groups.length - 1];
		const wordsIn = word.split(/\s+/).length;
		if (
			prev &&
			prev.text.reduce((n, w) => n + w.split(/\s+/).length, 0) + wordsIn <= maxWords &&
			seg.startSec - prev.endSec < gapBreakSec
		) {
			prev.text.push(word);
			prev.endSec = Math.max(prev.endSec, seg.endSec);
			prev.words.push(...segToWords(seg));
		} else {
			groups.push({
				text: [word],
				startSec: seg.startSec,
				endSec: seg.endSec,
				words: segToWords(seg),
			});
		}
	}
	return groups;
}

/**
 * `edit add-captions` — bake the transcript into text-clip captions that
 * follow the EDITED timeline.
 *
 * Consecutive transcript segments group up to `--max-words` words (breaking
 * early at silence gaps > 1s in source time); each group's source span is
 * mapped onto the timeline (speed/trim-aware — words that were cut away
 * simply produce no caption, and a group split by an edit yields one caption
 * clip per surviving span). Captions land as `kind:"text"` clips on
 * `--track` (default 1), styled lower-third with a translucent pill.
 *
 * `--animate <preset>` adds a text animation to every caption clip; karaoke
 * presets also get per-clip `wordTimings` (each word's SOURCE span mapped to
 * the edited timeline, then made clip-relative — cut words simply produce no
 * timing, the survivors still animate). `typewriter` reveals per character
 * and needs no word timings. `--highlight #hex` alone implies
 * `highlightBlock`. `--exit <fadeOut|popOut|slideDown>` adds an out
 * animation over the last rampSec of each caption (requires `--animate`).
 */
export async function cmdEditAddCaptions(
	projectPath: string,
	transcriptPath: string,
	opts: {
		maxWords: number;
		trackIndex: number;
		fontSize?: number;
		color?: string;
		source?: string;
		animate?: string;
		highlight?: string;
		exit?: string;
		outPath: string;
	},
): Promise<void> {
	let preset: TextAnimPreset | undefined;
	if (opts.animate !== undefined && opts.animate !== "off") {
		if (opts.animate === "wordSlide") {
			throw new Error(
				`--animate wordSlide is deferred, not yet supported — presets: ${TEXT_ANIM_PRESETS.join(", ")}`,
			);
		}
		if (!(TEXT_ANIM_PRESETS as readonly string[]).includes(opts.animate)) {
			throw new Error(
				`--animate must be "off" or one of: ${TEXT_ANIM_PRESETS.join(", ")} (got "${opts.animate}")`,
			);
		}
		preset = opts.animate as TextAnimPreset;
	} else if (opts.animate === undefined && opts.highlight !== undefined) {
		// Setting a highlight colour clearly implies karaoke.
		preset = "highlightBlock";
	}
	let outPreset: TextAnimOutPreset | undefined;
	if (opts.exit !== undefined) {
		if (!(TEXT_ANIM_OUT_PRESETS as readonly string[]).includes(opts.exit)) {
			throw new Error(
				`--exit must be one of: ${TEXT_ANIM_OUT_PRESETS.join(", ")} (got "${opts.exit}")`,
			);
		}
		if (preset === undefined) {
			throw new Error(
				`--exit requires --animate <preset> (the out slot rides textAnimation; presets: ${TEXT_ANIM_PRESETS.join(", ")})`,
			);
		}
		outPreset = opts.exit as TextAnimOutPreset;
	}
	// Validate the colour up front — an op-level failure after the summary line
	// would print a success-looking delta for a batch that never applied.
	if (opts.highlight !== undefined && !/^#[0-9a-fA-F]{6}$/.test(opts.highlight)) {
		throw new Error(
			`--highlight must be a #rrggbb hex colour, got ${JSON.stringify(opts.highlight)}`,
		);
	}
	const textAnimation: TextAnimation | undefined = preset
		? {
				preset,
				...(opts.highlight !== undefined ? { highlightColor: opts.highlight } : {}),
				...(outPreset ? { out: outPreset } : {}),
			}
		: undefined;
	const wantWordTimings = preset !== undefined && KARAOKE_PRESETS.has(preset);

	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const sourcePath = resolveSourcePath(state.clips, opts.source);
	const segments = parseCaptions(await readFile(transcriptPath, "utf8"), transcriptPath);
	if (segments.length === 0) throw new Error(`${transcriptPath}: transcript has no segments`);

	// Group source segments into caption lines (per-word SOURCE spans kept for
	// karaoke timings). Shared with `edit highlights`.
	const groups = groupCaptionSegments(segments, opts.maxWords);

	const textStyle = {
		...(opts.fontSize !== undefined ? { fontSize: opts.fontSize } : {}),
		...(opts.color !== undefined ? { color: opts.color } : {}),
		backgroundColor: "rgba(0,0,0,0.55)",
		anchorV: "bottom" as const,
	};

	const ops: TimelineOp[] = [];
	// Auto-create lanes up to the caption track (a firstcut --timeline project has one lane).
	for (let lane = state.tracks.length; lane <= opts.trackIndex; lane++) {
		ops.push({ op: "addTrack" });
	}
	for (const g of groups) {
		const spans = sourceRangesToTimeline(state.clips, [[g.startSec, g.endSec]], sourcePath);
		for (const [a, b] of spans) {
			if (b - a < 0.1) continue; // sub-MIN caption flash, skip
			// Karaoke: map each word's source span to the timeline, keep what falls
			// inside THIS caption's span, and re-express it clip-relative.
			let wordTimings: WordTiming[] | undefined;
			if (wantWordTimings) {
				wordTimings = [];
				for (const w of g.words) {
					for (const [lo0, hi0] of sourceRangesToTimeline(
						state.clips,
						[[w.startSec, w.endSec]],
						sourcePath,
					)) {
						const lo = Math.max(lo0, a);
						const hi = Math.min(hi0, b);
						if (hi - lo > 1e-6)
							wordTimings.push({ text: w.text, startSec: lo - a, endSec: hi - a });
					}
				}
			}
			ops.push({
				op: "addText",
				text: g.text.join(" "),
				startSec: a,
				endSec: b,
				trackIndex: opts.trackIndex,
				textStyle,
				...(textAnimation ? { textAnimation } : {}),
				...(wordTimings && wordTimings.length > 0 ? { wordTimings } : {}),
			});
		}
	}
	if (ops.length === 0) {
		console.log("no caption survives on the timeline — nothing added");
		await writeFile(opts.outPath, JSON.stringify(data, null, 2), "utf8");
		console.log(`saved: ${opts.outPath} (unchanged copy)`);
		return;
	}
	const textOpCount = ops.filter((o) => o.op === "addText").length;
	const animNote = preset
		? `  +anim:${preset}${outPreset ? `+out:${outPreset}` : ""}${wantWordTimings ? " (word-timed)" : ""}`
		: "";
	// Apply FIRST — the summary must never claim captions a failed batch never added.
	await applyOpsAndSave(data, ops, opts.outPath);
	console.log(
		`captions: ${groups.length} group(s) → ${textOpCount} text clip(s) on track ${opts.trackIndex}${animNote}`,
	);
}

/** One `[start, end)` silence window in SOURCE seconds, from ffmpeg silencedetect. */
async function detectSilence(
	sourcePath: string,
	noiseDb: number,
	minDurSec: number,
): Promise<Array<[number, number]>> {
	const args = [
		"-i",
		sourcePath,
		"-af",
		`silencedetect=noise=${noiseDb}dB:d=${minDurSec}`,
		"-f",
		"null",
		"-",
	];
	let stderr = "";
	const code = await new Promise<number>((resolve, reject) => {
		const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
		proc.on("error", (e: NodeJS.ErrnoException) => {
			reject(
				e.code === "ENOENT"
					? new Error("ffmpeg not found on PATH — install it (e.g. `brew install ffmpeg`)")
					: e,
			);
		});
		proc.stderr.on("data", (c: Buffer) => {
			stderr += c.toString();
		});
		proc.on("close", (c) => resolve(c ?? -1));
	});
	if (code !== 0) {
		throw new Error(
			`ffmpeg silencedetect failed (exit ${code}) on ${sourcePath}:\n${stderr.slice(-500)}`,
		);
	}
	const ranges: Array<[number, number]> = [];
	let pendingStart: number | null = null;
	for (const line of stderr.split("\n")) {
		const start = line.match(/silence_start:\s*(-?[\d.]+)/);
		if (start?.[1] !== undefined) pendingStart = Number(start[1]);
		const end = line.match(/silence_end:\s*(-?[\d.]+)/);
		if (end?.[1] !== undefined && pendingStart !== null) {
			ranges.push([Math.max(0, pendingStart), Number(end[1])]);
			pendingStart = null;
		}
	}
	// Trailing silence runs to the end of the file (no silence_end line).
	if (pendingStart !== null) {
		const dur = stderr.match(/Duration:\s*(\d+):(\d+):([\d.]+)/);
		if (dur) {
			const endSec = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);
			if (endSec > pendingStart) ranges.push([Math.max(0, pendingStart), endSec]);
		}
	}
	return ranges;
}

/**
 * `edit remove-silence` — cut dead air out of a saved editor project.
 *
 * Real audio-level detection (ffmpeg silencedetect on the SOURCE file, so it's
 * language-independent and needs no transcript): windows quieter than
 * `--noise` dB for at least `--min-dur` seconds are shrunk by `--keep` on both
 * sides (a natural breathing beat stays), mapped onto the timeline
 * (speed/trim-aware) and removed with one atomic rippleDeleteRanges across
 * all tracks.
 */
export async function cmdEditRemoveSilence(
	projectPath: string,
	opts: {
		source?: string;
		noiseDb: number;
		minDurSec: number;
		keepPadSec: number;
		snapBeats?: string;
		snapTol: number;
		outPath: string;
	},
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const sourcePath = resolveSourcePath(state.clips, opts.source);

	const silences = await detectSilence(sourcePath, opts.noiseDb, opts.minDurSec);
	console.log(
		`silencedetect (${opts.noiseDb}dB, ≥${opts.minDurSec}s): ${silences.length} window(s) in source`,
	);
	// Shrink each window by the keep-pad so cuts don't feel clipped.
	let trimmed = padRanges(silences, -opts.keepPadSec).filter(([a, b]) => b > a);
	if (opts.snapBeats) {
		trimmed = snapRangesToBeats(trimmed, await loadBeatAnalysis(opts.snapBeats), opts.snapTol);
	}
	const timelineRanges = sourceRangesToTimeline(state.clips, trimmed, sourcePath);
	if (timelineRanges.length === 0) {
		console.log("no removable silence survives on the timeline — nothing removed");
		await writeFile(opts.outPath, JSON.stringify(data, null, 2), "utf8");
		console.log(`saved: ${opts.outPath} (unchanged copy)`);
		return;
	}
	await applyOpsAndSave(data, [{ op: "rippleDeleteRanges", ranges: timelineRanges }], opts.outPath);
}

/** `-12dB` → linear 0.251, or a bare linear amount (0–4). */
export function parseDuckAmount(s: string): number {
	const db = s.match(/^([-+]?[\d.]+)\s*db$/i);
	if (db?.[1] !== undefined) return 10 ** (Number(db[1]) / 20);
	const n = Number(s);
	if (!Number.isFinite(n) || n < 0) {
		throw new Error(`--amount must be like "-12dB" or a linear number, got ${JSON.stringify(s)}`);
	}
	return n;
}

/** Complement of `ranges` within `[lo, hi)` — the "loud"/speech spans between silences. */
function invertRanges(
	ranges: Array<[number, number]>,
	lo: number,
	hi: number,
): Array<[number, number]> {
	const sorted = ranges
		.filter(([a, b]) => b > a)
		.map(([a, b]): [number, number] => [Math.max(a, lo), Math.min(b, hi)])
		.filter(([a, b]) => b > a)
		.sort((x, y) => x[0] - y[0]);
	const out: Array<[number, number]> = [];
	let cursor = lo;
	for (const [a, b] of sorted) {
		if (a > cursor) out.push([cursor, a]);
		cursor = Math.max(cursor, b);
	}
	if (cursor < hi) out.push([cursor, hi]);
	return out;
}

/** Merge ranges whose gap is smaller than `gap` (so music doesn't pump between words). */
function mergeWithinGap(ranges: Array<[number, number]>, gap: number): Array<[number, number]> {
	const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
	const out: Array<[number, number]> = [];
	for (const r of sorted) {
		const last = out[out.length - 1];
		if (last && r[0] - last[1] < gap) last[1] = Math.max(last[1], r[1]);
		else out.push([r[0], r[1]]);
	}
	return out;
}

/**
 * Clip-relative volume keyframe envelope: rest at 1, dip to `duck` across
 * `attack` before each speech span, hold through it, ramp back to 1 across
 * `release`. Times are clamped to `[0, clipDur]`; where control points collide
 * the more-ducked value wins. Returns [] when no speech touches the clip.
 */
export function buildDuckEnvelope(
	clipStart: number,
	clipDur: number,
	speechWindows: Array<[number, number]>,
	p: { duck: number; attack: number; release: number },
): Array<[number, number]> {
	const clamp = (t: number) => Math.max(0, Math.min(clipDur, t));
	const pts: Array<[number, number]> = [];
	let touched = false;
	for (const [s, e] of speechWindows) {
		const cs = s - clipStart;
		const ce = e - clipStart;
		if (ce <= 0 || cs >= clipDur) continue;
		touched = true;
		pts.push([clamp(cs - p.attack), 1]);
		pts.push([clamp(cs), p.duck]);
		pts.push([clamp(ce), p.duck]);
		pts.push([clamp(ce + p.release), 1]);
	}
	if (!touched) return [];
	pts.push([0, 1]);
	pts.push([clipDur, 1]);
	pts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
	const merged: Array<[number, number]> = [];
	for (const [t, v] of pts) {
		const last = merged[merged.length - 1];
		if (last && Math.abs(last[0] - t) < 1e-4) last[1] = Math.min(last[1], v);
		else merged.push([t, v]);
	}
	return merged;
}

/**
 * `edit duck` — auto-duck a music track under speech on a voice track. Detects
 * speech on the voice source (silencedetect, inverted), maps it to the timeline,
 * and writes one `setKeyframes` volume envelope per overlapping music clip
 * (rest → duck → rest). The keyframes are honored by the GUI export's
 * multi-track mixdown; the CLI proxy render is top-track-only, so it warns.
 */
export async function cmdEditDuck(
	projectPath: string,
	opts: {
		voiceTrack: number;
		musicTrack: number;
		amount: number;
		attack: number;
		release: number;
		hold: number;
		source?: string;
		outPath: string;
	},
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const audible = (c: TimelineClip) => c.sourcePath && c.kind !== "text" && c.kind !== "image";
	const voiceClips = state.clips.filter((c) => c.trackIndex === opts.voiceTrack && audible(c));
	if (voiceClips.length === 0) {
		throw new Error(`no audio clips on voice track ${opts.voiceTrack}`);
	}
	const voiceSource = resolveSourcePath(voiceClips, opts.source);
	// Silence is detected on ONE source, so only invert it over voice clips that
	// actually play that source — clips from another file would get bogus speech
	// spans (and be silently dropped by sourceRangesToTimeline's path filter).
	const onSource = voiceClips.filter((c) => c.sourcePath === voiceSource);
	const skippedVoice = voiceClips.length - onSource.length;
	if (skippedVoice > 0) {
		console.log(
			`  ⚠ ${skippedVoice} voice clip(s) use a source other than ${voiceSource} — not ducked (re-run with their --source)`,
		);
	}

	const silences = await detectSilence(voiceSource, -30, 0.3);
	const speechSrc: Array<[number, number]> = [];
	for (const vc of onSource) speechSrc.push(...invertRanges(silences, vc.inSec, vc.outSec));
	// Bridge any gap shorter than the ramp span: a gap below attack+release can't
	// un-duck without the music swelling to full and back (audible pump), so the
	// effective no-un-duck window is max(hold, attack+release) — --hold is a floor.
	const mergeGap = Math.max(opts.hold, opts.attack + opts.release);
	const speechTimeline = mergeWithinGap(
		sourceRangesToTimeline(state.clips, speechSrc, voiceSource),
		mergeGap,
	);
	console.log(
		`speech: ${speechTimeline.length} span(s) on the timeline (voice track ${opts.voiceTrack})`,
	);

	const musicClips = state.clips.filter((c) => c.trackIndex === opts.musicTrack && audible(c));
	const ops: TimelineOp[] = [];
	for (const mc of musicClips) {
		const dur = clipEndSec(mc) - mc.startSec;
		const overlapping = speechTimeline.filter(([s, e]) => e > mc.startSec && s < clipEndSec(mc));
		const env = buildDuckEnvelope(mc.startSec, dur, overlapping, {
			duck: opts.amount,
			attack: opts.attack,
			release: opts.release,
		});
		if (env.length > 0) {
			ops.push({
				op: "setKeyframes",
				clipId: mc.id,
				property: "volume",
				keyframes: env.map(([t, v]): [number, number, string] => [t, v, "linear"]),
			});
		}
	}
	if (ops.length === 0) {
		console.log("no music clip overlaps detected speech — nothing to duck");
		await writeFile(opts.outPath, JSON.stringify(data, null, 2), "utf8");
		console.log(`saved: ${opts.outPath} (unchanged copy)`);
		return;
	}
	const dbAmount = 20 * Math.log10(opts.amount || 1e-6);
	console.log(
		`ducking ${ops.length} music clip(s) to ${opts.amount.toFixed(3)}× (${dbAmount.toFixed(1)}dB) under speech`,
	);
	console.log(
		"  ⚠ edit render is top-track-only; the duck is heard in GUI export, not the CLI proxy",
	);
	await applyOpsAndSave(data, ops, opts.outPath);
}

/**
 * `edit inspect-audio` — loudness/peak readout of a clip's source window (the
 * inspect-color twin for audio). Reports integrated LUFS / LRA / true-peak /
 * mean-max volume + a suggested unity-normalize volume, so an agent can pick a
 * level without ears. Selector: --clip <id> | --track N | --at <sec> (default).
 */
export async function cmdEditInspectAudio(
	projectPath: string,
	opts: { clipId?: string; track?: number; atSec: number },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	let clip: TimelineClip | null;
	if (opts.clipId) {
		clip = state.clips.find((c) => c.id === opts.clipId) ?? null;
		if (!clip) {
			throw new Error(
				`no clip "${opts.clipId}" — existing clip ids: ${state.clips.map((c) => c.id).join(", ")}`,
			);
		}
	} else if (opts.track !== undefined) {
		clip =
			state.clips
				.filter((c) => c.trackIndex === opts.track)
				.sort((a, b) => a.startSec - b.startSec)[0] ?? null;
		if (!clip) throw new Error(`no clips on track ${opts.track}`);
	} else {
		clip = clipAtTime(state.clips, opts.atSec);
		if (!clip) {
			throw new Error(
				`no video clip at ${fmt(opts.atSec)}s — timeline is [0, ${fmt(clipsTotalDuration(state.clips))})`,
			);
		}
	}
	if (clip.kind === "text" || clip.kind === "image") {
		throw new Error(`clip "${clip.id}" carries no audio (kind ${clip.kind})`);
	}

	const stats = await probeAudioStats(clip.sourcePath, clip.inSec, clip.outSec);
	const targetLufs = -14;
	let hint: string;
	// ffmpeg's ebur128 gate floors integrated loudness at ~-70 LUFS for silence,
	// so treat that (or a missing measurement) as "no signal" — otherwise a silent
	// clip would be told to boost +12dB, amplifying only its noise floor.
	if (stats.integratedLufs === null || stats.integratedLufs <= -70) {
		hint = "no meaningful level (silent clip / no audio stream) — nothing to normalize";
	} else {
		const suggested = Math.min(MAX_CLIP_VOLUME, 10 ** ((targetLufs - stats.integratedLufs) / 20));
		hint =
			`clip is ${stats.integratedLufs.toFixed(1)} LUFS vs ${targetLufs} target → volume ≈ ${suggested.toFixed(2)}×` +
			(suggested >= MAX_CLIP_VOLUME ? " (clamped to 4.0 / +12dB)" : "");
	}
	console.log(
		JSON.stringify(
			{
				timing: "loudness of the clip's SOURCE window; LUFS/LU/dB",
				clipId: clip.id,
				sourceWindow: [clip.inSec, clip.outSec],
				stats,
				targetLufs,
				hint,
			},
			null,
			2,
		),
	);
}

/**
 * `edit close-gaps` — remove empty spans and pull later clips left. One `closeGaps`
 * op; omit `--track` to close every unlocked lane, `--from/--to` to window it.
 */
export async function cmdEditCloseGaps(
	projectPath: string,
	opts: { trackIndex?: number; fromSec?: number; toSec?: number; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(
		data,
		[{ op: "closeGaps", trackIndex: opts.trackIndex, fromSec: opts.fromSec, toSec: opts.toSec }],
		opts.outPath,
	);
}

/** `edit insert-gap` — open a `durationSec` gap at `atSec` on one track. */
export async function cmdEditInsertGap(
	projectPath: string,
	opts: { trackIndex: number; atSec: number; durationSec: number; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(
		data,
		[
			{
				op: "insertGap",
				trackIndex: opts.trackIndex,
				atSec: opts.atSec,
				durationSec: opts.durationSec,
			},
		],
		opts.outPath,
	);
}

/** `edit reorder-tracks` — reorder lanes by a permutation of the current indices. */
export async function cmdEditReorderTracks(
	projectPath: string,
	opts: { order: number[]; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(data, [{ op: "reorderTracks", order: opts.order }], opts.outPath);
}

/** `edit rename-track` — set/clear a lane's display name (`null` restores default). */
export async function cmdEditRenameTrack(
	projectPath: string,
	opts: { trackIndex: number; name: string | null; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(
		data,
		[{ op: "renameTrack", trackIndex: opts.trackIndex, name: opts.name }],
		opts.outPath,
	);
}

/**
 * `edit link` — bind 2+ clips into one link group (a single `linkClips` op):
 * later moveClip/deleteClip/rippleDeleteClip/trimClip on any member fans out
 * to its partners. `--group` joins/extends an existing group; omit = fresh id.
 */
export async function cmdEditLink(
	projectPath: string,
	clipIds: string[],
	opts: { groupId?: string; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(
		data,
		[
			{
				op: "linkClips",
				clipIds,
				...(opts.groupId !== undefined ? { groupId: opts.groupId } : {}),
			},
		],
		opts.outPath,
	);
}

/** `edit unlink` — remove clips from their link group (ids) or dissolve a whole group (`--group`). */
export async function cmdEditUnlink(
	projectPath: string,
	opts: { clipIds?: string[]; groupId?: string; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(
		data,
		[
			{
				op: "unlinkClips",
				...(opts.clipIds !== undefined && opts.clipIds.length > 0 ? { clipIds: opts.clipIds } : {}),
				...(opts.groupId !== undefined ? { groupId: opts.groupId } : {}),
			},
		],
		opts.outPath,
	);
}

/**
 * `edit freeze-frame` — insert a still-image hold at a TIMELINE moment (FCP
 * "Add Freeze Frame"). Resolves the video clip at `atSec`, maps to its SOURCE
 * time (speed/trim/REVERSE-aware via clipSourceTimeAt), extracts that frame
 * with ffmpeg into `<project-dir>/assets/`, then applies the pure freezeFrame
 * op (split + insert the still, rippling later same-track material right).
 */
export async function cmdEditFreezeFrame(
	projectPath: string,
	opts: { clipId: string; atSec: number; durationSec: number; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const clip = state.clips.find((c) => c.id === opts.clipId);
	if (!clip) {
		const ids = state.clips.map((c) => c.id).join(", ") || "(timeline is empty)";
		throw new Error(`no clip "${opts.clipId}" — existing clip ids: ${ids}`);
	}
	if (clip.kind === "text" || clip.kind === "image") {
		throw new Error(`clip "${opts.clipId}" is a ${clip.kind} clip — freeze needs a video clip`);
	}
	const sourceSec = clipSourceTimeAt(clip, opts.atSec);
	// Sit the still next to the project (assets/ per the default project space).
	const assetsDir = join(dirname(projectPath), "assets");
	await mkdir(assetsDir, { recursive: true });
	const imagePath = join(assetsDir, `freeze-${opts.clipId}-${opts.atSec.toFixed(3)}.png`);
	await extractStillFrame(clip.sourcePath, sourceSec, imagePath);
	console.log(`  ✓ extracted still at source ${fmt(sourceSec)}s → ${imagePath}`);
	await applyOpsAndSave(
		data,
		[
			{
				op: "freezeFrame",
				clipId: opts.clipId,
				atSec: opts.atSec,
				imagePath,
				durationSec: opts.durationSec,
			},
		],
		opts.outPath,
	);
}

/** FCP-style ramp presets → SOURCE-second points across the clip's window. */
function rampPresetPoints(
	preset: "ramp-to-slow" | "ramp-from-slow",
	inSec: number,
	outSec: number,
): Array<{ sourceSec: number; speed: number }> {
	// Four even source quarters, first anchored at inSec.
	const span = outSec - inSec;
	const q = (k: number) => inSec + (span * k) / 4;
	const speeds = preset === "ramp-to-slow" ? [1, 0.5, 0.25, 0.1] : [0.1, 0.25, 0.5, 1];
	return [0, 1, 2, 3].map((k) => ({ sourceSec: q(k), speed: speeds[k] }));
}

/**
 * `edit ramp` — piecewise-constant speed ramp on one clip (FCP "Blade Speed").
 * `--points "src:speed,src:speed"` are SOURCE seconds (first must equal the
 * clip's inSec); `--preset ramp-to-slow|ramp-from-slow` expands to even
 * quarters client-side. Applies the pure rampSpeed op (split + per-segment speed
 * + downstream ripple). `--points` and `--preset` are mutually exclusive.
 */
export async function cmdEditRamp(
	projectPath: string,
	opts: {
		clipId: string;
		points?: Array<{ sourceSec: number; speed: number }>;
		preset?: "ramp-to-slow" | "ramp-from-slow";
		outPath: string;
	},
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	let points = opts.points;
	if (opts.preset) {
		const state = timelineStateOf(data);
		const clip = state.clips.find((c) => c.id === opts.clipId);
		if (!clip) {
			const ids = state.clips.map((c) => c.id).join(", ") || "(timeline is empty)";
			throw new Error(`no clip "${opts.clipId}" — existing clip ids: ${ids}`);
		}
		points = rampPresetPoints(opts.preset, clip.inSec, clip.outSec);
	}
	if (!points || points.length === 0) {
		throw new Error(
			'edit ramp needs --points "src:speed,…" or --preset ramp-to-slow|ramp-from-slow',
		);
	}
	await applyOpsAndSave(data, [{ op: "rampSpeed", clipId: opts.clipId, points }], opts.outPath);
}

/**
 * `edit reverse` — play a clip's source window backwards (setClip reversed).
 * `--off` flips it forward again. Audio is muted while reversed and the live
 * preview can't play through it (scrub/still + GUI export are correct) — warned.
 */
export async function cmdEditReverse(
	projectPath: string,
	opts: { clipId: string; off: boolean; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	await applyOpsAndSave(
		data,
		[{ op: "setClip", clipId: opts.clipId, patch: { reversed: !opts.off } }],
		opts.outPath,
	);
	if (!opts.off) {
		console.log("  ⚠ audio muted while reversed; preview can't play through (scrub/export ok)");
	}
}

/**
 * Register a source file into the project's media bin (`mediaLibrary`), the
 * same list `MediaBin.tsx` renders and `addClip`'s `assetId` can reference.
 * Re-adding an existing `sourcePath` updates its `name`/`duration` in place
 * (dedup by path) rather than creating a duplicate entry. File `size` is
 * probed best-effort via `stat` (left undefined if the path isn't readable
 * from here, e.g. it only exists on the machine the agent hands off to).
 */
export async function cmdEditAddMedia(
	projectPath: string,
	sourcePath: string,
	opts: {
		name?: string;
		duration?: number;
		/** "kind:/abs/path" — index back to the generating composition. */
		origin?: string;
		/** ffprobe the source for duration/resolution/fps/codec (default on). */
		probe: boolean;
		/** audio-envelope buckets for the waveform card (0 disables). */
		peaks: number;
		outPath: string;
	},
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const library = data.mediaLibrary ?? [];
	const size = await stat(sourcePath).then(
		(s) => s.size,
		() => undefined,
	);

	// Best-effort source metadata — degrades to size-only offline / without ffmpeg.
	const notes: string[] = [];
	let probedDuration: number | undefined;
	let probeObj: MediaProbe | undefined;
	let peaks: number[] | undefined;
	if (opts.probe) {
		const p = await probeMedia(sourcePath);
		if (Object.keys(p).length === 0) {
			notes.push("ffprobe unavailable — source metadata skipped (size only)");
		} else {
			probedDuration = p.duration;
			probeObj = {
				...(p.width !== undefined ? { width: p.width } : {}),
				...(p.height !== undefined ? { height: p.height } : {}),
				...(p.fps !== undefined ? { fps: p.fps } : {}),
				...(p.vCodec !== undefined ? { vCodec: p.vCodec } : {}),
				...(p.aCodec !== undefined ? { aCodec: p.aCodec } : {}),
				...(p.hasAudio !== undefined ? { hasAudio: p.hasAudio } : {}),
			};
			if (opts.peaks > 0 && p.hasAudio) {
				peaks = await extractPeaks(sourcePath, opts.peaks);
				if (peaks === undefined) notes.push("audio peak extraction failed — waveform skipped");
			}
		}
	}
	const duration = opts.duration ?? probedDuration;

	let origin: MediaAssetEntry["origin"];
	if (opts.origin) {
		const sep = opts.origin.indexOf(":");
		if (sep <= 0 || sep === opts.origin.length - 1) {
			throw new Error(`--origin must be "<kind>:<composition path>", got "${opts.origin}"`);
		}
		const kind = opts.origin.slice(0, sep);
		const originPath = opts.origin.slice(sep + 1);
		origin = {
			kind,
			path: originPath,
			...(await fileFingerprint(originPath).then((f) => (f ? { fingerprint: f } : {}))),
		};
		if (!origin.fingerprint) {
			console.log(`  ⚠ origin ${originPath} is not readable here — staleness checks disabled`);
		}
	}

	const enrich = {
		...(duration !== undefined ? { duration } : {}),
		...(size !== undefined ? { size } : {}),
		...(origin !== undefined ? { origin } : {}),
		...(probeObj !== undefined ? { probe: probeObj } : {}),
		...(peaks !== undefined ? { peaks } : {}),
	};
	const existing = library.find((m) => m.path === sourcePath);
	let entry: MediaAssetEntry;
	let verb: string;
	if (existing) {
		entry = {
			...existing,
			...(opts.name !== undefined ? { name: opts.name } : {}),
			...enrich,
		};
		verb = "updated";
	} else {
		entry = {
			id: `media-${randomUUID().slice(0, 8)}`,
			path: sourcePath,
			name: opts.name ?? baseName(sourcePath),
			type: classifyAsset(opts.name ?? sourcePath),
			...enrich,
		};
		verb = "added";
	}

	const nextLibrary = existing
		? library.map((m) => (m.path === sourcePath ? entry : m))
		: [...library, entry];
	const next: EditorProjectFile = { ...data, mediaLibrary: nextLibrary };
	await writeFile(opts.outPath, JSON.stringify(next, null, 2), "utf8");

	const detail = [
		entry.type,
		size !== undefined ? `${size}B` : undefined,
		duration !== undefined ? `${fmt(duration)}s` : undefined,
		probeObj?.width && probeObj?.height ? `${probeObj.width}×${probeObj.height}` : undefined,
		probeObj?.vCodec,
		peaks !== undefined ? `${peaks.length} peaks` : undefined,
	]
		.filter(Boolean)
		.join(", ");
	console.log(`  ✓ ${verb} ${entry.id} (${entry.name}, ${detail})`);
	for (const n of notes) console.log(`  ⚠ ${n}`);
	console.log(`media library: ${library.length} → ${nextLibrary.length} assets`);
	console.log(`saved: ${opts.outPath}`);
}

/**
 * `edit probe <media>` — read-only source inspection (duration/resolution/fps/
 * codec + optional waveform), writing no project file (mirrors inspect-color).
 * Degraded success offline: prints a `hint` and exits 0 so agents branch on the
 * presence of `duration` rather than on an error.
 */
export async function cmdEditProbe(
	mediaPath: string,
	opts: { peaks: number; json: boolean },
): Promise<void> {
	const size = await stat(mediaPath).then(
		(s) => s.size,
		() => undefined,
	);
	const p = await probeMedia(mediaPath);
	const probed = Object.keys(p).length > 0;
	let peaks: number[] | undefined;
	if (probed && opts.peaks > 0 && p.hasAudio) {
		peaks = await extractPeaks(mediaPath, opts.peaks);
	}

	if (opts.json) {
		const out: Record<string, unknown> = {
			timing: "duration & source metadata; seconds are source-file seconds",
			path: mediaPath,
		};
		if (size !== undefined) out.size = size;
		if (!probed) {
			out.hint = "ffprobe not on PATH — install ffmpeg for duration/resolution/fps/codec";
		} else {
			if (p.duration !== undefined) out.duration = p.duration;
			if (p.width !== undefined) out.width = p.width;
			if (p.height !== undefined) out.height = p.height;
			if (p.fps !== undefined) out.fps = p.fps;
			if (p.vCodec !== undefined) out.vCodec = p.vCodec;
			if (p.aCodec !== undefined) out.aCodec = p.aCodec;
			if (p.hasAudio !== undefined) out.hasAudio = p.hasAudio;
			if (peaks !== undefined) out.peaks = peaks;
		}
		console.log(JSON.stringify(out, null, 2));
		return;
	}

	console.log(`probe: ${mediaPath}`);
	if (size !== undefined) console.log(`  size: ${size}B`);
	if (!probed) {
		console.log("  ⚠ ffprobe not on PATH — install ffmpeg for duration/resolution/fps/codec");
		return;
	}
	if (p.duration !== undefined) console.log(`  duration: ${fmt(p.duration)}s`);
	if (p.width && p.height) {
		console.log(`  resolution: ${p.width}×${p.height}${p.fps ? ` @ ${p.fps}fps` : ""}`);
	}
	if (p.vCodec) console.log(`  video codec: ${p.vCodec}`);
	console.log(`  audio: ${p.hasAudio ? (p.aCodec ?? "yes") : "none"}`);
	if (peaks !== undefined) console.log(`  peaks: ${peaks.length} buckets`);
}

/**
 * Remove a media bin entry by id. Clips referencing it via `assetId` are left
 * untouched (an `assetId` is just a string tag, not an enforced foreign key) —
 * any that would now dangle are reported as a warning, not blocked, since a
 * clip's own `sourcePath` is what actually drives playback/export.
 */
export async function cmdEditRemoveMedia(
	projectPath: string,
	assetId: string,
	outPath: string,
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const library = data.mediaLibrary ?? [];
	const found = library.find((m) => m.id === assetId);
	if (!found) {
		const ids = library.map((m) => m.id).join(", ") || "(media library is empty)";
		throw new Error(`no media asset "${assetId}" — existing ids: ${ids}`);
	}
	const nextLibrary = library.filter((m) => m.id !== assetId);
	const next: EditorProjectFile = { ...data, mediaLibrary: nextLibrary };
	await writeFile(outPath, JSON.stringify(next, null, 2), "utf8");

	const clips = data.timelineClips ?? [];
	const orphaned = clips.filter((c) => c.assetId === assetId).map((c) => c.id);
	if (orphaned.length > 0) {
		console.log(
			`  ⚠ ${orphaned.length} clip(s) still reference "${assetId}" by assetId: ${orphaned.join(", ")} (their sourcePath is untouched and still plays fine)`,
		);
	}
	console.log(`  ✓ removed ${assetId} (${found.name ?? found.path ?? "?"})`);
	console.log(`media library: ${library.length} → ${nextLibrary.length} assets`);
	console.log(`saved: ${outPath}`);
}

/** Machine/agent-readable op reference (also the single usage text). */
export const EDIT_OPS_HELP = `TimelineOp reference (JSON, applied atomically in order; first invalid op aborts the whole batch).

Coordinate systems — the one thing to get right:
  · TIMELINE seconds: absolute output-time positions (startSec, atSec, toSec, ranges). What the ruler shows.
  · SOURCE seconds: positions inside a clip's media file (inSec, outSec). Fixed by trims, independent of
    where the clip sits or its speed. source = inSec + (timelineSec − startSec) × speed.
  · All ranges are HALF-OPEN [start, end): end is excluded; a clip's timeline span is
    [startSec, startSec + (outSec − inSec)/speed).

  { "op": "addClip", "clip": { "sourcePath": "/abs.mp4", "trackIndex": 0, "inSec": 0, "outSec": 5,
                               "startSec"?: <default: lane end>, "speed"?: 1, "assetId"?, "name"?, "id"? } }
  { "op": "insertClip",       "atSec": 12.5, "clip": { <same spec as addClip, startSec ignored> },
                              "allTracks"?: false }
      // splice: material on the rippled lane(s) at/after atSec shifts right by the clip's
      // timeline duration; a straddling clip is split there. allTracks keeps lanes in sync.
  { "op": "addText",          "text": "Hello\\nworld", "startSec": 3, "endSec": 5.5,
                              "trackIndex"?: 1, "textStyle"?: { fontSize?: 48, color?: "#FFF",
                              backgroundColor?: "rgba(0,0,0,.55)", anchorV?: "top"|"center"|"bottom",
                              bold?, italic?, fontFamily? },
                              "textAnimation"?: { preset, rampSec?: 0.25, highlightColor?: "#FFD900",
                              out?: "fadeOut"|"popOut"|"slideDown" },
                              "wordTimings"?: [{ "text": "Hello", "startSec": 0, "endSec": 0.4 }, …] }
      // text clips draw ON TOP of the picture (excluded from video sequencing/audio);
      // position with setClip posX/posY relative to the anchorV band. fontSize is px at
      // 1080p height and scales with the export canvas.
      // textAnimation presets: entrance fadeIn|popIn|slideUp (whole block ramps on at clip
      // start), typewriter (per-CHARACTER reveal over rampSec — an entrance, needs no
      // wordTimings, never composes with karaoke since both share the one preset slot) and
      // karaoke wordReveal|wordPop|wordCycle|highlightPop|highlightBlock (per
      // word, driven by wordTimings in CLIP-RELATIVE seconds, half-open per word). A
      // karaoke preset without wordTimings renders as plain text (warned, never fatal);
      // prefer \`edit add-captions --animate <preset>\` which writes both in one shot.
      // out?: fadeOut|popOut|slideDown mirrors the entrance over the LAST rampSec —
      // composes with ANY preset; both ramps share rampSec and each window clamps to
      // half the clip duration, so entrance and exit never cross the midpoint.
      // splitClip / start-edge trimClip clear wordTimings with a ⚠ (they'd misalign).
      // Rendered by the GUI export; the live preview and CLI proxy don't draw text.
  { "op": "addImage",         "sourcePath": "/abs.png", "startSec": 0, "endSec": 4,
                              "trackIndex"?: 1, "name"? }
      // a still that IS picture: sequences + composites like a video clip (setClip
      // transform/crop/colour/effects apply), but no audio and no source timeline —
      // the span is just how long it shows. Default track 1 = full-frame background
      // UNDER track-0 footage (the NLE way to place a background, vs a global wallpaper).
      // Raise the track / add transform for an image overlay. Export renders it;
      // the live preview shows a full-frame bottom image as the backdrop.
  { "op": "addSequence",      "sequenceId": "seq-intro", "trackIndex": 0,
                              "startSec"?: <default: lane end>, "inSec"?: 0, "outSec"?: <default: child duration>, "id"? }
      // place an EXISTING child (project.sequences[id]) as a COMPOUND-clip carrier. The carrier's
      // [inSec, outSec) window into the CHILD TIMELINE seconds (childT = inSec + (t − startSec));
      // no speed on carriers; no ripple across a carrier boundary. outSec over-run clamps to the
      // child duration (⚠). Edit inside the child with 'edit apply --sequence <id>'. Wave1 export/
      // preview render a carrier BLACK-with-warning (flatten first with 'edit explode'); FCPXML
      // emits it natively as a <ref-clip>. Create children with 'edit nest' (subcommand, below).
  { "op": "splitClip",        "clipId": "…", "atSec": 12.5 }
  { "op": "trimClip",         "clipId": "…", "edge": "start"|"end", "toSec": 3.0, "ripple"?: false }
      // toSec = TIMELINE seconds. Default: only this clip changes (a short end-trim leaves a gap).
      // ripple:true closes up / pushes out later material — every clip on every UNLOCKED lane whose
      // startSec >= the clip's OLD right edge shifts by the duration delta (both edges: a ripple
      // start-trim holds the left edge and migrates the right one). Extending needs handle room —
      // check "handles" in inspect --json first; a clip on a locked lane that would move is refused.
  { "op": "slipClip",         "clipId": "…", "bySec": 2.0 }
      // slide the SOURCE window by bySec SOURCE seconds (+ later / − earlier) — same slot & duration,
      // different content. Speed does not scale bySec; keyframes stay put. Bounded by inSec >= 0;
      // over-running the media tail warns post-apply (video clips only, not text/image).
  { "op": "moveClip",         "clipId": "…", "startSec"?: 8, "trackIndex"?: 1 }
  { "op": "deleteClip",       "clipId": "…" }
  { "op": "rippleDeleteClip", "clipId": "…" }                                        // later clips close the gap
      // moveClip/deleteClip/rippleDeleteClip/trimClip FAN OUT to link partners (see linkClips):
      // targeting one member applies the same delta to / deletes every member; pass "linked": false
      // on any of the four to edit one member alone (FCP's ⌥-drag).
  { "op": "rippleDeleteRanges", "ranges": [[3.0, 4.5], …], "trackIndex"?: 0 }
      // cut TIMELINE ranges out and close the gaps; omit trackIndex = all tracks stay in sync
      // (the talking-head case). Overlapping ranges merge; straddled clips are trimmed/split.
  { "op": "duplicateClip",    "clipId": "…" }
  { "op": "setClip",          "clipId": "…", "patch": { name?, volume?, muted?, reversed?, fadeInSec?, fadeOutSec?,
                               speed?, posX?, posY?, scale?, rotationDeg?, opacity?, blendMode?,
                               exposure?, contrast?, saturation?, temperature?,
                               crop?: {top?,right?,bottom?,left?} | null, flipH?, flipV?,
                               effects?: {blur?,vignette?,grain?} | null,
                               text? (text clips only), textStyle? | null,
                               textAnimation? | null, wordTimings? | null (text clips only) } }
      // speed keeps the source window and rescales the clip's timeline length (right edge moves)
      // reversed:true plays the source window BACKWARDS (video clips only); the timeline span
      // and source window are unchanged. Audio is muted while reversed; the live preview can't
      // play through it (scrub/still + GUI export/FCPXML are correct); reversed:false clears.
      // crop insets are 0–1 fractions of each SOURCE edge (crop trims in place, no re-fit);
      // crop: null clears. flipH/flipV mirror the picture. Preview renders flips; crop is
      // export-only for now (like crossfades). effects (blur px 0–100 / vignette 0–1 /
      // grain 0–1; null clears) are export-only too.
      // Export composites ALL video tracks per frame (track 0 on top) — PIP/split layouts
      // render for real; the live preview still shows only the top clip.
  { "op": "setKeyframes",     "clipId": "…", "property": "volume|opacity|scale|rotationDeg|posX|posY",
                              "keyframes": [[0, 1], [2, 0.5, "hold"], …] }
      // times are CLIP-RELATIVE timeline seconds (0 = clip left edge, follows the clip);
      // rows are [t, value] or [t, value, "linear"|"hold"|"smooth"] (default smooth).
      // Replaces the whole track; [] clears. An animated property overrides its static
      // field; setClip on that field clears the track. Rendered in export (preview later).
  { "op": "freezeFrame",      "clipId": "…", "atSec": 12.5, "imagePath": "/abs.png", "durationSec"?: 3 }
      // FCP "Add Freeze Frame": splits the VIDEO clip at TIMELINE atSec and inserts a still
      // "image" clip of durationSec (default 3) on the SAME track, rippling later same-track
      // material right. The PNG must already exist — prefer \`edit freeze-frame\` which extracts
      // it with ffmpeg (speed/trim/reverse-aware) first. Link partners' later material ripples
      // by the same delta; markers stay put (single-lane insert).
  { "op": "rampSpeed",        "clipId": "…", "points": [{ "sourceSec": 0, "speed": 1 },
                                                        { "sourceSec": 2.5, "speed": 0.25 }, …] }
      // FCP "Blade Speed": splits the clip at each SOURCE point and sets each segment's speed,
      // then ripples later same-track material to keep the timeline abutted. points[].sourceSec
      // are SOURCE seconds (clip media time, NOT timeline; source = inSec + (t−startSec)×speed),
      // ascending; the FIRST must equal the clip's inSec. Each segment carries the constant speed
      // for the run starting at that point (hard rate cuts, not eased curves). Video clips only;
      // link partners ripple by the net timeline delta. Inspect after = N ordinary speed clips.
  { "op": "applyLayout",      "layout": "pip_bottom_right", "slots": { "main": "…", "inset": "…" },
                              "canvasWidth"?: 1920, "canvasHeight"?: 1080, "fit"?: "fill"|"fit" }
      // layouts: full, side_by_side, top_bottom, pip_{bottom,top}_{left,right}, grid_2x2,
      // main_sidebar, three_up. The macro computes posX/posY/scale/crop per slot — never
      // hand-derive a transform. fill = cover-crop to the slot, fit = letterbox whole.
      // Track 0 renders ON TOP: put the PIP inset on a lower track index than main.
  { "op": "addTrack" }
  { "op": "removeTrack",      "trackIndex": 3 }                                      // drops its clips, reindexes
  { "op": "setTrack",         "trackIndex": 0, "muted"?: true, "locked"?: true, "solo"?: true }
  { "op": "closeGaps",        "trackIndex"?: 0, "fromSec"?: 0, "toSec"?: 30 }        // pull clips left over empty spans; no track = all lanes
  { "op": "insertGap",        "trackIndex": 0, "atSec": 5, "durationSec": 2 }        // shift at/after clips right; straddling clip stays
  { "op": "reorderTracks",    "order": [2,0,1] }                                     // order[k]=old index → new index k; clips remap
  { "op": "renameTrack",      "trackIndex": 0, "name": "A-roll" }                    // name:null/"" restores "Track N"; cosmetic
  { "op": "addTransition",    "fromClipId": "…", "toClipId": "…", "kind"?: "crossfade", "durationSec"?: 0.5 }
      // clips must overlap (same track). kind ∈ {crossfade,dip-to-black,wipe-left,wipe-right,slide-left,slide-right} (default crossfade)
      // durationSec (TIMELINE sec, >0): transition length centered on + clamped to the overlap. Omit = full overlap.
  { "op": "setTransition",    "id": "…", "kind"?: "wipe-left", "durationSec"?: 0.75 }  // durationSec:null clears (back to full overlap)
  { "op": "removeTransition", "id": "…" }
  { "op": "addMarker",        "timeSec": 42.1, "durationSec"?: 0, "name"?: "beat drop",
                              "note"?, "color"?: "blue", "kind"?: "comment", "id"? }
      // pin a marker at a TIMELINE second (point by default; durationSec > 0 = ranged,
      // half-open [timeSec, timeSec+durationSec)). color ∈ blue|green|red|yellow|purple|
      // cyan|orange; kind ∈ comment|chapter|todo|beat. kind:"chapter" feeds export-chapters.
      // Markers are GLOBAL-TIMELINE-anchored: only edits that move global time move them —
      // a global rippleDeleteRanges (no trackIndex) shifts/drops them, an all-tracks insertClip
      // shifts them right. Lane-scoped ripples and plain move/trim/split do NOT move markers.
  { "op": "setMarker",        "id": "mk-1", "timeSec"?, "durationSec"?, "name"?, "note"?,
                              "color"?, "kind"? }                                     // patch listed fields; durationSec:0 → point
  { "op": "removeMarker",     "id": "mk-1" }
  { "op": "linkClips",        "clipIds": ["idA","idB"], "groupId"? }
      // bind 2+ clips into ONE link group (A/V pair, title stack): moveClip keeps their offsets
      // (a J-cut's audio lead survives), deleteClip/rippleDeleteClip remove all members, trimClip
      // fans to partners sharing the edit point. A clip is in at most one group — already-grouped
      // members are re-homed. groupId joins/extends an existing group; omit = mint a fresh one.
  { "op": "unlinkClips",      "clipIds"?: ["idA"], "groupId"? }
      // give clipIds to unlink specific members OR groupId to dissolve a whole group;
      // a group left with one member auto-unlinks it (no meaningless singleton groups).

Trim recipes (built from the atomic ops above — no dedicated op, so batch rollback covers half-failure):
  // ROLL — move the boundary between two adjacent clips A|B; program duration unchanged:
  //   [{ "op":"trimClip","clipId":"<A>","edge":"end","toSec":T },
  //    { "op":"trimClip","clipId":"<B>","edge":"start","toSec":T }]
  // SLIDE — move clip B between neighbours A and C; A/C absorb the motion, duration unchanged:
  //   [{ "op":"trimClip","clipId":"<A>","edge":"end","toSec":newBStart },
  //    { "op":"moveClip","clipId":"<B>","startSec":newBStart },
  //    { "op":"trimClip","clipId":"<C>","edge":"start","toSec":newBEnd }]
  // Both are atomic: any bound failure (handles, 0.1s minimum) aborts the whole batch.
  // Check "handles" in inspect --json before extending/slipping — headSec/tailSec = spare SOURCE room.

Notes: blendMode ∈ normal|multiply|screen|overlay|darken|lighten|difference; color amounts ∈ [-100,100];
scale ∈ [0.1,2]; speed ∈ [0.1,10]; edits on locked lanes are rejected. \`edit apply\` prints one line per
applied op (the change delta) + the duration before→after — verify against \`edit inspect --json\`
(which omits default-valued fields, lists each track's empty spans as gaps, and reports per-video-clip
"handles":{headSec,tailSec} = unused SOURCE seconds each side when the media duration is known).

Token-economy read/verify loop (chain without re-dumping the whole timeline):
  foxscreen edit apply <p> <ops.json> --json    # emits { delta:{added,removed,changed clip ids},
      # durationSec:{before,after}, applied:[…] }; op errors print { "error": "op[i]: …" } (nonzero exit).
      # Re-inspect only what changed:  edit inspect <p> --clips <changed ids> --json
  foxscreen edit inspect <p> --json
      [--range <start>:<end>]   # TIMELINE seconds, half-open; keep clips overlapping it ("30:" / ":5" open)
      [--clips <id,id…>] [--track <n,n…>]   # scope to ids / lanes (AND); unknown id lists valid ids
      [--fold-captions] [--fold-gap 0.5]    # collapse adjacent same-track text clips into captionGroups
      [--no-gaps]               # omit per-track gap arrays
  foxscreen edit validate <p> [--json] [--strict]   # schema-check a project file: one line per issue
      # with a precise path (timelineClips[3].outSec …); warnings (dangling transition, off-lane clip)
      # never block — --strict promotes them to failures; exit 1 on errors, nothing is written.

Semantic commands built on these ops (prefer them over hand-computing ranges):
  foxscreen edit remove-words   <project> <transcript.json> --match "um,uh" | --indices "3,7,12-18"
      [--pad tight|balanced|loose]        # transcript is SOURCE-time; mapping to timeline is automatic
  foxscreen edit remove-silence <project> [--noise -30] [--min-dur 0.35] [--keep 0.08]
  foxscreen edit duck           <project> --music-track <N> [--voice-track 0] [--amount -12dB]
      [--attack 0.3] [--release 0.8] [--hold 1.0]   # writes a volume keyframe envelope on each
      # music clip (rest → duck under speech → rest); honored by GUI export, warns for CLI proxy.
  foxscreen edit inspect-audio  <project> (--clip <id> | --track <N> | --at <sec>)   # LUFS/peak + level hint
  foxscreen edit add-captions   <project> <transcript.json> [--max-words 5] [--track 1]
      [--animate <preset>] [--highlight "#FFD900"]   # entrance, typewriter or karaoke captions;
      # karaoke presets also write per-clip wordTimings mapped through the edited timeline.
      # --highlight alone implies highlightBlock.
      [--exit fadeOut|popOut|slideDown]   # out animation over each caption's last rampSec
      # (requires --animate; entrance/exit never cross the clip midpoint).
  foxscreen edit highlights     <transcript.json> [--project <p>] [--count 5] [--min 20] [--max 60]
      [--json]                            # rank clippable moments (SOURCE seconds, half-open;
      # scores ORDER candidates, they are not calibrated truth — ~40% discard is normal).
      [--make <n> --out <short.foxscreen>] [--anchor-x 0.5] [--anchor-y 0.5] [--source <video>]
      # --make bakes candidate n into a standalone 9:16 short — no new op: it composes an
      # atomic complement-range rippleDeleteRanges (--project) or timelineFromFlat (raw) plus a
      # static anchored reframe (setClip crop). Stamps a canvas hint; warns (no captions →
      # chain add-captions, static crop only, canvas hint not yet consumed by export).
  foxscreen edit link           <project> <clipId> <clipId> [<clipId>…] [--group <id>]   # one linkClips op
  foxscreen edit unlink         <project> (<clipId>… | --group <id>)                     # one unlinkClips op
  foxscreen edit freeze-frame   <project> --clip <id> --at <timelineSec> [--dur 3]   # ffmpeg-extract a
      # still (speed/trim/reverse-aware) into assets/, then a freezeFrame op (split + insert hold)
  foxscreen edit ramp           <project> --clip <id> (--points "0:1,2.5:0.25,4:2"     # SOURCE sec:speed
      | --preset ramp-to-slow|ramp-from-slow)   # one rampSpeed op (stepped-speed segments)
  foxscreen edit reverse        <project> --clip <id> [--off]   # setClip reversed (audio muted; GUI/scrub ok)
  foxscreen edit add-markers    <project> <markers.json>    # batch of addMarker specs: a JSON
      # array (or { "markers": [...] }) of { timeSec, durationSec?, name?, note?, color?, kind?, id? }
  foxscreen edit export-chapters <project> [--format youtube|ffmpeg] [--out FILE]
      # kind:"chapter" markers → a YouTube "MM:SS Title" block (default) or an ffmpeg
      # FFMETADATA1 file (embed with -map_metadata 1); --out writes a file, else stdout.
      # YouTube checks (first at 0:00, >=3 chapters, >=10s apart) are advisory warnings.

Compound clips / nested sequences (project-level map mutations — subcommands, not ops):
  foxscreen edit sequences   <project.foxscreen> [--json]       # list child timelines (id/name/dur/clips/tracks)
  foxscreen edit nest        <project.foxscreen> <clipId,clipId,…> [--name "Intro"] [--out p]
      # fold a selection into a NEW child + carrier (originals removed from the host). Live reference.
  foxscreen edit add-sequence <project.foxscreen> <sequenceId> [--track 0] [--at S] [--in 0] [--out-sec S] [--out p]
      # place an EXISTING child as another carrier (the addSequence op with all its validation).
  foxscreen edit explode     <project.foxscreen> <carrierId> [--track N] [--out p]
      # flatten one carrier back into host clips (one level); the child map entry is KEPT.
  foxscreen edit inspect <p> --sequence <id> [--json]   # scope inspect to a child (small payload)
  foxscreen edit apply   <p> <ops.json> --sequence <id> [--out p]   # edit inside a child (root untouched;
      # every existing op works on the child triple; marker ops are rejected — markers are root-only).

Media bin (separate from the ops batch — these are their own subcommands, not TimelineOps):
  foxscreen edit add-media <project.foxscreen> <sourcePath> [--name X] [--duration secs]
      [--no-probe] [--peaks N] [--out p]   # --probe (default) fills duration/resolution/fps/codec
      # via ffprobe + an N-bucket (default 400) audio envelope; degrades to size-only offline.
  foxscreen edit probe <mediaPath> [--peaks N] [--json]   # read source metadata, write nothing
  foxscreen edit remove-media <project.foxscreen> <assetId> [--out p]
add-media dedups by sourcePath (re-adding the same path updates name/duration in place) and returns
the new/updated asset's id — reference it as a clip's "assetId" (or just pass sourcePath to addClip).

Snapshots (project-level named checkpoints of the timeline; alternate-cut memory across sessions):
  foxscreen edit snapshot save <p> <name> [--note "…"] [--force]   # deep-copies clips/tracks/transitions
  foxscreen edit snapshot list <p> [--json]
  foxscreen edit snapshot restore <p> <name|id> [--keep-as "wip"]  # --keep-as checkpoints current first
  foxscreen edit snapshot diff <p> <name|id> [<name|id>] [--json]  # one ref = live vs snapshot
  foxscreen edit snapshot delete <p> <name|id>                     # removes a snapshot record only`;

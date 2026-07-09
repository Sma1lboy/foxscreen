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
import { randomUUID } from "node:crypto";
import { readFile, stat, writeFile } from "node:fs/promises";
import {
	activeTransitions,
	applyTimelineOps,
	clipEndSec,
	clipsTotalDuration,
	defaultTracksForClips,
	type TimelineClip,
	type TimelineOp,
	type TimelineState,
	type TimelineTrack,
	type Transition,
} from "@foxscreen/cutti-core/timeline";

const fmt = (n: number): string => n.toFixed(3);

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
	[key: string]: unknown;
}

/** The slice of a desktop editor project file this command reads/writes. */
interface EditorProjectFile {
	version?: unknown;
	editor?: unknown;
	timelineClips?: TimelineClip[];
	tracks?: TimelineTrack[];
	transitions?: Transition[];
	mediaLibrary?: MediaAssetEntry[];
	[key: string]: unknown;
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
	};
	await writeFile(outPath, JSON.stringify(project, null, 2), "utf8");
}

async function loadEditorProject(path: string): Promise<EditorProjectFile> {
	const data = JSON.parse(await readFile(path, "utf8")) as EditorProjectFile;
	if (!data || typeof data !== "object") throw new Error(`${path}: not a JSON object`);
	if (typeof data.editor !== "object" && !Array.isArray(data.timelineClips)) {
		throw new Error(
			`${path}: not a desktop editor project (no "editor" state or "timelineClips"). ` +
				`Segment projects from firstcut/ai use \`foxscreen inspect/apply\` instead.`,
		);
	}
	return data;
}

function timelineStateOf(data: EditorProjectFile): TimelineState {
	const clips = data.timelineClips ?? [];
	return {
		clips,
		tracks: data.tracks && data.tracks.length > 0 ? data.tracks : defaultTracksForClips(clips),
		transitions: data.transitions ?? [],
	};
}

export async function cmdEditInspect(path: string, asJson: boolean): Promise<void> {
	const data = await loadEditorProject(path);
	const state = timelineStateOf(data);
	const live = activeTransitions(state.transitions, state.clips);

	if (asJson) {
		console.log(
			JSON.stringify(
				{
					project: path,
					durationSec: clipsTotalDuration(state.clips),
					mediaLibrary: (data.mediaLibrary ?? []).map((m) => ({
						id: m.id,
						name: m.name,
						path: m.path,
						type: m.type,
					})),
					tracks: state.tracks,
					clips: state.clips,
					transitions: live.map((t) => ({ ...t.transition, window: t.window })),
				},
				null,
				2,
			),
		);
		return;
	}

	console.log(`project: ${path}`);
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
	console.log(`clips: ${state.clips.length}`);
	for (const c of state.clips) {
		const extras: string[] = [];
		if (c.volume !== undefined && c.volume !== 1) extras.push(`vol=${c.volume}`);
		if (c.muted) extras.push("muted");
		if (c.opacity !== undefined && c.opacity !== 1) extras.push(`opacity=${c.opacity}`);
		if (c.blendMode && c.blendMode !== "normal") extras.push(c.blendMode);
		if (c.scale !== undefined && c.scale !== 1) extras.push(`scale=${c.scale}`);
		if (c.rotationDeg) extras.push(`rot=${c.rotationDeg}°`);
		if (c.posX || c.posY) extras.push(`pos=(${c.posX ?? 0},${c.posY ?? 0})`);
		if (c.exposure || c.contrast || c.saturation || c.temperature) extras.push("graded");
		console.log(
			`  ${c.id}  track ${c.trackIndex}  [${fmt(c.startSec)}→${fmt(clipEndSec(c))}]s ` +
				`src[${fmt(c.inSec)}→${fmt(c.outSec)}]  ${JSON.stringify(c.name)}${
					extras.length > 0 ? `  (${extras.join(", ")})` : ""
				}`,
		);
	}
	console.log(`transitions: ${live.length} live / ${state.transitions.length} stored`);
	for (const t of live) {
		console.log(
			`  ${t.transition.id}  ${t.from.id} ⇢ ${t.to.id}  [${fmt(t.window.startSec)}→${fmt(t.window.endSec)}]s`,
		);
	}
	console.log(`timeline duration: ${fmt(clipsTotalDuration(state.clips))}s`);
}

export async function cmdEditApply(
	projectPath: string,
	opsPath: string,
	outPath: string,
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const parsed: unknown = JSON.parse(await readFile(opsPath, "utf8"));
	const ops = Array.isArray(parsed) ? parsed : (parsed as { ops?: unknown })?.ops;
	if (!Array.isArray(ops)) {
		throw new Error(`${opsPath}: expected TimelineOp[] or { ops: [...] }`);
	}

	const before = timelineStateOf(data);
	const { state, applied } = applyTimelineOps(
		before,
		ops as TimelineOp[],
		() => `clip-${randomUUID().slice(0, 8)}`,
	);

	const next: EditorProjectFile = {
		...data,
		timelineClips: state.clips,
		tracks: state.tracks,
		transitions: state.transitions,
	};
	await writeFile(outPath, JSON.stringify(next, null, 2), "utf8");

	for (const note of applied) console.log(`  ✓ ${note}`);
	console.log(
		`timeline duration: ${fmt(clipsTotalDuration(before.clips))}s → ${fmt(clipsTotalDuration(state.clips))}s`,
	);
	console.log(`saved: ${outPath}`);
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
	opts: { name?: string; duration?: number; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const library = data.mediaLibrary ?? [];
	const size = await stat(sourcePath).then(
		(s) => s.size,
		() => undefined,
	);

	const existing = library.find((m) => m.path === sourcePath);
	let entry: MediaAssetEntry;
	let verb: string;
	if (existing) {
		entry = {
			...existing,
			...(opts.name !== undefined ? { name: opts.name } : {}),
			...(opts.duration !== undefined ? { duration: opts.duration } : {}),
			...(size !== undefined ? { size } : {}),
		};
		verb = "updated";
	} else {
		entry = {
			id: `media-${randomUUID().slice(0, 8)}`,
			path: sourcePath,
			name: opts.name ?? baseName(sourcePath),
			type: classifyAsset(opts.name ?? sourcePath),
			...(opts.duration !== undefined ? { duration: opts.duration } : {}),
			...(size !== undefined ? { size } : {}),
		};
		verb = "added";
	}

	const nextLibrary = existing
		? library.map((m) => (m.path === sourcePath ? entry : m))
		: [...library, entry];
	const next: EditorProjectFile = { ...data, mediaLibrary: nextLibrary };
	await writeFile(opts.outPath, JSON.stringify(next, null, 2), "utf8");

	console.log(
		`  ✓ ${verb} ${entry.id} (${entry.name}, ${entry.type}${size !== undefined ? `, ${size}B` : ""})`,
	);
	console.log(`media library: ${library.length} → ${nextLibrary.length} assets`);
	console.log(`saved: ${opts.outPath}`);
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
export const EDIT_OPS_HELP = `TimelineOp reference (JSON, applied atomically in order; first invalid op aborts the whole batch):
  { "op": "addClip", "clip": { "sourcePath": "/abs.mp4", "trackIndex": 0, "inSec": 0, "outSec": 5,
                               "startSec"?: <default: lane end>, "assetId"?, "name"?, "id"? } }
  { "op": "splitClip",        "clipId": "…", "atSec": 12.5 }
  { "op": "trimClip",         "clipId": "…", "edge": "start"|"end", "toSec": 3.0 }   // timeline seconds
  { "op": "moveClip",         "clipId": "…", "startSec"?: 8, "trackIndex"?: 1 }
  { "op": "deleteClip",       "clipId": "…" }
  { "op": "rippleDeleteClip", "clipId": "…" }                                        // later clips close the gap
  { "op": "duplicateClip",    "clipId": "…" }
  { "op": "setClip",          "clipId": "…", "patch": { name?, volume?, muted?, fadeInSec?, fadeOutSec?,
                               posX?, posY?, scale?, rotationDeg?, opacity?, blendMode?,
                               exposure?, contrast?, saturation?, temperature? } }
  { "op": "addTrack" }
  { "op": "removeTrack",      "trackIndex": 3 }                                      // drops its clips, reindexes
  { "op": "setTrack",         "trackIndex": 0, "muted"?: true, "locked"?: true, "solo"?: true }
  { "op": "addTransition",    "fromClipId": "…", "toClipId": "…" }                   // clips must overlap (same track)
  { "op": "removeTransition", "id": "…" }

Notes: seconds are absolute timeline positions; blendMode ∈ normal|multiply|screen|overlay|darken|lighten|difference;
color amounts ∈ [-100,100]; scale ∈ [0.1,2]; edits on locked lanes are rejected. Verify with \`edit inspect --json\`.

Media bin (separate from the ops batch — these are their own subcommands, not TimelineOps):
  foxscreen edit add-media <project.foxscreen> <sourcePath> [--name X] [--duration secs] [--out p]
  foxscreen edit remove-media <project.foxscreen> <assetId> [--out p]
add-media dedups by sourcePath (re-adding the same path updates name/duration in place) and returns
the new/updated asset's id — reference it as a clip's "assetId" (or just pass sourcePath to addClip).`;

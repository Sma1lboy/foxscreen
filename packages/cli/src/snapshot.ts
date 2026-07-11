/**
 * `foxscreen edit snapshot <action>` — named checkpoints of the timeline state.
 *
 * A snapshot is the file-form of palmier's alternate-cut primitive: a deep copy
 * of the three timeline keys (`timelineClips`/`tracks`/`transitions`) behind a
 * name, stored in a project-level `snapshots` array (a sibling of
 * `mediaLibrary`, NOT a TimelineOp — it never enters the pure timeline model).
 * So this is IO + `structuredClone`, exactly the `add-media` template; the one
 * piece worth a unit test lives in core (`diffTimelines`).
 */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import {
	clipsTotalDuration,
	diffTimelines,
	type TimelineClip,
	type TimelineDiff,
	type TimelineTrack,
	type Transition,
} from "@foxscreen/cutti-core/timeline";
import { type EditorProjectFile, loadEditorProject, timelineStateOf } from "./edit";

const fmt = (n: number): string => n.toFixed(3);
const round3 = (n: number): number => Math.round(n * 1000) / 1000;
const nowIso = (): string => new Date().toISOString();

interface SnapshotTimeline {
	timelineClips: TimelineClip[];
	tracks: TimelineTrack[];
	transitions: Transition[];
}

/** One named checkpoint of the timeline (only the three timeline keys, not media/editor). */
export interface ProjectSnapshot {
	id: string;
	name: string;
	createdAt: string;
	note?: string;
	timeline: SnapshotTimeline;
}

function snapshotsOf(data: EditorProjectFile): ProjectSnapshot[] {
	return Array.isArray(data.snapshots) ? (data.snapshots as ProjectSnapshot[]) : [];
}

/** The three timeline keys, deep-frozen out of the live/snapshot state. */
function captureTimeline(t: {
	clips: TimelineClip[];
	tracks: TimelineTrack[];
	transitions: Transition[];
}): SnapshotTimeline {
	return structuredClone({
		timelineClips: t.clips,
		tracks: t.tracks,
		transitions: t.transitions,
	});
}

/** diffTimelines expects {clips,tracks,transitions}; snapshots store timelineClips. */
function asState(t: SnapshotTimeline): {
	clips: TimelineClip[];
	tracks: TimelineTrack[];
	transitions: Transition[];
} {
	return { clips: t.timelineClips, tracks: t.tracks, transitions: t.transitions };
}

/** Resolve a snapshot by exact id first, then case-insensitive name; enumerate on miss/ambiguity. */
function resolveSnapshot(snaps: ProjectSnapshot[], ref: string): ProjectSnapshot {
	const byId = snaps.find((s) => s.id === ref);
	if (byId) return byId;
	const byName = snaps.filter((s) => s.name.toLowerCase() === ref.toLowerCase());
	const list = snaps.map((s) => `${s.name} (${s.id})`).join(", ") || "(none)";
	if (byName.length === 1) return byName[0];
	if (byName.length > 1)
		throw new Error(`snapshot "${ref}" is ambiguous — use the id. existing: ${list}`);
	throw new Error(`no snapshot "${ref}" — existing: ${list}`);
}

export async function cmdEditSnapshotSave(
	projectPath: string,
	name: string,
	opts: { note?: string; force: boolean; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const state = timelineStateOf(data);
	const snaps = snapshotsOf(data);
	const existing = snaps.find((s) => s.name.toLowerCase() === name.toLowerCase());
	if (existing && !opts.force) {
		const names = snaps.map((s) => s.name).join(", ");
		throw new Error(
			`snapshot "${name}" already exists (${names}) — use --force to overwrite or pick a new name`,
		);
	}
	if (state.clips.length === 0) console.log("  ⚠ timeline is empty");
	const snapshot: ProjectSnapshot = {
		id: existing?.id ?? `snap-${randomUUID().slice(0, 8)}`,
		name,
		createdAt: nowIso(),
		...(opts.note !== undefined ? { note: opts.note } : {}),
		timeline: captureTimeline(state),
	};
	const next = existing
		? snaps.map((s) => (s.id === existing.id ? snapshot : s))
		: [...snaps, snapshot];
	await writeFile(opts.outPath, JSON.stringify({ ...data, snapshots: next }, null, 2), "utf8");
	console.log(
		`  ✓ saved snapshot ${JSON.stringify(name)} (${snapshot.id}, ${state.clips.length} clips, ${fmt(clipsTotalDuration(state.clips))}s)`,
	);
	console.log(`snapshots: ${snaps.length} → ${next.length}`);
	console.log(`saved: ${opts.outPath}`);
}

export async function cmdEditSnapshotList(projectPath: string, asJson: boolean): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const snaps = [...snapshotsOf(data)].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
	if (asJson) {
		console.log(
			JSON.stringify(
				snaps.map((s) => ({
					id: s.id,
					name: s.name,
					createdAt: s.createdAt,
					clips: s.timeline.timelineClips.length,
					tracks: s.timeline.tracks.length,
					transitions: s.timeline.transitions.length,
					durationSec: round3(clipsTotalDuration(s.timeline.timelineClips)),
					...(s.note !== undefined ? { note: s.note } : {}),
				})),
				null,
				2,
			),
		);
		return;
	}
	if (snaps.length === 0) {
		console.log("(no snapshots)");
		return;
	}
	for (const s of snaps) {
		console.log(
			`  ${s.name}  ${s.id}  ${s.createdAt}  ${s.timeline.timelineClips.length} clips  ${fmt(clipsTotalDuration(s.timeline.timelineClips))}s${s.note ? `  ${JSON.stringify(s.note)}` : ""}`,
		);
	}
}

export async function cmdEditSnapshotRestore(
	projectPath: string,
	ref: string,
	opts: { keepAs?: string; outPath: string },
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	let snaps = snapshotsOf(data);
	const snap = resolveSnapshot(snaps, ref);
	const live = timelineStateOf(data);
	// Safety net: checkpoint the CURRENT live timeline before overwriting it.
	if (opts.keepAs !== undefined) {
		snaps = [
			...snaps,
			{
				id: `snap-${randomUUID().slice(0, 8)}`,
				name: opts.keepAs,
				createdAt: nowIso(),
				timeline: captureTimeline(live),
			},
		];
	}
	const restored = structuredClone(snap.timeline);
	const libIds = new Set((data.mediaLibrary ?? []).map((m) => m.id));
	const dangling = restored.timelineClips
		.filter((c) => c.assetId && !libIds.has(c.assetId))
		.map((c) => c.id);
	const next = {
		...data,
		timelineClips: restored.timelineClips,
		tracks: restored.tracks,
		transitions: restored.transitions,
		snapshots: snaps,
	};
	await writeFile(opts.outPath, JSON.stringify(next, null, 2), "utf8");
	console.log(
		`  ✓ restored ${JSON.stringify(snap.name)} → ${restored.timelineClips.length} clips, ${fmt(clipsTotalDuration(restored.timelineClips))}s (was ${live.clips.length} clips, ${fmt(clipsTotalDuration(live.clips))}s)`,
	);
	if (opts.keepAs !== undefined) {
		console.log(`  ✓ kept the pre-restore timeline as snapshot ${JSON.stringify(opts.keepAs)}`);
	}
	if (dangling.length > 0) {
		console.log(
			`  ⚠ ${dangling.length} restored clip(s) reference assets not in the media bin: ${dangling.join(", ")} (they still play off sourcePath)`,
		);
	}
	console.log(`saved: ${opts.outPath}`);
}

const SECOND_FIELDS = new Set([
	"startSec",
	"inSec",
	"outSec",
	"fadeInSec",
	"fadeOutSec",
	"durationSec",
]);
const showVal = (key: string, v: unknown): string =>
	SECOND_FIELDS.has(key) && typeof v === "number" ? fmt(v) : JSON.stringify(v);

function printDiff(d: TimelineDiff): void {
	console.log(
		`clips:   +${d.clips.added.length}  -${d.clips.removed.length}  ~${d.clips.changed.length}`,
	);
	for (const c of d.clips.changed) {
		const parts = Object.entries(c.fields)
			.map(([k, v]) => `${k} ${showVal(k, v.a)} → ${showVal(k, v.b)}`)
			.join("   ");
		console.log(`  ~ ${c.id}  ${parts}`);
	}
	for (const id of d.clips.removed) console.log(`  - ${id}  (removed)`);
	for (const id of d.clips.added) console.log(`  + ${id}  (added)`);
	console.log(
		`tracks:  +${d.tracks.added.length}  -${d.tracks.removed.length}  ~${d.tracks.changed.length}`,
	);
	console.log(`transitions: +${d.transitions.added.length}  -${d.transitions.removed.length}`);
	const delta = d.durationSec.b - d.durationSec.a;
	console.log(
		`duration: ${fmt(d.durationSec.a)} → ${fmt(d.durationSec.b)}  (${delta >= 0 ? "+" : ""}${fmt(delta)})`,
	);
}

export async function cmdEditSnapshotDiff(
	projectPath: string,
	refA: string,
	refB: string | undefined,
	asJson: boolean,
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const snaps = snapshotsOf(data);
	let aSide: ReturnType<typeof asState>;
	let bSide: ReturnType<typeof asState>;
	let labelA: string;
	let labelB: string;
	if (refB === undefined) {
		// One arg: live timeline (A) vs the named snapshot (B).
		const snap = resolveSnapshot(snaps, refA);
		const live = timelineStateOf(data);
		aSide = { clips: live.clips, tracks: live.tracks, transitions: live.transitions };
		bSide = asState(snap.timeline);
		labelA = "live";
		labelB = snap.name;
	} else {
		const sa = resolveSnapshot(snaps, refA);
		const sb = resolveSnapshot(snaps, refB);
		aSide = asState(sa.timeline);
		bSide = asState(sb.timeline);
		labelA = sa.name;
		labelB = sb.name;
	}
	const d = diffTimelines(aSide, bSide);
	if (asJson) {
		console.log(JSON.stringify(d, null, 2));
		return;
	}
	console.log(`diff: ${labelA} (A) → ${labelB} (B)`);
	printDiff(d);
}

export async function cmdEditSnapshotDelete(
	projectPath: string,
	ref: string,
	outPath: string,
): Promise<void> {
	const data = await loadEditorProject(projectPath);
	const snaps = snapshotsOf(data);
	const snap = resolveSnapshot(snaps, ref);
	const next = snaps.filter((s) => s.id !== snap.id);
	await writeFile(outPath, JSON.stringify({ ...data, snapshots: next }, null, 2), "utf8");
	console.log(`  ✓ deleted snapshot ${JSON.stringify(snap.name)} (${snap.id})`);
	console.log(`snapshots: ${snaps.length} → ${next.length}`);
	console.log(`saved: ${outPath}`);
}

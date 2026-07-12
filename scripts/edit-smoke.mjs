#!/usr/bin/env node
// Smoke test for `foxscreen edit *` — the NLE half of the editing agent's CLI
// surface. Exercises inspect → apply (split/setClip/addTrack/addClip) →
// add-media → remove-media against a fixture project, asserting the on-disk
// result each step, so a regression in the ops executor or the CLI's IO
// wrapper fails selftest instead of surfacing only when an agent hits it live.

import { execSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = ["run", "packages/cli/src/cli.ts"];
const dir = mkdtempSync(join(tmpdir(), "foxscreen-edit-smoke-"));
const fixture = "packages/cli/fixtures/sample-editor-project.foxscreen";

function run(...args) {
	const r = spawnSync("bun", [...CLI, ...args], { encoding: "utf8" });
	if (r.status !== 0) {
		console.error(r.stdout);
		console.error(r.stderr);
		throw new Error(`foxscreen ${args.join(" ")} exited ${r.status}`);
	}
	return r.stdout;
}

function assert(cond, msg) {
	if (!cond) throw new Error(`assertion failed: ${msg}`);
}

const project = join(dir, "proj.foxscreen");
writeFileSync(project, readFileSync(fixture));

const ops = join(dir, "ops.json");
writeFileSync(
	ops,
	JSON.stringify({
		ops: [
			{ op: "splitClip", clipId: "c1", atSec: 4 },
			{ op: "setClip", clipId: "c1", patch: { exposure: 15, opacity: 0.9 } },
			{ op: "addTrack" },
			{ op: "addClip", clip: { sourcePath: "/tmp/broll.mp4", trackIndex: 1, inSec: 0, outSec: 3 } },
		],
	}),
);

const edited = join(dir, "edited.foxscreen");
run("edit", "apply", project, ops, "--out", edited);

const afterOps = JSON.parse(readFileSync(edited, "utf8"));
assert(
	afterOps.timelineClips.length === 3,
	`expected 3 clips after split+addClip, got ${afterOps.timelineClips.length}`,
);
assert(
	afterOps.tracks.length === 2,
	`expected 2 tracks after addTrack, got ${afterOps.tracks.length}`,
);
assert(
	afterOps.editor && Array.isArray(afterOps.editor.trimRegions),
	"editor state must round-trip untouched",
);
assert(afterOps.mediaLibrary.length === 1, "mediaLibrary must round-trip untouched by edit apply");

const media = join(dir, "media.mp4");
writeFileSync(media, "fixture bytes");
const withMedia = join(dir, "with-media.foxscreen");
run("edit", "add-media", edited, media, "--name", "Smoke asset", "--no-probe", "--out", withMedia);

const afterAdd = JSON.parse(readFileSync(withMedia, "utf8"));
assert(
	afterAdd.mediaLibrary.length === 2,
	`expected 2 media assets, got ${afterAdd.mediaLibrary.length}`,
);
const added = afterAdd.mediaLibrary.find((m) => m.path === media);
assert(added?.name === "Smoke asset", "added media asset must carry the --name");
assert(
	typeof added.size === "number" && added.size > 0,
	"added media asset must have a probed size",
);

// Re-adding the same path must UPDATE, not duplicate.
run("edit", "add-media", withMedia, media, "--name", "Renamed", "--no-probe", "--out", withMedia);
const afterRename = JSON.parse(readFileSync(withMedia, "utf8"));
assert(
	afterRename.mediaLibrary.length === 2,
	"re-adding the same sourcePath must dedup, not duplicate",
);
assert(
	afterRename.mediaLibrary.find((m) => m.path === media)?.name === "Renamed",
	"re-adding the same sourcePath must update name in place",
);

// Generated-asset origin tracking: register with --origin, then touching the
// composition must flip the freshness report to stale.
const comp = join(dir, "comp.html");
writeFileSync(comp, "<html>v1</html>");
const gen = join(dir, "generated.mp4");
writeFileSync(gen, "rendered bytes");
const withGen = join(dir, "with-gen.foxscreen");
run(
	"edit",
	"add-media",
	withMedia,
	gen,
	"--origin",
	`hyperframes:${comp}`,
	"--no-probe",
	"--out",
	withGen,
);
const freshOut = run("edit", "media-status", withGen);
assert(freshOut.includes('"status": "fresh"'), "just-registered generated asset must be fresh");
const later = new Date(Date.now() + 2000);
utimesSync(comp, later, later);
const staleOut = run("edit", "media-status", withGen);
assert(staleOut.includes('"status": "stale"'), "touched composition must report stale");

const removed = join(dir, "removed.foxscreen");
run("edit", "remove-media", withMedia, added.id, "--out", removed);
const afterRemove = JSON.parse(readFileSync(removed, "utf8"));
assert(afterRemove.mediaLibrary.length === 1, "remove-media must drop exactly the targeted asset");

// A batch with an invalid op must fail fast and write nothing.
const badOps = join(dir, "bad-ops.json");
writeFileSync(badOps, JSON.stringify({ ops: [{ op: "deleteClip", clipId: "ghost" }] }));
const badOut = join(dir, "should-not-exist.foxscreen");
const badRun = spawnSync("bun", [...CLI, "edit", "apply", edited, badOps, "--out", badOut], {
	encoding: "utf8",
});
assert(badRun.status !== 0, "an invalid op must exit non-zero");
assert(
	/existing clip ids/.test(badRun.stderr),
	"the error must name the failing op and hint valid ids",
);

// ops-fuzz: `edit validate` — the shared schema gate. Fixture validates clean;
// a corrupt file (duplicate id + inverted source window) fails with precise,
// path-addressed messages; the SAME validator fronts every other subcommand.
const validateOut = run("edit", "validate", project);
assert(/0 errors/.test(validateOut), "the fixture project must validate with 0 errors");
const corrupt = join(dir, "corrupt.foxscreen");
writeFileSync(
	corrupt,
	JSON.stringify({
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		timelineClips: [
			{
				id: "c1",
				assetId: "a",
				name: "a",
				sourcePath: "/a.mp4",
				trackIndex: 0,
				startSec: 0,
				inSec: 5,
				outSec: 2,
			},
			{
				id: "c1",
				assetId: "a",
				name: "a",
				sourcePath: "/a.mp4",
				trackIndex: 0,
				startSec: 10,
				inSec: 0,
				outSec: 3,
			},
		],
	}),
);
const corruptRun = spawnSync("bun", [...CLI, "edit", "validate", corrupt], { encoding: "utf8" });
assert(corruptRun.status !== 0, "validate must exit non-zero on a corrupt project");
const corruptText = corruptRun.stdout + corruptRun.stderr;
assert(
	/outSec \(2\) must be > inSec \(5\)/.test(corruptText),
	"validate must report the inverted window",
);
assert(/duplicate clip id "c1"/.test(corruptText), "validate must report the duplicate id");
assert(
	/timelineClips\[0\]\.outSec/.test(corruptText),
	"the issue path must name the offending clip",
);
const corruptJsonRun = spawnSync("bun", [...CLI, "edit", "validate", corrupt, "--json"], {
	encoding: "utf8",
});
assert(corruptJsonRun.status !== 0, "validate --json must exit non-zero on errors");
const corruptJson = JSON.parse(corruptJsonRun.stdout);
assert(
	corruptJson.ok === false && corruptJson.errors.length >= 2,
	`validate --json must report ok:false with >=2 errors, got ${corruptJsonRun.stdout}`,
);
// The refactored loadEditorProject means EVERY subcommand rejects the corrupt
// file at load with the same precise message — and writes nothing.
const corruptApplyOut = join(dir, "corrupt-apply-should-not-exist.foxscreen");
const corruptApply = spawnSync(
	"bun",
	[...CLI, "edit", "apply", corrupt, ops, "--out", corruptApplyOut],
	{ encoding: "utf8" },
);
assert(corruptApply.status !== 0, "edit apply on a corrupt project must exit non-zero");
assert(
	/duplicate clip id "c1"/.test(corruptApply.stderr),
	"edit apply must fail at load with the validator's precise message",
);
assert(!existsSync(corruptApplyOut), "edit apply on a corrupt project must write nothing");

// firstcut --timeline: the keep/cut → clip-timeline bridge must write a valid
// editor project (contiguous clips from t=0, source windows preserved).
const tlProject = join(dir, "firstcut-timeline.foxscreen");
run(
	"firstcut",
	"packages/cli/fixtures/sample-transcript.json",
	"--timeline",
	"/tmp/smoke-source.mp4",
	"--out",
	tlProject,
);
const tl = JSON.parse(readFileSync(tlProject, "utf8"));
assert(tl.timelineClips.length > 0, "firstcut --timeline must produce clips");
assert(tl.mediaLibrary.length === 1, "firstcut --timeline must register the source asset");
assert(
	tl.timelineClips.every((c) => c.sourcePath === "/tmp/smoke-source.mp4"),
	"clips must reference the --timeline source path",
);
let cursor = 0;
for (const c of tl.timelineClips) {
	assert(Math.abs(c.startSec - cursor) < 1e-9, "clips must be laid back-to-back from t=0");
	cursor += c.outSec - c.inSec;
}
run("edit", "inspect", tlProject); // and it must parse as an editor project

// remove-words: transcript-driven word removal must map source spans onto the
// timeline and ripple-close (speed/trim-aware via sourceRangesToTimeline).
const transcript = join(dir, "transcript.json");
writeFileSync(
	transcript,
	JSON.stringify({
		segments: [
			{ startSec: 0.5, endSec: 1.0, text: "hello" },
			{ startSec: 1.0, endSec: 1.5, text: " Um," },
			{ startSec: 2.0, endSec: 2.5, text: "world" },
		],
	}),
);
const noWords = join(dir, "no-words.foxscreen");
run("edit", "remove-words", project, transcript, "--match", "um", "--out", noWords);
const afterWords = JSON.parse(readFileSync(noWords, "utf8"));
const wordsDuration = afterWords.timelineClips.reduce(
	(acc, c) => Math.max(acc, c.startSec + (c.outSec - c.inSec) / (c.speed ?? 1)),
	0,
);
assert(
	Math.abs(wordsDuration - 9.5) < 1e-6,
	`expected 9.5s after cutting " Um," (0.5s), got ${wordsDuration}`,
);
assert(afterWords.editor, "remove-words must round-trip the editor state");

// add-captions: transcript groups must land as text clips following the timeline
// (kind "text", auto-created lane, spans mapped through the clip windows).
const capProject = join(dir, "captions.foxscreen");
run("edit", "add-captions", project, transcript, "--max-words", "3", "--out", capProject);
const afterCaps = JSON.parse(readFileSync(capProject, "utf8"));
const textClips = afterCaps.timelineClips.filter((c) => c.kind === "text");
assert(textClips.length > 0, "add-captions must create text clips");
assert(
	textClips.every((c) => c.trackIndex === 1 && typeof c.text === "string" && c.text.length > 0),
	"caption clips must be kind text on track 1 with content",
);
// fixture clip covers source [0,10) → the "hello Um, world" transcript (0.5–2.5s)
// must appear within that window on the timeline.
assert(
	textClips.every((c) => c.startSec >= 0 && c.startSec < 10),
	"caption spans must fall inside the timeline",
);

// text-animations: add-captions --animate must write the preset on every
// caption clip; karaoke presets also carry clip-relative wordTimings inside
// the clip span; setClip textAnimation:null clears the field.
const animProject = join(dir, "captions-anim.foxscreen");
run(
	"edit",
	"add-captions",
	project,
	transcript,
	"--max-words",
	"3",
	"--animate",
	"wordReveal",
	"--out",
	animProject,
);
const afterAnim = JSON.parse(readFileSync(animProject, "utf8"));
const animClips = afterAnim.timelineClips.filter((c) => c.kind === "text");
assert(animClips.length > 0, "add-captions --animate must create text clips");
assert(
	animClips.every((c) => c.textAnimation?.preset === "wordReveal"),
	"animated captions must carry textAnimation.preset",
);
assert(
	animClips.some((c) => Array.isArray(c.wordTimings) && c.wordTimings.length > 0),
	"karaoke captions must carry wordTimings",
);
for (const c of animClips) {
	const dur = (c.outSec - c.inSec) / (c.speed ?? 1);
	for (const w of c.wordTimings ?? []) {
		assert(
			w.startSec >= 0 && w.endSec > w.startSec && w.endSec <= dur + 1e-6,
			`wordTimings must be clip-relative within the clip span, got [${w.startSec}, ${w.endSec}) in a ${dur}s clip`,
		);
	}
}
// entrance preset: no wordTimings written.
const fadeProject = join(dir, "captions-fade.foxscreen");
run("edit", "add-captions", project, transcript, "--animate", "fadeIn", "--out", fadeProject);
const fadeClips = JSON.parse(readFileSync(fadeProject, "utf8")).timelineClips.filter(
	(c) => c.kind === "text",
);
assert(
	fadeClips.length > 0 && fadeClips.every((c) => c.textAnimation?.preset === "fadeIn"),
	"entrance captions must carry the fadeIn preset",
);
assert(
	fadeClips.every((c) => c.wordTimings === undefined),
	"entrance presets must not write wordTimings",
);
// setClip textAnimation:null clears.
const clearOps = join(dir, "clear-anim-ops.json");
writeFileSync(
	clearOps,
	JSON.stringify({
		ops: [{ op: "setClip", clipId: animClips[0].id, patch: { textAnimation: null } }],
	}),
);
const clearedProject = join(dir, "captions-cleared.foxscreen");
run("edit", "apply", animProject, clearOps, "--out", clearedProject);
const clearedClip = JSON.parse(readFileSync(clearedProject, "utf8")).timelineClips.find(
	(c) => c.id === animClips[0].id,
);
assert(
	clearedClip && clearedClip.textAnimation === undefined,
	"setClip textAnimation:null must clear the animation",
);

// text-anim-wave3: typewriter entrance (per-character, no wordTimings) + --exit
// out preset ride the same textAnimation field; setClip null clears both slots.
const taw3Project = join(dir, "captions-taw3.foxscreen");
run(
	"edit",
	"add-captions",
	project,
	transcript,
	"--animate",
	"typewriter",
	"--exit",
	"fadeOut",
	"--out",
	taw3Project,
);
const taw3Clips = JSON.parse(readFileSync(taw3Project, "utf8")).timelineClips.filter(
	(c) => c.kind === "text",
);
assert(taw3Clips.length > 0, "add-captions --animate typewriter must create text clips");
assert(
	taw3Clips.every(
		(c) => c.textAnimation?.preset === "typewriter" && c.textAnimation?.out === "fadeOut",
	),
	"typewriter captions must carry both the preset and the out slot",
);
assert(
	taw3Clips.every((c) => c.wordTimings === undefined),
	"typewriter needs no wordTimings — none must be written",
);
const taw3ClearOps = join(dir, "taw3-clear-ops.json");
writeFileSync(
	taw3ClearOps,
	JSON.stringify({
		ops: [{ op: "setClip", clipId: taw3Clips[0].id, patch: { textAnimation: null } }],
	}),
);
const taw3Cleared = join(dir, "captions-taw3-cleared.foxscreen");
run("edit", "apply", taw3Project, taw3ClearOps, "--out", taw3Cleared);
const taw3ClearedClip = JSON.parse(readFileSync(taw3Cleared, "utf8")).timelineClips.find(
	(c) => c.id === taw3Clips[0].id,
);
assert(
	taw3ClearedClip && taw3ClearedClip.textAnimation === undefined,
	"setClip textAnimation:null must clear preset AND out",
);

// gap-track-ops: close-gaps / insert-gap / reorder-tracks / rename-track on a
// pure fixture (no ffmpeg). A mid gap must close; a rename must persist; the
// media bin must round-trip untouched.
const trackProject = join(dir, "tracks.foxscreen");
writeFileSync(
	trackProject,
	JSON.stringify({
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		mediaLibrary: [{ id: "w1", name: "a.mp4", path: "/tmp/a.mp4", type: "video" }],
		timelineClips: [
			{
				id: "A",
				assetId: "w1",
				name: "a",
				sourcePath: "/tmp/a.mp4",
				trackIndex: 0,
				startSec: 0,
				inSec: 0,
				outSec: 2,
			},
			{
				id: "B",
				assetId: "w1",
				name: "a",
				sourcePath: "/tmp/a.mp4",
				trackIndex: 0,
				startSec: 5,
				inSec: 0,
				outSec: 2,
			},
		],
		tracks: [
			{ index: 0, name: "Track 1", kind: "video", muted: false, locked: false, solo: false },
			{ index: 1, name: "Track 2", kind: "video", muted: false, locked: false, solo: false },
		],
	}),
);
// rename then close the [2,5) gap via subcommands.
const renamed = join(dir, "tracks-renamed.foxscreen");
run("edit", "rename-track", trackProject, "--track", "0", "--name", "A-roll", "--out", renamed);
const closed = join(dir, "tracks-closed.foxscreen");
run("edit", "close-gaps", renamed, "--track", "0", "--out", closed);
const afterTracks = JSON.parse(readFileSync(closed, "utf8"));
assert(afterTracks.tracks[0].name === "A-roll", "rename-track must persist the custom lane name");
assert(afterTracks.tracks[0].customName === "A-roll", "rename-track must set customName");
const clipB = afterTracks.timelineClips.find((c) => c.id === "B");
assert(
	Math.abs(clipB.startSec - 2) < 1e-6,
	`close-gaps must pull B left to 2s, got ${clipB.startSec}`,
);
assert(
	JSON.stringify(afterTracks.mediaLibrary) ===
		JSON.stringify(JSON.parse(readFileSync(trackProject, "utf8")).mediaLibrary),
	"track ops must round-trip mediaLibrary untouched",
);
// insert-gap shifts a lone clip right; reorder-tracks remaps clip trackIndexes.
const gapped = join(dir, "tracks-gapped.foxscreen");
run("edit", "insert-gap", trackProject, "--track", "0", "--at", "0", "--dur", "3", "--out", gapped);
const afterGap = JSON.parse(readFileSync(gapped, "utf8"));
assert(
	afterGap.timelineClips.find((c) => c.id === "A").startSec === 3,
	"insert-gap must shift the at/after clip right by --dur",
);
const reordered = join(dir, "tracks-reordered.foxscreen");
run("edit", "reorder-tracks", trackProject, "--order", "1,0", "--out", reordered);
const afterReorder = JSON.parse(readFileSync(reordered, "utf8"));
assert(
	afterReorder.timelineClips.every((c) => c.trackIndex === 1),
	"reorder-tracks [1,0] must move track-0 clips to new index 1",
);

// markers: batch add-markers → inspect --json (defaults omitted), then
// export-chapters in both formats with the advisory YouTube warnings.
const markersFile = join(dir, "markers.json");
writeFileSync(
	markersFile,
	JSON.stringify([
		{ timeSec: 0, name: "Intro", kind: "chapter", id: "mk-1" },
		{ timeSec: 42.1, name: "beat drop", color: "orange", kind: "beat", id: "mk-2" },
		{ timeSec: 60, durationSec: 8, name: "use take 3", note: "cleanest read", id: "mk-3" },
		{ timeSec: 90, name: "Wrap", kind: "chapter", id: "mk-4" },
		{ timeSec: 120, name: "Outro", kind: "chapter", id: "mk-5" },
	]),
);
const marked = join(dir, "marked.foxscreen");
run("edit", "add-markers", project, markersFile, "--out", marked);
const markedJson = JSON.parse(run("edit", "inspect", marked, "--json"));
assert(
	Array.isArray(markedJson.markers) && markedJson.markers.length === 5,
	"inspect must list 5 markers",
);
const mk2 = markedJson.markers.find((m) => m.id === "mk-2");
assert(mk2 && mk2.color === "orange" && mk2.kind === "beat", "mk-2 keeps non-default color/kind");
const mk1 = markedJson.markers.find((m) => m.id === "mk-1");
assert(
	mk1 && mk1.durationSec === undefined && mk1.color === undefined && mk1.kind === "chapter",
	"defaults omitted (durationSec 0 / color blue), kind chapter kept",
);
const mk3 = markedJson.markers.find((m) => m.id === "mk-3");
assert(
	mk3 && mk3.durationSec === 8 && mk3.note === "cleanest read",
	"ranged marker keeps durationSec + note",
);

// export-chapters youtube: 3 chapter markers at 0/90/120 → 00:00 / 01:30 / 02:00.
const ytBlock = run("edit", "export-chapters", marked, "--format", "youtube");
assert(/(^|\n)00:00 Intro(\n|$)/.test(ytBlock), "youtube block must start with 00:00 Intro");
assert(/(^|\n)01:30 Wrap(\n|$)/.test(ytBlock), "youtube block must have 01:30 Wrap");
assert(/(^|\n)02:00 Outro(\n|$)/.test(ytBlock), "youtube block must have 02:00 Outro");

// missing-0:00 case → prepends 00:00 Intro + warns.
const noZero = join(dir, "no-zero.foxscreen");
const noZeroMarkers = join(dir, "no-zero-markers.json");
writeFileSync(
	noZeroMarkers,
	JSON.stringify([
		{ timeSec: 30, name: "One", kind: "chapter", id: "a" },
		{ timeSec: 90, name: "Two", kind: "chapter", id: "b" },
		{ timeSec: 150, name: "Three", kind: "chapter", id: "c" },
	]),
);
run("edit", "add-markers", project, noZeroMarkers, "--out", noZero);
const noZeroOut = run("edit", "export-chapters", noZero, "--format", "youtube");
assert(/(^|\n)00:00 Intro(\n|$)/.test(noZeroOut), "missing 0:00 must prepend 00:00 Intro");
assert(/no chapter at 0:00/.test(noZeroOut), "missing 0:00 must warn");

// export-chapters ffmpeg: FFMETADATA1 with 3 [CHAPTER] blocks, monotonic START/END.
const ffOut = run("edit", "export-chapters", marked, "--format", "ffmpeg");
assert(/^;FFMETADATA1/.test(ffOut), "ffmpeg export must begin with ;FFMETADATA1");
const chapterCount = (ffOut.match(/\[CHAPTER\]/g) || []).length;
assert(chapterCount === 3, `ffmpeg export must have 3 [CHAPTER] blocks, got ${chapterCount}`);
const starts = [...ffOut.matchAll(/START=(\d+)/g)].map((m) => Number(m[1]));
const ends = [...ffOut.matchAll(/END=(\d+)/g)].map((m) => Number(m[1]));
assert(
	starts.length === 3 && starts.every((v, k) => k === 0 || v > starts[k - 1]),
	"ffmpeg START values must be monotonic",
);
assert(
	ends.every((e, k) => e >= starts[k]),
	"each ffmpeg END must be >= its START",
);

// a marker inside a rippled cut is dropped; a later one shifts left.
const rippleMk = join(dir, "ripple-markers.json");
writeFileSync(rippleMk, JSON.stringify({ ops: [{ op: "rippleDeleteRanges", ranges: [[1, 2]] }] }));
const rippled = join(dir, "rippled-markers.foxscreen");
run("edit", "apply", marked, rippleMk, "--out", rippled);
const rippledJson = JSON.parse(readFileSync(rippled, "utf8"));
const mk2After = rippledJson.markers.find((m) => m.id === "mk-2");
assert(
	mk2After && Math.abs(mk2After.timeSec - 41.1) < 1e-6,
	"marker after the cut shifts left by 1s",
);

// trim-suite: ripple flag on trimClip shifts downstream clips; slipClip moves
// the source window while startSec stays byte-identical; inspect --json reports
// source handles only when the media bin carries a probed duration.
const rippleOps = join(dir, "ripple-ops.json");
// trackProject: A [0,2) and B [5,7) on track 0. Ripple end-trim A to 1s (delta -1)
// must pull B left to 4s (5 + delta).
writeFileSync(
	rippleOps,
	JSON.stringify({ ops: [{ op: "trimClip", clipId: "A", edge: "end", toSec: 1, ripple: true }] }),
);
const rippledTrim = join(dir, "rippled.foxscreen");
const rippleOut = run("edit", "apply", trackProject, rippleOps, "--out", rippledTrim);
const afterRipple = JSON.parse(readFileSync(rippledTrim, "utf8"));
assert(
	Math.abs(afterRipple.timelineClips.find((c) => c.id === "B").startSec - 4) < 1e-6,
	"ripple trimClip must pull downstream clip B left by the duration delta",
);
assert(/ripple: 1 clip shifted/.test(rippleOut), "ripple apply must print the shifted-clip delta");

// slipClip: source window moves, startSec unchanged.
const slipOps = join(dir, "slip-ops.json");
writeFileSync(slipOps, JSON.stringify({ ops: [{ op: "slipClip", clipId: "A", bySec: 1 }] }));
const slipped = join(dir, "slipped.foxscreen");
run("edit", "apply", trackProject, slipOps, "--out", slipped);
const afterSlip = JSON.parse(readFileSync(slipped, "utf8"));
const slipA = afterSlip.timelineClips.find((c) => c.id === "A");
const baseA = JSON.parse(readFileSync(trackProject, "utf8")).timelineClips.find(
	(c) => c.id === "A",
);
assert(
	slipA.inSec === baseA.inSec + 1 && slipA.outSec === baseA.outSec + 1,
	"slipClip must shift inSec/outSec by bySec",
);
assert(slipA.startSec === baseA.startSec, "slipClip must leave startSec byte-identical");

// handles in inspect --json: present when the media bin knows the duration,
// absent when it doesn't.
const handlesProj = join(dir, "handles.foxscreen");
writeFileSync(
	handlesProj,
	JSON.stringify({
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		mediaLibrary: [{ id: "h1", name: "h.mp4", path: "/tmp/h.mp4", type: "video", duration: 12 }],
		timelineClips: [
			{
				id: "hc",
				assetId: "h1",
				name: "h",
				sourcePath: "/tmp/h.mp4",
				trackIndex: 0,
				startSec: 0,
				inSec: 3,
				outSec: 8,
			},
		],
	}),
);
const handlesInspect = JSON.parse(run("edit", "inspect", handlesProj, "--json"));
const hc = handlesInspect.clips.find((c) => c.id === "hc");
assert(
	hc.handles && hc.handles.headSec === 3 && Math.abs(hc.handles.tailSec - 4) < 1e-6,
	`inspect --json must report handles {headSec:3, tailSec:4} from the media duration, got ${JSON.stringify(hc.handles)}`,
);
// Same clip with no probed duration → tailSec omitted (headSec still reported).
const noDurInspect = JSON.parse(run("edit", "inspect", trackProject, "--json"));
const bClip = noDurInspect.clips.find((c) => c.id === "B");
assert(
	bClip.handles === undefined,
	"inspect --json must omit handles when headSec is 0 and the duration is unknown",
);

// inspect-v2: apply --json emits a clip-id delta so an agent re-inspects only
// what changed; inspect gains range/clip scoping and caption folding.
const deltaOps = join(dir, "delta-ops.json");
writeFileSync(
	deltaOps,
	JSON.stringify({
		ops: [
			{ op: "addTrack" },
			{ op: "addClip", clip: { sourcePath: "/tmp/x.mp4", trackIndex: 1, inSec: 0, outSec: 2 } },
			{ op: "rippleDeleteClip", clipId: "c1" },
		],
	}),
);
const deltaOut = join(dir, "delta.foxscreen");
const deltaJson = JSON.parse(run("edit", "apply", project, deltaOps, "--out", deltaOut, "--json"));
assert(deltaJson.delta.added.length === 1, "apply --json must report exactly 1 added clip");
assert(deltaJson.delta.removed.length >= 1, "apply --json must report the ripple-deleted clip");
assert(
	deltaJson.durationSec.after < deltaJson.durationSec.before,
	"apply --json duration must shrink after the ripple delete",
);

// apply --json with a bad op: same JSON shape ({error}), nonzero exit, nothing written.
const badJsonOps = join(dir, "bad-json-ops.json");
writeFileSync(badJsonOps, JSON.stringify({ ops: [{ op: "deleteClip", clipId: "ghost" }] }));
const badJsonOut = join(dir, "bad-json.foxscreen");
const badJsonRun = spawnSync(
	"bun",
	[...CLI, "edit", "apply", project, badJsonOps, "--out", badJsonOut, "--json"],
	{ encoding: "utf8" },
);
assert(badJsonRun.status !== 0, "apply --json with a bad op must exit non-zero");
const errObj = JSON.parse(badJsonRun.stdout);
assert(
	typeof errObj.error === "string" && errObj.error.startsWith("op["),
	"apply --json error must be { error: 'op[i]: …' }",
);
assert(!existsSync(badJsonOut), "apply --json must not write the output when an op fails");

// inspect --range: only clips overlapping [0,2) survive; filtered.range echoes it.
const rangeInspect = JSON.parse(run("edit", "inspect", tlProject, "--range", "0:2", "--json"));
assert(
	Array.isArray(rangeInspect.filtered?.range) &&
		rangeInspect.filtered.range[0] === 0 &&
		rangeInspect.filtered.range[1] === 2,
	"inspect --range must echo filtered.range [0,2]",
);
assert(rangeInspect.clips.length >= 1, "inspect --range 0:2 must keep at least the opening clip");
assert(
	rangeInspect.clips.every((c) => c.startSec < 2 && c.endSec > 0),
	"every ranged clip must overlap [0,2)",
);

// inspect --clips: exactly the requested clip.
const firstId = tl.timelineClips[0].id;
const clipInspect = JSON.parse(run("edit", "inspect", tlProject, "--clips", firstId, "--json"));
assert(
	clipInspect.clips.length === 1 && clipInspect.clips[0].id === firstId,
	"inspect --clips must return exactly the requested clip",
);

// inspect --fold-captions: a run of contiguous same-track text clips folds into one group.
const foldOps = join(dir, "fold-ops.json");
writeFileSync(
	foldOps,
	JSON.stringify({
		ops: [
			{ op: "addTrack" },
			{ op: "addText", text: "one", startSec: 0, endSec: 1, trackIndex: 1 },
			{ op: "addText", text: "two", startSec: 1, endSec: 2, trackIndex: 1 },
			{ op: "addText", text: "three", startSec: 2, endSec: 3, trackIndex: 1 },
		],
	}),
);
const foldProj = join(dir, "fold.foxscreen");
run("edit", "apply", project, foldOps, "--out", foldProj);
const foldInspect = JSON.parse(run("edit", "inspect", foldProj, "--fold-captions", "--json"));
assert(
	foldInspect.captionGroups?.length === 1 && foldInspect.captionGroups[0].count === 3,
	"three contiguous captions must fold into one group of 3",
);
const foldedIds = new Set(foldInspect.captionGroups.flatMap((g) => g.clipIds));
assert(
	foldInspect.clips.every((c) => !foldedIds.has(c.id)),
	"folded caption ids must leave the clips array",
);

// snapshots: named checkpoints of the timeline state (alternate-cut memory).
const snapBase = join(dir, "snap-base.foxscreen");
writeFileSync(snapBase, readFileSync(fixture));
const snapped = join(dir, "snapped.foxscreen");
run("edit", "snapshot", "save", snapBase, "intro-v1", "--note", "first cut", "--out", snapped);
const snappedData = JSON.parse(readFileSync(snapped, "utf8"));
assert(snappedData.snapshots?.length === 1, "snapshot save must create exactly one snapshot");
assert(
	JSON.stringify(snappedData.snapshots[0].timeline.timelineClips) ===
		JSON.stringify(snappedData.timelineClips),
	"snapshot must deep-copy the live timeline clips",
);
const snapBaseData = JSON.parse(readFileSync(snapBase, "utf8"));
assert(
	JSON.stringify(snappedData.editor) === JSON.stringify(snapBaseData.editor) &&
		JSON.stringify(snappedData.mediaLibrary) === JSON.stringify(snapBaseData.mediaLibrary),
	"snapshot save must leave editor + mediaLibrary untouched",
);

const snapTrim = join(dir, "snap-trim.json");
writeFileSync(
	snapTrim,
	JSON.stringify({ ops: [{ op: "trimClip", clipId: "c1", edge: "end", toSec: 6 }] }),
);
const snapMutated = join(dir, "snap-mutated.foxscreen");
run("edit", "apply", snapped, snapTrim, "--out", snapMutated);
const snapDiff = JSON.parse(run("edit", "snapshot", "diff", snapMutated, "intro-v1", "--json"));
assert(
	snapDiff.clips.changed.some((c) => c.id === "c1"),
	"snapshot diff (live vs checkpoint) must report the trimmed clip",
);

const snapRestored = join(dir, "snap-restored.foxscreen");
run("edit", "snapshot", "restore", snapMutated, "intro-v1", "--out", snapRestored);
const snapRestoredData = JSON.parse(readFileSync(snapRestored, "utf8"));
assert(
	JSON.stringify(snapRestoredData.timelineClips) ===
		JSON.stringify(snappedData.snapshots[0].timeline.timelineClips),
	"restore must replace the live timeline with the snapshot copy",
);
assert(snapRestoredData.snapshots.length === 1, "restore must keep the snapshots array intact");

const collide = spawnSync(
	"bun",
	[
		...CLI,
		"edit",
		"snapshot",
		"save",
		snapped,
		"intro-v1",
		"--out",
		join(dir, "collide.foxscreen"),
	],
	{ encoding: "utf8" },
);
assert(
	collide.status !== 0 && /already exists/.test(collide.stderr),
	"a duplicate snapshot name must error without --force",
);

const snapKept = join(dir, "snap-kept.foxscreen");
run("edit", "snapshot", "restore", snapMutated, "intro-v1", "--keep-as", "wip", "--out", snapKept);
const snapKeptData = JSON.parse(readFileSync(snapKept, "utf8"));
const wip = snapKeptData.snapshots.find((s) => s.name === "wip");
const snapMutatedData = JSON.parse(readFileSync(snapMutated, "utf8"));
assert(
	wip &&
		JSON.stringify(wip.timeline.timelineClips) === JSON.stringify(snapMutatedData.timelineClips),
	"restore --keep-as must checkpoint the pre-restore timeline",
);

const snapDeleted = join(dir, "snap-deleted.foxscreen");
run("edit", "snapshot", "delete", snapKept, "intro-v1", "--out", snapDeleted);
const snapDeletedData = JSON.parse(readFileSync(snapDeleted, "utf8"));
assert(
	snapDeletedData.snapshots.length === snapKeptData.snapshots.length - 1 &&
		!snapDeletedData.snapshots.some((s) => s.name === "intro-v1"),
	"delete must drop exactly the named snapshot",
);
assert(
	JSON.stringify(snapDeletedData.timelineClips) === JSON.stringify(snapKeptData.timelineClips),
	"delete must not touch the live timeline",
);

// remove-silence needs ffmpeg + real audio; run it only when ffmpeg is present
// (generated tone with a silent middle) so the gate stays green without it.
let hasFfmpeg = true;
try {
	execSync("ffmpeg -version", { stdio: "ignore" });
} catch {
	hasFfmpeg = false;
	console.log("  (ffmpeg not found — remove-silence smoke skipped)");
}
if (hasFfmpeg) {
	const wav = join(dir, "tone-gap.wav");
	// 0.8s tone + 0.8s silence + 0.8s tone.
	execSync(
		`ffmpeg -v error -f lavfi -i "sine=frequency=440:duration=0.8" -f lavfi -i "anullsrc=r=44100:cl=mono:d=0.8" -f lavfi -i "sine=frequency=440:duration=0.8" -filter_complex "[0][1][2]concat=n=3:v=0:a=1" ${JSON.stringify(wav)}`,
		{ stdio: "ignore" },
	);
	const silenceProject = join(dir, "silence.foxscreen");
	writeFileSync(
		silenceProject,
		JSON.stringify({
			version: 2,
			editor: { zoomRegions: [], trimRegions: [] },
			mediaLibrary: [{ id: "w1", name: "tone-gap.wav", path: wav, type: "audio" }],
			timelineClips: [
				{
					id: "c1",
					assetId: "w1",
					name: "tone-gap.wav",
					sourcePath: wav,
					trackIndex: 0,
					startSec: 0,
					inSec: 0,
					outSec: 2.4,
				},
			],
		}),
	);
	// render: the proxy must produce a real mp4 of the right duration.
	const proxyOut = join(dir, "proxy.mp4");
	run("edit", "render", silenceProject, "--out", proxyOut, "--width", "320", "--height", "180");
	const probe = execSync(
		`ffprobe -v error -show_entries format=duration -of csv=p=0 ${JSON.stringify(proxyOut)}`,
		{ encoding: "utf8" },
	);
	assert(
		Math.abs(Number(probe.trim()) - 2.4) < 0.4,
		`proxy render should be ~2.4s, got ${probe.trim()}`,
	);

	// export-fcpxml: structure sanity.
	const fcp = join(dir, "out.fcpxml");
	run("edit", "export-fcpxml", silenceProject, "--out", fcp);
	const fcpXml = readFileSync(fcp, "utf8");
	assert(fcpXml.includes("<fcpxml"), "fcpxml must be produced");
	assert(fcpXml.includes("asset-clip"), "fcpxml must contain the clip");

	const noSilence = join(dir, "no-silence.foxscreen");
	run(
		"edit",
		"remove-silence",
		silenceProject,
		"--min-dur",
		"0.3",
		"--keep",
		"0.05",
		"--out",
		noSilence,
	);
	const afterSilence = JSON.parse(readFileSync(noSilence, "utf8"));
	const silenceDuration = afterSilence.timelineClips.reduce(
		(acc, c) => Math.max(acc, c.startSec + (c.outSec - c.inSec) / (c.speed ?? 1)),
		0,
	);
	assert(
		silenceDuration < 2.1 && silenceDuration > 1.5,
		`expected ~1.7-2.0s after cutting the silent middle, got ${silenceDuration}`,
	);

	// audio-ducking: voice (tone-gap) on track 0 + music (continuous sine) on
	// track 2. `edit duck` must detect the two speech spans and write a volume
	// keyframe envelope on the music clip that dips under speech and rests at 1.
	const music = join(dir, "music.wav");
	execSync(
		`ffmpeg -v error -f lavfi -i "sine=frequency=220:duration=2.4" ${JSON.stringify(music)}`,
		{ stdio: "ignore" },
	);
	const duckProject = join(dir, "duck.foxscreen");
	writeFileSync(
		duckProject,
		JSON.stringify({
			version: 2,
			editor: { zoomRegions: [], trimRegions: [] },
			mediaLibrary: [
				{ id: "v1", name: "tone-gap.wav", path: wav, type: "audio" },
				{ id: "m1", name: "music.wav", path: music, type: "audio" },
			],
			timelineClips: [
				{
					id: "voice",
					assetId: "v1",
					name: "tone-gap.wav",
					sourcePath: wav,
					trackIndex: 0,
					startSec: 0,
					inSec: 0,
					outSec: 2.4,
				},
				{
					id: "song",
					assetId: "m1",
					name: "music.wav",
					sourcePath: music,
					trackIndex: 2,
					startSec: 0,
					inSec: 0,
					outSec: 2.4,
				},
			],
		}),
	);
	const ducked = join(dir, "ducked.foxscreen");
	// Short attack/release (sum 0.3s) so the 0.8s inter-tone silence is longer than
	// the ramp span — the envelope recovers to unity between spans (tests dip+rest);
	// a gap below attack+release would (correctly) bridge and stay ducked.
	run(
		"edit",
		"duck",
		duckProject,
		"--music-track",
		"2",
		"--hold",
		"0.3",
		"--attack",
		"0.1",
		"--release",
		"0.2",
		"--amount",
		"-12dB",
		"--out",
		ducked,
	);
	const afterDuck = JSON.parse(readFileSync(ducked, "utf8"));
	const song = afterDuck.timelineClips.find((c) => c.id === "song");
	const voice = afterDuck.timelineClips.find((c) => c.id === "voice");
	const vol = song.keyframes?.volume;
	assert(
		Array.isArray(vol) && vol.length >= 4,
		`duck must write a volume envelope on the music clip, got ${JSON.stringify(song.keyframes)}`,
	);
	const vs = vol.map((k) => k.v);
	assert(
		Math.min(...vs) < 0.35,
		`envelope must dip under speech (< 0.35), got min ${Math.min(...vs)}`,
	);
	assert(
		Math.max(...vs) > 0.95,
		`envelope must rest near unity (> 0.95), got max ${Math.max(...vs)}`,
	);
	assert(!voice.keyframes?.volume, "duck must leave the voice clip untouched");

	// inspect-audio: quantitative loudness readout of a clip's source window.
	const ia = JSON.parse(run("edit", "inspect-audio", duckProject, "--clip", "song"));
	assert(
		typeof ia.stats.integratedLufs === "number",
		`inspect-audio must report a numeric integratedLufs, got ${JSON.stringify(ia.stats)}`,
	);
	assert(
		typeof ia.hint === "string" && ia.hint.length > 0,
		"inspect-audio must print a level hint",
	);

	// media-metadata: add-media --probe fills ffprobe duration/codec + a waveform
	// envelope; edit probe reads source metadata without touching a project.
	const findWav = (p) =>
		JSON.parse(readFileSync(p, "utf8")).mediaLibrary.find((m) => m.path === wav);

	const probedProj = join(dir, "probed.foxscreen");
	run("edit", "add-media", silenceProject, wav, "--peaks", "400", "--out", probedProj);
	const probedEntry = findWav(probedProj);
	assert(
		Math.abs(probedEntry.duration - 2.4) < 0.15,
		`probe should fill duration ~2.4s, got ${probedEntry.duration}`,
	);
	assert(probedEntry.probe?.hasAudio === true, "probe.hasAudio must be true for the wav");
	assert(typeof probedEntry.probe?.aCodec === "string", "probe.aCodec must be populated");
	assert(
		Array.isArray(probedEntry.peaks) && probedEntry.peaks.length === 400,
		`peaks must have 400 buckets, got ${probedEntry.peaks?.length}`,
	);
	assert(
		probedEntry.peaks.every((p) => p >= 0 && p <= 1),
		"every peak must fall within [0,1]",
	);
	// round-trip: enriching the media bin must not touch the timeline keys.
	assert(
		JSON.stringify(JSON.parse(readFileSync(silenceProject, "utf8")).timelineClips) ===
			JSON.stringify(JSON.parse(readFileSync(probedProj, "utf8")).timelineClips),
		"add-media --probe must leave timelineClips byte-identical",
	);

	const overProj = join(dir, "override.foxscreen");
	run("edit", "add-media", silenceProject, wav, "--duration", "5", "--out", overProj);
	assert(findWav(overProj).duration === 5, "explicit --duration must win over the probed duration");

	const noProbeProj = join(dir, "noprobe.foxscreen");
	run("edit", "add-media", silenceProject, wav, "--no-probe", "--out", noProbeProj);
	const noProbeEntry = findWav(noProbeProj);
	assert(
		noProbeEntry.size > 0 &&
			noProbeEntry.duration === undefined &&
			noProbeEntry.probe === undefined,
		"--no-probe must write size only (no duration/probe)",
	);

	const noPeaksProj = join(dir, "nopeaks.foxscreen");
	run("edit", "add-media", silenceProject, wav, "--peaks", "0", "--out", noPeaksProj);
	const noPeaksEntry = findWav(noPeaksProj);
	assert(
		noPeaksEntry.peaks === undefined && typeof noPeaksEntry.duration === "number",
		"--peaks 0 must skip peaks but keep the probed duration",
	);

	const probeJson = JSON.parse(run("edit", "probe", wav, "--json"));
	assert(
		typeof probeJson.duration === "number" &&
			probeJson.hasAudio === true &&
			typeof probeJson.aCodec === "string",
		"probe --json must report duration/hasAudio/aCodec for the wav",
	);
	assert(probeJson.peaks === undefined, "probe --json must omit peaks without --peaks");
	const probeJson64 = JSON.parse(run("edit", "probe", wav, "--peaks", "64", "--json"));
	assert(
		Array.isArray(probeJson64.peaks) && probeJson64.peaks.length === 64,
		"probe --peaks 64 must return 64 buckets",
	);

	// video probe: a 1s testsrc mp4 reports resolution/fps/vCodec and no audio.
	const testMp4 = join(dir, "testsrc.mp4");
	execSync(
		`ffmpeg -v error -f lavfi -i "testsrc=size=320x240:rate=15:duration=1" -pix_fmt yuv420p ${JSON.stringify(testMp4)}`,
		{ stdio: "ignore" },
	);
	const vProbe = JSON.parse(run("edit", "probe", testMp4, "--json"));
	assert(
		vProbe.width === 320 && vProbe.height === 240,
		`video probe must report resolution, got ${vProbe.width}x${vProbe.height}`,
	);
	assert(
		typeof vProbe.fps === "number" && typeof vProbe.vCodec === "string",
		"video probe must report fps + vCodec",
	);
	assert(vProbe.hasAudio === false, "testsrc mp4 must report hasAudio:false");

	// render-presets: preset/codec/range/audio-only/dry-run/json + the `edit frame` sight primitive.
	const vsrc = join(dir, "vid.mp4");
	execSync(
		`ffmpeg -v error -f lavfi -i "testsrc=size=320x240:rate=15:duration=2" -pix_fmt yuv420p ${JSON.stringify(vsrc)}`,
		{ stdio: "ignore" },
	);
	const vidProject = join(dir, "vid.foxscreen");
	writeFileSync(
		vidProject,
		JSON.stringify({
			version: 2,
			editor: { zoomRegions: [], trimRegions: [] },
			mediaLibrary: [{ id: "v1", name: "vid.mp4", path: vsrc, type: "video" }],
			timelineClips: [
				{
					id: "c1",
					assetId: "v1",
					name: "vid.mp4",
					sourcePath: vsrc,
					trackIndex: 0,
					startSec: 0,
					inSec: 0,
					outSec: 2,
				},
			],
		}),
	);
	const ffprobeVal = (path, entry, stream = "v") =>
		execSync(
			`ffprobe -v error -select_streams ${stream} -show_entries stream=${entry} -of csv=p=0 ${JSON.stringify(path)}`,
			{ encoding: "utf8" },
		).trim();
	const ffprobeDur = (path) =>
		Number(
			execSync(
				`ffprobe -v error -show_entries format=duration -of csv=p=0 ${JSON.stringify(path)}`,
				{
					encoding: "utf8",
				},
			).trim(),
		);

	const presetOut = join(dir, "preset.mp4");
	run("edit", "render", vidProject, "--preset", "preview-proxy", "--out", presetOut);
	assert(/h264/.test(ffprobeVal(presetOut, "codec_name")), "preset render must encode h264");
	assert(Math.abs(ffprobeDur(presetOut) - 2.0) < 0.4, "preset render duration must be ~2s");

	const rangeOut = join(dir, "range.mp4");
	run("edit", "render", vidProject, "--from", "0.5", "--to", "1.5", "--out", rangeOut);
	assert(
		Math.abs(ffprobeDur(rangeOut) - 1.0) < 0.4,
		`--from/--to render must be ~1s, got ${ffprobeDur(rangeOut)}`,
	);

	const audioOut = join(dir, "mix.wav");
	run("edit", "render", vidProject, "--audio-only", "--out", audioOut);
	assert(
		/pcm_s16le/.test(ffprobeVal(audioOut, "codec_name", "a")),
		"audio-only wav must be pcm_s16le",
	);
	assert(ffprobeVal(audioOut, "codec_name", "v") === "", "audio-only must have no video stream");

	const dryOut = join(dir, "dry.mp4");
	const dry = run("edit", "render", vidProject, "--dry-run", "--out", dryOut);
	assert(/plan:/.test(dry) && !existsSync(dryOut), "--dry-run must print a plan and write no file");

	const jsonOut = join(dir, "rj.mp4");
	const rjson = JSON.parse(run("edit", "render", vidProject, "--json", "--out", jsonOut));
	assert(
		rjson.path === jsonOut && typeof rjson.durationSec === "number" && rjson.codec === "h264",
		"render --json must report path/durationSec/codec",
	);
	assert(Array.isArray(rjson.warnings), "render --json must carry a warnings array");

	// mutually-exclusive validation (no ffmpeg spawn needed, but grouped here).
	const badFlags = spawnSync(
		"bun",
		[
			...CLI,
			"edit",
			"render",
			vidProject,
			"--crf",
			"20",
			"--bitrate",
			"8M",
			"--out",
			join(dir, "z.mp4"),
		],
		{ encoding: "utf8" },
	);
	assert(
		badFlags.status !== 0 && /mutually exclusive/.test(badFlags.stderr),
		"--crf + --bitrate together must error",
	);

	// hevc only if the encoder is present in this ffmpeg build.
	let hasHevc = false;
	try {
		hasHevc = execSync("ffmpeg -hide_banner -encoders", { encoding: "utf8" }).includes("libx265");
	} catch {}
	if (hasHevc) {
		const hevcOut = join(dir, "hevc.mp4");
		run("edit", "render", vidProject, "--codec", "hevc", "--out", hevcOut);
		assert(/hevc|h265/.test(ffprobeVal(hevcOut, "codec_name")), "hevc render must encode hevc");
	} else {
		console.log("  (libx265 not found — hevc render smoke skipped)");
	}

	// edit frame: the agent-sight PNG. --no-label avoids a freetype dependency.
	const stillPng = join(dir, "still.png");
	run(
		"edit",
		"frame",
		vidProject,
		"--at",
		"1.0",
		"--out",
		stillPng,
		"--width",
		"320",
		"--height",
		"240",
		"--no-label",
	);
	assert(existsSync(stillPng), "edit frame must produce a PNG");
	assert(/png/.test(ffprobeVal(stillPng, "codec_name")), "edit frame output must be a png");
	assert(ffprobeVal(stillPng, "width") === "320", "edit frame must honour --width");
	const frameBad = spawnSync(
		"bun",
		[...CLI, "edit", "frame", vidProject, "--at", "999", "--out", join(dir, "x.png")],
		{ encoding: "utf8" },
	);
	assert(
		frameBad.status !== 0 && /no video clip at/.test(frameBad.stderr),
		"edit frame past the end must error",
	);
	let hasDrawtext = false;
	try {
		hasDrawtext = execSync("ffmpeg -hide_banner -filters", { encoding: "utf8" }).includes(
			"drawtext",
		);
	} catch {}
	if (hasDrawtext) {
		const labeled = join(dir, "labeled.png");
		run(
			"edit",
			"frame",
			vidProject,
			"--at",
			"1.0",
			"--out",
			labeled,
			"--width",
			"320",
			"--height",
			"240",
		);
		assert(existsSync(labeled), "labelled frame must render when drawtext is available");
	} else {
		console.log("  (drawtext filter not found — labelled frame smoke skipped)");
	}

	// beat-detect: detect-beats on a synthetic 120 BPM click track (30ms 1kHz
	// bursts every 0.5s) must lock ~120 bpm and ~8 beats; --snap-beats on
	// remove-silence must move the cut edge onto the detected tone onset and
	// still produce a valid project.
	const click = join(dir, "click-120.wav");
	execSync(
		`ffmpeg -v error -f lavfi -i "aevalsrc='if(lt(mod(t,0.5),0.03),sin(2*PI*1000*t)*exp(-mod(t,0.5)*150),0)':s=16000:d=4" ${JSON.stringify(click)}`,
		{ stdio: "ignore" },
	);
	const beatsJson = join(dir, "beats.json");
	const detectOut = run("edit", "detect-beats", click, "--out", beatsJson, "--json");
	const beats = JSON.parse(readFileSync(beatsJson, "utf8"));
	assert(Math.abs(beats.bpm - 120) < 8, `click track must read ~120 bpm, got ${beats.bpm}`);
	assert(
		beats.beats.length >= 6 && beats.beats.length <= 10,
		`4s @120bpm must find ~8 beats, got ${beats.beats.length}`,
	);
	const detectJson = JSON.parse(detectOut);
	assert(
		typeof detectJson.bpm === "number" && Array.isArray(detectJson.beats),
		"detect-beats --json must emit numeric bpm + a beats array",
	);

	// tone-gap.wav onsets: silence ends at the second tone's attack (~1.6s), so
	// the keep-padded cut edge (1.55) snaps forward onto the beat.
	const toneBeats = join(dir, "tone-beats.json");
	run("edit", "detect-beats", wav, "--out", toneBeats, "--sensitivity", "1.2");
	const snappedSilence = join(dir, "snapped-silence.foxscreen");
	const snapOut = run(
		"edit",
		"remove-silence",
		silenceProject,
		"--min-dur",
		"0.3",
		"--keep",
		"0.05",
		"--snap-beats",
		toneBeats,
		"--out",
		snappedSilence,
	);
	assert(/↳ snapped cut/.test(snapOut), "snap-beats must print a delta line for the moved edge");
	const snappedInspect = JSON.parse(run("edit", "inspect", snappedSilence, "--json"));
	assert(
		Array.isArray(snappedInspect.clips) && snappedInspect.clips.length >= 2,
		"snap-beats remove-silence must still produce a valid, split timeline",
	);
}

// transition-types: kind + explicit durationSec on an overlapping pair. addTransition
// with a narrowed durationSec must serialize kind/durationSec and emit an effective
// window narrower than the raw overlap; setTransition must update the kind in place.
const xfProject = join(dir, "xfade.foxscreen");
writeFileSync(
	xfProject,
	JSON.stringify({
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		mediaLibrary: [{ id: "w1", name: "a.mp4", path: "/tmp/a.mp4", type: "video" }],
		timelineClips: [
			// overlap [3,5] (width 2.0) so a 0.5s transition narrows to [3.75,4.25].
			{
				id: "A",
				assetId: "w1",
				name: "a",
				sourcePath: "/tmp/a.mp4",
				trackIndex: 0,
				startSec: 0,
				inSec: 0,
				outSec: 5,
			},
			{
				id: "B",
				assetId: "w1",
				name: "a",
				sourcePath: "/tmp/a.mp4",
				trackIndex: 0,
				startSec: 3,
				inSec: 0,
				outSec: 5,
			},
		],
		tracks: [
			{ index: 0, name: "Track 1", kind: "video", muted: false, locked: false, solo: false },
		],
	}),
);
const xfOps = join(dir, "xfade-ops.json");
writeFileSync(
	xfOps,
	JSON.stringify({
		ops: [
			{
				op: "addTransition",
				fromClipId: "A",
				toClipId: "B",
				kind: "dip-to-black",
				durationSec: 0.5,
				id: "xf1",
			},
		],
	}),
);
const xfEdited = join(dir, "xfade-edited.foxscreen");
run("edit", "apply", xfProject, xfOps, "--out", xfEdited);
const xfInspect = JSON.parse(run("edit", "inspect", xfEdited, "--json"));
const xf = xfInspect.transitions.find((t) => t.id === "xf1");
assert(
	xf && xf.kind === "dip-to-black",
	`addTransition must serialize kind, got ${JSON.stringify(xf)}`,
);
assert(xf.durationSec === 0.5, `addTransition must serialize durationSec, got ${xf?.durationSec}`);
assert(
	xf.window.endSec - xf.window.startSec < 2 - 1e-9,
	`durationSec must narrow the window under the 2.0s overlap, got ${JSON.stringify(xf.window)}`,
);
// a crossfade transition must NOT serialize the default kind.
const xfCrossOps = join(dir, "xfade-cross-ops.json");
writeFileSync(
	xfCrossOps,
	JSON.stringify({ ops: [{ op: "addTransition", fromClipId: "A", toClipId: "B", id: "xf2" }] }),
);
const xfCross = join(dir, "xfade-cross.foxscreen");
run("edit", "apply", xfProject, xfCrossOps, "--out", xfCross);
const xfCrossT = JSON.parse(run("edit", "inspect", xfCross, "--json")).transitions.find(
	(t) => t.id === "xf2",
);
assert(
	xfCrossT && xfCrossT.kind === undefined,
	"a crossfade transition must omit the default kind",
);
// setTransition changes the kind in place.
const xfSetOps = join(dir, "xfade-set-ops.json");
writeFileSync(
	xfSetOps,
	JSON.stringify({ ops: [{ op: "setTransition", id: "xf1", kind: "wipe-left" }] }),
);
const xfSet = join(dir, "xfade-set.foxscreen");
run("edit", "apply", xfEdited, xfSetOps, "--out", xfSet);
const xfSetT = JSON.parse(run("edit", "inspect", xfSet, "--json")).transitions.find(
	(t) => t.id === "xf1",
);
assert(
	xfSetT && xfSetT.kind === "wipe-left",
	`setTransition must update the kind, got ${xfSetT?.kind}`,
);

// --- av-linking: linked clips move & delete together, unlink restores independence ---
const lkProject = join(dir, "link.foxscreen");
writeFileSync(
	lkProject,
	JSON.stringify({
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		mediaLibrary: [{ id: "lm1", name: "a.mp4", path: "/tmp/a.mp4", type: "video" }],
		timelineClips: [
			{
				id: "LV",
				assetId: "lm1",
				name: "v",
				sourcePath: "/tmp/a.mp4",
				trackIndex: 0,
				startSec: 1,
				inSec: 0,
				outSec: 5,
			},
			{
				id: "LA",
				assetId: "lm1",
				name: "a",
				sourcePath: "/tmp/a.mp4",
				trackIndex: 1,
				startSec: 1,
				inSec: 0,
				outSec: 5,
			},
			{
				id: "LX",
				assetId: "lm1",
				name: "x",
				sourcePath: "/tmp/a.mp4",
				trackIndex: 0,
				startSec: 10,
				inSec: 0,
				outSec: 2,
			},
		],
		tracks: [
			{ index: 0, name: "Track 1", kind: "video", muted: false, locked: false, solo: false },
			{ index: 1, name: "Track 2", kind: "audio", muted: false, locked: false, solo: false },
		],
	}),
);
const lkLinked = join(dir, "link-linked.foxscreen");
run("edit", "link", lkProject, "LV", "LA", "--out", lkLinked);
const lkAfterLink = JSON.parse(readFileSync(lkLinked, "utf8"));
const lkGid = lkAfterLink.timelineClips.find((c) => c.id === "LV")?.linkGroupId;
assert(typeof lkGid === "string" && lkGid.length > 0, "edit link must stamp a linkGroupId");
assert(
	lkAfterLink.timelineClips.find((c) => c.id === "LA")?.linkGroupId === lkGid,
	"both linked clips must share one linkGroupId",
);
assert(
	lkAfterLink.timelineClips.find((c) => c.id === "LX")?.linkGroupId === undefined,
	"an unlinked clip must stay ungrouped",
);
assert(
	lkAfterLink.mediaLibrary.length === 1,
	"mediaLibrary must round-trip untouched by edit link",
);
const lkInspect = JSON.parse(run("edit", "inspect", lkLinked, "--json"));
const lkGroup = (lkInspect.linkGroups ?? []).find((g) => g.id === lkGid);
assert(
	lkGroup && lkGroup.clipIds.length === 2,
	"inspect --json must summarize linkGroups when a group exists",
);
assert(
	lkInspect.clips.find((c) => c.id === "LV")?.linkGroupId === lkGid,
	"inspect --json must emit per-clip linkGroupId when set",
);
// moveClip on one member fans out to its partner (delta applied to both).
const lkMoveOps = join(dir, "link-move-ops.json");
writeFileSync(lkMoveOps, JSON.stringify({ ops: [{ op: "moveClip", clipId: "LV", startSec: 3 }] }));
const lkMoved = join(dir, "link-moved.foxscreen");
run("edit", "apply", lkLinked, lkMoveOps, "--out", lkMoved);
const lkAfterMove = JSON.parse(readFileSync(lkMoved, "utf8"));
assert(
	lkAfterMove.timelineClips.find((c) => c.id === "LV")?.startSec === 3,
	"moveClip must move the target member",
);
assert(
	lkAfterMove.timelineClips.find((c) => c.id === "LA")?.startSec === 3,
	"moveClip must fan the delta out to the linked partner",
);
assert(
	lkAfterMove.timelineClips.find((c) => c.id === "LX")?.startSec === 10,
	"moveClip fan-out must not leak past the group",
);
// deleteClip on one member removes the whole group.
const lkDelOps = join(dir, "link-del-ops.json");
writeFileSync(lkDelOps, JSON.stringify({ ops: [{ op: "deleteClip", clipId: "LA" }] }));
const lkDeleted = join(dir, "link-deleted.foxscreen");
run("edit", "apply", lkMoved, lkDelOps, "--out", lkDeleted);
const lkAfterDel = JSON.parse(readFileSync(lkDeleted, "utf8"));
assert(
	lkAfterDel.timelineClips.map((c) => c.id).join(",") === "LX",
	`deleteClip on a member must delete every member, got ${lkAfterDel.timelineClips.map((c) => c.id).join(",")}`,
);
// unlink → members independent again (moveClip touches only the target).
const lkUnlinked = join(dir, "link-unlinked.foxscreen");
run("edit", "unlink", lkLinked, "--group", lkGid, "--out", lkUnlinked);
const lkAfterUnlink = JSON.parse(readFileSync(lkUnlinked, "utf8"));
assert(
	lkAfterUnlink.timelineClips.every((c) => c.linkGroupId === undefined),
	"edit unlink --group must dissolve the whole group",
);
const lkSoloMoved = join(dir, "link-solo-moved.foxscreen");
run("edit", "apply", lkUnlinked, lkMoveOps, "--out", lkSoloMoved);
const lkAfterSolo = JSON.parse(readFileSync(lkSoloMoved, "utf8"));
assert(
	lkAfterSolo.timelineClips.find((c) => c.id === "LV")?.startSec === 3 &&
		lkAfterSolo.timelineClips.find((c) => c.id === "LA")?.startSec === 1,
	"after unlink, moveClip must move only its target",
);

// --- auto-shorts: `edit highlights` scoring + `--make` (OFFLINE: local LLM stub) ---
// No network in smoke — spin a tiny http server returning a canned
// chat/completions reply, point CUTTI_LLM_BASE_URL at it, and assert the short
// `--make` bakes. The candidate window [4,28) lives inside the fixture pricing
// block; after snap+pad it becomes ~[3.85, 28.25) (24.4s, within [20,60]).
const asTranscript = "packages/cli/fixtures/sample-highlights-transcript.json";
const asCanned = JSON.stringify([
	{
		startSec: 4,
		endSec: 28,
		score: 91,
		title: "Price against value, not cost",
		hook: "Here's the mistake almost everyone makes when they set a price.",
		reason: "self-contained setup→payoff on pricing; strong opening claim",
	},
	{
		startSec: 45,
		endSec: 63,
		score: 78,
		title: "Why we killed the free tier",
		hook: "Why did we kill the free tier after two years?",
		reason: "clear question→answer arc",
	},
]);
// The stub MUST run in a SEPARATE process: the CLI runs via blocking spawnSync,
// which would freeze an in-process http server's event loop → deadlock. Write a
// tiny server script that prints "LISTEN <port>" and spawn it detached.
const asStubScript = join(dir, "llm-stub.mjs");
writeFileSync(
	asStubScript,
	`import { createServer } from "node:http";\n` +
		`const canned = ${JSON.stringify(asCanned)};\n` +
		`const srv = createServer((req, res) => { let b = ""; req.on("data", (c) => { b += c; }); req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ choices: [{ message: { content: canned } }] })); }); });\n` +
		`srv.listen(0, "127.0.0.1", () => { process.stdout.write("LISTEN " + srv.address().port + "\\n"); });\n`,
);
const asStub = spawn("node", [asStubScript], { stdio: ["ignore", "pipe", "ignore"] });
const asPort = await new Promise((resolve, reject) => {
	let buf = "";
	const t = setTimeout(() => reject(new Error("llm stub did not start")), 10000);
	asStub.stdout.on("data", (c) => {
		buf += c;
		const m = buf.match(/LISTEN (\d+)/);
		if (m) {
			clearTimeout(t);
			resolve(Number(m[1]));
		}
	});
	asStub.on("error", reject);
});
const asEnv = {
	...process.env,
	CUTTI_LLM_API_KEY: "sk-smoke",
	CUTTI_LLM_BASE_URL: `http://127.0.0.1:${asPort}/v1`,
	CUTTI_LLM_MODEL: "stub-model",
};
/** Run the CLI with the stub-LLM env wired in. */
function runLlm(...args) {
	const r = spawnSync("bun", [...CLI, ...args], { encoding: "utf8", env: asEnv });
	if (r.status !== 0) {
		console.error(r.stdout);
		console.error(r.stderr);
		throw new Error(`foxscreen ${args.join(" ")} exited ${r.status}`);
	}
	return r.stdout;
}
try {
	// (1) --make 1 from the raw transcript → a 9:16 short whose only clips fall
	// inside the candidate window, with an applyLayout-equivalent crop set and
	// the canvas hint stamped.
	const asShort = join(dir, "auto-short.foxscreen");
	runLlm(
		"edit",
		"highlights",
		asTranscript,
		"--make",
		"1",
		"--source",
		"/tmp/talk.mp4",
		"--out",
		asShort,
	);
	const asShortProj = JSON.parse(readFileSync(asShort, "utf8"));
	assert(
		asShortProj.canvas && asShortProj.canvas.width === 1080 && asShortProj.canvas.height === 1920,
		`auto-shorts --make must stamp canvas 1080×1920, got ${JSON.stringify(asShortProj.canvas)}`,
	);
	assert(asShortProj.timelineClips.length >= 1, "auto-shorts --make must write at least one clip");
	// Raw mode rebases the window to t=0; the clip's SOURCE window must sit inside
	// the (snapped/padded) candidate [3.85, 28.25).
	for (const c of asShortProj.timelineClips) {
		assert(
			c.inSec >= 3.8 - 1e-6 && c.outSec <= 28.3 + 1e-6,
			`auto-shorts clip source window [${c.inSec},${c.outSec}) must fall inside the candidate, got out of range`,
		);
		assert(
			c.crop && (c.crop.left > 0 || c.crop.top > 0),
			"auto-shorts --make must set a reframe crop on the clip",
		);
	}
	// (2) round-trip: the short re-loads via loadEditorProject (inspect --json)
	// and preserves the crop + non-timeline canvas key.
	const asInspect = JSON.parse(runLlm("edit", "inspect", asShort, "--json"));
	assert(
		Array.isArray(asInspect.clips) && asInspect.clips.length >= 1,
		"auto-shorts short must inspect cleanly",
	);

	// (3) a candidate that maps to an EMPTY timeline still writes a file. Build a
	// tiny project whose one clip's source window is far from the candidate, so
	// the mapped keep-range is empty — --project mode writes an unchanged copy.
	const asProj = join(dir, "auto-proj.foxscreen");
	writeFileSync(
		asProj,
		JSON.stringify({
			version: 2,
			editor: { zoomRegions: [], trimRegions: [] },
			timelineClips: [
				{
					id: "ac1",
					assetId: "a1",
					name: "talk.mp4",
					sourcePath: "/tmp/talk.mp4",
					trackIndex: 0,
					startSec: 0,
					inSec: 200,
					outSec: 210,
				},
			],
			tracks: [{ index: 0, kind: "video", muted: false, locked: false, solo: false }],
			transitions: [],
			markers: [],
		}),
	);
	const asEmptyOut = join(dir, "auto-empty.foxscreen");
	runLlm(
		"edit",
		"highlights",
		asTranscript,
		"--project",
		asProj,
		"--make",
		"1",
		"--out",
		asEmptyOut,
	);
	assert(
		existsSync(asEmptyOut),
		"auto-shorts --make on an empty-mapping candidate must still write a file",
	);
	const asEmptyProj = JSON.parse(readFileSync(asEmptyOut, "utf8"));
	assert(
		asEmptyProj.canvas && asEmptyProj.canvas.height === 1920,
		"auto-shorts empty-mapping output must still stamp the canvas hint",
	);

	// (4) --project mode keeping a MIDDLE window: the complement includes an
	// INTERIOR range → rippleDeleteRanges splits the source clip. Reframe must
	// still land on the survivors (ids resolved AFTER the split, not before).
	const asMidProj = join(dir, "auto-mid.foxscreen");
	writeFileSync(
		asMidProj,
		JSON.stringify({
			version: 2,
			editor: { zoomRegions: [], trimRegions: [] },
			timelineClips: [
				{
					id: "am1",
					assetId: "a1",
					name: "talk.mp4",
					sourcePath: "/tmp/talk.mp4",
					trackIndex: 0,
					startSec: 0,
					inSec: 0,
					outSec: 72,
				},
			],
			tracks: [{ index: 0, kind: "video", muted: false, locked: false, solo: false }],
			transitions: [],
			markers: [],
		}),
	);
	const asMidOut = join(dir, "auto-mid-short.foxscreen");
	runLlm(
		"edit",
		"highlights",
		asTranscript,
		"--project",
		asMidProj,
		"--make",
		"1",
		"--out",
		asMidOut,
	);
	const asMidShort = JSON.parse(readFileSync(asMidOut, "utf8"));
	assert(
		asMidShort.timelineClips.length >= 1,
		"auto-shorts --project middle-window --make must keep the candidate slice",
	);
	assert(
		asMidShort.timelineClips.every((c) => c.crop && (c.crop.left > 0 || c.crop.top > 0)),
		"auto-shorts --project --make must reframe every surviving clip (ids resolved post-split)",
	);
	// The kept slice is the candidate window [3.85, 28.25) in source seconds.
	assert(
		asMidShort.timelineClips.every((c) => c.inSec >= 3.8 - 1e-6 && c.outSec <= 28.3 + 1e-6),
		"auto-shorts --project --make survivors must all fall inside the candidate window",
	);
} finally {
	asStub.kill();
}

// --- speed ramps / reverse (op-level; freeze-frame ffmpeg extract needs a real
//     source, covered by the op unit test — here we drive rampSpeed + reverse) ---
const srProject = join(dir, "speed-ramps.foxscreen");
writeFileSync(
	srProject,
	JSON.stringify({
		version: 1,
		editor: { trimRegions: [] },
		timelineClips: [
			{
				id: "SR",
				assetId: "a",
				name: "src.mp4",
				sourcePath: "/tmp/src.mp4",
				trackIndex: 0,
				startSec: 0,
				inSec: 0,
				outSec: 6,
			},
			{
				id: "SR_after",
				assetId: "a",
				name: "src.mp4",
				sourcePath: "/tmp/src.mp4",
				trackIndex: 0,
				startSec: 6,
				inSec: 0,
				outSec: 2,
			},
		],
		tracks: [{ index: 0 }],
	}),
);
// edit ramp --points → 2 clips out of SR (whole clip split into two speed segments).
const srRamped = join(dir, "speed-ramps-ramped.foxscreen");
run("edit", "ramp", srProject, "--clip", "SR", "--points", "0:1,3:2", "--out", srRamped);
const srAfterRamp = JSON.parse(readFileSync(srRamped, "utf8"));
const srSegs = srAfterRamp.timelineClips.filter((c) => c.id === "SR" || /^clip-/.test(c.id));
assert(
	srSegs.length === 2,
	`edit ramp --points "0:1,3:2" must produce 2 segments, got ${srSegs.length}`,
);
// second segment 3s source @2x = 1.5s timeline; first 3s@1x = 3s → SR_after at 4.5.
assert(
	srAfterRamp.timelineClips.find((c) => c.id === "SR_after")?.startSec === 4.5,
	`ramp must ripple the downstream clip to 4.5s, got ${srAfterRamp.timelineClips.find((c) => c.id === "SR_after")?.startSec}`,
);
// edit reverse then inspect shows reversed:true; --off clears it.
const srReversed = join(dir, "speed-ramps-reversed.foxscreen");
run("edit", "reverse", srProject, "--clip", "SR", "--out", srReversed);
const srRevInspect = JSON.parse(run("edit", "inspect", srReversed, "--json"));
assert(
	srRevInspect.clips.find((c) => c.id === "SR")?.reversed === true,
	"edit reverse must set reversed:true on the clip (visible in inspect --json)",
);
const srUnreversed = join(dir, "speed-ramps-unreversed.foxscreen");
run("edit", "reverse", srReversed, "--clip", "SR", "--off", "--out", srUnreversed);
const srOffInspect = JSON.parse(run("edit", "inspect", srUnreversed, "--json"));
assert(
	srOffInspect.clips.find((c) => c.id === "SR")?.reversed === undefined,
	"edit reverse --off must clear reversed (omitted from inspect --json)",
);
// atempoChain factorises the widened speed range into ffmpeg-safe [0.5,2] steps.
const srChain = execSync(
	'bun -e \'import { atempoChain } from "./packages/cli/src/render.ts"; const p=(s)=>atempoChain(s).split(",").map(x=>Number(x.slice(7))).reduce((a,b)=>a*b,1); if(Math.abs(p(0.1)-0.1)>1e-6||Math.abs(p(10)-10)>1e-6) throw new Error("atempoChain product mismatch"); if(atempoChain(0.1).split(",").some(x=>{const f=Number(x.slice(7));return f<0.5-1e-9||f>2+1e-9;})) throw new Error("atempoChain factor out of [0.5,2]"); console.log("ok")\'',
	{ encoding: "utf8" },
).trim();
assert(srChain === "ok", `atempoChain self-check failed: ${srChain}`);

// --- compound clips / nested sequences (nest → scope → explode → round-trip) ---
const ccBase = join(dir, "cc-base.foxscreen");
writeFileSync(
	ccBase,
	JSON.stringify({
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		mediaLibrary: [{ id: "a1", name: "m.mp4", path: "/tmp/m.mp4", type: "video" }],
		timelineClips: [
			{ id: "CC1", assetId: "a1", name: "m.mp4", sourcePath: "/tmp/m.mp4", trackIndex: 0, startSec: 0, inSec: 0, outSec: 3 },
			{ id: "CC2", assetId: "a1", name: "m.mp4", sourcePath: "/tmp/m.mp4", trackIndex: 0, startSec: 3, inSec: 3, outSec: 6 },
			{ id: "CC3", assetId: "a1", name: "m.mp4", sourcePath: "/tmp/m.mp4", trackIndex: 0, startSec: 6, inSec: 6, outSec: 9 },
			{ id: "CCKEEP", assetId: "a1", name: "m.mp4", sourcePath: "/tmp/m.mp4", trackIndex: 0, startSec: 20, inSec: 0, outSec: 2 },
		],
		tracks: [{ index: 0, kind: "video", name: "Track 1" }],
		transitions: [],
		markers: [{ id: "ccmk", timeSec: 21, name: "root marker" }],
	}),
);

// nest CC1,CC2,CC3 → a carrier + a sequences map entry; originals gone.
const ccNested = join(dir, "cc-nested.foxscreen");
run("edit", "nest", ccBase, "CC1,CC2,CC3", "--name", "Intro", "--out", ccNested);
const ccAfterNest = JSON.parse(readFileSync(ccNested, "utf8"));
const ccCarrier = ccAfterNest.timelineClips.find((c) => c.kind === "sequence");
assert(ccCarrier, "nest must leave a kind:'sequence' carrier on the root");
assert(
	!ccAfterNest.timelineClips.some((c) => ["CC1", "CC2", "CC3"].includes(c.id)),
	"nest must remove the 3 originals from the root timeline",
);
assert(
	ccAfterNest.timelineClips.some((c) => c.id === "CCKEEP"),
	"nest must leave unselected clips in place",
);
const ccSeqIds = Object.keys(ccAfterNest.sequences ?? {});
assert(ccSeqIds.length === 1, `nest must add exactly one sequences map entry, got ${ccSeqIds.length}`);
const ccSeqId = ccSeqIds[0];
assert(
	ccAfterNest.sequences[ccSeqId].timelineClips.length === 3,
	"the new child must hold the 3 nested clips (persisted as timelineClips)",
);
assert(
	ccCarrier.sequenceId === ccSeqId && ccCarrier.sourcePath === "",
	"carrier must reference the child by sequenceId with an empty sourcePath",
);

// scoped inspect: the child payload lists its clips, smaller than root.
const ccChildJson = JSON.parse(run("edit", "inspect", ccNested, "--sequence", ccSeqId, "--json"));
assert(ccChildJson.sequenceScope === ccSeqId, "scoped inspect must echo the sequence scope");
assert(ccChildJson.clips.length === 3, `scoped inspect must show the 3 child clips, got ${ccChildJson.clips.length}`);
const ccRootJson = JSON.parse(run("edit", "inspect", ccNested, "--json"));
assert(
	Array.isArray(ccRootJson.sequences) && ccRootJson.sequences.length === 1,
	"root inspect must list the one sequence",
);
assert(
	ccChildJson.clips.length < ccRootJson.clips.length + 3,
	"child payload is scoped (does not include the root's other clips)",
);

// scoped apply: a splitClip inside the child gains a child clip; ROOT untouched.
const ccChildClipId = ccChildJson.clips[0].id;
const ccSplitOps = join(dir, "cc-split-ops.json");
writeFileSync(ccSplitOps, JSON.stringify({ ops: [{ op: "splitClip", clipId: ccChildClipId, atSec: 1 }] }));
const ccScopedEdited = join(dir, "cc-scoped-edited.foxscreen");
run("edit", "apply", ccNested, ccSplitOps, "--sequence", ccSeqId, "--out", ccScopedEdited);
const ccAfterScoped = JSON.parse(readFileSync(ccScopedEdited, "utf8"));
assert(
	ccAfterScoped.sequences[ccSeqId].timelineClips.length === 4,
	"scoped split must add a clip to the CHILD",
);
assert(
	ccAfterScoped.timelineClips.length === ccAfterNest.timelineClips.length,
	"scoped edit must NOT change the root clip count (scope isolation)",
);

// scoped apply rejects marker ops (markers are root-only). Exits nonzero by
// design (fail-fast), so run it directly instead of via the throwing helper.
const ccMarkerOps = join(dir, "cc-marker-ops.json");
writeFileSync(ccMarkerOps, JSON.stringify({ ops: [{ op: "addMarker", timeSec: 1, name: "x" }] }));
const ccMarkerRun = spawnSync(
	"bun",
	[...CLI, "edit", "apply", ccNested, ccMarkerOps, "--sequence", ccSeqId, "--out", join(dir, "cc-mk.foxscreen"), "--json"],
	{ encoding: "utf8" },
);
assert(ccMarkerRun.status !== 0, "scoped marker op must exit nonzero");
const ccMarkerJson = JSON.parse(ccMarkerRun.stdout);
assert(
	ccMarkerJson.error && /markers are root-timeline only/.test(ccMarkerJson.error),
	"scoped marker ops must be rejected with a precise error",
);

// explode: carrier gone, child clips added to root, map entry KEPT.
const ccExploded = join(dir, "cc-exploded.foxscreen");
run("edit", "explode", ccNested, ccCarrier.id, "--out", ccExploded);
const ccAfterExplode = JSON.parse(readFileSync(ccExploded, "utf8"));
assert(
	!ccAfterExplode.timelineClips.some((c) => c.id === ccCarrier.id),
	"explode must remove the carrier from the root",
);
assert(
	ccAfterExplode.timelineClips.filter((c) => c.sourcePath === "/tmp/m.mp4").length >= 4,
	"explode must add the child clips back into the root",
);
assert(
	ccExploded && Object.keys(ccAfterExplode.sequences ?? {}).length === 1,
	"explode must KEEP the sequences map entry (live reference)",
);

// sequences listing.
const ccList = run("edit", "sequences", ccNested);
assert(/Intro/.test(ccList) && new RegExp(ccSeqId).test(ccList), "edit sequences must list the child");

// round-trip: nest → reload → child clips survive the timelineClips rename intact.
const ccRoundtrip = JSON.parse(readFileSync(ccNested, "utf8"));
assert(
	ccRoundtrip.sequences[ccSeqId].timelineClips.every(
		(c) => typeof c.id === "string" && typeof c.startSec === "number",
	),
	"round-trip: the child's clips must survive the timelineClips persist rename intact",
);

console.log(
	"cli edit smoke: inspect/apply/apply-json-delta/inspect-scope/fold-captions/snapshots/add-media/remove-media/atomicity/validate/firstcut-timeline/remove-words/track-ops/markers/chapters/trim-suite/transition-types/av-linking/text-animations/text-anim-wave3/auto-shorts/speed-ramps/compound-clips" +
		(hasFfmpeg ? "/render/fcpxml" : "") +
		(hasFfmpeg ? "/remove-silence/duck/inspect-audio/probe/render-presets/frame" : "") +
		(hasFfmpeg ? "/detect-beats/snap-beats" : "") +
		" all OK",
);

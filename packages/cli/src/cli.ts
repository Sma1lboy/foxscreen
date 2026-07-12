#!/usr/bin/env -S bun run
/**
 * foxscreen CLI — the headless surface an agent (Claude) or a human drives
 * to run the foxscreen editing engine without the GUI. Thin wrapper over
 * `@foxscreen/cutti-core` (the same engine the desktop renderer runs) + node IO.
 *
 *   foxscreen transcribe <media> [--out t.json] [--model id]   video/audio → transcript (ffmpeg+Whisper)
 *   foxscreen init     <project.json>                          fresh empty project
 *   foxscreen inspect  <project.json>                          dump tracks / segments / duration
 *   foxscreen apply    <project.json> <batch.json> [--out p]   run an AIActionBatch
 *   foxscreen firstcut <transcript.json> [--out p] [--src id]  transcript → heuristic keep/cut
 *   foxscreen ai       <transcript.json> [--out p] [--src id]  transcript → LLM keep/cut (env config)
 *
 * `firstcut`/`ai` with `--timeline <video path>` write the cut as a DESKTOP
 * editor project (clip timeline) instead of a segment project — the bridge
 * into the `edit` family below. transcribe → firstcut --timeline → edit is
 * the full video-in → timeline-out headless chain.
 *
 * NLE clip-timeline editing on DESKTOP editor projects (GUI "Save Project" files):
 *   foxscreen edit inspect      <project.foxscreen> [--json]      media / tracks / clips / transitions
 *   foxscreen edit apply        <project.foxscreen> <ops.json> [--out p]   atomic TimelineOp batch
 *   foxscreen edit ops                                            print the TimelineOp reference
 *   foxscreen edit add-media    <project.foxscreen> <src> [--name] [--duration secs] [--out p]
 *   foxscreen edit remove-media <project.foxscreen> <assetId> [--out p]
 *
 * transcript.json is a CaptionSegment[] (or { segments: CaptionSegment[] }),
 * each { startSec, endSec, text }. The firstcut/ai commands are the test harness:
 * feed a transcript, get a project.json + a keep/cut summary, all from the CLI.
 *
 * LLM config for `ai` comes from env:
 *   CUTTI_LLM_API_KEY (or OPENAI_API_KEY), CUTTI_LLM_BASE_URL, CUTTI_LLM_MODEL
 */

import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import {
	type AIActionBatch,
	applyActionBatchToProject,
	type CaptionSegment,
	type CuttiLlmConfig,
	deserializeProject,
	durationSeconds,
	type FirstCutCoreResult,
	flatToSegments,
	makePrimaryVideoTrack,
	type Project,
	primarySegments,
	runFirstCut,
	runFirstCutAI,
	serializeProject,
} from "@foxscreen/cutti-core";
import { clipsTotalDuration, timelineFromFlat } from "@foxscreen/cutti-core/timeline";
import { cmdEditDetectBeats } from "./beats";
import {
	cmdEditAddCaptions,
	cmdEditAddMarkers,
	cmdEditAddMedia,
	cmdEditAddSequence,
	cmdEditApply,
	cmdEditCloseGaps,
	cmdEditDuck,
	cmdEditExplode,
	cmdEditExportChapters,
	cmdEditExportFcpxml,
	cmdEditFrame,
	cmdEditFreezeFrame,
	cmdEditInsertGap,
	cmdEditInspect,
	cmdEditInspectAudio,
	cmdEditInspectColor,
	cmdEditLink,
	cmdEditMediaStatus,
	cmdEditNest,
	cmdEditProbe,
	cmdEditRamp,
	cmdEditRemoveMedia,
	cmdEditRemoveSilence,
	cmdEditRemoveWords,
	cmdEditRenameTrack,
	cmdEditRender,
	cmdEditReorderTracks,
	cmdEditReverse,
	cmdEditSequences,
	cmdEditSync,
	cmdEditUnlink,
	cmdEditValidate,
	EDIT_OPS_HELP,
	parseDuckAmount,
	writeFreshEditorProject,
} from "./edit";
import { cmdEditHighlights } from "./highlights";
import { resolvePreset } from "./render";
import {
	cmdEditSnapshotDelete,
	cmdEditSnapshotDiff,
	cmdEditSnapshotList,
	cmdEditSnapshotRestore,
	cmdEditSnapshotSave,
} from "./snapshot";
import { cmdTranscribe, parseCaptions } from "./transcribe";

const fmt = (n: number): string => n.toFixed(3);

function composedDuration(project: Project): number {
	return primarySegments(project).reduce((acc, s) => acc + durationSeconds(s), 0);
}

async function loadProject(path: string): Promise<Project> {
	return deserializeProject(await readFile(path, "utf8"));
}

async function saveProject(path: string, project: Project): Promise<void> {
	await writeFile(path, serializeProject(project), "utf8");
}

/** Resolve the shared LLM config from env, or null when no api key is set. */
function llmConfigFromEnvOrNull(): CuttiLlmConfig | null {
	const apiKey = process.env.CUTTI_LLM_API_KEY ?? process.env.OPENAI_API_KEY;
	if (!apiKey) return null;
	return {
		apiKey,
		baseUrl: process.env.CUTTI_LLM_BASE_URL ?? "https://api.openai.com/v1",
		model: process.env.CUTTI_LLM_MODEL ?? "gpt-4o-mini",
	};
}

function llmConfigFromEnv(): CuttiLlmConfig {
	const config = llmConfigFromEnvOrNull();
	if (!config) throw new Error("set CUTTI_LLM_API_KEY (or OPENAI_API_KEY) for `foxscreen ai`");
	return config;
}

/** firstcut/ai shared: turn a core result into a saved project.json + a printed summary. */
async function writeFirstCut(
	core: FirstCutCoreResult,
	outPath: string,
	captions: CaptionSegment[],
	label: string,
): Promise<void> {
	const segments = flatToSegments(core.flat);
	const project: Project = { tracks: [makePrimaryVideoTrack(randomUUID(), segments)] };
	await saveProject(outPath, project);
	const keptTexts = new Set(segments.map((s) => s.text));
	console.log(
		`${label}: ${core.total} phrases → cut ${core.applied}, kept ${core.total - core.applied}`,
	);
	console.log(`composed duration: ${fmt(composedDuration(project))}s`);
	console.log("cut phrases:");
	for (const c of captions) {
		if (!keptTexts.has(c.text)) {
			console.log(`  ✂ [${fmt(c.startSec)}→${fmt(c.endSec)}]s  ${JSON.stringify(c.text)}`);
		}
	}
	console.log(`saved: ${outPath}`);
}

async function cmdInit(path: string): Promise<void> {
	const project: Project = { tracks: [makePrimaryVideoTrack(randomUUID())] };
	await saveProject(path, project);
	console.log(`Initialized empty project at ${path}`);
}

async function cmdInspect(path: string): Promise<void> {
	const project = await loadProject(path);
	console.log(`project: ${path}`);
	console.log(`tracks: ${project.tracks.length}`);
	for (const track of project.tracks) {
		console.log(`  [${track.kind}] ${track.name}  (${track.segments.length} segments)`);
	}
	const segs = primarySegments(project);
	console.log(`primary segments: ${segs.length}`);
	segs.forEach((s, i) => {
		const text = s.text.length > 40 ? `${s.text.slice(0, 40)}…` : s.text;
		console.log(
			`  #${i} ${s.id.slice(0, 8)} src=${s.sourceVideoID.slice(0, 8)} ` +
				`[${fmt(s.range.startSeconds)}→${fmt(s.range.endSeconds)}]s ` +
				`x${s.speedRate} dur=${fmt(durationSeconds(s))}s  ${JSON.stringify(text)}`,
		);
	});
	console.log(`composed duration: ${fmt(composedDuration(project))}s`);
}

async function cmdApply(projectPath: string, batchPath: string, outPath: string): Promise<void> {
	const project = await loadProject(projectPath);
	const batch = JSON.parse(await readFile(batchPath, "utf8")) as AIActionBatch;
	if (!batch || !Array.isArray(batch.actions)) {
		throw new Error(`${batchPath}: expected an AIActionBatch { actions: [...], explanation }`);
	}
	const before = composedDuration(project);
	const { project: next, result } = applyActionBatchToProject(project, batch);
	await saveProject(outPath, next);
	console.log(`applied=${result.appliedCount} skipped=${result.skippedCount}`);
	if (result.warnings.length > 0) {
		console.log(`warnings:\n  ${result.warnings.join("\n  ")}`);
	}
	console.log(`composed duration: ${fmt(before)}s → ${fmt(composedDuration(next))}s`);
	console.log(`saved: ${outPath}`);
}

/**
 * `--timeline <video>` output path: bake the keep/cut into a FRESH desktop
 * editor project (clips on a clip timeline) instead of a segment project, so
 * the GUI and `foxscreen edit` can keep refining the cut.
 */
async function writeFirstCutTimeline(
	core: FirstCutCoreResult,
	outPath: string,
	videoPath: string,
	label: string,
): Promise<void> {
	const assetId = randomUUID();
	const { clips, tracks, warnings } = timelineFromFlat(core.flat, {
		sourcePath: videoPath,
		assetId,
		makeId: () => randomUUID(),
	});
	await writeFreshEditorProject(outPath, { sourcePath: videoPath, assetId }, { clips, tracks });
	console.log(
		`${label}: ${core.total} phrases → cut ${core.applied}, kept ${core.total - core.applied}`,
	);
	for (const w of warnings) console.log(`  ⚠ ${w}`);
	console.log(`timeline: ${clips.length} clips, ${fmt(clipsTotalDuration(clips))}s`);
	console.log(`saved: ${outPath} (desktop editor project — GUI Load Project / foxscreen edit)`);
}

async function cmdFirstCut(
	transcriptPath: string,
	outPath: string,
	src: string,
	timelineVideo: string | undefined,
): Promise<void> {
	const captions = parseCaptions(await readFile(transcriptPath, "utf8"), transcriptPath);
	const core = runFirstCut(captions, src);
	if (timelineVideo) {
		return writeFirstCutTimeline(core, outPath, timelineVideo, "heuristic keep/cut");
	}
	await writeFirstCut(core, outPath, captions, "heuristic keep/cut");
}

async function cmdAi(
	transcriptPath: string,
	outPath: string,
	src: string,
	timelineVideo: string | undefined,
): Promise<void> {
	const captions = parseCaptions(await readFile(transcriptPath, "utf8"), transcriptPath);
	const core = await runFirstCutAI(captions, src, llmConfigFromEnv());
	if (timelineVideo) {
		return writeFirstCutTimeline(core, outPath, timelineVideo, "LLM keep/cut");
	}
	await writeFirstCut(core, outPath, captions, "LLM keep/cut");
}

function usage(): void {
	console.log(`foxscreen CLI
Usage:
  foxscreen transcribe <video-or-audio> [--out <transcript.json>] [--model <hf-id>]
  foxscreen init     <project.json>
  foxscreen inspect  <project.json>
  foxscreen apply    <project.json> <batch.json> [--out <project.json>]
  foxscreen firstcut <transcript.json> [--out <p>] [--src <sourceVideoID>] [--timeline <video path>]
  foxscreen ai       <transcript.json> [--out <p>] [--src <sourceVideoID>] [--timeline <video path>]

  foxscreen edit inspect      <project.foxscreen> [--json]
      [--range start:end] [--clips id,id] [--track n,n] [--fold-captions] [--fold-gap 0.5] [--no-gaps]
  foxscreen edit apply        <project.foxscreen> <ops.json> [--out <project.foxscreen>] [--json]
      # --json emits the clip-id delta (added/removed/changed) for the mutate→verify loop
  foxscreen edit validate     <project.foxscreen> [--json] [--strict]   # schema 校验(精确 path 报错;--strict 把 warning 也算失败)
  foxscreen edit ops
  foxscreen edit add-media    <project.foxscreen> <sourcePath> [--name x] [--duration secs]
      [--origin <kind>:<composition path>] [--no-probe] [--peaks N] [--out p]
      # --probe(默认)用 ffprobe 填时长/分辨率/帧率/编码 + N 桶音频包络;离线降级只留 size
  foxscreen edit probe        <mediaPath> [--peaks N] [--json]   # 只读源信息,不写项目
  foxscreen edit media-status <project.foxscreen>      # 生成式素材新鲜度报告(stale=需外部重渲)
  foxscreen edit snapshot save    <project.foxscreen> <name> [--note "…"] [--force] [--out p]
  foxscreen edit snapshot list    <project.foxscreen> [--json]
  foxscreen edit snapshot restore <project.foxscreen> <name|id> [--keep-as "wip"] [--out p]
  foxscreen edit snapshot diff    <project.foxscreen> <name|id> [<name|id>] [--json]  # 一参=对比 live
  foxscreen edit snapshot delete  <project.foxscreen> <name|id> [--out p]
  foxscreen edit remove-media <project.foxscreen> <assetId> [--out <project.foxscreen>]
  foxscreen edit sequences    <project.foxscreen> [--json]   # list compound-clip children
  foxscreen edit nest         <project.foxscreen> <clipId,clipId,…> [--name X] [--out p]   # 选区折成子序列 + carrier
  foxscreen edit add-sequence <project.foxscreen> <sequenceId> [--track 0] [--at S] [--in 0] [--out-sec S] [--out p]
  foxscreen edit explode      <project.foxscreen> <carrierId> [--track N] [--out p]   # carrier 摊平回宿主(子序列保留)
      # edit inspect/apply <p> --sequence <id> 进入子序列编辑(root 不动;marker op 被拒)

  foxscreen edit remove-words   <project.foxscreen> <transcript.json>
      (--match "um,uh,so" | --indices "3,7,12-18") [--pad tight|balanced|loose]
      [--snap-beats beats.json] [--snap-tol 0.12]
      [--source <path>] [--out p]      # transcript is SOURCE-time (from \`transcribe\`)
  foxscreen edit remove-silence <project.foxscreen>
      [--noise -30] [--min-dur 0.35] [--keep 0.08] [--snap-beats beats.json] [--snap-tol 0.12]
      [--source <path>] [--out p]
  foxscreen edit detect-beats   <media> [--out beats.json] [--from S] [--to S]
      [--meter 4] [--sensitivity 1.5] [--json]   # 节拍检测 → beats.json sidecar(SOURCE 秒)
  foxscreen edit duck           <project.foxscreen> --music-track <N>   # 音乐自动闪避人声(音乐台垫底)
      [--voice-track 0] [--amount -12dB] [--attack 0.3] [--release 0.8] [--hold 1.0] [--source <path>] [--out p]
  foxscreen edit inspect-audio  <project.foxscreen> (--clip <id> | --track <N> | --at <timelineSec>)   # 量化读响度(LUFS/峰值)
  foxscreen edit close-gaps     <project.foxscreen> [--track N] [--from S] [--to S] [--out p]   # 合拢空隙(默认全轨)
  foxscreen edit insert-gap     <project.foxscreen> --track N --at S --dur S [--out p]   # 单轨插入空隙,右移
  foxscreen edit reorder-tracks <project.foxscreen> --order "2,0,1" [--out p]   # 重排轨道(order[k]=旧序→新序 k)
  foxscreen edit rename-track   <project.foxscreen> --track N (--name "A-roll" | --clear) [--out p]   # 轨道命名
  foxscreen edit link           <project.foxscreen> <clipId> <clipId> [<clipId>…] [--group <id>] [--out p]   # 成组:move/trim/删除联动
  foxscreen edit unlink         <project.foxscreen> (<clipId>… | --group <id>) [--out p]   # 解组(剩 1 员自动解)
  foxscreen edit freeze-frame   <project.foxscreen> --clip <id> --at <timelineSec> [--dur 3] [--out p]   # 定格:抽帧成 image clip 顺移
  foxscreen edit ramp           <project.foxscreen> --clip <id> (--points "0:1,2.5:0.25,4:2"   # SOURCE 秒:速度
      | --preset ramp-to-slow|ramp-from-slow) [--out p]   # 变速斜坡(分段定速)
  foxscreen edit reverse        <project.foxscreen> --clip <id> [--off] [--out p]   # 倒放源窗(音频静音;预览穿不过,导出/拖动 ok)
  foxscreen edit add-captions   <project.foxscreen> <transcript.json>
      [--max-words 5] [--track 1] [--font-size 48] [--color "#FFF"] [--source <path>]
      [--animate fadeIn|popIn|slideUp|typewriter|wordReveal|wordPop|wordCycle|highlightPop|highlightBlock]
      [--highlight "#FFD900"] [--exit fadeOut|popOut|slideDown] [--out p]
      # karaoke presets also write per-word timings; --highlight alone implies highlightBlock;
      # --exit adds an out ramp at each caption's end (requires --animate)
  foxscreen edit highlights     <transcript.json> [--project p.foxscreen]
      [--count 5] [--min 20] [--max 60] [--json]   # rank clippable moments (SOURCE秒;分数只排序)
      [--make N --out short.foxscreen] [--anchor-x 0.5] [--anchor-y 0.5] [--source <video>]
      # --make bakes candidate N into a 9:16 短片(rippleDelete + 静态裁切;无字幕/无追踪,打 warning)
  foxscreen edit render         <project.foxscreen> [--out render.mp4] [--width 1280] [--height 720] [--fps 30]
      [--preset h264-web|youtube-1080p|yt-shorts|preview-proxy|hevc-4k|master-prores|./p.json]
      [--codec h264|hevc|prores] [--crf 0-51 | --bitrate 12M] [--prores-profile hq]
      [--audio-codec aac|pcm_s16le|mp3] [--audio-bitrate 256k]
      [--from <timelineSec>] [--to <timelineSec>]   # half-open [from,to); TIMELINE seconds
      [--audio-only] [--dry-run] [--json]           # audio-only needs a .wav/.m4a/.mp3 out
  foxscreen edit frame          <project.foxscreen> --at <timelineSec> [--out frame.png]
      [--width 1280] [--height 720] [--no-label]    # one PNG of the top clip (agent sight)
  foxscreen edit inspect-color  <project.foxscreen> --at <timelineSec>   # 量化读色(luma/RGB/饱和/冷暖)
  foxscreen edit sync           <project.foxscreen> <refClipId> <targetClipId>
      [--window 30] [--min-confidence 0.35] [--apply] [--out p]   # 多机位音频对齐
  foxscreen edit export-fcpxml  <project.foxscreen> [--out p.fcpxml] [--fps 30] [--width 1920] [--height 1080]
  foxscreen edit add-markers    <project.foxscreen> <markers.json> [--out p]   # batch addMarker specs
  foxscreen edit export-chapters <project.foxscreen> [--format youtube|ffmpeg] [--out FILE]

transcript.json: CaptionSegment[] or { segments: [...] }, each { startSec, endSec, text }.
\`transcribe\` needs ffmpeg on PATH; first run downloads Whisper weights, then offline.
\`ai\` reads CUTTI_LLM_API_KEY (or OPENAI_API_KEY), CUTTI_LLM_BASE_URL, CUTTI_LLM_MODEL from env.
\`--timeline <video>\` writes the keep/cut as a DESKTOP editor project (clips) instead of segments,
so \`foxscreen transcribe v.mp4 | firstcut --timeline v.mp4 | edit …\` is the full headless chain.
\`edit *\` works on desktop editor projects (GUI Save Project); \`edit ops\` prints the op schema.`);
}

function flag(rest: string[], name: string, fallback: string): string {
	const i = rest.indexOf(name);
	return i >= 0 && rest[i + 1] ? (rest[i + 1] as string) : fallback;
}

function flagOpt(rest: string[], name: string): string | undefined {
	const i = rest.indexOf(name);
	return i >= 0 && rest[i + 1] ? rest[i + 1] : undefined;
}

/** Numeric flag: undefined when absent, throws (naming the flag) when non-finite. */
function flagNum(rest: string[], name: string): number | undefined {
	const v = flagOpt(rest, name);
	if (v === undefined) return undefined;
	const n = Number(v);
	if (!Number.isFinite(n)) throw new Error(`${name} must be a number, got ${JSON.stringify(v)}`);
	return n;
}

async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const cmd = argv[0];
	const rest = argv.slice(1);

	switch (cmd) {
		case "init":
			if (!rest[0]) return usage();
			return cmdInit(rest[0]);
		case "inspect":
			if (!rest[0]) return usage();
			return cmdInspect(rest[0]);
		case "apply": {
			if (!rest[0] || !rest[1]) return usage();
			return cmdApply(rest[0], rest[1], flag(rest, "--out", rest[0]));
		}
		case "firstcut":
			if (!rest[0]) return usage();
			return cmdFirstCut(
				rest[0],
				flag(rest, "--out", "project.foxscreen"),
				flag(rest, "--src", "cli-src"),
				flagOpt(rest, "--timeline"),
			);
		case "ai":
			if (!rest[0]) return usage();
			return cmdAi(
				rest[0],
				flag(rest, "--out", "project.foxscreen"),
				flag(rest, "--src", "cli-src"),
				flagOpt(rest, "--timeline"),
			);
		case "transcribe":
			if (!rest[0]) return usage();
			return cmdTranscribe(rest[0], {
				outPath: flag(rest, "--out", "transcript.json"),
				model: flag(rest, "--model", "Xenova/whisper-tiny"),
			});
		case "edit": {
			const sub = rest[0];
			const args = rest.slice(1);
			if (sub === "ops") {
				console.log(EDIT_OPS_HELP);
				return;
			}
			if (sub === "inspect" && args[0]) {
				const rangeStr = flagOpt(args, "--range");
				let range: [number, number] | undefined;
				if (rangeStr !== undefined) {
					const sep = rangeStr.indexOf(":");
					if (sep < 0)
						throw new Error(`--range must be <start>:<end>, got ${JSON.stringify(rangeStr)}`);
					const aStr = rangeStr.slice(0, sep);
					const bStr = rangeStr.slice(sep + 1);
					const start = aStr === "" ? 0 : Number(aStr);
					const end = bStr === "" ? Infinity : Number(bStr);
					if (
						!Number.isFinite(start) ||
						start < 0 ||
						(end !== Infinity && !Number.isFinite(end)) ||
						end <= start
					) {
						throw new Error(
							`--range must be <start>:<end> timeline seconds with end>start, got ${JSON.stringify(rangeStr)}`,
						);
					}
					range = [start, end];
				}
				const clipsStr = flagOpt(args, "--clips");
				const clips = clipsStr
					?.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
				const tracksStr = flagOpt(args, "--track");
				let tracks: number[] | undefined;
				if (tracksStr !== undefined) {
					tracks = tracksStr.split(",").map((s) => Number(s.trim()));
					if (tracks.some((n) => !Number.isInteger(n) || n < 0)) {
						throw new Error("--track must be a comma list of non-negative integers");
					}
				}
				const foldGapStr = flagOpt(args, "--fold-gap");
				const foldGap = foldGapStr !== undefined ? Number(foldGapStr) : 0.5;
				if (!Number.isFinite(foldGap) || foldGap < 0) {
					throw new Error("--fold-gap must be a non-negative number");
				}
				return cmdEditInspect(args[0], args.includes("--json"), {
					range,
					clips: clips && clips.length > 0 ? clips : undefined,
					tracks,
					foldCaptions: args.includes("--fold-captions"),
					foldGap,
					noGaps: args.includes("--no-gaps"),
					seqId: flagOpt(args, "--sequence"),
				});
			}
			if (sub === "validate" && args[0]) {
				return cmdEditValidate(args[0], {
					json: args.includes("--json"),
					strict: args.includes("--strict"),
				});
			}
			if (sub === "apply" && args[0] && args[1]) {
				return cmdEditApply(
					args[0],
					args[1],
					flag(args, "--out", args[0]),
					args.includes("--json"),
					flagOpt(args, "--sequence"),
				);
			}
			if (sub === "snapshot" && args[0]) {
				const action = args[0];
				const sargs = args.slice(1);
				if (action === "save" && sargs[0] && sargs[1]) {
					return cmdEditSnapshotSave(sargs[0], sargs[1], {
						note: flagOpt(sargs, "--note"),
						force: sargs.includes("--force"),
						outPath: flag(sargs, "--out", sargs[0]),
					});
				}
				if (action === "list" && sargs[0]) {
					return cmdEditSnapshotList(sargs[0], sargs.includes("--json"));
				}
				if (action === "restore" && sargs[0] && sargs[1]) {
					return cmdEditSnapshotRestore(sargs[0], sargs[1], {
						keepAs: flagOpt(sargs, "--keep-as"),
						outPath: flag(sargs, "--out", sargs[0]),
					});
				}
				if (action === "diff" && sargs[0] && sargs[1]) {
					const refB = sargs[2] && !sargs[2].startsWith("--") ? sargs[2] : undefined;
					return cmdEditSnapshotDiff(sargs[0], sargs[1], refB, sargs.includes("--json"));
				}
				if (action === "delete" && sargs[0] && sargs[1]) {
					return cmdEditSnapshotDelete(sargs[0], sargs[1], flag(sargs, "--out", sargs[0]));
				}
				usage();
				process.exitCode = 1;
				return;
			}
			if (sub === "add-media" && args[0] && args[1]) {
				const durationStr = flagOpt(args, "--duration");
				const duration = durationStr !== undefined ? Number(durationStr) : undefined;
				if (duration !== undefined && !Number.isFinite(duration)) {
					throw new Error(`--duration must be a number, got ${JSON.stringify(durationStr)}`);
				}
				const peaksStr = flagOpt(args, "--peaks");
				const peaks = peaksStr !== undefined ? Number(peaksStr) : 400;
				if (!Number.isFinite(peaks) || peaks < 0) {
					throw new Error(`--peaks must be a non-negative number, got ${JSON.stringify(peaksStr)}`);
				}
				return cmdEditAddMedia(args[0], args[1], {
					name: flagOpt(args, "--name"),
					duration,
					origin: flagOpt(args, "--origin"),
					probe: !args.includes("--no-probe"),
					peaks,
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "probe" && args[0]) {
				const peaksStr = flagOpt(args, "--peaks");
				const peaks = peaksStr !== undefined ? Number(peaksStr) : 0;
				if (!Number.isFinite(peaks) || peaks < 0) {
					throw new Error(`--peaks must be a non-negative number, got ${JSON.stringify(peaksStr)}`);
				}
				return cmdEditProbe(args[0], { peaks, json: args.includes("--json") });
			}
			if (sub === "media-status" && args[0]) {
				return cmdEditMediaStatus(args[0]);
			}
			if (sub === "remove-media" && args[0] && args[1]) {
				return cmdEditRemoveMedia(args[0], args[1], flag(args, "--out", args[0]));
			}
			if (sub === "sequences" && args[0]) {
				return cmdEditSequences(args[0], args.includes("--json"));
			}
			if (sub === "add-sequence" && args[0] && args[1]) {
				const trackIndex = flagNum(args, "--track") ?? 0;
				if (!Number.isInteger(trackIndex) || trackIndex < 0) {
					throw new Error("--track must be a non-negative integer");
				}
				return cmdEditAddSequence(args[0], args[1], {
					trackIndex,
					atSec: flagNum(args, "--at"),
					inSec: flagNum(args, "--in"),
					outSec: flagNum(args, "--out-sec"),
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "nest" && args[0] && args[1]) {
				const clipIds = args[1]
					.split(",")
					.map((s) => s.trim())
					.filter(Boolean);
				if (clipIds.length === 0) throw new Error("edit nest needs <clipId,clipId,…>");
				return cmdEditNest(args[0], clipIds, {
					name: flagOpt(args, "--name"),
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "explode" && args[0] && args[1]) {
				return cmdEditExplode(args[0], args[1], {
					trackIndex: flagNum(args, "--track"),
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "remove-words" && args[0] && args[1]) {
				return cmdEditRemoveWords(args[0], args[1], {
					match: flagOpt(args, "--match"),
					indices: flagOpt(args, "--indices"),
					source: flagOpt(args, "--source"),
					pad: flag(args, "--pad", "balanced"),
					snapBeats: flagOpt(args, "--snap-beats"),
					snapTol: flagNum(args, "--snap-tol") ?? 0.12,
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "add-captions" && args[0] && args[1]) {
				const maxWords = Number(flag(args, "--max-words", "5"));
				const track = Number(flag(args, "--track", "1"));
				const fontSizeStr = flagOpt(args, "--font-size");
				if (!Number.isFinite(maxWords) || maxWords < 1) {
					throw new Error("--max-words must be a positive number");
				}
				if (!Number.isInteger(track) || track < 0) {
					throw new Error("--track must be a non-negative integer");
				}
				return cmdEditAddCaptions(args[0], args[1], {
					maxWords,
					trackIndex: track,
					fontSize: fontSizeStr !== undefined ? Number(fontSizeStr) : undefined,
					color: flagOpt(args, "--color"),
					source: flagOpt(args, "--source"),
					animate: flagOpt(args, "--animate"),
					highlight: flagOpt(args, "--highlight"),
					exit: flagOpt(args, "--exit"),
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "highlights" && args[0]) {
				const count = flagNum(args, "--count") ?? 5;
				if (!Number.isInteger(count) || count < 1 || count > 50) {
					throw new Error("--count must be an integer in 1..50");
				}
				const minSec = flagNum(args, "--min") ?? 20;
				if (!(minSec > 0)) throw new Error("--min must be > 0");
				const maxSec = flagNum(args, "--max") ?? 60;
				if (!(maxSec > minSec)) throw new Error("--max must be greater than --min");
				const make = flagNum(args, "--make");
				if (make !== undefined && (!Number.isInteger(make) || make < 1)) {
					throw new Error("--make must be a 1-indexed candidate number");
				}
				const anchorX = flagNum(args, "--anchor-x") ?? 0.5;
				const anchorY = flagNum(args, "--anchor-y") ?? 0.5;
				for (const [label, v] of [
					["--anchor-x", anchorX],
					["--anchor-y", anchorY],
				] as const) {
					if (v < 0 || v > 1) throw new Error(`${label} must be within [0, 1], got ${v}`);
				}
				return cmdEditHighlights(args[0], llmConfigFromEnvOrNull(), {
					count,
					minSec,
					maxSec,
					project: flagOpt(args, "--project"),
					json: args.includes("--json"),
					make,
					outPath:
						make !== undefined ? flag(args, "--out", `highlight-${make}.foxscreen`) : undefined,
					anchorX,
					anchorY,
					source: flagOpt(args, "--source"),
				});
			}
			if (sub === "export-fcpxml" && args[0]) {
				return cmdEditExportFcpxml(args[0], {
					fps: Number(flag(args, "--fps", "30")),
					width: Number(flag(args, "--width", "1920")),
					height: Number(flag(args, "--height", "1080")),
					outPath: flag(args, "--out", `${args[0].replace(/\.foxscreen$/, "")}.fcpxml`),
				});
			}
			if (sub === "add-markers" && args[0] && args[1]) {
				return cmdEditAddMarkers(args[0], args[1], { outPath: flag(args, "--out", args[0]) });
			}
			if (sub === "export-chapters" && args[0]) {
				const format = flag(args, "--format", "youtube");
				if (format !== "youtube" && format !== "ffmpeg") {
					throw new Error(`--format must be youtube or ffmpeg, got ${JSON.stringify(format)}`);
				}
				return cmdEditExportChapters(args[0], {
					format,
					outPath: flagOpt(args, "--out"),
				});
			}
			if (sub === "inspect-color" && args[0]) {
				const at = Number(flag(args, "--at", "0"));
				if (!Number.isFinite(at) || at < 0) throw new Error("--at must be a timeline second >= 0");
				return cmdEditInspectColor(args[0], at);
			}
			if (sub === "render" && args[0]) {
				const audioOnly = args.includes("--audio-only");
				const out = flag(args, "--out", "render.mp4");
				const ext = out.slice(out.lastIndexOf(".") + 1).toLowerCase();
				if (audioOnly && !["wav", "m4a", "mp3", "aac", "flac", "oga", "ogg"].includes(ext)) {
					throw new Error(
						`--audio-only needs an audio out path (.wav/.m4a/.mp3), got ${JSON.stringify(out)}`,
					);
				}
				// Audio-only output should match its container: .wav → pcm, .mp3 → mp3, else aac.
				let audioCodec = flagOpt(args, "--audio-codec");
				if (audioOnly && audioCodec === undefined) {
					audioCodec = ext === "wav" ? "pcm_s16le" : ext === "mp3" ? "mp3" : "aac";
				}
				const presetName = flagOpt(args, "--preset");
				let presetJson: unknown;
				if (presetName !== undefined && presetName.endsWith(".json")) {
					presetJson = JSON.parse(await readFile(presetName, "utf8"));
				}
				const preset = resolvePreset({
					presetName,
					presetJson,
					codec: flagOpt(args, "--codec"),
					crf: flagNum(args, "--crf"),
					bitrate: flagOpt(args, "--bitrate"),
					proresProfile: flagOpt(args, "--prores-profile"),
					audioCodec,
					audioBitrate: flagOpt(args, "--audio-bitrate"),
				});
				return cmdEditRender(args[0], {
					outPath: out,
					width: flagNum(args, "--width") ?? 1280,
					height: flagNum(args, "--height") ?? 720,
					fps: flagNum(args, "--fps") ?? 30,
					preset,
					from: flagNum(args, "--from"),
					to: flagNum(args, "--to"),
					audioOnly,
					dryRun: args.includes("--dry-run"),
					json: args.includes("--json"),
				});
			}
			if (sub === "frame" && args[0]) {
				const at = flagNum(args, "--at");
				if (at === undefined || at < 0) throw new Error("--at must be a timeline second >= 0");
				return cmdEditFrame(args[0], {
					atSec: at,
					outPath: flag(args, "--out", "frame.png"),
					width: flagNum(args, "--width") ?? 1280,
					height: flagNum(args, "--height") ?? 720,
					label: !args.includes("--no-label"),
				});
			}
			if (sub === "sync" && args[0] && args[1] && args[2]) {
				return cmdEditSync(args[0], args[1], args[2], {
					windowSec: Number(flag(args, "--window", "30")),
					apply: args.includes("--apply"),
					minConfidence: Number(flag(args, "--min-confidence", "0.35")),
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "remove-silence" && args[0]) {
				const noiseDb = Number(flag(args, "--noise", "-30"));
				const minDurSec = Number(flag(args, "--min-dur", "0.35"));
				const keepPadSec = Number(flag(args, "--keep", "0.08"));
				for (const [label, v] of [
					["--noise", noiseDb],
					["--min-dur", minDurSec],
					["--keep", keepPadSec],
				] as const) {
					if (!Number.isFinite(v)) throw new Error(`${label} must be a number`);
				}
				return cmdEditRemoveSilence(args[0], {
					source: flagOpt(args, "--source"),
					noiseDb,
					minDurSec,
					keepPadSec,
					snapBeats: flagOpt(args, "--snap-beats"),
					snapTol: flagNum(args, "--snap-tol") ?? 0.12,
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "detect-beats" && args[0]) {
				const meter = flagNum(args, "--meter") ?? 4;
				if (!Number.isInteger(meter) || meter < 1) {
					throw new Error(`--meter must be a positive integer, got ${meter}`);
				}
				const sensitivity = flagNum(args, "--sensitivity") ?? 1.5;
				if (sensitivity <= 0) throw new Error(`--sensitivity must be > 0, got ${sensitivity}`);
				return cmdEditDetectBeats(args[0], {
					outPath: flagOpt(args, "--out"),
					from: flagNum(args, "--from"),
					to: flagNum(args, "--to"),
					meter,
					sensitivity,
					json: args.includes("--json"),
				});
			}
			if (sub === "duck" && args[0]) {
				const voiceTrack = flagNum(args, "--voice-track") ?? 0;
				const musicTrack = flagNum(args, "--music-track");
				if (musicTrack === undefined) throw new Error("edit duck needs --music-track <N>");
				return cmdEditDuck(args[0], {
					voiceTrack,
					musicTrack,
					amount: parseDuckAmount(flag(args, "--amount", "-12dB")),
					attack: flagNum(args, "--attack") ?? 0.3,
					release: flagNum(args, "--release") ?? 0.8,
					hold: flagNum(args, "--hold") ?? 1.0,
					source: flagOpt(args, "--source"),
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "inspect-audio" && args[0]) {
				return cmdEditInspectAudio(args[0], {
					clipId: flagOpt(args, "--clip"),
					track: flagNum(args, "--track"),
					atSec: flagNum(args, "--at") ?? 0,
				});
			}
			if (sub === "close-gaps" && args[0]) {
				return cmdEditCloseGaps(args[0], {
					trackIndex: flagNum(args, "--track"),
					fromSec: flagNum(args, "--from"),
					toSec: flagNum(args, "--to"),
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "insert-gap" && args[0]) {
				const trackIndex = flagNum(args, "--track");
				const atSec = flagNum(args, "--at");
				const durationSec = flagNum(args, "--dur");
				if (trackIndex === undefined) throw new Error("edit insert-gap needs --track <N>");
				if (atSec === undefined) throw new Error("edit insert-gap needs --at <sec>");
				if (durationSec === undefined) throw new Error("edit insert-gap needs --dur <sec>");
				return cmdEditInsertGap(args[0], {
					trackIndex,
					atSec,
					durationSec,
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "reorder-tracks" && args[0]) {
				const raw = flagOpt(args, "--order");
				if (raw === undefined) throw new Error('edit reorder-tracks needs --order "2,0,1"');
				const order = raw.split(",").map((s) => Number(s.trim()));
				if (order.some((n) => !Number.isInteger(n))) {
					throw new Error(
						`--order must be comma-separated lane indices, got ${JSON.stringify(raw)}`,
					);
				}
				return cmdEditReorderTracks(args[0], { order, outPath: flag(args, "--out", args[0]) });
			}
			if (sub === "rename-track" && args[0]) {
				const trackIndex = flagNum(args, "--track");
				if (trackIndex === undefined) throw new Error("edit rename-track needs --track <N>");
				const clear = args.includes("--clear");
				const name = clear ? null : (flagOpt(args, "--name") ?? null);
				return cmdEditRenameTrack(args[0], {
					trackIndex,
					name,
					outPath: flag(args, "--out", args[0]),
				});
			}
			if ((sub === "link" || sub === "unlink") && args[0]) {
				// positional clip ids run until the first --flag.
				const ids: string[] = [];
				for (let k = 1; k < args.length; k++) {
					const a = args[k];
					if (a.startsWith("--")) break;
					ids.push(a);
				}
				const groupId = flagOpt(args, "--group");
				const outPath = flag(args, "--out", args[0]);
				if (sub === "link") {
					if (ids.length < 2) {
						throw new Error(
							"edit link needs at least 2 clip ids (foxscreen edit link <p> <idA> <idB>)",
						);
					}
					return cmdEditLink(args[0], ids, { groupId, outPath });
				}
				if (ids.length === 0 && groupId === undefined) {
					throw new Error("edit unlink needs clip ids or --group <id>");
				}
				return cmdEditUnlink(args[0], {
					clipIds: ids.length > 0 ? ids : undefined,
					groupId,
					outPath,
				});
			}
			if (sub === "freeze-frame" && args[0]) {
				const clipId = flagOpt(args, "--clip");
				const atSec = flagNum(args, "--at");
				if (clipId === undefined) throw new Error("edit freeze-frame needs --clip <id>");
				if (atSec === undefined) throw new Error("edit freeze-frame needs --at <timelineSec>");
				return cmdEditFreezeFrame(args[0], {
					clipId,
					atSec,
					durationSec: flagNum(args, "--dur") ?? 3,
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "ramp" && args[0]) {
				const clipId = flagOpt(args, "--clip");
				if (clipId === undefined) throw new Error("edit ramp needs --clip <id>");
				const rawPoints = flagOpt(args, "--points");
				const rawPreset = flagOpt(args, "--preset");
				if (rawPoints !== undefined && rawPreset !== undefined) {
					throw new Error("edit ramp: --points and --preset are mutually exclusive");
				}
				let preset: "ramp-to-slow" | "ramp-from-slow" | undefined;
				if (rawPreset !== undefined) {
					if (rawPreset !== "ramp-to-slow" && rawPreset !== "ramp-from-slow") {
						throw new Error(
							`--preset must be ramp-to-slow or ramp-from-slow, got ${JSON.stringify(rawPreset)}`,
						);
					}
					preset = rawPreset;
				}
				let points: Array<{ sourceSec: number; speed: number }> | undefined;
				if (rawPoints !== undefined) {
					points = rawPoints.split(",").map((pair) => {
						const [s, v] = pair.split(":").map((t) => Number(t.trim()));
						if (!Number.isFinite(s) || !Number.isFinite(v)) {
							throw new Error(
								`--points expects "sourceSec:speed" pairs, got ${JSON.stringify(pair)}`,
							);
						}
						return { sourceSec: s, speed: v };
					});
				}
				if (points === undefined && preset === undefined) {
					throw new Error(
						'edit ramp needs --points "0:1,2.5:0.25" or --preset ramp-to-slow|ramp-from-slow',
					);
				}
				return cmdEditRamp(args[0], {
					clipId,
					points,
					preset,
					outPath: flag(args, "--out", args[0]),
				});
			}
			if (sub === "reverse" && args[0]) {
				const clipId = flagOpt(args, "--clip");
				if (clipId === undefined) throw new Error("edit reverse needs --clip <id>");
				return cmdEditReverse(args[0], {
					clipId,
					off: args.includes("--off"),
					outPath: flag(args, "--out", args[0]),
				});
			}
			usage();
			process.exitCode = 1;
			return;
		}
		default:
			usage();
			if (cmd !== undefined && cmd !== "help" && cmd !== "--help") {
				process.exitCode = 1;
			}
	}
}

main().catch((err: unknown) => {
	console.error(String(err instanceof Error ? err.message : err));
	process.exitCode = 1;
});

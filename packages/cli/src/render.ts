/**
 * `foxscreen edit render` — headless PROXY render of a project via ffmpeg.
 *
 * The desktop exporter is WebCodecs (browser-only); this is the node-side
 * counterpart for the agent loop: it renders the TOP video track's cut —
 * trims, gaps (black/silence), per-clip speed and volume — into a real mp4 an
 * agent can watch or ship. It does NOT render transforms/crop/colour/text
 * overlays or lower video lanes (that's the GUI export's job); anything
 * dropped is listed as a warning so the caller knows what the proxy hides.
 */
import { spawn } from "node:child_process";
import {
	clipDuration,
	clipSpeed,
	clipsInTimeWindow,
	clipsTotalDuration,
	isImageClip,
	isSequenceClip,
	isTextClip,
	MAX_CLIP_SPEED,
	type TimelineClip,
} from "@foxscreen/cutti-core/timeline";

/** Resolved render encoder settings. A preset provides the base; flags override. */
export interface RenderPreset {
	container: "mp4" | "mov";
	video: {
		codec: "h264" | "hevc" | "prores";
		crf?: number;
		bitrate?: string;
		x264Preset?: string;
		proresProfile?: "proxy" | "lt" | "standard" | "hq";
		pixFmt?: string;
	};
	audio: {
		codec: "aac" | "pcm_s16le" | "mp3";
		bitrate?: string;
	};
}

/** Named quality tiers — a fixed table, not a registry; `--preset path.json` covers one-offs. */
export const BUILTIN_PRESETS: Record<string, RenderPreset> = {
	"h264-web": {
		container: "mp4",
		video: { codec: "h264", crf: 23, x264Preset: "veryfast" },
		audio: { codec: "aac", bitrate: "192k" },
	},
	"youtube-1080p": {
		container: "mp4",
		video: { codec: "h264", crf: 20, x264Preset: "medium" },
		audio: { codec: "aac", bitrate: "256k" },
	},
	"yt-shorts": {
		container: "mp4",
		video: { codec: "h264", crf: 20, x264Preset: "medium" },
		audio: { codec: "aac", bitrate: "256k" },
	},
	"preview-proxy": {
		container: "mp4",
		video: { codec: "h264", crf: 30, x264Preset: "ultrafast" },
		audio: { codec: "aac", bitrate: "128k" },
	},
	"hevc-4k": {
		container: "mp4",
		video: { codec: "hevc", crf: 24, x264Preset: "medium" },
		audio: { codec: "aac", bitrate: "256k" },
	},
	"master-prores": {
		container: "mov",
		video: { codec: "prores", proresProfile: "hq" },
		audio: { codec: "pcm_s16le" },
	},
};

const VIDEO_CODECS = new Set(["h264", "hevc", "prores"]);
const AUDIO_CODECS = new Set(["aac", "pcm_s16le", "mp3"]);
const PRORES_PROFILES = new Set(["proxy", "lt", "standard", "hq"]);
const PRESET_NAMES = Object.keys(BUILTIN_PRESETS).join(", ");

/** Individual `--` overrides + an optional base preset (builtin name resolved, or file JSON). */
export interface PresetFlags {
	/** `--preset` value: a builtin name, or a path whose parsed JSON is `presetJson`. */
	presetName?: string;
	/** Parsed contents of a `--preset path.json` (the CLI reads the file; keeps this pure). */
	presetJson?: unknown;
	codec?: string;
	crf?: number;
	bitrate?: string;
	proresProfile?: string;
	audioCodec?: string;
	audioBitrate?: string;
	container?: "mp4" | "mov";
}

function validatePresetShape(p: unknown): RenderPreset {
	const o = p as Partial<RenderPreset>;
	if (!o || typeof o !== "object" || !o.video || !o.audio) {
		throw new Error("preset json must have { video: {codec}, audio: {codec} }");
	}
	if (!VIDEO_CODECS.has(o.video.codec)) {
		throw new Error(
			`preset video.codec must be h264|hevc|prores, got ${JSON.stringify(o.video.codec)}`,
		);
	}
	if (!AUDIO_CODECS.has(o.audio.codec)) {
		throw new Error(
			`preset audio.codec must be aac|pcm_s16le|mp3, got ${JSON.stringify(o.audio.codec)}`,
		);
	}
	if (o.container && o.container !== "mp4" && o.container !== "mov") {
		throw new Error(`preset container must be mp4|mov, got ${JSON.stringify(o.container)}`);
	}
	return o as RenderPreset;
}

/**
 * Merge a base preset (builtin name / file JSON / default h264-web) with the
 * individual `--` flag overrides, validating at the trust boundary. Pure —
 * unit-tested without spawning ffmpeg. Order: flag > file/name fields > h264-web.
 */
export function resolvePreset(flags: PresetFlags): RenderPreset {
	let base: RenderPreset;
	if (flags.presetName === undefined) {
		base = structuredClone(BUILTIN_PRESETS["h264-web"] as RenderPreset);
	} else if (BUILTIN_PRESETS[flags.presetName]) {
		base = structuredClone(BUILTIN_PRESETS[flags.presetName] as RenderPreset);
	} else if (flags.presetJson !== undefined) {
		const def = structuredClone(BUILTIN_PRESETS["h264-web"] as RenderPreset);
		const file = validatePresetShape(flags.presetJson);
		base = {
			...def,
			...file,
			video: { ...def.video, ...file.video },
			audio: { ...def.audio, ...file.audio },
		};
	} else {
		throw new Error(
			`unknown preset "${flags.presetName}" — built-ins: ${PRESET_NAMES} (or pass a path to a preset .json)`,
		);
	}

	const v = base.video;
	if (flags.container) base.container = flags.container;
	if (flags.codec) {
		if (!VIDEO_CODECS.has(flags.codec)) {
			throw new Error(`--codec must be h264|hevc|prores, got ${JSON.stringify(flags.codec)}`);
		}
		v.codec = flags.codec as RenderPreset["video"]["codec"];
	}
	if (flags.proresProfile) {
		if (!PRORES_PROFILES.has(flags.proresProfile)) {
			throw new Error(
				`--prores-profile must be proxy|lt|standard|hq, got ${JSON.stringify(flags.proresProfile)}`,
			);
		}
		v.proresProfile = flags.proresProfile as RenderPreset["video"]["proresProfile"];
	}
	if (flags.crf !== undefined && flags.bitrate !== undefined) {
		throw new Error(
			"--crf and --bitrate are mutually exclusive (crf = quality-target, bitrate = rate-target); pick one",
		);
	}
	if (v.codec === "prores" && (flags.crf !== undefined || flags.bitrate !== undefined)) {
		throw new Error("prores uses --prores-profile (proxy|lt|standard|hq), not --crf/--bitrate");
	}
	if (flags.crf !== undefined) {
		if (flags.crf < 0 || flags.crf > 51) {
			throw new Error(
				`--crf must be 0–51 (got ${flags.crf}); sane range 16–28, lower = higher quality`,
			);
		}
		v.crf = flags.crf;
		delete v.bitrate;
	}
	if (flags.bitrate !== undefined) {
		v.bitrate = flags.bitrate;
		delete v.crf;
	}
	if (flags.audioCodec) {
		if (!AUDIO_CODECS.has(flags.audioCodec)) {
			throw new Error(
				`--audio-codec must be aac|pcm_s16le|mp3, got ${JSON.stringify(flags.audioCodec)}`,
			);
		}
		base.audio.codec = flags.audioCodec as RenderPreset["audio"]["codec"];
	}
	if (flags.audioBitrate) base.audio.bitrate = flags.audioBitrate;
	return base;
}

function videoCodecArgs(preset: RenderPreset): string[] {
	const v = preset.video;
	if (v.codec === "prores") {
		const profile = { proxy: "0", lt: "1", standard: "2", hq: "3" }[v.proresProfile ?? "hq"];
		return ["-c:v", "prores_ks", "-profile:v", profile, "-pix_fmt", v.pixFmt ?? "yuv422p10le"];
	}
	const lib = v.codec === "hevc" ? "libx265" : "libx264";
	const args = ["-c:v", lib, "-preset", v.x264Preset ?? "veryfast"];
	if (v.bitrate) args.push("-b:v", v.bitrate);
	else args.push("-crf", String(v.crf ?? 23));
	args.push("-pix_fmt", v.pixFmt ?? "yuv420p");
	return args;
}

function audioCodecArgs(preset: RenderPreset): string[] {
	const a = preset.audio;
	const lib = { aac: "aac", pcm_s16le: "pcm_s16le", mp3: "libmp3lame" }[a.codec];
	const args = ["-c:a", lib];
	if (a.bitrate && a.codec !== "pcm_s16le") args.push("-b:a", a.bitrate);
	return args;
}

export interface RenderOptions {
	outPath: string;
	width: number;
	height: number;
	fps: number;
	/** resolved before renderProxy (cli.ts). */
	preset: RenderPreset;
	/** TIMELINE seconds, inclusive; undefined = 0. */
	from?: number;
	/** TIMELINE seconds, exclusive; undefined = timeline end. */
	to?: number;
	audioOnly?: boolean;
	dryRun?: boolean;
}

/** What a render did (or would do, for --dry-run) — feeds the human plan + --json line. */
export interface RenderResult {
	warnings: string[];
	durationSec: number;
	codec: string;
	container: string;
	audioOnly: boolean;
	range: [number, number];
	plan: string;
}

function runFfmpeg(args: string[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const proc = spawn("ffmpeg", ["-v", "error", "-y", ...args], {
			stdio: ["ignore", "ignore", "pipe"],
		});
		let stderr = "";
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
		proc.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`ffmpeg failed (exit ${code}):\n${stderr.slice(-800)}`));
		});
	});
}

/**
 * ffmpeg `atempo` filter chain for an arbitrary playback rate. A single atempo
 * is only well-behaved within [0.5, 2]; to reach the clip-speed range (0.1–10)
 * we chain factors, each kept inside [0.5, 2], whose product is `speed`. E.g.
 * 0.1 → "atempo=0.5,atempo=0.5,atempo=0.4"; 10 → "atempo=2,atempo=2,atempo=2.5".
 * Exported for a unit self-check on the factorisation.
 */
export function atempoChain(speed: number): string {
	if (!(speed > 0)) return "atempo=1";
	const factors: number[] = [];
	let remaining = speed;
	while (remaining < 0.5) {
		factors.push(0.5);
		remaining /= 0.5;
	}
	while (remaining > 2) {
		factors.push(2);
		remaining /= 2;
	}
	factors.push(remaining);
	return factors.map((f) => `atempo=${f.toFixed(6)}`).join(",");
}

function probeHasStream(sourcePath: string, kind: "a" | "v"): Promise<boolean> {
	return new Promise((resolve) => {
		const proc = spawn(
			"ffprobe",
			[
				"-v",
				"error",
				"-select_streams",
				kind,
				"-show_entries",
				"stream=index",
				"-of",
				"csv=p=0",
				sourcePath,
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		);
		let out = "";
		proc.on("error", () => resolve(false));
		proc.stdout.on("data", (c: Buffer) => {
			out += c.toString();
		});
		proc.on("close", () => resolve(out.trim().length > 0));
	});
}

function extOf(path: string): string {
	const dot = path.lastIndexOf(".");
	return dot >= 0 ? path.slice(dot + 1).toLowerCase() : "";
}

function planQuality(preset: RenderPreset): string {
	const v = preset.video;
	if (v.codec === "prores") return `prores-${v.proresProfile ?? "hq"}`;
	if (v.bitrate) return `${v.codec} ${v.bitrate}`;
	return `${v.codec} crf${v.crf ?? 23}`;
}

/**
 * Build the full ffmpeg argument vector for the top-track proxy — pure (no
 * spawn), so codec/flag resolution is unit-testable. `top` are the (already
 * range-trimmed, track-0) clips; `hasAudio`/`hasVideo` say which sources carry
 * each stream; `windowDuration` bounds the trailing gap. `audioOnly` drops the
 * whole video branch (filters + [vout] map + video codec).
 */
export function buildFfmpegArgs(
	top: TimelineClip[],
	opts: {
		width: number;
		height: number;
		fps: number;
		preset: RenderPreset;
		audioOnly: boolean;
		outPath: string;
	},
	hasAudio: Map<string, boolean>,
	hasVideo: Map<string, boolean>,
	windowDuration: number,
): string[] {
	const { width, height, fps, audioOnly } = opts;
	const sources = [...new Set(top.map((c) => c.sourcePath))];
	const inputIndex = new Map(sources.map((src, i) => [src, i]));
	const args: string[] = [];
	for (const src of sources) args.push("-i", src);

	const filters: string[] = [];
	const pairs: string[] = [];
	let cursor = 0;
	let seg = 0;
	const normalize = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},setsar=1,format=yuv420p`;
	const pushPair = () => pairs.push(audioOnly ? `[a${seg}]` : `[v${seg}][a${seg}]`);

	const gapSegment = (durSec: number) => {
		if (!audioOnly) {
			filters.push(
				`color=black:s=${width}x${height}:r=${fps}:d=${durSec.toFixed(4)},format=yuv420p,setsar=1[v${seg}]`,
			);
		}
		filters.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${durSec.toFixed(4)}[a${seg}]`);
		pushPair();
		seg++;
	};

	for (const clip of top) {
		if (clip.startSec - cursor > 1 / fps) gapSegment(clip.startSec - cursor);
		const i = inputIndex.get(clip.sourcePath);
		const speed = clipSpeed(clip);
		// Reversed clips are muted (reverse audio = a later export buffer flip).
		const vol = clip.muted || clip.reversed ? 0 : (clip.volume ?? 1);
		if (!audioOnly) {
			if (hasVideo.get(clip.sourcePath)) {
				filters.push(
					`[${i}:v]trim=start=${clip.inSec.toFixed(4)}:end=${clip.outSec.toFixed(4)},setpts=(PTS-STARTPTS)/${speed},${normalize}[v${seg}]`,
				);
			} else {
				filters.push(
					`color=black:s=${width}x${height}:r=${fps}:d=${clipDuration(clip).toFixed(4)},format=yuv420p,setsar=1[v${seg}]`,
				);
			}
		}
		if (hasAudio.get(clip.sourcePath)) {
			// Chain atempo factors within [0.5,2] to reach the full 0.1–10 speed range
			// (a single atempo out of that band drifts/distorts).
			const atempo = atempoChain(speed);
			filters.push(
				`[${i}:a]atrim=start=${clip.inSec.toFixed(4)}:end=${clip.outSec.toFixed(4)},asetpts=PTS-STARTPTS,${atempo},volume=${vol},aresample=48000,aformat=channel_layouts=stereo[a${seg}]`,
			);
		} else {
			filters.push(
				`anullsrc=r=48000:cl=stereo,atrim=duration=${clipDuration(clip).toFixed(4)}[a${seg}]`,
			);
		}
		pushPair();
		seg++;
		cursor = Math.max(cursor, clip.startSec + clipDuration(clip));
	}
	if (windowDuration - cursor > 1 / fps) gapSegment(windowDuration - cursor);

	if (audioOnly) {
		filters.push(`${pairs.join("")}concat=n=${seg}:v=0:a=1[aout]`);
		args.push(
			"-filter_complex",
			filters.join(";"),
			"-map",
			"[aout]",
			...audioCodecArgs(opts.preset),
			opts.outPath,
		);
	} else {
		filters.push(`${pairs.join("")}concat=n=${seg}:v=1:a=1[vout][aout]`);
		args.push(
			"-filter_complex",
			filters.join(";"),
			"-map",
			"[vout]",
			"-map",
			"[aout]",
			...videoCodecArgs(opts.preset),
			...audioCodecArgs(opts.preset),
			opts.outPath,
		);
	}
	return args;
}

/**
 * Headless PROXY render of the top video track — trims, gaps, per-clip speed
 * and volume — with preset-driven encoding, optional half-open `[from,to)`
 * range, and audio-only mixdown. Returns a result used both to print the human
 * plan / `--json` line and for `--dry-run` (builds the plan without spawning).
 * It does NOT composite transforms/colour/text/lower lanes (GUI export's job);
 * everything dropped is listed as a warning.
 */
export async function renderProxy(
	clips: TimelineClip[],
	opts: RenderOptions,
): Promise<RenderResult> {
	const warnings: string[] = [];
	// Sequence carriers have no source file ("") — never feed one to ffmpeg. Wave1
	// proxies them as nothing + a warning (flatten with `edit explode` first).
	const av = clips.filter((c) => !isTextClip(c) && !isImageClip(c) && !isSequenceClip(c));
	const originalTop = av.filter((c) => c.trackIndex === 0).sort((a, b) => a.startSec - b.startSec);
	if (originalTop.length === 0) throw new Error("track 0 has no video clips — nothing to render");

	if (clips.some(isTextClip)) {
		warnings.push("text/caption overlays are not rendered in the proxy (use the GUI export)");
		for (const c of clips) {
			if (isTextClip(c) && c.textAnimation) {
				warnings.push(
					`text animation on ${c.id} not represented in the proxy render (GUI export only)`,
				);
			}
		}
	}
	if (clips.some(isImageClip)) {
		warnings.push("image/background clips are not rendered in the proxy (use the GUI export)");
	}
	if (clips.some(isSequenceClip)) {
		warnings.push(
			'sequence (compound) clips are not proxy-rendered — flatten with "edit explode" first (GUI/wave2 export composites them)',
		);
	}
	if (av.some((c) => c.trackIndex !== 0 && c.trackIndex !== 2)) {
		warnings.push("lower video lanes (PIP/layout layers) are not composited in the proxy");
	}
	if (
		originalTop.some(
			(c) =>
				c.posX ||
				c.posY ||
				(c.scale && c.scale !== 1) ||
				c.rotationDeg ||
				c.crop ||
				c.flipH ||
				c.flipV,
		)
	) {
		warnings.push("transform/crop/flip are not applied in the proxy");
	}
	if (
		originalTop.some(
			(c) => c.exposure || c.contrast || c.saturation || c.temperature || c.opacity !== undefined,
		)
	) {
		warnings.push("colour grade/opacity are not applied in the proxy");
	}
	if (originalTop.some((c) => c.reversed)) {
		warnings.push("reverse: GUI export only (the proxy plays reversed clips forward, muted)");
	}

	const fullDuration = clipsTotalDuration(clips);
	const from = opts.from ?? 0;
	let to = opts.to ?? fullDuration;
	if (from < 0) throw new Error("--from must be >= 0 (TIMELINE seconds)");
	if (to > fullDuration) {
		warnings.push(
			`--to ${to.toFixed(3)}s exceeds timeline duration ${fullDuration.toFixed(3)}s; clamped to ${fullDuration.toFixed(3)}s`,
		);
		to = fullDuration;
	}
	if (from >= to) {
		throw new Error(
			`--from (${from}s) must be < --to (${to}s); range is half-open [from,to) in TIMELINE seconds`,
		);
	}

	const ranged = opts.from !== undefined || opts.to !== undefined;
	const top = ranged ? clipsInTimeWindow(originalTop, from, to) : originalTop;
	if (top.length === 0) {
		throw new Error(`no video clips in range [${from},${to})s on track 0 — nothing to render`);
	}
	const windowDuration = to - from;

	for (const clip of top) {
		const s = clipSpeed(clip);
		if (s > MAX_CLIP_SPEED) throw new Error(`clip ${clip.id}: speed ${s} out of range`);
	}

	const audioOnly = opts.audioOnly ?? false;
	const sources = [...new Set(top.map((c) => c.sourcePath))];
	const hasAudio = new Map<string, boolean>();
	const hasVideo = new Map<string, boolean>();
	for (const src of sources) {
		hasAudio.set(src, await probeHasStream(src, "a"));
		hasVideo.set(src, await probeHasStream(src, "v"));
	}
	if (!audioOnly && [...hasVideo.values()].some((v) => !v)) {
		warnings.push("audio-only source(s): their spans render black video");
	}

	const codec = audioOnly ? opts.preset.audio.codec : opts.preset.video.codec;
	const dims = audioOnly ? "" : `${opts.width}×${opts.height}@${opts.fps}, `;
	const plan = `${audioOnly ? codec : planQuality(opts.preset)}, ${dims}range [${from.toFixed(2)},${to.toFixed(2)})s, ${top.length} clips, ~${windowDuration.toFixed(2)}s → ${opts.outPath}`;
	const result: RenderResult = {
		warnings,
		durationSec: windowDuration,
		codec,
		container: extOf(opts.outPath),
		audioOnly,
		range: [from, to],
		plan,
	};
	if (opts.dryRun) return result;

	const args = buildFfmpegArgs(
		top,
		{
			width: opts.width,
			height: opts.height,
			fps: opts.fps,
			preset: opts.preset,
			audioOnly,
			outPath: opts.outPath,
		},
		hasAudio,
		hasVideo,
		windowDuration,
	);
	await runFfmpeg(args);
	return result;
}

/**
 * `edit frame` backend — one PNG of the top clip at a SOURCE time, scaled/padded
 * to WxH with an optional burned `t=…` label (drawtext) so an agent can look at
 * output and never misattribute the frame. Proxy fidelity: top clip only.
 */
export async function renderFrame(
	sourcePath: string,
	sourceSec: number,
	opts: { outPath: string; width: number; height: number; label?: string },
): Promise<void> {
	const vf = [
		`scale=${opts.width}:${opts.height}:force_original_aspect_ratio=decrease`,
		`pad=${opts.width}:${opts.height}:(ow-iw)/2:(oh-ih)/2`,
	];
	if (opts.label) {
		const text = opts.label.replace(/([:'\\])/g, "\\$1");
		vf.push(
			`drawtext=text='${text}':x=10:y=10:fontsize=${Math.max(12, Math.round(opts.height / 22))}:fontcolor=white:box=1:boxcolor=black@0.5:boxborderw=6`,
		);
	}
	await runFfmpeg([
		"-ss",
		sourceSec.toFixed(3),
		"-i",
		sourcePath,
		"-frames:v",
		"1",
		"-vf",
		vf.join(","),
		opts.outPath,
	]);
}

/**
 * Extract a single source frame at its NATIVE resolution (no scale/pad/label) —
 * the still behind `edit freeze-frame`. `sourceSec` is SOURCE time (the caller
 * maps timeline→source, speed/trim/reverse-aware, via clipSourceTimeAt).
 */
export async function extractStillFrame(
	sourcePath: string,
	sourceSec: number,
	outPath: string,
): Promise<void> {
	await runFfmpeg([
		"-ss",
		Math.max(0, sourceSec).toFixed(3),
		"-i",
		sourcePath,
		"-frames:v",
		"1",
		outPath,
	]);
}

/**
 * `edit inspect-color` backend — quantitative colour readout of one rendered
 * moment, so an agent can judge exposure/balance/saturation WITHOUT eyes:
 * ffmpeg signalstats (per-channel min/avg/max, luma) over a single frame at
 * the given SOURCE time of a media file.
 */
export interface ColorStats {
	/** 0–255 luma statistics. */
	luma: { min: number; avg: number; max: number };
	/** 0–255 per-channel averages. */
	rgb: { r: number; g: number; b: number };
	/** Average saturation 0–1 (HSV, sampled). */
	saturation: number;
	/** Warm/cool bias: (R−B)/255, −1…1. */
	warmCool: number;
}

export async function probeColorStats(sourcePath: string, atSec: number): Promise<ColorStats> {
	const args = [
		"-ss",
		atSec.toFixed(3),
		"-i",
		sourcePath,
		"-frames:v",
		"1",
		"-vf",
		"signalstats,metadata=print:file=-",
		"-f",
		"null",
		"-",
	];
	const out = await new Promise<string>((resolve, reject) => {
		const proc = spawn("ffmpeg", ["-v", "error", ...args], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		proc.on("error", (e: NodeJS.ErrnoException) => {
			reject(
				e.code === "ENOENT"
					? new Error("ffmpeg not found on PATH — install it (e.g. `brew install ffmpeg`)")
					: e,
			);
		});
		proc.stdout.on("data", (c: Buffer) => {
			stdout += c.toString();
		});
		proc.stderr.on("data", (c: Buffer) => {
			stderr += c.toString();
		});
		proc.on("close", (code) => {
			if (code === 0) resolve(stdout);
			else reject(new Error(`ffmpeg signalstats failed (exit ${code}):\n${stderr.slice(-400)}`));
		});
	});
	const grab = (key: string): number => {
		const m = out.match(new RegExp(`signalstats\\.${key}=(-?[\\d.]+)`));
		if (!m?.[1])
			throw new Error(`${sourcePath}: no video frame at ${atSec}s (or signalstats missing ${key})`);
		return Number(m[1]);
	};
	// signalstats works in YUV; approximate RGB averages from Y/U/V means.
	const y = grab("YAVG");
	const u = grab("UAVG") - 128;
	const v = grab("VAVG") - 128;
	const r = Math.max(0, Math.min(255, y + 1.402 * v));
	const g = Math.max(0, Math.min(255, y - 0.344 * u - 0.714 * v));
	const b = Math.max(0, Math.min(255, y + 1.772 * u));
	const maxc = Math.max(r, g, b);
	const minc = Math.min(r, g, b);
	return {
		luma: { min: grab("YMIN"), avg: y, max: grab("YMAX") },
		rgb: { r: Math.round(r), g: Math.round(g), b: Math.round(b) },
		saturation: maxc > 0 ? (maxc - minc) / maxc : 0,
		warmCool: (r - b) / 255,
	};
}

export interface AudioStats {
	/** integrated loudness, LUFS (ebur128). */
	integratedLufs: number | null;
	/** loudness range, LU. */
	lra: number | null;
	/** true peak, dBFS. */
	truePeakDb: number | null;
	/** mean/max volume, dB (volumedetect) — a rough noise-floor/headroom read. */
	meanVolumeDb: number | null;
	maxVolumeDb: number | null;
}

/**
 * `edit inspect-audio` backend — loudness/peak stats of a clip's SOURCE window
 * so an agent can judge levels (and pick a duck/normalize amount) without ears.
 * Runs ffmpeg ebur128 + volumedetect (their summaries print at info level, so
 * this spawns without `-v error`). Fields are null when a measure is absent
 * (e.g. no audio stream at all). Note: for actual silence ebur128 still reports
 * `integratedLufs ≈ -70` (its gate floor), NOT null — callers treat ≤ -70 as
 * "no signal" rather than a real level.
 */
export async function probeAudioStats(
	sourcePath: string,
	inSec: number,
	outSec: number,
): Promise<AudioStats> {
	const dur = Math.max(0.05, outSec - inSec);
	const args = [
		"-hide_banner",
		"-ss",
		inSec.toFixed(3),
		"-i",
		sourcePath,
		"-t",
		dur.toFixed(3),
		"-af",
		"ebur128=peak=true,volumedetect",
		"-f",
		"null",
		"-",
	];
	const stderr = await new Promise<string>((resolve, reject) => {
		const proc = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
		let err = "";
		proc.on("error", (e: NodeJS.ErrnoException) => {
			reject(
				e.code === "ENOENT"
					? new Error("ffmpeg not found on PATH — install it (e.g. `brew install ffmpeg`)")
					: e,
			);
		});
		proc.stderr.on("data", (c: Buffer) => {
			err += c.toString();
		});
		proc.on("close", (code) =>
			code === 0
				? resolve(err)
				: reject(new Error(`ffmpeg audio stats failed (exit ${code}):\n${err.slice(-400)}`)),
		);
	});
	// ebur128 prints "I:" per frame; the LAST occurrence is the Summary integrated value.
	const lastMatch = (re: RegExp): number | null => {
		const g = new RegExp(re, "g");
		let last: string | null = null;
		let m: RegExpExecArray | null = g.exec(stderr);
		while (m !== null) {
			last = m[1] ?? last;
			m = g.exec(stderr);
		}
		return last !== null ? Number(last) : null;
	};
	return {
		integratedLufs: lastMatch(/I:\s*(-?[\d.]+)\s*LUFS/),
		lra: lastMatch(/LRA:\s*(-?[\d.]+)\s*LU/),
		truePeakDb: lastMatch(/Peak:\s*(-?[\d.]+)\s*dBFS/),
		meanVolumeDb: lastMatch(/mean_volume:\s*(-?[\d.]+)\s*dB/),
		maxVolumeDb: lastMatch(/max_volume:\s*(-?[\d.]+)\s*dB/),
	};
}

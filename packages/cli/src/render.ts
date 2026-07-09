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
	clipsTotalDuration,
	isImageClip,
	isTextClip,
	MAX_CLIP_SPEED,
	type TimelineClip,
} from "@foxscreen/cutti-core/timeline";

export interface RenderOptions {
	outPath: string;
	width: number;
	height: number;
	fps: number;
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

/** Render the top-track sequence of `clips` to `opts.outPath`. Returns proxy warnings. */
export async function renderProxy(clips: TimelineClip[], opts: RenderOptions): Promise<string[]> {
	const warnings: string[] = [];
	// The ffmpeg proxy concats real footage only — still images (backgrounds) need
	// per-frame compositing, which is the GUI/WebCodecs exporter's job.
	const av = clips.filter((c) => !isTextClip(c) && !isImageClip(c));
	const top = av.filter((c) => c.trackIndex === 0).sort((a, b) => a.startSec - b.startSec);
	if (top.length === 0) throw new Error("track 0 has no video clips — nothing to render");

	if (clips.some(isTextClip)) {
		warnings.push("text/caption overlays are not rendered in the proxy (use the GUI export)");
	}
	if (clips.some(isImageClip)) {
		warnings.push("image/background clips are not rendered in the proxy (use the GUI export)");
	}
	if (av.some((c) => c.trackIndex !== 0 && c.trackIndex !== 2)) {
		warnings.push("lower video lanes (PIP/layout layers) are not composited in the proxy");
	}
	if (
		top.some(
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
		top.some(
			(c) => c.exposure || c.contrast || c.saturation || c.temperature || c.opacity !== undefined,
		)
	) {
		warnings.push("colour grade/opacity are not applied in the proxy");
	}

	const { width, height, fps } = opts;
	const sources = [...new Set(top.map((c) => c.sourcePath))];
	const hasAudio = new Map<string, boolean>();
	const hasVideo = new Map<string, boolean>();
	for (const src of sources) {
		hasAudio.set(src, await probeHasStream(src, "a"));
		hasVideo.set(src, await probeHasStream(src, "v"));
	}
	if ([...hasVideo.values()].some((v) => !v)) {
		warnings.push("audio-only source(s): their spans render black video");
	}
	const inputIndex = new Map(sources.map((src, i) => [src, i]));

	const args: string[] = [];
	for (const src of sources) args.push("-i", src);

	// Build one video+audio pair per segment (clip or gap), then concat.
	const filters: string[] = [];
	const pairs: string[] = [];
	let cursor = 0;
	let seg = 0;
	const normalize = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,fps=${fps},setsar=1,format=yuv420p`;

	const gapSegment = (durSec: number) => {
		filters.push(
			`color=black:s=${width}x${height}:r=${fps}:d=${durSec.toFixed(4)},format=yuv420p,setsar=1[v${seg}]`,
			`anullsrc=r=48000:cl=stereo,atrim=duration=${durSec.toFixed(4)}[a${seg}]`,
		);
		pairs.push(`[v${seg}][a${seg}]`);
		seg++;
	};

	for (const clip of top) {
		if (clip.startSec - cursor > 1 / fps) gapSegment(clip.startSec - cursor);
		const i = inputIndex.get(clip.sourcePath);
		const speed = clipSpeed(clip);
		const vol = clip.muted ? 0 : (clip.volume ?? 1);
		if (hasVideo.get(clip.sourcePath)) {
			filters.push(
				`[${i}:v]trim=start=${clip.inSec.toFixed(4)}:end=${clip.outSec.toFixed(4)},setpts=(PTS-STARTPTS)/${speed},${normalize}[v${seg}]`,
			);
		} else {
			filters.push(
				`color=black:s=${width}x${height}:r=${fps}:d=${clipDuration(clip).toFixed(4)},format=yuv420p,setsar=1[v${seg}]`,
			);
		}
		if (hasAudio.get(clip.sourcePath)) {
			// ffmpeg's atempo accepts 0.5–100; our speed range (0.25–4) needs one chain step below 0.5.
			const atempo =
				speed >= 0.5 ? `atempo=${speed}` : `atempo=0.5,atempo=${(speed / 0.5).toFixed(6)}`;
			filters.push(
				`[${i}:a]atrim=start=${clip.inSec.toFixed(4)}:end=${clip.outSec.toFixed(4)},asetpts=PTS-STARTPTS,${atempo},volume=${vol},aresample=48000,aformat=channel_layouts=stereo[a${seg}]`,
			);
		} else {
			filters.push(
				`anullsrc=r=48000:cl=stereo,atrim=duration=${(clipDuration(clip)).toFixed(4)}[a${seg}]`,
			);
		}
		pairs.push(`[v${seg}][a${seg}]`);
		seg++;
		cursor = Math.max(cursor, clip.startSec + clipDuration(clip));
	}
	const total = clipsTotalDuration(clips);
	if (total - cursor > 1 / fps) gapSegment(total - cursor);

	filters.push(`${pairs.join("")}concat=n=${seg}:v=1:a=1[vout][aout]`);
	args.push(
		"-filter_complex",
		filters.join(";"),
		"-map",
		"[vout]",
		"-map",
		"[aout]",
		"-c:v",
		"libx264",
		"-preset",
		"veryfast",
		"-crf",
		"20",
		"-c:a",
		"aac",
		opts.outPath,
	);

	// Guard against silently invalid speeds sneaking past the model clamp.
	for (const clip of top) {
		const s = clipSpeed(clip);
		if (s > MAX_CLIP_SPEED) throw new Error(`clip ${clip.id}: speed ${s} out of range`);
	}

	await runFfmpeg(args);
	return warnings;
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

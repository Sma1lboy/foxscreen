/**
 * `foxscreen edit probe` / `add-media` enrichment backend — read source-file
 * metadata (duration/resolution/fps/codec) via ffprobe and an audio envelope
 * via ffmpeg.
 *
 * Both entry points DEGRADE to empty/undefined on any failure (ffprobe/ffmpeg
 * missing or erroring) rather than throwing — the whole feature is descriptive
 * (media-bin badges + agent perception), never load-bearing for a render, so
 * every caller is trivially offline-safe. That degradation is the backend's
 * job here, unlike `transcribe.ts`'s `extractMono16k` which throws because
 * transcription genuinely needs the audio.
 */
import { spawn } from "node:child_process";

export interface MediaProbeResult {
	/** seconds — source-file duration, not a timeline placement. */
	duration?: number;
	width?: number;
	height?: number;
	fps?: number;
	vCodec?: string;
	aCodec?: string;
	hasAudio?: boolean;
}

/** avg_frame_rate "N/D" (e.g. "30000/1001") → fps rounded to 3dp; 0 if unparseable ("0/0", "N/D", missing). */
export function parseFrameRate(str: string | undefined): number {
	if (!str) return 0;
	const slash = str.indexOf("/");
	const n = Number(slash >= 0 ? str.slice(0, slash) : str);
	const d = slash >= 0 ? Number(str.slice(slash + 1)) : 1;
	if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return 0;
	return Math.round((n / d) * 1000) / 1000;
}

/** Downsample raw mono samples to `n` buckets of max-abs amplitude, clamped 0..1. */
export function bucketPeaks(samples: Float32Array, n: number): number[] {
	if (n <= 0 || samples.length === 0) return [];
	const out = new Array<number>(n);
	const per = samples.length / n;
	for (let i = 0; i < n; i++) {
		const start = Math.floor(i * per);
		const end = i === n - 1 ? samples.length : Math.floor((i + 1) * per);
		let peak = 0;
		for (let j = start; j < end; j++) {
			const a = Math.abs(samples[j] ?? 0);
			if (a > peak) peak = a;
		}
		out[i] = peak > 1 ? 1 : peak;
	}
	return out;
}

/** spawn a capture, resolving null on spawn error (ENOENT) — never rejects. */
function spawnCapture(
	cmd: string,
	args: string[],
): Promise<{ code: number; stdout: Buffer } | null> {
	return new Promise((resolve) => {
		const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
		const chunks: Buffer[] = [];
		proc.on("error", () => resolve(null));
		proc.stdout.on("data", (c: Buffer) => chunks.push(c));
		proc.on("close", (code) => resolve({ code: code ?? -1, stdout: Buffer.concat(chunks) }));
	});
}

interface FfprobeStream {
	codec_type?: string;
	codec_name?: string;
	width?: number;
	height?: number;
	avg_frame_rate?: string;
}

/**
 * ffprobe → duration/resolution/fps/codec. Returns `{}` on ENOENT, exit≠0, or
 * unparseable output — an empty object is the "probe unavailable" signal; a
 * successful probe always sets at least `hasAudio`.
 */
export async function probeMedia(path: string): Promise<MediaProbeResult> {
	const res = await spawnCapture("ffprobe", [
		"-v",
		"error",
		"-print_format",
		"json",
		"-show_format",
		"-show_streams",
		path,
	]);
	if (!res || res.code !== 0) return {};
	let json: { format?: { duration?: string }; streams?: FfprobeStream[] };
	try {
		json = JSON.parse(res.stdout.toString());
	} catch {
		return {};
	}
	const out: MediaProbeResult = {};
	const dur = Number(json.format?.duration);
	if (Number.isFinite(dur)) out.duration = Math.round(dur * 1000) / 1000;
	const streams = Array.isArray(json.streams) ? json.streams : [];
	const v = streams.find((s) => s.codec_type === "video");
	const a = streams.find((s) => s.codec_type === "audio");
	if (v) {
		if (Number.isFinite(Number(v.width))) out.width = Number(v.width);
		if (Number.isFinite(Number(v.height))) out.height = Number(v.height);
		const fps = parseFrameRate(v.avg_frame_rate);
		if (fps > 0) out.fps = fps;
		if (v.codec_name) out.vCodec = String(v.codec_name);
	}
	out.hasAudio = Boolean(a);
	if (a?.codec_name) out.aCodec = String(a.codec_name);
	return out;
}

/**
 * ffmpeg → mono 8 kHz PCM → `buckets` max-abs amplitudes in 0..1 (plenty for a
 * UI waveform card, ~2× less data than the 16 kHz transcription path).
 * Returns `undefined` on ENOENT, exit≠0, or no audio stream — never throws.
 */
export async function extractPeaks(path: string, buckets: number): Promise<number[] | undefined> {
	if (buckets <= 0) return undefined;
	const res = await spawnCapture("ffmpeg", [
		"-v",
		"error",
		"-i",
		path,
		"-vn",
		"-ac",
		"1",
		"-filter:a",
		"aresample=8000",
		"-f",
		"f32le",
		"-",
	]);
	if (!res || res.code !== 0) return undefined;
	const buf = res.stdout;
	const sampleBytes = buf.byteLength - (buf.byteLength % 4);
	if (sampleBytes === 0) return undefined;
	// Copy into a fresh, guaranteed-4-aligned ArrayBuffer (a pooled Buffer's
	// byteOffset need not be a multiple of 4, which Float32Array requires).
	const ab = new ArrayBuffer(sampleBytes);
	new Uint8Array(ab).set(buf.subarray(0, sampleBytes));
	return bucketPeaks(new Float32Array(ab), buckets);
}

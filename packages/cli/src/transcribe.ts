/**
 * `foxscreen transcribe` — headless video/audio → transcript.json.
 *
 * ffmpeg extracts mono 16 kHz PCM (same shape the desktop editor feeds its
 * captioning worker), then the SAME core `runTranscription` algorithm drives
 * Whisper via Transformers.js — here on the node backend instead of a Web
 * Worker. Output is `{ segments: CaptionSegment[] }`, directly consumable by
 * `foxscreen firstcut` / `foxscreen ai`.
 *
 * First run downloads the model weights (~40 MB for whisper-tiny) into the
 * Transformers.js cache; later runs are offline.
 */
import { spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { type CaptionSegment, runTranscription, type TranscriberFn } from "@foxscreen/cutti-core";

const fmt = (n: number): string => n.toFixed(3);

/** Parse a transcript.json (CaptionSegment[] or { segments: [...] }) with validation. */
export function parseCaptions(raw: string, sourcePath: string): CaptionSegment[] {
	const data: unknown = JSON.parse(raw);
	const arr = Array.isArray(data) ? data : (data as { segments?: unknown })?.segments;
	if (!Array.isArray(arr)) {
		throw new Error(`${sourcePath}: expected CaptionSegment[] or { segments: [...] }`);
	}
	return arr.map((c, i) => {
		const seg = c as Partial<CaptionSegment>;
		if (typeof seg.startSec !== "number" || typeof seg.endSec !== "number") {
			throw new Error(`${sourcePath}: segment #${i} missing numeric startSec/endSec`);
		}
		return { startSec: seg.startSec, endSec: seg.endSec, text: String(seg.text ?? "") };
	});
}

/** ffmpeg → mono 16 kHz float32 PCM (Whisper's input shape; sync reuses it). */
export async function extractMono16k(mediaPath: string): Promise<Float32Array> {
	const args = [
		"-v",
		"error",
		"-i",
		mediaPath,
		"-vn",
		"-ac",
		"1",
		"-ar",
		"16000",
		"-f",
		"f32le",
		"-",
	];
	const chunks: Buffer[] = [];
	let stderr = "";
	const code = await new Promise<number>((resolve, reject) => {
		const proc = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
		proc.on("error", (e: NodeJS.ErrnoException) => {
			reject(
				e.code === "ENOENT"
					? new Error("ffmpeg not found on PATH — install it (e.g. `brew install ffmpeg`)")
					: e,
			);
		});
		proc.stdout.on("data", (c: Buffer) => chunks.push(c));
		proc.stderr.on("data", (c: Buffer) => {
			stderr += c.toString();
		});
		proc.on("close", (c) => resolve(c ?? -1));
	});
	if (code !== 0) {
		throw new Error(`ffmpeg failed (exit ${code}) on ${mediaPath}:\n${stderr.trim()}`);
	}
	const buf = Buffer.concat(chunks);
	const sampleBytes = buf.byteLength - (buf.byteLength % 4);
	if (sampleBytes === 0) {
		throw new Error(`${mediaPath}: no audio stream (ffmpeg produced 0 samples)`);
	}
	return new Float32Array(buf.buffer, buf.byteOffset, sampleBytes / 4);
}

async function loadNodeTranscriber(model: string): Promise<TranscriberFn> {
	const { pipeline, env } = await import("@xenova/transformers");
	// Node backend: fetch from the hub into the local Transformers.js cache
	// (no bundled caption-assets here, unlike the packaged desktop app).
	env.allowLocalModels = false;
	return (await pipeline("automatic-speech-recognition", model)) as unknown as TranscriberFn;
}

export async function cmdTranscribe(
	mediaPath: string,
	opts: { outPath: string; model: string },
): Promise<void> {
	console.log(`extracting audio: ${mediaPath}`);
	const samples = await extractMono16k(mediaPath);
	console.log(`audio: ${fmt(samples.length / 16_000)}s mono 16 kHz`);

	console.log(`loading model: ${opts.model}`);
	const transcriber = await loadNodeTranscriber(opts.model);

	console.log("transcribing…");
	const { segments, granularity } = await runTranscription(transcriber, samples, []);
	if (segments.length === 0) {
		throw new Error("transcription produced no segments (silent audio or unsupported speech?)");
	}

	await writeFile(opts.outPath, JSON.stringify({ segments }, null, 2), "utf8");
	console.log(`${segments.length} segments (${granularity}-level timestamps)`);
	for (const s of segments.slice(0, 5)) {
		console.log(`  [${fmt(s.startSec)}→${fmt(s.endSec)}]s ${JSON.stringify(s.text)}`);
	}
	if (segments.length > 5) console.log(`  … ${segments.length - 5} more`);
	console.log(`saved: ${opts.outPath}`);
}

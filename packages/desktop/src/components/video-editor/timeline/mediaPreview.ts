/**
 * Lazy, cached media previews for timeline clips — a coarse FILMSTRIP (a handful
 * of poster frames sampled across the whole source) for video clips and a
 * downsampled waveform for audio clips. Both are best-effort: under the
 * headless/Tauri runtime decoding can fail, so every path resolves `null`
 * (never throws) and the timeline falls back to a solid block.
 *
 * Extraction is per ASSET, not per clip: one strip decoded for a source path is
 * shared by every clip that references it, each slicing its own SOURCE window
 * `[inSec, outSec)` into the strip (see clipVisuals.filmstripTiles). Each
 * generator caches by source path in a module-level Map and returns the cached
 * (or still-in-flight) promise, so a source is only decoded once.
 */

import { toMediaSrc } from "../projectPersistence";
import type { Filmstrip } from "./clipVisuals";

const FRAME_W = 96;
const FRAME_H = 54;
/** Sample one frame per ~this many SOURCE seconds, clamped to [MIN,MAX] frames. */
const FRAME_INTERVAL_SEC = 4;
const MIN_FRAMES = 3;
const MAX_FRAMES = 12;
const FILMSTRIP_TIMEOUT_MS = 8000;

/** Full-asset audio peaks plus the source length they span (for window-slicing). */
export interface WaveformData {
	/** Max-abs peaks in [0,1], sampled uniformly across {@link durationSec}. */
	peaks: number[];
	/** Source audio length in seconds — maps a clip's source window onto `peaks`. */
	durationSec: number;
}

const filmstripCache = new Map<string, Promise<Filmstrip | null>>();
const waveformCache = new Map<string, Promise<WaveformData | null>>();

/** Pick coarse capture timestamps across a source of `duration` seconds. */
function frameTimes(duration: number): number[] {
	if (!(duration > 0)) return [0];
	const count = Math.max(
		MIN_FRAMES,
		Math.min(MAX_FRAMES, Math.round(duration / FRAME_INTERVAL_SEC)),
	);
	const times: number[] = [];
	for (let i = 0; i < count; i++) {
		// Sample at bin centers so no capture lands exactly on a black first/last frame.
		times.push(((i + 0.5) / count) * duration);
	}
	return times;
}

/**
 * Decode a coarse filmstrip: {@link MIN_FRAMES}–{@link MAX_FRAMES} poster frames
 * sampled evenly across the source, each drawn to its own small canvas. Resolves
 * `null` on any error or after a timeout so a stuck decode never blocks the UI.
 * One hidden `<video>` is seeked to each timestamp in turn (serial — the WebView
 * only reliably fires `seeked` for one pending seek at a time).
 */
export function getFilmstrip(path: string): Promise<Filmstrip | null> {
	const cached = filmstripCache.get(path);
	if (cached) return cached;

	const promise = new Promise<Filmstrip | null>((resolve) => {
		let settled = false;
		const finish = (value: Filmstrip | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			try {
				video.removeAttribute("src");
				video.load();
			} catch {
				// ignore teardown failures
			}
			resolve(value);
		};

		const timer = setTimeout(() => finish(null), FILMSTRIP_TIMEOUT_MS);

		let video: HTMLVideoElement;
		try {
			video = document.createElement("video");
		} catch {
			clearTimeout(timer);
			resolve(null);
			return;
		}
		video.muted = true;
		video.crossOrigin = "anonymous";
		video.preload = "auto";
		video.playsInline = true;

		const canvas = typeof document !== "undefined" ? document.createElement("canvas") : null;
		const ctx = canvas?.getContext("2d") ?? null;
		if (!canvas || !ctx) {
			clearTimeout(timer);
			resolve(null);
			return;
		}
		canvas.width = FRAME_W;
		canvas.height = FRAME_H;

		let times: number[] = [];
		const timesSec: number[] = [];
		const frames: CanvasImageSource[] = [];
		let idx = 0;

		const captureCurrent = () => {
			try {
				const frame = document.createElement("canvas");
				frame.width = FRAME_W;
				frame.height = FRAME_H;
				const fctx = frame.getContext("2d");
				if (!fctx) return false;
				fctx.drawImage(video, 0, 0, FRAME_W, FRAME_H);
				frames.push(frame);
				timesSec.push(times[idx]);
				return true;
			} catch {
				return false;
			}
		};

		const seekNext = () => {
			if (idx >= times.length) {
				const duration = Number.isFinite(video.duration) ? video.duration : (times.at(-1) ?? 0);
				finish(frames.length > 0 ? { durationSec: duration, timesSec, frames } : null);
				return;
			}
			try {
				video.currentTime = times[idx];
			} catch {
				finish(frames.length > 0 ? { durationSec: times.at(-1) ?? 0, timesSec, frames } : null);
			}
		};

		video.addEventListener("error", () =>
			finish(frames.length > 0 ? { durationSec: times.at(-1) ?? 0, timesSec, frames } : null),
		);
		video.addEventListener("loadeddata", () => {
			times = frameTimes(Number.isFinite(video.duration) ? video.duration : 0);
			seekNext();
		});
		video.addEventListener("seeked", () => {
			captureCurrent();
			idx++;
			seekNext();
		});

		try {
			video.src = toMediaSrc(path);
			video.load();
		} catch {
			finish(null);
		}
	});

	filmstripCache.set(path, promise);
	return promise;
}

/**
 * Decode the source's audio and downsample channel 0 to `buckets` max-abs peaks
 * normalized to [0,1], returned alongside the source duration so each clip can
 * slice its own window `[inSec, outSec)` out of the full-asset peaks (see
 * clipVisuals.windowPeaks). Resolves `null` on any error (no audio, decode
 * failure, unavailable file shim) so the timeline can fall back to a solid block.
 */
export function getWaveformPeaks(path: string, buckets = 400): Promise<WaveformData | null> {
	const cached = waveformCache.get(path);
	if (cached) return cached;

	const promise = (async (): Promise<WaveformData | null> => {
		try {
			const shim = window.electronAPI;
			if (!shim?.readBinaryFile) return null;
			const result = await shim.readBinaryFile(path);
			if (!result.success || !result.data) return null;

			// The shim hands back an ArrayBuffer; tolerate a base64 string too.
			const buffer = await toArrayBuffer(result.data);
			if (!buffer || buffer.byteLength === 0) return null;

			const AudioCtx =
				window.AudioContext ??
				(window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
			if (!AudioCtx) return null;
			const ctx = new AudioCtx();
			let audio: AudioBuffer;
			try {
				audio = await ctx.decodeAudioData(buffer.slice(0));
			} finally {
				try {
					await ctx.close();
				} catch {
					// ignore
				}
			}

			const channel = audio.getChannelData(0);
			if (channel.length === 0) return null;
			const n = Math.max(1, Math.min(buckets, channel.length));
			const step = channel.length / n;
			const peaks = new Array<number>(n);
			let max = 0;
			for (let i = 0; i < n; i++) {
				const start = Math.floor(i * step);
				const end = Math.min(channel.length, Math.floor((i + 1) * step));
				let peak = 0;
				for (let j = start; j < end; j++) {
					const v = Math.abs(channel[j]);
					if (v > peak) peak = v;
				}
				peaks[i] = peak;
				if (peak > max) max = peak;
			}
			if (max > 0) {
				for (let i = 0; i < n; i++) peaks[i] = peaks[i] / max;
			}
			return { peaks, durationSec: audio.duration };
		} catch {
			return null;
		}
	})();

	waveformCache.set(path, promise);
	return promise;
}

/** Normalize the binary-read result (ArrayBuffer or base64 string) to ArrayBuffer. */
async function toArrayBuffer(data: ArrayBuffer | string): Promise<ArrayBuffer | null> {
	if (typeof data !== "string") return data;
	try {
		const binary = atob(data);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
		return bytes.buffer;
	} catch {
		return null;
	}
}

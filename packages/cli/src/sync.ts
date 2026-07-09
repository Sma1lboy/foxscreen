/**
 * `foxscreen edit sync` — multicam alignment by audio cross-correlation.
 *
 * Two clips that recorded the same event carry the same sound with a source
 * time offset. We extract mono 16 kHz PCM from both sources (same ffmpeg path
 * the transcriber uses), reduce to 100 Hz RMS envelopes, and find the lag with
 * the highest normalised cross-correlation inside ±window. The suggested
 * timeline position lines the clips up so the shared sound co-occurs.
 */
import { extractMono16k } from "./transcribe";

const ENVELOPE_HZ = 100;
const HOP = 16_000 / ENVELOPE_HZ; // samples per envelope step
/** Cap analysis length — 120s of envelope is plenty to lock an offset. */
const MAX_ENVELOPE_STEPS = 120 * ENVELOPE_HZ;

/** 100 Hz RMS envelope, mean-removed (correlation-ready). */
function envelope(samples: Float32Array): Float64Array {
	const steps = Math.min(MAX_ENVELOPE_STEPS, Math.floor(samples.length / HOP));
	const env = new Float64Array(steps);
	for (let i = 0; i < steps; i++) {
		let acc = 0;
		const base = i * HOP;
		for (let j = 0; j < HOP; j++) {
			const v = samples[base + j] ?? 0;
			acc += v * v;
		}
		env[i] = Math.sqrt(acc / HOP);
	}
	const mean = env.reduce((a, b) => a + b, 0) / Math.max(1, steps);
	for (let i = 0; i < steps; i++) env[i] -= mean;
	return env;
}

export interface SyncResult {
	/** The shared sound sits at target-source time = reference-source time + offsetSec. */
	offsetSec: number;
	/** Normalised correlation at the peak, 0–1 (≥ ~0.4 is a confident lock). */
	confidence: number;
}

/** Best audio alignment between two media files, searching lags within ±windowSec. */
export async function computeAudioOffset(
	referencePath: string,
	targetPath: string,
	windowSec: number,
): Promise<SyncResult> {
	const [refPcm, tgtPcm] = [await extractMono16k(referencePath), await extractMono16k(targetPath)];
	const a = envelope(refPcm);
	const b = envelope(tgtPcm);
	if (a.length < ENVELOPE_HZ || b.length < ENVELOPE_HZ) {
		throw new Error("sources are too short (< 1s of audio) to correlate");
	}
	const maxLag = Math.min(Math.round(windowSec * ENVELOPE_HZ), Math.max(a.length, b.length) - 1);
	let bestLag = 0;
	let bestCorr = Number.NEGATIVE_INFINITY;
	for (let lag = -maxLag; lag <= maxLag; lag++) {
		// b[i + lag] aligned against a[i]
		const start = Math.max(0, -lag);
		const end = Math.min(a.length, b.length - lag);
		if (end - start < ENVELOPE_HZ) continue; // require ≥1s overlap
		let dot = 0;
		let ea = 0;
		let eb = 0;
		for (let i = start; i < end; i++) {
			const x = a[i] as number;
			const y = b[i + lag] as number;
			dot += x * y;
			ea += x * x;
			eb += y * y;
		}
		const corr = ea > 0 && eb > 0 ? dot / Math.sqrt(ea * eb) : 0;
		if (corr > bestCorr) {
			bestCorr = corr;
			bestLag = lag;
		}
	}
	return {
		offsetSec: bestLag / ENVELOPE_HZ,
		confidence: Math.max(0, Math.min(1, bestCorr)),
	};
}

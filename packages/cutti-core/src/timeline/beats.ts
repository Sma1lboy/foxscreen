/**
 * Beat detection + beat snapping — pure DSP over mono PCM, browser+node safe
 * (hand-rolled radix-2 FFT; no Web Audio, no native bindings, no deps).
 *
 * Beats are a SIDECAR analysis of a MEDIA FILE (`beats.json` next to the
 * media, like `transcript.json`): every time here is SOURCE seconds,
 * independent of any edit — a beat at source-second 12.4 does not move when a
 * clip is trimmed. Nothing in this module touches TimelineState; snapping is
 * a pure transform the CLI (or a future GUI magnet) composes with existing
 * ops. `--from/--to` windows are half-open `[from, to)` like every other
 * range in the engine.
 */

/** One media file's rhythmic analysis. All times are SOURCE seconds (media-relative). */
export interface BeatAnalysis {
	/** Estimated tempo in beats-per-minute (0 if no stable tempo found). */
	bpm: number;
	/** Onset/beat times, SOURCE seconds, ascending, deduped. */
	beats: number[];
	/** Bar-start times (every `meter`-th beat, phase-aligned to strongest onsets). */
	downbeats: number[];
	/** Assumed beats-per-bar used to derive downbeats (default 4). */
	meter: number;
}

export interface DetectBeatsOptions {
	/** Analyse only this SOURCE-second window (half-open [from, to)); default: whole signal. */
	from?: number;
	to?: number;
	/** Beats-per-bar for downbeat derivation (default 4; set 3 for waltz). */
	meter?: number;
	/** Onset sensitivity multiplier on the adaptive threshold (default 1.5; lower = more onsets). */
	sensitivity?: number;
}

export interface SnapOptions {
	/** Max distance a boundary may move to reach a beat, SOURCE seconds (default 0.12). */
	toleranceSec?: number;
	/**
	 * Snap only to bar starts, not every beat (default false). Only meaningful
	 * when a full BeatAnalysis is passed — a plain number[] is used as-is.
	 */
	downbeatsOnly?: boolean;
}

/** Per-time snap outcome — `snapped` = a beat within tolerance was found. */
export interface SnappedTime {
	from: number;
	to: number;
	snapped: boolean;
	deltaSec: number;
}

/** Analysis frame/hop: 1024/512 @16 kHz → ~31 fps onset envelope. */
const FRAME = 1024;
const HOP = 512;
/** Two onsets closer than this are one hit (double-count guard). */
const REFRACTORY_SEC = 0.05;
/** Autocorrelation tempo search window: 0.3–1.0 s period = 60–200 BPM. */
const MIN_PERIOD_SEC = 0.3;
const MAX_PERIOD_SEC = 1.0;
/** Normalised autocorrelation peak below this = no stable tempo (bpm 0). */
const TEMPO_CONFIDENCE_FLOOR = 0.1;
/** ± window (frames) for the adaptive moving-mean onset threshold. */
const THRESHOLD_WINDOW = 6;

const HANN = (() => {
	const w = new Float64Array(FRAME);
	for (let i = 0; i < FRAME; i++) w[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FRAME - 1)));
	return w;
})();

/** In-place iterative radix-2 complex FFT (length must be a power of two). */
function fftInPlace(re: Float64Array, im: Float64Array): void {
	const n = re.length;
	for (let i = 1, j = 0; i < n; i++) {
		let bit = n >> 1;
		for (; j & bit; bit >>= 1) j ^= bit;
		j ^= bit;
		if (i < j) {
			const tr = re[i];
			re[i] = re[j];
			re[j] = tr;
			const ti = im[i];
			im[i] = im[j];
			im[j] = ti;
		}
	}
	for (let len = 2; len <= n; len <<= 1) {
		const ang = (-2 * Math.PI) / len;
		const wRe = Math.cos(ang);
		const wIm = Math.sin(ang);
		const half = len >> 1;
		for (let i = 0; i < n; i += len) {
			let curRe = 1;
			let curIm = 0;
			for (let j = 0; j < half; j++) {
				const uRe = re[i + j];
				const uIm = im[i + j];
				const vRe = re[i + j + half] * curRe - im[i + j + half] * curIm;
				const vIm = re[i + j + half] * curIm + im[i + j + half] * curRe;
				re[i + j] = uRe + vRe;
				im[i + j] = uIm + vIm;
				re[i + j + half] = uRe - vRe;
				im[i + j + half] = uIm - vIm;
				const nextRe = curRe * wRe - curIm * wIm;
				curIm = curRe * wIm + curIm * wRe;
				curRe = nextRe;
			}
		}
	}
}

/** Half-wave-rectified spectral flux envelope over `samples[start, end)`. */
function spectralFlux(samples: Float32Array, start: number, end: number): Float64Array {
	const len = end - start;
	const frames = len >= FRAME ? Math.floor((len - FRAME) / HOP) + 1 : 0;
	const flux = new Float64Array(frames);
	const re = new Float64Array(FRAME);
	const im = new Float64Array(FRAME);
	const half = FRAME / 2;
	const mag = new Float64Array(half);
	const prev = new Float64Array(half);
	for (let f = 0; f < frames; f++) {
		const base = start + f * HOP;
		for (let k = 0; k < FRAME; k++) {
			re[k] = samples[base + k] * HANN[k];
			im[k] = 0;
		}
		fftInPlace(re, im);
		let acc = 0;
		for (let k = 0; k < half; k++) {
			mag[k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
			const d = mag[k] - prev[k];
			if (d > 0) acc += d;
		}
		flux[f] = f === 0 ? 0 : acc;
		prev.set(mag);
	}
	return flux;
}

/**
 * Onsets = local maxima of flux above an adaptive moving-mean threshold, with
 * a refractory gap (the stronger of two too-close peaks wins). Returns frame
 * indices, ascending.
 */
function pickOnsets(flux: Float64Array, fps: number, sensitivity: number): number[] {
	const n = flux.length;
	const refractory = Math.max(1, Math.round(REFRACTORY_SEC * fps));
	const onsets: number[] = [];
	for (let i = 1; i < n - 1; i++) {
		const v = flux[i];
		if (v <= 0) continue;
		if (v < flux[i - 1] || v <= flux[i + 1]) continue;
		let acc = 0;
		let cnt = 0;
		for (
			let j = Math.max(0, i - THRESHOLD_WINDOW);
			j <= Math.min(n - 1, i + THRESHOLD_WINDOW);
			j++
		) {
			acc += flux[j];
			cnt++;
		}
		if (v <= (acc / cnt) * sensitivity) continue;
		const last = onsets[onsets.length - 1];
		if (last !== undefined && i - last < refractory) {
			if (v > flux[last]) onsets[onsets.length - 1] = i;
			continue;
		}
		onsets.push(i);
	}
	return onsets;
}

/**
 * Tempo via autocorrelation of the (lightly smoothed, mean-removed) flux
 * envelope over 60–200 BPM lags; parabolic interpolation refines the peak to
 * a fractional lag (the true period is rarely a whole frame count). Returns 0
 * when the normalised peak sits under the confidence floor (speech/ambience).
 */
function estimateTempo(flux: Float64Array, fps: number): number {
	const n = flux.length;
	if (n < 4) return 0;
	// 3-frame moving average spreads spike energy so a fractional-lag period
	// isn't punished for straddling two integer lags.
	const sm = new Float64Array(n);
	for (let i = 0; i < n; i++) {
		sm[i] = (flux[Math.max(0, i - 1)] + flux[i] + flux[Math.min(n - 1, i + 1)]) / 3;
	}
	let mean = 0;
	for (let i = 0; i < n; i++) mean += sm[i];
	mean /= n;
	let energy = 0;
	for (let i = 0; i < n; i++) {
		sm[i] -= mean;
		energy += sm[i] * sm[i];
	}
	if (energy <= 1e-12) return 0;
	const minLag = Math.max(2, Math.round(MIN_PERIOD_SEC * fps));
	const maxLag = Math.min(n - 2, Math.round(MAX_PERIOD_SEC * fps));
	if (maxLag <= minLag) return 0;
	const ac = new Float64Array(maxLag + 2);
	for (let lag = minLag - 1; lag <= maxLag + 1; lag++) {
		let acc = 0;
		for (let i = 0; i + lag < n; i++) acc += sm[i] * sm[i + lag];
		ac[lag] = acc / energy;
	}
	let bestLag = 0;
	let best = Number.NEGATIVE_INFINITY;
	for (let lag = minLag; lag <= maxLag; lag++) {
		if (ac[lag] > best) {
			best = ac[lag];
			bestLag = lag;
		}
	}
	if (best < TEMPO_CONFIDENCE_FLOOR) return 0;
	// Octave-error correction: a fractional true period (say 15.625 frames)
	// splits its energy between two integer lags while its double (31) aligns
	// exactly, so the raw peak often lands one octave low. Prefer the half lag
	// whenever it carries a comparable correlation.
	for (;;) {
		const hl = Math.round(bestLag / 2);
		if (hl < minLag) break;
		let cand = hl;
		// Neighbours must stay inside the computed ac[] window (>= minLag-1 is
		// filled, but bestLag must not land below minLag or the parabolic step
		// would read the uninitialised ac[minLag-2]).
		if (hl - 1 >= minLag && ac[hl - 1] > ac[cand]) cand = hl - 1;
		if (ac[hl + 1] > ac[cand]) cand = hl + 1;
		// Strict-progress guard: at tiny lags hl+1 can equal bestLag itself,
		// which would loop forever (cand === bestLag trivially passes the 0.5
		// comparison). Halving must actually halve.
		if (cand >= bestLag || ac[cand] < 0.5 * ac[bestLag]) break;
		bestLag = cand;
	}
	const y0 = ac[bestLag - 1];
	const y1 = ac[bestLag];
	const y2 = ac[bestLag + 1];
	const denom = y0 - 2 * y1 + y2;
	const delta = denom !== 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (y0 - y2)) / denom)) : 0;
	return (60 * fps) / (bestLag + delta);
}

/** Downbeats = the beat phase (index mod meter) carrying the highest summed flux. */
function downbeatPhase(onsetFrames: number[], flux: Float64Array, meter: number): number {
	let bestPhase = 0;
	let bestScore = Number.NEGATIVE_INFINITY;
	for (let p = 0; p < meter; p++) {
		let score = 0;
		for (let i = p; i < onsetFrames.length; i += meter) score += flux[onsetFrames[i]];
		if (score > bestScore) {
			bestScore = score;
			bestPhase = p;
		}
	}
	return bestPhase;
}

/**
 * Spectral-flux onset detection with an adaptive (moving-mean) threshold, plus
 * autocorrelation tempo estimation, over mono PCM. Pure & deterministic: same
 * input → same output, no I/O, no clock. `bpm: 0` + empty `beats` mean "no
 * rhythm found" — expected for speech/ambience, never a silent failure.
 */
export function detectBeats(
	samples: Float32Array,
	sampleRate: number,
	opts?: DetectBeatsOptions,
): BeatAnalysis {
	if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
		throw new Error(`sampleRate must be a positive number, got ${sampleRate}`);
	}
	const meter = opts?.meter ?? 4;
	if (!Number.isInteger(meter) || meter < 1) {
		throw new Error(`meter must be a positive integer, got ${meter}`);
	}
	const sensitivity = opts?.sensitivity ?? 1.5;
	if (!Number.isFinite(sensitivity) || sensitivity <= 0) {
		throw new Error(`sensitivity must be > 0, got ${sensitivity}`);
	}
	const from = Math.max(0, opts?.from ?? 0);
	const to = opts?.to ?? Number.POSITIVE_INFINITY;
	if (to <= from) throw new Error(`window must satisfy from < to, got [${from}, ${to})`);
	const start = Math.min(samples.length, Math.round(from * sampleRate));
	const end = Math.max(start, Math.min(samples.length, Math.round(to * sampleRate)));

	const flux = spectralFlux(samples, start, end);
	const fps = sampleRate / HOP;
	const onsetFrames = pickOnsets(flux, fps, sensitivity);
	const offset = start / sampleRate;
	// A frame's onset time is its CENTER — clicks land mid-window under Hann.
	const beats = onsetFrames.map((i) => offset + (i * HOP + FRAME / 2) / sampleRate);
	// Honest-empty contract: no onsets ⇒ bpm 0, even if the autocorrelation of
	// the raw flux is confident — "beats: [] with a tempo" is not actionable.
	const bpm = onsetFrames.length === 0 ? 0 : estimateTempo(flux, fps);
	let downbeats: number[] = [];
	if (onsetFrames.length > 0) {
		const phase = meter === 1 ? 0 : downbeatPhase(onsetFrames, flux, meter);
		downbeats = beats.filter((_, i) => i % meter === phase);
	}
	return { bpm, beats, downbeats, meter };
}

/**
 * For each input time, return the nearest beat within `toleranceSec`, else the
 * time unchanged. `beats` must be ascending; an exact tie picks the earlier
 * beat. Pure; O(n·log m) via binary search. Times and beats are the SAME
 * coordinate space (both SOURCE seconds, OR both TIMELINE seconds — the
 * caller converts once and stays consistent). Returns per-time deltas so a
 * caller can print an honest change log.
 */
export function snapTimesToBeats(
	times: number[],
	beats: number[] | Pick<BeatAnalysis, "beats" | "downbeats">,
	opts?: SnapOptions,
): SnappedTime[] {
	const toleranceSec = opts?.toleranceSec ?? 0.12;
	const grid = Array.isArray(beats) ? beats : opts?.downbeatsOnly ? beats.downbeats : beats.beats;
	return times.map((t) => {
		if (grid.length === 0) return { from: t, to: t, snapped: false, deltaSec: 0 };
		// binary search for the insertion point of t
		let lo = 0;
		let hi = grid.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if ((grid[mid] as number) < t) lo = mid + 1;
			else hi = mid;
		}
		const before = grid[lo - 1];
		const after = grid[lo];
		let best: number | undefined;
		if (before !== undefined && after !== undefined) {
			// exact tie → earlier beat
			best = t - before <= after - t ? before : after;
		} else {
			best = before ?? after;
		}
		if (best === undefined || Math.abs(best - t) > toleranceSec) {
			return { from: t, to: t, snapped: false, deltaSec: 0 };
		}
		return { from: t, to: best, snapped: true, deltaSec: best - t };
	});
}

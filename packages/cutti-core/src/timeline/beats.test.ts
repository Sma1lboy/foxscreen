/**
 * detectBeats / snapTimesToBeats — synthetic click-track fixtures, generated
 * in-test (deterministic PCM, no media files, no ffmpeg). These matter
 * because beats.json is agent-facing analysis: a tempo or beat-position
 * regression would silently mis-place every beat-snapped cut, so we pin bpm
 * within tolerance and beat positions within ±30 ms against ground truth.
 */
import { describe, expect, it } from "vitest";
import { detectBeats, snapTimesToBeats } from "./beats";

const SR = 16_000;

/**
 * Deterministic click track: 30 ms decaying 1 kHz bursts every `periodSec`,
 * starting at `offsetSec` (0.25 keeps the first click off the Hann edge).
 * `accentEvery` doubles every N-th click's amplitude; `noiseAmp` adds seeded
 * LCG white noise.
 */
function clickTrack(
	durSec: number,
	periodSec: number,
	opts?: { offsetSec?: number; accentEvery?: number; noiseAmp?: number },
): Float32Array {
	const offsetSec = opts?.offsetSec ?? 0.25;
	const out = new Float32Array(Math.round(durSec * SR));
	if (opts?.noiseAmp) {
		let seed = 12345;
		for (let i = 0; i < out.length; i++) {
			seed = (seed * 1664525 + 1013904223) >>> 0;
			out[i] = (seed / 2 ** 32 - 0.5) * 2 * opts.noiseAmp;
		}
	}
	const clickLen = Math.round(0.03 * SR);
	for (let k = 0; ; k++) {
		const s0 = Math.round((offsetSec + k * periodSec) * SR);
		if (s0 + clickLen > out.length) break;
		const amp = opts?.accentEvery && k % opts.accentEvery === 0 ? 2 : 1;
		for (let j = 0; j < clickLen; j++) {
			out[s0 + j] += amp * Math.sin((2 * Math.PI * 1000 * j) / SR) * Math.exp(-j / (0.005 * SR));
		}
	}
	return out;
}

/** Ground-truth click times for the fixtures above. */
function clickTimes(durSec: number, periodSec: number, offsetSec = 0.25): number[] {
	const times: number[] = [];
	for (let t = offsetSec; t + 0.03 <= durSec; t += periodSec) times.push(t);
	return times;
}

describe("detectBeats", () => {
	it("locks the tempo of a 120 BPM click track and places beats within ±30ms", () => {
		const pcm = clickTrack(8, 0.5);
		const truth = clickTimes(8, 0.5);
		const res = detectBeats(pcm, SR);
		expect(res.bpm).toBeGreaterThanOrEqual(116);
		expect(res.bpm).toBeLessThanOrEqual(124);
		expect(res.beats.length).toBeGreaterThanOrEqual(14);
		expect(res.beats.length).toBeLessThanOrEqual(18);
		for (const b of res.beats) {
			const nearest = Math.min(...truth.map((t) => Math.abs(t - b)));
			expect(nearest).toBeLessThanOrEqual(0.03);
		}
	});

	it("phase-aligns downbeats to the accented clicks", () => {
		// every 4th click 2× amplitude → bars start at 0.25, 2.25, 4.25, 6.25
		const pcm = clickTrack(8, 0.5, { accentEvery: 4 });
		const res = detectBeats(pcm, SR);
		expect(res.meter).toBe(4);
		expect(res.downbeats.length).toBeGreaterThanOrEqual(3);
		expect(res.downbeats.length).toBeLessThanOrEqual(5);
		for (const d of res.downbeats) {
			const nearestAccent = Math.min(...[0.25, 2.25, 4.25, 6.25].map((t) => Math.abs(t - d)));
			expect(nearestAccent).toBeLessThanOrEqual(0.03);
		}
	});

	it("returns bpm 0 and empty beats for silence, without throwing", () => {
		const res = detectBeats(new Float32Array(4 * SR), SR);
		expect(res).toEqual({ bpm: 0, beats: [], downbeats: [], meter: 4 });
	});

	it("windows the analysis to [from, to) and reports absolute source times", () => {
		const pcm = clickTrack(8, 0.5);
		const res = detectBeats(pcm, SR, { from: 2, to: 6 });
		expect(res.beats.length).toBeGreaterThanOrEqual(6);
		expect(res.beats.length).toBeLessThanOrEqual(9);
		for (const b of res.beats) {
			expect(b).toBeGreaterThanOrEqual(2);
			expect(b).toBeLessThan(6);
		}
		expect(res.bpm).toBeGreaterThanOrEqual(110);
		expect(res.bpm).toBeLessThanOrEqual(130);
	});

	it("finds at least as many onsets at low sensitivity as at high", () => {
		const pcm = clickTrack(8, 0.5, { noiseAmp: 0.05 });
		const low = detectBeats(pcm, SR, { sensitivity: 0.8 }).beats.length;
		const high = detectBeats(pcm, SR, { sensitivity: 2.5 }).beats.length;
		expect(low).toBeGreaterThanOrEqual(high);
	});

	it("emits strictly ascending beats with no pair inside the refractory gap", () => {
		const pcm = clickTrack(8, 0.5, { noiseAmp: 0.05 });
		const { beats } = detectBeats(pcm, SR, { sensitivity: 0.8 });
		for (let i = 1; i < beats.length; i++) {
			expect(beats[i] - beats[i - 1]).toBeGreaterThanOrEqual(0.05 - 1e-9);
		}
	});

	it("is deterministic — same input twice, deep-equal output", () => {
		const pcm = clickTrack(4, 0.5, { accentEvery: 4, noiseAmp: 0.02 });
		expect(detectBeats(pcm, SR)).toEqual(detectBeats(pcm, SR));
	});

	it("terminates at very low sample rates (tiny autocorrelation lags)", () => {
		// 4 kHz → onset fps ~7.8, minLag 2. A ~0.38s click period peaks the
		// autocorrelation near lag 3, where the octave-halving candidates include
		// bestLag itself — the strict-progress guard must break, not spin forever,
		// and the parabolic step must never read below the computed lag window.
		const sr = 4000;
		const pcm = new Float32Array(8 * sr);
		const clickLen = Math.round(0.03 * sr);
		for (let t = 0.25; t + 0.03 <= 8; t += 0.384) {
			const s0 = Math.round(t * sr);
			for (let j = 0; j < clickLen; j++) {
				pcm[s0 + j] += Math.sin((2 * Math.PI * 800 * j) / sr) * Math.exp(-j / (0.005 * sr));
			}
		}
		const res = detectBeats(pcm, sr);
		expect(Number.isFinite(res.bpm)).toBe(true);
		// 60–200 BPM search window: any reported tempo must stay inside it.
		if (res.bpm > 0) {
			expect(res.bpm).toBeGreaterThanOrEqual(55);
			expect(res.bpm).toBeLessThanOrEqual(205);
		}
	});
});

describe("snapTimesToBeats", () => {
	it("snaps to the nearest beat within tolerance", () => {
		const [r] = snapTimesToBeats([12.44], [12.4, 12.6], { toleranceSec: 0.1 });
		expect(r).toEqual({ from: 12.44, to: 12.4, snapped: true, deltaSec: expect.closeTo(-0.04) });
	});

	it("leaves times outside tolerance untouched", () => {
		const [r] = snapTimesToBeats([12.44], [12.0, 13.0], { toleranceSec: 0.1 });
		expect(r).toEqual({ from: 12.44, to: 12.44, snapped: false, deltaSec: 0 });
	});

	it("picks the earlier beat on an exact tie", () => {
		const [r] = snapTimesToBeats([12.5], [12.4, 12.6], { toleranceSec: 0.12 });
		expect(r?.to).toBe(12.4);
	});

	it("is the identity for an empty beat grid", () => {
		expect(snapTimesToBeats([1, 2, 3], [])).toEqual([
			{ from: 1, to: 1, snapped: false, deltaSec: 0 },
			{ from: 2, to: 2, snapped: false, deltaSec: 0 },
			{ from: 3, to: 3, snapped: false, deltaSec: 0 },
		]);
	});

	it("downbeatsOnly snaps to bar starts, ignoring non-bar beats", () => {
		const analysis = { beats: [10, 10.5, 11, 11.5, 12], downbeats: [10, 12] };
		const [near] = snapTimesToBeats([10.55], analysis, {
			toleranceSec: 0.1,
			downbeatsOnly: true,
		});
		expect(near?.snapped).toBe(false); // 10.5 is a beat but not a bar start
		const [bar] = snapTimesToBeats([11.95], analysis, { toleranceSec: 0.1, downbeatsOnly: true });
		expect(bar).toEqual({ from: 11.95, to: 12, snapped: true, deltaSec: expect.closeTo(0.05) });
	});
});

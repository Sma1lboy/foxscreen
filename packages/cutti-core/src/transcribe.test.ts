import { describe, expect, it } from "vitest";
import { runTranscription, type TranscriberFn } from "./transcribe";

/** 2s of silence — the fake transcriber ignores the samples anyway. */
const samples = new Float32Array(2 * 16_000);

const chunkTranscriber =
	(chunks: Array<{ timestamp: [number | null, number | null]; text: string }>): TranscriberFn =>
	async () => ({ chunks });

describe("runTranscription", () => {
	it("turns transcriber chunks into sorted, trimmed caption segments", async () => {
		const t = chunkTranscriber([
			{ timestamp: [1.0, 1.5], text: "  world " },
			{ timestamp: [0.0, 0.8], text: "hello" },
		]);
		const { segments, granularity } = await runTranscription(t, samples, []);
		expect(granularity).toBe("word");
		expect(segments).toEqual([
			{ startSec: 0.0, endSec: 0.8, text: "hello" },
			{ startSec: 1.0, endSec: 1.5, text: "world" },
		]);
	});

	it("closes an open-ended timestamp at the next chunk start or audio end", async () => {
		const t = chunkTranscriber([
			{ timestamp: [0.0, null], text: "first" },
			{ timestamp: [1.0, null], text: "last" },
		]);
		const { segments } = await runTranscription(t, samples, []);
		expect(segments).toEqual([
			{ startSec: 0.0, endSec: 1.0, text: "first" },
			{ startSec: 1.0, endSec: 2.0, text: "last" },
		]);
	});

	it("drops segments overlapping trim ranges (ms)", async () => {
		const t = chunkTranscriber([
			{ timestamp: [0.0, 0.5], text: "keep" },
			{ timestamp: [1.0, 1.4], text: "cut" },
		]);
		const { segments } = await runTranscription(t, samples, [{ startMs: 900, endMs: 1500 }]);
		expect(segments.map((s) => s.text)).toEqual(["keep"]);
	});

	it("falls back to phrase timestamps when word passes return nothing", async () => {
		const modes: unknown[] = [];
		const t: TranscriberFn = async (_audio, opts) => {
			modes.push(opts.return_timestamps);
			return opts.return_timestamps === "word"
				? { chunks: [] }
				: { chunks: [{ timestamp: [0, 1] as [number, number], text: "phrase mode" }] };
		};
		const { segments, granularity } = await runTranscription(t, samples, []);
		expect(granularity).toBe("phrase");
		expect(segments).toEqual([{ startSec: 0, endSec: 1, text: "phrase mode" }]);
		expect(modes).toContain("word");
	});
});

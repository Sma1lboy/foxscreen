import { describe, expect, it } from "vitest";
import type { CaptionSegment } from "../captionSegment";
import type { TimelineClip } from "./clipModel";
import { sourceRangesToTimeline } from "./sourceMap";
import {
	computeWordLiveness,
	DEFAULT_FILLER_WORDS,
	fillerWordSet,
	matchesFillerWords,
	normalizeWord,
	parseCaptions,
	segmentSourceRanges,
} from "./transcriptEdit";

function clip(over: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: "c1",
		assetId: "a1",
		name: "x.mp4",
		sourcePath: "/x.mp4",
		trackIndex: 0,
		startSec: 0,
		inSec: 0,
		outSec: 10,
		...over,
	};
}

function seg(startSec: number, endSec: number, text = ""): CaptionSegment {
	return { startSec, endSec, text };
}

describe("parseCaptions", () => {
	it("reads a bare array and a { segments } wrapper the same way", () => {
		const arr = '[{"startSec":1,"endSec":2,"text":"hi"}]';
		const wrapped = '{"segments":[{"startSec":1,"endSec":2,"text":"hi"}]}';
		expect(parseCaptions(arr)).toEqual([{ startSec: 1, endSec: 2, text: "hi" }]);
		expect(parseCaptions(wrapped)).toEqual(parseCaptions(arr));
	});
	it("coerces a missing text to '' but rejects missing times", () => {
		expect(parseCaptions('[{"startSec":0,"endSec":1}]')).toEqual([
			{ startSec: 0, endSec: 1, text: "" },
		]);
		expect(() => parseCaptions('[{"startSec":0}]', "t.json")).toThrow(/t\.json.*#0/);
	});
	it("rejects a non-array payload", () => {
		expect(() => parseCaptions('{"foo":1}', "t.json")).toThrow(/CaptionSegment/);
	});
});

describe("normalizeWord / filler matching", () => {
	it("is case- and punctuation-insensitive", () => {
		expect(normalizeWord("Um,")).toBe("um");
		expect(normalizeWord("  UH!! ")).toBe("uh");
		expect(normalizeWord("那个,")).toBe("那个");
	});
	it("matchesFillerWords hits defaults across languages", () => {
		const set = fillerWordSet();
		expect(matchesFillerWords("Um…", set)).toBe(true);
		expect(matchesFillerWords("那个", set)).toBe(true);
		expect(matchesFillerWords("architecture", set)).toBe(false);
	});
	it("fillerWordSet accepts a custom list", () => {
		const set = fillerWordSet(["Yeah", "so"]);
		expect(matchesFillerWords("yeah,", set)).toBe(true);
		expect(matchesFillerWords("um", set)).toBe(false);
	});
	it("default list has no blanks after normalization", () => {
		expect(fillerWordSet().size).toBe(new Set(DEFAULT_FILLER_WORDS.map(normalizeWord)).size);
		expect([...fillerWordSet()].every(Boolean)).toBe(true);
	});
});

describe("computeWordLiveness", () => {
	it("marks a word live iff its span survives on some clip window", () => {
		// One clip keeps source [2,6); words outside are cut.
		const clips = [clip({ inSec: 2, outSec: 6 })];
		const segments = [seg(0, 1, "cut-before"), seg(3, 4, "kept"), seg(7, 8, "cut-after")];
		expect(computeWordLiveness(clips, segments, "/x.mp4")).toEqual([false, true, false]);
	});
	it("agrees with sourceRangesToTimeline per word (non-empty ⇒ live)", () => {
		const clips = [
			clip({ id: "a", startSec: 0, inSec: 0, outSec: 4 }),
			clip({ id: "b", startSec: 4, inSec: 8, outSec: 12 }),
		];
		const segments = [seg(1, 2), seg(5, 6), seg(9, 10)];
		const live = computeWordLiveness(clips, segments, "/x.mp4");
		segments.forEach((s, i) => {
			const mapped = sourceRangesToTimeline(clips, [[s.startSec, s.endSec]], "/x.mp4");
			expect(live[i]).toBe(mapped.length > 0);
		});
		expect(live).toEqual([true, false, true]); // [8,12) source keeps [9,10]; [2,8) cut
	});
	it("ignores clips of other sources and handles point words", () => {
		const clips = [clip({ sourcePath: "/other.mp4", inSec: 0, outSec: 10 })];
		expect(computeWordLiveness(clips, [seg(3, 4)], "/x.mp4")).toEqual([false]);
		// point word (endSec<=startSec) tests its start instant against the window
		const own = [clip({ inSec: 2, outSec: 6 })];
		expect(computeWordLiveness(own, [seg(2, 2), seg(6, 6)], "/x.mp4")).toEqual([true, false]);
	});
});

describe("segmentSourceRanges", () => {
	it("collects + merges spans for picked indices, skipping out-of-range", () => {
		const segments = [seg(0, 1), seg(1, 2), seg(5, 6)];
		expect(segmentSourceRanges(segments, [0, 1, 99])).toEqual([[0, 2]]);
	});
});

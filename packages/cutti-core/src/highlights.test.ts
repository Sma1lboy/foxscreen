import { describe, expect, it } from "vitest";
import type { CaptionSegment } from "./captionSegment";
import {
	buildHighlightMessages,
	findHighlights,
	type HighlightOptions,
	parseHighlights,
	reframePatch,
} from "./highlights";
import type { CuttiLlmConfig } from "./llm";

const OPTS: HighlightOptions = { count: 5, minSec: 20, maxSec: 60 };

/**
 * A deterministic 3-minute-ish transcript: 1s-per-segment boundaries so snap
 * targets are easy to reason about. Segment k spans [k, k+1).
 */
const SEGMENTS: CaptionSegment[] = Array.from({ length: 100 }, (_, k) => ({
	startSec: k,
	endSec: k + 1,
	text: `line ${k}`,
}));

function reply(candidates: unknown): string {
	return JSON.stringify(candidates);
}

describe("parseHighlights", () => {
	it("snaps a sloppy model range to the nearest segment boundaries", () => {
		// model says [12.37, 48.88); nearest seg start 12, nearest seg end 49
		// (segment 48 ends at 49). Then pad: 12 - 0.15 = 11.85, 49 + 0.25 = 49.25.
		const out = parseHighlights(
			reply([{ startSec: 12.37, endSec: 48.88, score: 80, title: "t", hook: "h", reason: "r" }]),
			SEGMENTS,
			OPTS,
		);
		expect(out).toHaveLength(1);
		expect(out[0].startSec).toBeCloseTo(11.85, 3);
		expect(out[0].endSec).toBeCloseTo(49.25, 3);
	});

	it("pads start −0.15s and end +0.25s, clamped to media bounds", () => {
		// A candidate anchored on the very first + last segments must not pad past
		// the media edges (0 and 100).
		const out = parseHighlights(
			reply([{ startSec: 0, endSec: 100, score: 90, title: "", hook: "", reason: "" }]),
			SEGMENTS,
			{ count: 5, minSec: 20, maxSec: 200 },
		);
		expect(out).toHaveLength(1);
		expect(out[0].startSec).toBe(0);
		expect(out[0].endSec).toBe(100);
	});

	it("drops candidates shorter than --min after snapping", () => {
		// 8s window with min 20 → filtered.
		const out = parseHighlights(
			reply([{ startSec: 10, endSec: 18, score: 88, title: "", hook: "", reason: "" }]),
			SEGMENTS,
			OPTS,
		);
		expect(out).toHaveLength(0);
	});

	it("drops candidates longer than --max", () => {
		// 90s window with max 60 → filtered.
		const out = parseHighlights(
			reply([{ startSec: 5, endSec: 95, score: 88, title: "", hook: "", reason: "" }]),
			SEGMENTS,
			OPTS,
		);
		expect(out).toHaveLength(0);
	});

	it("drops the lower-scored of two >50%-overlapping candidates", () => {
		const out = parseHighlights(
			reply([
				{ startSec: 10, endSec: 40, score: 70, title: "lo", hook: "", reason: "" },
				{ startSec: 12, endSec: 42, score: 95, title: "hi", hook: "", reason: "" },
			]),
			SEGMENTS,
			OPTS,
		);
		expect(out).toHaveLength(1);
		expect(out[0].title).toBe("hi");
	});

	it("sorts by score descending and truncates to --count", () => {
		const out = parseHighlights(
			reply([
				{ startSec: 0, endSec: 25, score: 40, title: "a", hook: "", reason: "" },
				{ startSec: 30, endSec: 55, score: 90, title: "b", hook: "", reason: "" },
				{ startSec: 60, endSec: 85, score: 60, title: "c", hook: "", reason: "" },
			]),
			SEGMENTS,
			{ count: 2, minSec: 20, maxSec: 60 },
		);
		expect(out.map((c) => c.title)).toEqual(["b", "c"]);
	});

	it("tolerates fenced/prose-wrapped JSON", () => {
		const content =
			"Sure! Here are the highlights:\n```json\n" +
			reply([{ startSec: 10, endSec: 35, score: 77, title: "ok", hook: "", reason: "" }]) +
			"\n```\nHope that helps.";
		const out = parseHighlights(content, SEGMENTS, OPTS);
		expect(out).toHaveLength(1);
		expect(out[0].title).toBe("ok");
	});

	it("returns [] and does not throw on an empty/garbage model reply", () => {
		expect(parseHighlights("not json at all", SEGMENTS, OPTS)).toEqual([]);
		expect(parseHighlights("", SEGMENTS, OPTS)).toEqual([]);
		expect(parseHighlights("[]", SEGMENTS, OPTS)).toEqual([]);
		expect(parseHighlights(reply([{ score: 5 }]), SEGMENTS, OPTS)).toEqual([]);
	});
});

describe("findHighlights", () => {
	it("injects fetchImpl and posts to {baseUrl}/chat/completions with the model + auth header", async () => {
		const config: CuttiLlmConfig = {
			apiKey: "sk-test",
			baseUrl: "https://llm.example.com/v1",
			model: "gpt-4o-mini",
		};
		let seenUrl = "";
		let seenBody: Record<string, unknown> = {};
		let seenAuth = "";
		const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
			seenUrl = String(url);
			seenAuth = String((init?.headers as Record<string, string>)?.Authorization ?? "");
			seenBody = JSON.parse(String(init?.body));
			return {
				ok: true,
				json: async () => ({
					choices: [
						{
							message: {
								content: reply([
									{ startSec: 10, endSec: 40, score: 82, title: "clip", hook: "", reason: "" },
								]),
							},
						},
					],
				}),
			} as Response;
		}) as unknown as typeof fetch;

		const out = await findHighlights(SEGMENTS, OPTS, config, fakeFetch);
		expect(seenUrl).toBe("https://llm.example.com/v1/chat/completions");
		expect(seenAuth).toBe("Bearer sk-test");
		expect(seenBody.model).toBe("gpt-4o-mini");
		expect(out).toHaveLength(1);
		expect(out[0].title).toBe("clip");
	});
});

describe("buildHighlightMessages", () => {
	it("includes every segment with its index and SOURCE start/end, and states the [min,max] window", () => {
		const msgs = buildHighlightMessages(SEGMENTS.slice(0, 3), OPTS);
		expect(msgs[0].role).toBe("system");
		const user = msgs[1].content;
		expect(user).toContain("0 ");
		expect(user).toContain("1 ");
		expect(user).toContain("2 ");
		expect(user).toContain("line 0");
		expect(msgs[0].content + user).toMatch(/20/);
		expect(msgs[0].content + user).toMatch(/60/);
	});
});

describe("reframePatch", () => {
	it("is identity when source and canvas aspects match", () => {
		const p = reframePatch(9 / 16, { width: 1080, height: 1920 });
		expect(p.crop).toBeNull();
		expect(p.scale).toBe(1);
		expect(p.posX).toBe(0);
		expect(p.posY).toBe(0);
	});

	it("cover-crops a 16:9 source into a 9:16 canvas (keeps a vertical slice)", () => {
		const p = reframePatch(16 / 9, { width: 1080, height: 1920 });
		// Source is wider than canvas → crop left/right symmetric at anchor 0.5.
		expect(p.crop).not.toBeNull();
		if (p.crop) {
			expect(p.crop.left).toBeGreaterThan(0);
			expect(p.crop.left).toBeCloseTo(p.crop.right, 3);
			expect(p.crop.top).toBe(0);
			expect(p.crop.bottom).toBe(0);
		}
		expect(p.posX).toBeCloseTo(0, 3); // centered anchor → no horizontal shift
	});

	it("biases the surviving window by anchorX and shifts posX off-center", () => {
		const centered = reframePatch(16 / 9, { width: 1080, height: 1920 }, 0.5);
		const left = reframePatch(16 / 9, { width: 1080, height: 1920 }, 0.0);
		// anchorX 0 keeps the left edge: less crop on the left, more on the right.
		if (left.crop && centered.crop) {
			expect(left.crop.left).toBeLessThan(centered.crop.left);
			expect(left.crop.right).toBeGreaterThan(centered.crop.right);
		}
		expect(left.posX).not.toBe(0);
	});

	it("rejects out-of-range anchors and bad dimensions", () => {
		expect(() => reframePatch(16 / 9, { width: 1080, height: 1920 }, 1.5)).toThrow();
		expect(() => reframePatch(16 / 9, { width: 0, height: 1920 })).toThrow();
		expect(() => reframePatch(0, { width: 1080, height: 1920 })).toThrow();
	});
});

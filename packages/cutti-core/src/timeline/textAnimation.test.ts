import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import {
	clipBlockState,
	clipEntryState,
	clipExitState,
	karaokeMissingTimings,
	matchWordTimings,
	normalizeWordTimings,
	textAnimationOf,
	typewriterVisibleChars,
	type WordTiming,
	wordState,
} from "./textAnimation";

// Why these tests matter: these pure evaluators ARE the render contract for
// text animations — the exporter (and a future Pixi preview) only executes
// what they return, so ramp boundaries, half-open word windows, and default
// resolution must be pinned here, not in canvas code nobody can unit-test.

const anim = (preset: Parameters<typeof wordState>[0]["preset"], rampSec = 0.25) => ({
	preset,
	rampSec,
	highlightColor: "#FFD900",
});

const word: WordTiming = { text: "hello", startSec: 1, endSec: 2 };

function textClip(over: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: "t1",
		kind: "text",
		assetId: "",
		name: "T: hi",
		sourcePath: "",
		trackIndex: 1,
		startSec: 0,
		inSec: 0,
		outSec: 3,
		text: "hi",
		...over,
	};
}

describe("textAnimationOf", () => {
	it("fills rampSec=0.25, highlightColor=#FFD900 and out=null defaults", () => {
		const resolved = textAnimationOf(textClip({ textAnimation: { preset: "wordReveal" } }));
		expect(resolved).toEqual({
			preset: "wordReveal",
			rampSec: 0.25,
			highlightColor: "#FFD900",
			out: null,
		});
	});

	it("resolves the out slot when set", () => {
		expect(
			textAnimationOf(textClip({ textAnimation: { preset: "fadeIn", out: "popOut" } }))?.out,
		).toBe("popOut");
	});

	it("clamps rampSec into [0.05, 2]", () => {
		expect(
			textAnimationOf(textClip({ textAnimation: { preset: "fadeIn", rampSec: 99 } }))?.rampSec,
		).toBe(2);
		expect(
			textAnimationOf(textClip({ textAnimation: { preset: "fadeIn", rampSec: 0.001 } }))?.rampSec,
		).toBe(0.05);
	});

	it("returns null for a clip with no animation / a non-text clip", () => {
		expect(textAnimationOf(textClip())).toBeNull();
		expect(textAnimationOf({ kind: "video", textAnimation: { preset: "fadeIn" } })).toBeNull();
	});
});

describe("clipEntryState (entrance presets)", () => {
	it("fadeIn ramps opacity 0→1 over rampSec (smoothstep midpoint = 0.5)", () => {
		const a = anim("fadeIn", 0.4);
		expect(clipEntryState(a, 0).opacity).toBe(0);
		expect(clipEntryState(a, 0.2).opacity).toBeCloseTo(0.5, 10);
		expect(clipEntryState(a, 0.4).opacity).toBe(1);
	});

	it("popIn overshoots scale past 1 mid-ramp", () => {
		const a = anim("popIn", 0.4);
		const mid = clipEntryState(a, 0.3);
		expect(mid.scale).toBeGreaterThan(1);
		expect(clipEntryState(a, 0.4).scale).toBeCloseTo(1, 10);
	});

	it("slideUp settles dy to 0 at end of ramp", () => {
		const a = anim("slideUp", 0.25);
		expect(clipEntryState(a, 0).dy).toBeCloseTo(0.05, 10);
		expect(clipEntryState(a, 0.25).dy).toBe(0);
	});

	it("returns identity after the ramp and for non-entrance presets (incl. typewriter)", () => {
		expect(clipEntryState(anim("fadeIn"), 5)).toEqual({ opacity: 1, scale: 1, dy: 0 });
		expect(clipEntryState(anim("wordReveal"), 0)).toEqual({ opacity: 1, scale: 1, dy: 0 });
		expect(clipEntryState(anim("typewriter"), 0)).toEqual({ opacity: 1, scale: 1, dy: 0 });
	});
});

describe("clipExitState (out presets)", () => {
	const IDENTITY = { opacity: 1, scale: 1, dy: 0 };

	it("is identity without an out preset and before the exit window", () => {
		expect(clipExitState({ out: null, rampSec: 0.4 }, 2.9, 3)).toEqual(IDENTITY);
		expect(clipExitState({ out: "fadeOut", rampSec: 0.4 }, 2.0, 3)).toEqual(IDENTITY);
	});

	it("fadeOut ramps opacity 1→0 over the last rampSec (smoothstep midpoint = 0.5)", () => {
		const a = { out: "fadeOut" as const, rampSec: 0.4 };
		expect(clipExitState(a, 2.6, 3).opacity).toBe(1);
		expect(clipExitState(a, 2.8, 3).opacity).toBeCloseTo(0.5, 10);
		expect(clipExitState(a, 3, 3).opacity).toBe(0);
	});

	it("popOut shrinks scale toward 0.6 at the clip's right edge", () => {
		const a = { out: "popOut" as const, rampSec: 0.4 };
		expect(clipExitState(a, 2.6, 3).scale).toBeCloseTo(1, 10);
		expect(clipExitState(a, 3, 3).scale).toBeCloseTo(0.6, 10);
	});

	it("slideDown pushes dy to +0.05 while fading out", () => {
		const a = { out: "slideDown" as const, rampSec: 0.4 };
		expect(clipExitState(a, 2.6, 3).dy).toBeCloseTo(0, 10);
		const end = clipExitState(a, 3, 3);
		expect(end.dy).toBeCloseTo(0.05, 10);
		expect(end.opacity).toBe(0);
	});
});

describe("clipBlockState (entrance × exit composition)", () => {
	it("clamps both ramps to half the clip on a short clip — windows never cross the midpoint", () => {
		// 0.5s clip with 0.3s ramps → entrance [0, 0.25), exit [0.25, 0.5).
		const a = { preset: "fadeIn" as const, rampSec: 0.3, out: "fadeOut" as const };
		expect(clipBlockState(a, 0, 0.5).opacity).toBe(0); // entrance start
		expect(clipBlockState(a, 0.25, 0.5).opacity).toBe(1); // midpoint: entrance done, exit not begun
		expect(clipBlockState(a, 0.5, 0.5).opacity).toBe(0); // exit end
		// Mid-entrance: the exit contributes nothing yet (multiplication by 1).
		expect(clipBlockState(a, 0.125, 0.5).opacity).toBeCloseTo(0.5, 10);
		// Mid-exit: the entrance is long done.
		expect(clipBlockState(a, 0.375, 0.5).opacity).toBeCloseTo(0.5, 10);
	});

	it("multiplies scales and sums dy across the two slots", () => {
		const a = { preset: "slideUp" as const, rampSec: 0.4, out: "slideDown" as const };
		expect(clipBlockState(a, 0, 3).dy).toBeCloseTo(0.05, 10); // entering from below
		expect(clipBlockState(a, 1.5, 3).dy).toBe(0); // steady state
		expect(clipBlockState(a, 3, 3).dy).toBeCloseTo(0.05, 10); // leaving downward
		const pop = { preset: "popIn" as const, rampSec: 0.4, out: "popOut" as const };
		expect(clipBlockState(pop, 1.5, 3).scale).toBeCloseTo(1, 10);
		expect(clipBlockState(pop, 3, 3).scale).toBeCloseTo(0.6, 10);
	});

	it("is identity mid-clip for typewriter and karaoke presets (their state is per-char/per-word)", () => {
		expect(clipBlockState({ preset: "typewriter", rampSec: 0.4 }, 0.1, 3)).toEqual({
			opacity: 1,
			scale: 1,
			dy: 0,
		});
		expect(
			clipBlockState({ preset: "wordReveal", rampSec: 0.4, out: "fadeOut" }, 3, 3).opacity,
		).toBe(0); // …but the exit still applies to them
	});
});

describe("typewriterVisibleChars", () => {
	const a = { preset: "typewriter" as const, rampSec: 1 };

	it("reveals 0 chars at the left edge, all once the ramp ends, linearly between", () => {
		expect(typewriterVisibleChars(a, 10, 0, 5)).toBe(0);
		expect(typewriterVisibleChars(a, 10, 0.5, 5)).toBe(5);
		expect(typewriterVisibleChars(a, 10, 1, 5)).toBe(10);
		expect(typewriterVisibleChars(a, 10, 4.9, 5)).toBe(10);
	});

	it("is monotonic non-decreasing over time", () => {
		let prev = 0;
		for (let t = 0; t <= 1.2; t += 0.05) {
			const n = typewriterVisibleChars(a, 17, t, 5);
			expect(n).toBeGreaterThanOrEqual(prev);
			prev = n;
		}
		expect(prev).toBe(17);
	});

	it("clamps the ramp to half the clip so a trailing exit never overlaps the reveal", () => {
		// 1s clip, 1s ramp → effective ramp 0.5: fully revealed by the midpoint.
		expect(typewriterVisibleChars(a, 10, 0.5, 1)).toBe(10);
	});

	it("returns totalChars for non-typewriter presets", () => {
		expect(typewriterVisibleChars({ preset: "fadeIn", rampSec: 1 }, 10, 0, 5)).toBe(10);
	});
});

describe("wordState (karaoke presets)", () => {
	it("returns fully-on for a non-karaoke preset", () => {
		expect(wordState(anim("fadeIn"), word, 0, "#FFF")).toEqual({
			visible: true,
			opacity: 1,
			scale: 1,
			dy: 0,
			color: "#FFF",
			bgColor: null,
		});
	});

	it("wordReveal keeps a word on after its start, hidden before", () => {
		const a = anim("wordReveal");
		expect(wordState(a, word, 0.5, "#FFF").visible).toBe(false);
		expect(wordState(a, word, 1.25, "#FFF").opacity).toBe(1);
		expect(wordState(a, word, 2.9, "#FFF").opacity).toBe(1); // stays on past endSec
	});

	it("wordPop overshoots scale mid-ramp and settles at 1", () => {
		const a = anim("wordPop", 0.4);
		expect(wordState(a, word, 1.28, "#FFF").scale).toBeGreaterThan(1);
		expect(wordState(a, word, 1.5, "#FFF").scale).toBeCloseTo(1, 10);
	});

	it("wordCycle hides a word outside its window (before startSec, after endSec+ramp)", () => {
		const a = anim("wordCycle", 0.2);
		expect(wordState(a, word, 0.9, "#FFF").visible).toBe(false);
		expect(wordState(a, word, 1.5, "#FFF").opacity).toBe(1);
		expect(wordState(a, word, 2.3, "#FFF").visible).toBe(false); // >= endSec + ramp
	});

	it("highlightPop lerps colour base→highlight at the active word (half-open window)", () => {
		const a = anim("highlightPop");
		expect(wordState(a, word, 0.99, "#000000").color).toBe("#000000"); // before start
		expect(wordState(a, word, 1.5, "#000000").color).toBe("#FFD900"); // active, past ramp
		expect(wordState(a, word, 1.5, "#000000").scale).toBeCloseTo(1.15, 10);
		expect(wordState(a, word, 2, "#000000").color).toBe("#000000"); // endSec excluded
	});

	it("highlightBlock emits a bgColor pill only for the active word", () => {
		const a = anim("highlightBlock");
		expect(wordState(a, word, 0.5, "#FFF").bgColor).toBeNull();
		expect(wordState(a, word, 1.5, "#FFF").bgColor).toBe("rgba(255, 217, 0, 1.000)");
		expect(wordState(a, word, 2.1, "#FFF").bgColor).toBeNull();
	});

	it("ramp clamps to wordSpan/2 so a 0.1s word still reaches full opacity", () => {
		const short: WordTiming = { text: "hi", startSec: 1, endSec: 1.1 };
		// ramp 0.25 clamps to 0.05 → full-on by mid-word.
		expect(wordState(anim("wordReveal", 0.25), short, 1.05, "#FFF").opacity).toBe(1);
	});
});

describe("normalizeWordTimings", () => {
	it("sorts by startSec and drops zero/negative spans", () => {
		const out = normalizeWordTimings([
			{ text: "b", startSec: 2, endSec: 3 },
			{ text: "bad", startSec: 1, endSec: 1 },
			{ text: "a", startSec: 0, endSec: 0.5 },
		]);
		expect(out.map((w) => w.text)).toEqual(["a", "b"]);
	});
});

describe("karaokeMissingTimings", () => {
	it("true for a karaoke preset with empty wordTimings, false for entrance", () => {
		expect(karaokeMissingTimings(textClip({ textAnimation: { preset: "wordReveal" } }))).toBe(true);
		expect(
			karaokeMissingTimings(textClip({ textAnimation: { preset: "wordReveal" }, wordTimings: [] })),
		).toBe(true);
		expect(
			karaokeMissingTimings(
				textClip({ textAnimation: { preset: "wordReveal" }, wordTimings: [word] }),
			),
		).toBe(false);
		expect(karaokeMissingTimings(textClip({ textAnimation: { preset: "fadeIn" } }))).toBe(false);
		expect(karaokeMissingTimings(textClip({ textAnimation: { preset: "typewriter" } }))).toBe(
			false,
		); // typewriter needs no wordTimings
		expect(karaokeMissingTimings(textClip())).toBe(false);
	});
});

describe("matchWordTimings", () => {
	it("aligns layout words to timings by order, skipping cut words (punct/case-insensitive)", () => {
		// clip text "hello Um, world" but "Um," was cut → no timing for it.
		const timings: WordTiming[] = [
			{ text: "hello", startSec: 0, endSec: 0.5 },
			{ text: "World!", startSec: 1, endSec: 1.5 },
		];
		const matched = matchWordTimings(["Hello", "Um,", "world"], timings);
		expect(matched[0]?.startSec).toBe(0);
		expect(matched[1]).toBeNull();
		expect(matched[2]?.startSec).toBe(1);
	});
});

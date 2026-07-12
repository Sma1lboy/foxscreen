import { describe, expect, it } from "vitest";
import { applyTimelineOps } from "./ops";
import { TEXT_ANIM_PRESETS, wordState } from "./textAnimation";
import {
	MOTION_GRAPHICS_TEMPLATES,
	motionGraphicsBatch,
	motionGraphicsSpec,
	representativeSampleTime,
	SAMPLE_KARAOKE_WORDS,
	SAMPLE_LIFESPAN,
} from "./textPresets";

describe("representativeSampleTime", () => {
	it("lands strictly inside (0, lifespan) for every preset", () => {
		for (const preset of TEXT_ANIM_PRESETS) {
			const t = representativeSampleTime(preset, SAMPLE_LIFESPAN);
			expect(t).toBeGreaterThan(0);
			expect(t).toBeLessThan(SAMPLE_LIFESPAN);
		}
	});

	it("puts a karaoke sample time inside the middle word's active window", () => {
		const mid = SAMPLE_KARAOKE_WORDS[1]; // [0.5, 1.0)
		const t = representativeSampleTime("highlightPop", SAMPLE_LIFESPAN);
		expect(t).toBeGreaterThanOrEqual(mid.startSec);
		expect(t).toBeLessThan(mid.endSec);
		// ...and at that t the evaluator actually highlights that word (bg or tint moves).
		const st = wordState(
			{ preset: "highlightPop", rampSec: 0.15, highlightColor: "#FFD900" },
			mid,
			t,
			"#FFFFFF",
		);
		expect(st.color).not.toBe("#FFFFFF");
	});

	it("clamps into a very short clip without going negative or past the edge", () => {
		const t = representativeSampleTime("fadeIn", 0.05);
		expect(t).toBeGreaterThan(0);
		expect(t).toBeLessThan(0.05);
	});

	it("samples inside the EXIT window when an out preset is showcased", () => {
		const ramp = 0.3;
		const t = representativeSampleTime("fadeIn", SAMPLE_LIFESPAN, ramp, "fadeOut");
		// Past the midpoint (exit windows never cross it) and inside the last ramp.
		expect(t).toBeGreaterThan(SAMPLE_LIFESPAN / 2);
		expect(t).toBeGreaterThanOrEqual(SAMPLE_LIFESPAN - ramp);
		expect(t).toBeLessThan(SAMPLE_LIFESPAN);
		// Distinct from the entrance frame the no-out card freezes.
		expect(t).not.toBe(representativeSampleTime("fadeIn", SAMPLE_LIFESPAN, ramp));
	});

	it("out sampling clamps on a very short clip (never at/before the midpoint)", () => {
		const t = representativeSampleTime("fadeIn", 0.05, 0.3, "popOut");
		expect(t).toBeGreaterThan(0.025);
		expect(t).toBeLessThan(0.05);
	});
});

describe("motionGraphicsBatch", () => {
	it("covers every template with a trailing addText op", () => {
		for (const id of MOTION_GRAPHICS_TEMPLATES) {
			// track 1 present → no addTrack padding, just the addText.
			const batch = motionGraphicsBatch(id, 5, 2);
			expect(batch).toHaveLength(1);
			expect(batch[0].op).toBe("addText");
		}
	});

	it("places a text clip at the playhead via applyTimelineOps (self-adds missing tracks)", () => {
		const spec = motionGraphicsSpec("titleCard");
		const { state } = applyTimelineOps(
			{ clips: [], tracks: [], transitions: [], markers: [] },
			motionGraphicsBatch("titleCard", 5, 0, "mg1"),
		);
		const clip = state.clips.find((c) => c.id === "mg1");
		expect(clip).toBeDefined();
		expect(clip?.kind).toBe("text");
		expect(clip?.startSec).toBe(5);
		// text clips store display span in [inSec, outSec): outSec = duration.
		expect((clip?.outSec ?? 0) - (clip?.inSec ?? 0)).toBeCloseTo(spec.durationSec);
		expect(clip?.textAnimation).toEqual(spec.textAnimation);
		expect(clip?.textStyle?.fontSize).toBe(spec.textStyle.fontSize);
	});

	it("clamps a negative playhead to 0", () => {
		// track 1 already present → only the addText op, at start 0.
		expect(motionGraphicsBatch("chapterPage", -3, 2)[0]).toMatchObject({
			op: "addText",
			startSec: 0,
		});
	});
});

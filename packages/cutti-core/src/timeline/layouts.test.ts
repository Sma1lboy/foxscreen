import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import { LAYOUT_NAMES, LAYOUT_TEMPLATES, layoutPatchForSlot } from "./layouts";
import { applyTimelineOps, TimelineOpError, type TimelineState } from "./ops";
import { DEFAULT_TRACKS } from "./trackModel";

function clip(over: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: "c1",
		assetId: "a1",
		name: "x.mp4",
		sourcePath: "/x.mp4",
		trackIndex: 0,
		startSec: 0,
		inSec: 0,
		outSec: 5,
		...over,
	};
}

const state = (clips: TimelineClip[]): TimelineState => ({
	clips,
	tracks: DEFAULT_TRACKS,
	transitions: [],
	markers: [],
});

describe("layout templates", () => {
	it("ships all ten templates with full-coverage slots", () => {
		expect(LAYOUT_NAMES).toHaveLength(10);
		// split templates tile the whole canvas
		for (const name of [
			"side_by_side",
			"top_bottom",
			"grid_2x2",
			"main_sidebar",
			"three_up",
		] as const) {
			const area = Object.values(LAYOUT_TEMPLATES[name]).reduce((a, r) => a + r.w * r.h, 0);
			expect(area).toBeCloseTo(1, 6);
		}
	});

	it("fill mode cover-crops to the slot aspect; fit letterboxes without crop", () => {
		const slot = { x: 0, y: 0, w: 0.5, h: 1 }; // left half
		const fill = layoutPatchForSlot(slot, { width: 1920, height: 1080 }, "fill");
		expect(fill.posX).toBe(-480); // slot centre at 25% width
		expect(fill.posY).toBe(0);
		expect(fill.scale).toBe(1); // max(0.5, 1)
		// keepW = 0.5/1 → crop half the width, split left/right
		expect(fill.crop).toEqual({ left: 0.25, right: 0.25, top: 0, bottom: 0 });
		const fit = layoutPatchForSlot(slot, { width: 1920, height: 1080 }, "fit");
		expect(fit.scale).toBe(0.5);
		expect(fit.crop).toBeNull();
	});

	it("pip inset lands in its corner at 30% size", () => {
		const inset = LAYOUT_TEMPLATES.pip_bottom_right.inset;
		const p = layoutPatchForSlot(inset, { width: 1000, height: 1000 });
		expect(p.scale).toBeCloseTo(0.3, 10);
		expect(p.posX).toBeCloseTo((0.66 + 0.15 - 0.5) * 1000, 6);
		expect(p.crop).toBeNull(); // square slot on square canvas needs no crop
	});
});

describe("applyLayout op", () => {
	it("patches every slot's clips and reports placement", () => {
		const s = state([clip({ id: "cam", trackIndex: 1 }), clip({ id: "screen", trackIndex: 0 })]);
		const { state: next, applied } = applyTimelineOps(s, [
			{
				op: "applyLayout",
				layout: "pip_bottom_right",
				slots: { main: "cam", inset: "screen" },
			},
		]);
		const inset = next.clips.find((c) => c.id === "screen");
		expect(inset?.scale).toBeCloseTo(0.3, 10);
		expect(inset?.posX).toBeGreaterThan(0);
		const main = next.clips.find((c) => c.id === "cam");
		expect(main?.scale).toBe(1);
		expect(applied[0]).toContain("applyLayout pip_bottom_right");
	});

	it("requires every slot and rejects unknown layouts/slots", () => {
		const s = state([clip()]);
		expect(() =>
			applyTimelineOps(s, [
				{ op: "applyLayout", layout: "pip_bottom_right", slots: { main: "c1" } },
			]),
		).toThrow(/missing: inset/);
		expect(() =>
			applyTimelineOps(s, [
				{
					op: "applyLayout",
					layout: "side_by_side",
					slots: { left: "c1", middle: "c1" } as never,
				},
			]),
		).toThrow(/no slot "middle"/);
		expect(() =>
			applyTimelineOps(s, [{ op: "applyLayout", layout: "diagonal" as never, slots: {} }]),
		).toThrow(TimelineOpError);
	});
});

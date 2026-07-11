import { describe, expect, it } from "vitest";
import { normalizeTimeRanges } from "./clipModel";
import {
	markerEndSec,
	resolveMarker,
	shiftMarkersForDeletedRanges,
	shiftMarkersForInsert,
	type TimelineMarker,
} from "./markerModel";

// Why these tests matter: the ripple shift/drop math is the ONLY non-trivial
// logic markers add. It reuses the exact shape rippleDeleteRanges applies to
// clips; if it drifts, a deleted range would silently mis-anchor an agent's
// durable memory (chapter markers, "retake starts here").

const mk = (over: Partial<TimelineMarker> = {}): TimelineMarker => ({
	id: "mk-1",
	timeSec: 0,
	name: "x",
	...over,
});

describe("resolveMarker / markerEndSec", () => {
	it("fills defaults (color blue, kind comment, durationSec 0, note '')", () => {
		expect(resolveMarker(mk({ timeSec: 3 }))).toEqual({
			id: "mk-1",
			timeSec: 3,
			durationSec: 0,
			name: "x",
			note: "",
			color: "blue",
			kind: "comment",
		});
	});

	it("markerEndSec = timeSec for a point, timeSec+durationSec for a range", () => {
		expect(markerEndSec(mk({ timeSec: 5 }))).toBe(5);
		expect(markerEndSec(mk({ timeSec: 5, durationSec: 3 }))).toBe(8);
	});
});

describe("shiftMarkersForDeletedRanges", () => {
	const cut = (...rs: Array<[number, number]>) => normalizeTimeRanges(rs);

	it("point before a cut is unchanged", () => {
		const { markers, removed } = shiftMarkersForDeletedRanges([mk({ timeSec: 1 })], cut([5, 8]));
		expect(removed).toHaveLength(0);
		expect(markers[0].timeSec).toBe(1);
	});

	it("point strictly inside a cut is DROPPED", () => {
		const { markers, removed } = shiftMarkersForDeletedRanges([mk({ timeSec: 6 })], cut([5, 8]));
		expect(markers).toHaveLength(0);
		expect(removed.map((m) => m.id)).toEqual(["mk-1"]);
	});

	it("point after one cut shifts left by the cut length", () => {
		const { markers } = shiftMarkersForDeletedRanges([mk({ timeSec: 10 })], cut([5, 8]));
		expect(markers[0].timeSec).toBe(7); // -3
	});

	it("point after two cuts shifts left by both", () => {
		const { markers } = shiftMarkersForDeletedRanges([mk({ timeSec: 20 })], cut([2, 4], [10, 13]));
		expect(markers[0].timeSec).toBe(15); // -(2 + 3)
	});

	it("ranged marker straddling a cut keeps its start; duration shrinks by the overlap", () => {
		// [10, 20) with a cut [15, 18): start survives, duration 10 → 7.
		const { markers, removed } = shiftMarkersForDeletedRanges(
			[mk({ timeSec: 10, durationSec: 10 })],
			cut([15, 18]),
		);
		expect(removed).toHaveLength(0);
		expect(markers[0].timeSec).toBe(10);
		expect(markers[0].durationSec).toBe(7);
	});

	it("ranged marker whose START is inside a cut is dropped", () => {
		const { markers, removed } = shiftMarkersForDeletedRanges(
			[mk({ timeSec: 6, durationSec: 10 })],
			cut([5, 8]),
		);
		expect(markers).toHaveLength(0);
		expect(removed).toHaveLength(1);
	});

	it("ranged marker whose START lands in a cut is dropped even though its tail survives", () => {
		// marker [10, 20); cut [8, 12) — start 10 is inside the cut → dropped, not clamped.
		const { markers, removed } = shiftMarkersForDeletedRanges(
			[mk({ timeSec: 10, durationSec: 10 })],
			cut([8, 12]),
		);
		expect(markers).toHaveLength(0);
		expect(removed).toHaveLength(1);
	});
});

describe("shiftMarkersForInsert", () => {
	it("marker before atSec is unchanged; exactly at atSec and after shift right by delta", () => {
		const out = shiftMarkersForInsert(
			[mk({ id: "a", timeSec: 3 }), mk({ id: "b", timeSec: 5 }), mk({ id: "c", timeSec: 9 })],
			5,
			2,
		);
		expect(out.find((m) => m.id === "a")?.timeSec).toBe(3);
		expect(out.find((m) => m.id === "b")?.timeSec).toBe(7); // at atSec → moves
		expect(out.find((m) => m.id === "c")?.timeSec).toBe(11);
	});
});

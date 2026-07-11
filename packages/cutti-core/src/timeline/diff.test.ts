// Why these tests matter: `diffTimelines` is what an agent reads to decide
// whether an edit did what it intended before restoring/keeping a cut. A wrong
// diff — a false-positive from a default-vs-omitted field, or a missed change —
// misleads it into a bad restore or a needless re-edit.
import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import { diffTimelines } from "./diff";
import { DEFAULT_TRACKS, type TimelineTrack } from "./trackModel";
import type { Transition } from "./transitionModel";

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

function state(
	over: Partial<{ clips: TimelineClip[]; tracks: TimelineTrack[]; transitions: Transition[] }> = {},
) {
	return { clips: [clip()], tracks: DEFAULT_TRACKS, transitions: [], ...over };
}

describe("diffTimelines", () => {
	it("reports an empty diff for identical states", () => {
		const s = state();
		const d = diffTimelines(s, s);
		expect(d.clips).toEqual({ added: [], removed: [], changed: [] });
		expect(d.tracks).toEqual({ added: [], removed: [], changed: [] });
		expect(d.transitions).toEqual({ added: [], removed: [] });
		expect(d.durationSec.a).toBe(d.durationSec.b);
	});
	it("reports an added clip present only in B", () => {
		const a = state({ clips: [clip({ id: "c1" })] });
		const b = state({ clips: [clip({ id: "c1" }), clip({ id: "c2" })] });
		expect(diffTimelines(a, b).clips.added).toEqual(["c2"]);
	});
	it("reports a removed clip present only in A", () => {
		const a = state({ clips: [clip({ id: "c1" }), clip({ id: "c2" })] });
		const b = state({ clips: [clip({ id: "c1" })] });
		expect(diffTimelines(a, b).clips.removed).toEqual(["c2"]);
	});
	it("reports only the fields that changed, with before/after", () => {
		const a = state({ clips: [clip({ id: "c1", startSec: 4.2 })] });
		const b = state({ clips: [clip({ id: "c1", startSec: 3.1 })] });
		expect(diffTimelines(a, b).clips.changed).toEqual([
			{ id: "c1", fields: { startSec: { a: 4.2, b: 3.1 } } },
		]);
	});
	it("treats a default-valued field as equal to an omitted one", () => {
		const a = state({ clips: [clip({ id: "c1", speed: 1 })] });
		const b = state({ clips: [clip({ id: "c1" })] });
		expect(diffTimelines(a, b).clips.changed).toEqual([]);
	});
	it("reports a track flag change with the index and field", () => {
		const tracks: TimelineTrack[] = DEFAULT_TRACKS.map((t) =>
			t.index === 0 ? { ...t, muted: true } : t,
		);
		const d = diffTimelines(state(), state({ tracks }));
		expect(d.tracks.changed).toEqual([{ index: 0, fields: { muted: { a: false, b: true } } }]);
	});
	it("reports an added track by index", () => {
		const tracks = [
			...DEFAULT_TRACKS,
			{ index: 3, name: "V4", kind: "video" as const, muted: false, locked: false, solo: false },
		];
		expect(diffTimelines(state(), state({ tracks })).tracks.added).toEqual([3]);
	});
	it("reports a changed transition as removed + added, never changed", () => {
		const a = state({ transitions: [{ id: "t1", fromClipId: "c1", toClipId: "c2" }] });
		const b = state({ transitions: [{ id: "t1", fromClipId: "c1", toClipId: "c3" }] });
		const d = diffTimelines(a, b);
		expect(d.transitions.removed).toEqual(["t1"]);
		expect(d.transitions.added).toEqual(["t1"]);
	});
	it("reflects clipsTotalDuration on each side", () => {
		const a = state({ clips: [clip({ id: "c1", startSec: 0, inSec: 0, outSec: 5 })] });
		const b = state({
			clips: [
				clip({ id: "c1", startSec: 0, inSec: 0, outSec: 5 }),
				clip({ id: "c2", startSec: 5, inSec: 0, outSec: 5 }),
			],
		});
		const d = diffTimelines(a, b);
		expect(d.durationSec.a).toBe(5);
		expect(d.durationSec.b).toBe(10);
	});
	it("is order-independent (same clips, different array order → empty diff)", () => {
		const a = state({ clips: [clip({ id: "c1" }), clip({ id: "c2", startSec: 5 })] });
		const b = state({ clips: [clip({ id: "c2", startSec: 5 }), clip({ id: "c1" })] });
		const d = diffTimelines(a, b);
		expect(d.clips).toEqual({ added: [], removed: [], changed: [] });
	});
});

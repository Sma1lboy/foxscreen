// Why these tests matter: `diffClips` is what `apply --json` echoes so an agent
// re-inspects only touched ids instead of the whole timeline — a wrong diff
// silently sends it re-reading everything (context blow-up) or editing a stale
// clip. `foldCaptionGroups` must fold ONLY genuine caption runs (same track,
// contiguous) or it either hides real clips or fails to compress captions.
import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import { diffClips, foldCaptionGroups } from "./opsDelta";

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

function textClip(over: Partial<TimelineClip> = {}): TimelineClip {
	return clip({ kind: "text", assetId: "", sourcePath: "", name: "T", text: "hi", ...over });
}

describe("diffClips", () => {
	it("reports an added clip when after has a new id", () => {
		const a = clip({ id: "a" });
		const b = clip({ id: "b" });
		const c = clip({ id: "c" });
		expect(diffClips([a, b], [a, b, c])).toEqual({ added: ["c"], removed: [], changed: [] });
	});
	it("reports a removed clip when after drops an id", () => {
		const a = clip({ id: "a" });
		const b = clip({ id: "b" });
		expect(diffClips([a, b], [a])).toEqual({ added: [], removed: ["b"], changed: [] });
	});
	it("reports a changed clip when a field differs", () => {
		const before = clip({ id: "a", startSec: 3 });
		const after = clip({ id: "a", startSec: 5 });
		expect(diffClips([before], [after])).toEqual({ added: [], removed: [], changed: ["a"] });
	});
	it("does not report a clip that only moved array position", () => {
		const a = clip({ id: "a" });
		const b = clip({ id: "b" });
		expect(diffClips([a, b], [b, a])).toEqual({ added: [], removed: [], changed: [] });
	});
	it("split-shaped diff: original id changed + new id added", () => {
		const orig = clip({ id: "a", inSec: 0, outSec: 10 });
		const left = clip({ id: "a", inSec: 0, outSec: 4 });
		const right = clip({ id: "new-1", inSec: 4, outSec: 10, startSec: 4 });
		expect(diffClips([orig], [left, right])).toEqual({
			added: ["new-1"],
			removed: [],
			changed: ["a"],
		});
	});
	it("ignores field key order", () => {
		const before = { id: "a", startSec: 0, inSec: 0, outSec: 5 } as unknown as TimelineClip;
		const after = { outSec: 5, inSec: 0, id: "a", startSec: 0 } as unknown as TimelineClip;
		expect(diffClips([before], [after]).changed).toEqual([]);
	});
});

describe("foldCaptionGroups", () => {
	it("folds a run of contiguous same-track text clips into one group", () => {
		const run = [
			textClip({ id: "t1", startSec: 0, inSec: 0, outSec: 1, text: "one" }),
			textClip({ id: "t2", startSec: 1, inSec: 0, outSec: 1, text: "two" }),
			textClip({ id: "t3", startSec: 2, inSec: 0, outSec: 1, text: "three" }),
		];
		const { groups, ungrouped } = foldCaptionGroups(run, 0.5);
		expect(groups).toHaveLength(1);
		expect(groups[0]).toMatchObject({
			track: 0,
			count: 3,
			startSec: 0,
			endSec: 3,
			clipIds: ["t1", "t2", "t3"],
			textPreview: "one … three",
			sameStyle: true,
		});
		expect(ungrouped).toEqual([]);
	});
	it("does not fold text clips on different tracks together", () => {
		const clips = [
			textClip({ id: "t1", trackIndex: 1, startSec: 0, outSec: 1 }),
			textClip({ id: "t2", trackIndex: 2, startSec: 1, outSec: 1 }),
		];
		expect(foldCaptionGroups(clips, 0.5).groups).toEqual([]);
	});
	it("does not fold across a gap larger than gapSec", () => {
		const clips = [
			textClip({ id: "t1", startSec: 0, outSec: 1 }),
			textClip({ id: "t2", startSec: 5, outSec: 1 }),
		];
		expect(foldCaptionGroups(clips, 0.5).groups).toEqual([]);
	});
	it("leaves a lone text clip ungrouped", () => {
		const clips = [textClip({ id: "t1", startSec: 0, outSec: 1 })];
		const { groups, ungrouped } = foldCaptionGroups(clips, 0.5);
		expect(groups).toEqual([]);
		expect(ungrouped.map((c) => c.id)).toEqual(["t1"]);
	});
	it("never folds video/image clips", () => {
		const clips = [
			clip({ id: "v1", startSec: 0, outSec: 1 }),
			clip({ id: "v2", startSec: 1, outSec: 1 }),
		];
		const { groups, ungrouped } = foldCaptionGroups(clips, 0.5);
		expect(groups).toEqual([]);
		expect(ungrouped).toHaveLength(2);
	});
	it("sets sameStyle=false when a run mixes textStyle", () => {
		const run = [
			textClip({ id: "t1", startSec: 0, outSec: 1, textStyle: { color: "#fff" } }),
			textClip({ id: "t2", startSec: 1, outSec: 1, textStyle: { color: "#f00" } }),
		];
		const { groups } = foldCaptionGroups(run, 0.5);
		expect(groups[0]?.sameStyle).toBe(false);
	});
});

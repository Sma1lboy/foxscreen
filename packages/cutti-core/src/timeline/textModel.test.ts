import { describe, expect, it } from "vitest";
import { clipAtTime, type TimelineClip } from "./clipModel";
import { applyTimelineOps, TimelineOpError, type TimelineState } from "./ops";
import { activeTextClips, isTextClip, textStyleOf } from "./textModel";
import { DEFAULT_TRACKS } from "./trackModel";

function videoClip(over: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: "v1",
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
	return {
		id: "t1",
		kind: "text",
		assetId: "",
		name: "T: hi",
		sourcePath: "",
		trackIndex: 1,
		startSec: 1,
		inSec: 0,
		outSec: 2, // 2s duration → visible [1, 3)
		text: "hi",
		...over,
	};
}

const state = (clips: TimelineClip[]): TimelineState => ({
	clips,
	tracks: DEFAULT_TRACKS,
	transitions: [],
	markers: [],
});

describe("text clips", () => {
	it("textStyleOf fills defaults and sanitises bad values", () => {
		expect(textStyleOf(textClip())).toEqual({
			fontSize: 48,
			color: "#FFFFFF",
			backgroundColor: null,
			anchorV: "bottom",
			bold: false,
			italic: false,
			fontFamily: "sans-serif",
		});
		const styled = textStyleOf(
			textClip({ textStyle: { fontSize: -3, anchorV: "center", color: "#000" } }),
		);
		expect(styled.fontSize).toBe(48);
		expect(styled.anchorV).toBe("center");
		expect(styled.color).toBe("#000");
	});

	it("activeTextClips returns visible overlays sorted bottom lane first", () => {
		const a = textClip({ id: "a", trackIndex: 3, startSec: 0, outSec: 10 });
		const b = textClip({ id: "b", trackIndex: 1, startSec: 1, outSec: 2 });
		expect(activeTextClips([videoClip(), a, b], 1.5).map((c) => c.id)).toEqual(["b", "a"]);
		expect(activeTextClips([a, b], 3).map((c) => c.id)).toEqual(["a"]); // b ended at 3 (half-open)
	});

	it("text clips are invisible to video sequencing (clipAtTime)", () => {
		const clips = [videoClip(), textClip({ trackIndex: 0, startSec: 0, outSec: 10 })];
		expect(clipAtTime(clips, 1)?.id).toBe("v1");
		expect(clipAtTime([textClip({ trackIndex: 0 })], 1.5)).toBeNull();
		expect(isTextClip(textClip())).toBe(true);
		expect(isTextClip(videoClip())).toBe(false);
	});

	it("addText places an overlay on lane 1 by default; setClip edits text/style", () => {
		const { state: next, applied } = applyTimelineOps(
			state([videoClip()]),
			[
				{ op: "addText", text: "Hello world", startSec: 0.5, endSec: 2.5, id: "cap" },
				{ op: "setClip", clipId: "cap", patch: { textStyle: { fontSize: 64 }, posY: -40 } },
			],
			() => "gen",
		);
		const cap = next.clips.find((c) => c.id === "cap");
		expect(cap).toMatchObject({
			kind: "text",
			trackIndex: 1,
			startSec: 0.5,
			inSec: 0,
			outSec: 2,
			text: "Hello world",
			posY: -40,
		});
		expect(cap?.textStyle?.fontSize).toBe(64);
		expect(applied[0]).toContain("addText");
	});

	it("rejects text patches on video clips and empty text", () => {
		expect(() =>
			applyTimelineOps(state([videoClip()]), [
				{ op: "setClip", clipId: "v1", patch: { text: "nope" } },
			]),
		).toThrow(TimelineOpError);
		expect(() =>
			applyTimelineOps(state([videoClip()]), [{ op: "addText", text: "", startSec: 0, endSec: 1 }]),
		).toThrow(/non-empty text/);
	});
});

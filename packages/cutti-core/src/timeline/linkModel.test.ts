import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import { dissolveSingletons, isLinked, linkedClips, linkGroupIds, setLinkGroup } from "./linkModel";

// Why these tests matter: linking silently corrupts a project if group lookup
// mis-targets — an edit either ESCAPES the group (partner left behind → A/V
// desyncs) or LEAKS past it (unrelated clip moved). Every case pins one
// membership boundary the ops fan-out relies on.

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

describe("isLinked", () => {
	it("true only for a non-empty linkGroupId", () => {
		expect(isLinked(clip())).toBe(false);
		expect(isLinked(clip({ linkGroupId: "" }))).toBe(false);
		expect(isLinked(clip({ linkGroupId: "g1" }))).toBe(true);
	});
});

describe("linkedClips", () => {
	const clips = [
		clip({ id: "v", linkGroupId: "g1" }),
		clip({ id: "a", trackIndex: 1, linkGroupId: "g1" }),
		clip({ id: "solo" }),
		clip({ id: "other", linkGroupId: "g2" }),
		clip({ id: "other2", linkGroupId: "g2" }),
	];

	it("returns the whole group including the queried clip", () => {
		expect(linkedClips(clips, "v").map((c) => c.id)).toEqual(["v", "a"]);
	});

	it("returns just the clip when ungrouped", () => {
		expect(linkedClips(clips, "solo").map((c) => c.id)).toEqual(["solo"]);
	});

	it("returns [] for an unknown id", () => {
		expect(linkedClips(clips, "nope")).toEqual([]);
	});
});

describe("linkGroupIds", () => {
	it("distinct ids in first-seen order, ignoring empty/undefined", () => {
		const clips = [
			clip({ id: "1", linkGroupId: "g2" }),
			clip({ id: "2" }),
			clip({ id: "3", linkGroupId: "" }),
			clip({ id: "4", linkGroupId: "g1" }),
			clip({ id: "5", linkGroupId: "g2" }),
		];
		expect(linkGroupIds(clips)).toEqual(["g2", "g1"]);
	});
});

describe("setLinkGroup", () => {
	it("assigns a shared id to all listed clips, minting when omitted", () => {
		const clips = [clip({ id: "v" }), clip({ id: "a" }), clip({ id: "x" })];
		const next = setLinkGroup(clips, ["v", "a"], undefined, () => "grp-1");
		expect(next.find((c) => c.id === "v")?.linkGroupId).toBe("grp-1");
		expect(next.find((c) => c.id === "a")?.linkGroupId).toBe("grp-1");
		expect(next.find((c) => c.id === "x")?.linkGroupId).toBeUndefined();
	});

	it("null clears membership without leaving the key behind", () => {
		const clips = [clip({ id: "v", linkGroupId: "g1" }), clip({ id: "a", linkGroupId: "g1" })];
		const next = setLinkGroup(clips, ["v"], null);
		const v = next.find((c) => c.id === "v");
		expect(v && "linkGroupId" in v).toBe(false);
		expect(next.find((c) => c.id === "a")?.linkGroupId).toBe("g1");
	});

	it("re-homes a clip already in another group, leaving the old group's other members intact", () => {
		const clips = [
			clip({ id: "v", linkGroupId: "g1" }),
			clip({ id: "a", linkGroupId: "g1" }),
			clip({ id: "b" }),
		];
		const next = setLinkGroup(clips, ["a", "b"], "g2");
		expect(next.find((c) => c.id === "a")?.linkGroupId).toBe("g2");
		expect(next.find((c) => c.id === "b")?.linkGroupId).toBe("g2");
		expect(next.find((c) => c.id === "v")?.linkGroupId).toBe("g1"); // stranded — dissolveSingletons' job
	});
});

describe("dissolveSingletons", () => {
	it("clears a lone remaining member", () => {
		const clips = [clip({ id: "v", linkGroupId: "g1" }), clip({ id: "x" })];
		const next = dissolveSingletons(clips);
		const v = next.find((c) => c.id === "v");
		expect(v && "linkGroupId" in v).toBe(false);
	});

	it("leaves a 2-member group intact (and returns the same array when untouched)", () => {
		const clips = [clip({ id: "v", linkGroupId: "g1" }), clip({ id: "a", linkGroupId: "g1" })];
		expect(dissolveSingletons(clips)).toBe(clips);
	});
});

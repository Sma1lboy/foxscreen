import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import { makeTrack } from "./trackModel";
import { type ProjectFileIssue, validateProjectFile } from "./validateProjectFile";

// Why these tests matter: validateProjectFile is the single load-time gate in
// front of applyTimelineOps — every `edit` subcommand routes a project file
// through it. Each rejection branch asserts the MESSAGE (regex), not just the
// boolean, because the error text is the agent's only self-correction signal.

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

function project(over: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 2,
		editor: { zoomRegions: [], trimRegions: [] },
		timelineClips: [clip()],
		...over,
	};
}

const errors = (issues: ProjectFileIssue[]) => issues.filter((i) => i.severity === "error");
const warnings = (issues: ProjectFileIssue[]) => issues.filter((i) => i.severity === "warning");

describe("validateProjectFile — happy paths", () => {
	it("accepts a valid project and builds the normalized state", () => {
		const res = validateProjectFile(project({ tracks: [makeTrack(0)], transitions: [] }));
		expect(res.ok).toBe(true);
		expect(res.issues).toEqual([]);
		expect(res.state).toEqual({
			clips: [clip()],
			tracks: [makeTrack(0)],
			transitions: [],
			markers: [],
		});
	});

	it("derives tracks for a minimal project (no tracks key), no warnings", () => {
		const res = validateProjectFile(project());
		expect(res.ok).toBe(true);
		expect(res.issues).toEqual([]);
		expect(res.state?.tracks.length).toBeGreaterThan(0);
		expect(res.state?.tracks.every((t, k) => t.index === k)).toBe(true);
	});

	it("accepts an empty editor project (editor gate via editor key)", () => {
		const res = validateProjectFile({ editor: { zoomRegions: [] } });
		expect(res.ok).toBe(true);
		expect(res.state?.clips).toEqual([]);
	});
});

describe("validateProjectFile — clip errors", () => {
	it("rejects a non-object root", () => {
		for (const bad of [null, 42, "x", [1]]) {
			const res = validateProjectFile(bad);
			expect(res.ok).toBe(false);
			expect(res.state).toBeUndefined();
			expect(res.issues[0]?.message).toMatch(/not a JSON object/);
		}
	});

	it("rejects a non-editor project with the segment-project hint", () => {
		const res = validateProjectFile({ segments: [] });
		expect(res.ok).toBe(false);
		expect(res.issues[0]?.message).toMatch(/not a desktop editor project/);
		expect(res.issues[0]?.message).toMatch(/foxscreen inspect\/apply/);
	});

	it("rejects a non-array timelineClips", () => {
		const res = validateProjectFile(project({ timelineClips: {} }));
		expect(res.ok).toBe(false);
		expect(res.issues[0]).toMatchObject({ path: "timelineClips", severity: "error" });
		expect(res.issues[0]?.message).toMatch(/must be an array/);
	});

	it("names a missing required field", () => {
		const { outSec: _gone, ...rest } = clip();
		const res = validateProjectFile(project({ timelineClips: [rest] }));
		expect(res.ok).toBe(false);
		expect(res.issues[0]).toMatchObject({ path: "timelineClips[0]" });
		expect(res.issues[0]?.message).toMatch(/missing required field "outSec"/);
	});

	it("rejects outSec <= inSec with both values", () => {
		const res = validateProjectFile(project({ timelineClips: [clip({ inSec: 5, outSec: 2 })] }));
		expect(res.ok).toBe(false);
		expect(res.issues[0]).toMatchObject({ path: "timelineClips[0].outSec" });
		expect(res.issues[0]?.message).toMatch(/outSec \(2\) must be > inSec \(5\)/);
	});

	it("rejects a negative startSec", () => {
		const res = validateProjectFile(project({ timelineClips: [clip({ startSec: -1 })] }));
		expect(res.ok).toBe(false);
		expect(res.issues[0]?.message).toMatch(/startSec \(-1\) must be >= 0/);
	});

	it("rejects non-finite numbers", () => {
		const res = validateProjectFile(
			project({
				timelineClips: [clip({ outSec: Number.NaN, startSec: Number.POSITIVE_INFINITY })],
			}),
		);
		expect(res.ok).toBe(false);
		for (const issue of errors(res.issues)) {
			expect(issue.message).toMatch(/must be a finite number/);
		}
		expect(errors(res.issues)).toHaveLength(2);
	});

	it("rejects a non-integer / negative trackIndex", () => {
		const res = validateProjectFile(project({ timelineClips: [clip({ trackIndex: 1.5 })] }));
		expect(res.ok).toBe(false);
		expect(res.issues[0]?.message).toMatch(/trackIndex \(1.5\) must be a non-negative integer/);
	});

	it("rejects duplicate clip ids naming both indices", () => {
		const res = validateProjectFile(
			project({
				timelineClips: [clip(), clip({ startSec: 10 }), clip({ id: "c2", startSec: 20 })],
			}),
		);
		expect(res.ok).toBe(false);
		expect(res.issues[0]).toMatchObject({ path: "timelineClips[1].id" });
		expect(res.issues[0]?.message).toMatch(
			/duplicate clip id "c1" at timelineClips\[0\] and timelineClips\[1\]/,
		);
	});

	it("rejects an out-of-range speed", () => {
		const res = validateProjectFile(project({ timelineClips: [clip({ speed: 12 })] }));
		expect(res.ok).toBe(false);
		expect(res.issues[0]?.message).toMatch(/speed \(12\) out of range \[0.1, 10\]/);
	});

	it("rejects an unknown kind listing the valid set", () => {
		const res = validateProjectFile(
			project({ timelineClips: [clip({ kind: "sticker" as never })] }),
		);
		expect(res.ok).toBe(false);
		expect(res.issues[0]?.message).toMatch(
			/kind "sticker" unknown \(video, text, image, sequence\)/,
		);
	});

	it("rejects an unknown blendMode listing the valid set", () => {
		const res = validateProjectFile(
			project({ timelineClips: [clip({ blendMode: "glow" as never })] }),
		);
		expect(res.ok).toBe(false);
		expect(res.issues[0]?.message).toMatch(/blendMode "glow" unknown \(normal, multiply/);
	});

	it("rejects non-array tracks / transitions / markers", () => {
		for (const key of ["tracks", "transitions", "markers"]) {
			const res = validateProjectFile(project({ [key]: "nope" }));
			expect(res.ok).toBe(false);
			expect(res.issues[0]).toMatchObject({ path: key });
			expect(res.issues[0]?.message).toMatch(/must be an array/);
		}
	});
});

describe("validateProjectFile — warnings (never block)", () => {
	it("warns on a dangling transition but stays ok", () => {
		const res = validateProjectFile(
			project({
				tracks: [makeTrack(0)],
				transitions: [{ id: "t1", fromClipId: "c1", toClipId: "cX" }],
			}),
		);
		expect(res.ok).toBe(true);
		expect(res.state).toBeDefined();
		expect(warnings(res.issues)).toHaveLength(1);
		expect(res.issues[0]?.message).toMatch(/references missing clip id "cX"/);
	});

	it("warns on a clip trackIndex with no matching track (tracks present)", () => {
		const res = validateProjectFile(
			project({ tracks: [makeTrack(0)], timelineClips: [clip({ trackIndex: 4 })] }),
		);
		expect(res.ok).toBe(true);
		expect(res.issues[0]).toMatchObject({
			path: "timelineClips[0].trackIndex",
			severity: "warning",
		});
		expect(res.issues[0]?.message).toMatch(/trackIndex 4 has no matching track/);
	});

	it("does not warn about lanes when tracks are absent (derived)", () => {
		const res = validateProjectFile(project({ timelineClips: [clip({ trackIndex: 4 })] }));
		expect(res.ok).toBe(true);
		expect(res.issues).toEqual([]);
	});

	it("warns on non-contiguous track indices", () => {
		const res = validateProjectFile(project({ tracks: [makeTrack(0), makeTrack(2)] }));
		expect(res.ok).toBe(true);
		expect(res.issues[0]?.message).toMatch(/not contiguous 0\.\.1 \(got 0, 2\)/);
	});

	it("rejects duplicate clip ids inside a sequence child, naming the child path", () => {
		const res = validateProjectFile(
			project({
				sequences: {
					s1: {
						id: "s1",
						name: "S1",
						timelineClips: [clip({ id: "dup" }), clip({ id: "dup", startSec: 6 })],
						tracks: [],
						transitions: [],
					},
				},
			}),
		);
		expect(res.ok).toBe(false);
		expect(
			errors(res.issues).some(
				(i) =>
					i.path === "sequences[s1].timelineClips[1].id" &&
					/duplicate clip id "dup"/.test(i.message),
			),
		).toBe(true);
	});

	it("rejects a sequence cycle with the id path", () => {
		const res = validateProjectFile(
			project({
				sequences: {
					s1: {
						id: "s1",
						name: "S1",
						timelineClips: [
							clip({ id: "carrier", kind: "sequence", sequenceId: "s1", sourcePath: "" }),
						],
						tracks: [],
						transitions: [],
					},
				},
			}),
		);
		expect(res.ok).toBe(false);
		expect(errors(res.issues).some((i) => /cycle/.test(i.message))).toBe(true);
	});

	it("ok is false iff there is at least one error", () => {
		const clean = validateProjectFile(project());
		expect(clean.ok).toBe(true);
		const warned = validateProjectFile(
			project({
				tracks: [makeTrack(0)],
				transitions: [{ id: "t", fromClipId: "x", toClipId: "y" }],
			}),
		);
		expect(warned.ok).toBe(true);
		const broken = validateProjectFile(project({ timelineClips: [clip({ startSec: -1 })] }));
		expect(broken.ok).toBe(false);
	});
});

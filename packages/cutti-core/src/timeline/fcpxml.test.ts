import { describe, expect, it } from "vitest";
import type { TimelineClip } from "./clipModel";
import { timelineToFcpxml } from "./fcpxml";

function clip(over: Partial<TimelineClip> = {}): TimelineClip {
	return {
		id: "c1",
		assetId: "a1",
		name: "x.mp4",
		sourcePath: "/media/x.mp4",
		trackIndex: 0,
		startSec: 0,
		inSec: 0,
		outSec: 5,
		...over,
	};
}

describe("timelineToFcpxml", () => {
	it("emits assets, frame-aligned spine clips, and explicit gaps", () => {
		const { xml, warnings } = timelineToFcpxml(
			[
				clip({ id: "a", startSec: 0, inSec: 2, outSec: 4 }),
				clip({ id: "b", startSec: 3, inSec: 10, outSec: 11 }), // 1s gap before
			],
			{ fps: 30 },
		);
		expect(warnings).toEqual([]);
		expect(xml).toContain('src="file:///media/x.mp4"');
		expect(xml).toContain('frameDuration="1/30s"');
		expect(xml).toContain('offset="0s" start="60/30s" duration="60/30s"');
		expect(xml).toContain('<gap name="Gap" offset="60/30s" duration="30/30s"/>');
		expect(xml).toContain('offset="90/30s"');
	});

	it("carries speed as a linear timeMap and volume in dB", () => {
		const { xml } = timelineToFcpxml([clip({ inSec: 0, outSec: 4, speed: 2, volume: 0.5 })], {
			fps: 30,
		});
		expect(xml).toContain("<timeMap>");
		expect(xml).toContain('value="120/30s"'); // outSec 4 at the retime end
		expect(xml).toContain('duration="60/30s"'); // 4s source at 2x = 2s
		expect(xml).toContain('amount="-6.02dB"');
	});

	it("maps transform/crop and turns text clips into titles; warns on dropped looks", () => {
		const { xml, warnings } = timelineToFcpxml(
			[
				clip({ posX: 192, posY: 108, scale: 0.5, crop: { left: 0.25, right: 0.25 } }),
				clip({
					id: "t",
					kind: "text",
					sourcePath: "",
					trackIndex: 1,
					startSec: 1,
					inSec: 0,
					outSec: 2,
					text: "Hello <world>",
					name: "T: hello",
				}),
				clip({ id: "graded", startSec: 5, exposure: 10, flipH: true }),
			],
			{ fps: 30, width: 1920, height: 1080 },
		);
		expect(xml).toContain('<adjust-transform position="10.0000 -10.0000" scale="0.5000 0.5000"');
		expect(xml).toContain('<trim-rect left="25.0000"');
		expect(xml).toContain("<title ");
		expect(xml).toContain("Hello &lt;world&gt;");
		expect(warnings.some((w) => w.includes("flip"))).toBe(true);
		expect(warnings.some((w) => w.includes("colour grade"))).toBe(true);
	});

	it("a reversed clip emits a decreasing-value timeMap (time ascending, value descending)", () => {
		const { xml, warnings } = timelineToFcpxml([clip({ inSec: 0, outSec: 4, reversed: true })], {
			fps: 30,
		});
		expect(xml).toContain("<timeMap>");
		// first timept holds outSec (120/30s), last holds inSec (0s) → value DECREASES
		expect(xml).toContain('<timept time="0s" value="120/30s" interp="linear"/>');
		expect(xml).toContain('<timept time="120/30s" value="0s" interp="linear"/>');
		// `start` follows the first SHOWN frame (outSec for reversed), matching the map…
		expect(xml).toContain('start="120/30s"');
		// …and the best-effort retime is called out for import verification.
		expect(warnings.some((w) => w.includes("reversed"))).toBe(true);
	});
});

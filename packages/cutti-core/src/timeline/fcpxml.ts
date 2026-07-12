/**
 * FCPXML export — hand the clip timeline to DaVinci Resolve / Final Cut Pro.
 *
 * Pure string generation (node + browser safe): the timeline's video/audio
 * clips become `asset-clip`s on a spine (track 0), higher lanes become
 * connected clips (`lane` attributes), text clips become basic `title`s, and
 * per-clip speed becomes a linear `timeMap`. Transform (position/scale/
 * rotation) and crop map to `adjust-transform`/`adjust-crop`; colour grades
 * and effects are NOT carried (regrade in the target NLE).
 *
 * Times are rational seconds (`Ns/Ds`) on a fixed `1/fps` frame duration —
 * both Resolve and FCP require frame-aligned times, so seconds are rounded to
 * the nearest frame.
 */
import {
	clipCrop,
	clipDuration,
	clipReversed,
	clipSpeed,
	clipsTotalDuration,
	hasCrop,
	isImageClip,
	type TimelineClip,
} from "./clipModel";
import { isTextClip } from "./textModel";

export interface FcpxmlOptions {
	/** Sequence frame rate (default 30). */
	fps?: number;
	/** Output format dimensions (default 1920×1080). */
	width?: number;
	height?: number;
	/** Project name shown in the target NLE (default "foxscreen export"). */
	name?: string;
}

const esc = (s: string): string =>
	s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Rational frame-aligned time: seconds → "Nn/Ds" at 1/fps granularity. */
function rational(seconds: number, fps: number): string {
	const frames = Math.round(seconds * fps);
	return frames === 0 ? "0s" : `${frames}/${fps}s`;
}

/**
 * Serialise a clip timeline to an FCPXML 1.9 document. Returns the XML string
 * plus warnings for anything the format (or this writer) drops — colour
 * grades, effects, flips, non-default blend modes.
 */
export function timelineToFcpxml(
	clips: TimelineClip[],
	options: FcpxmlOptions = {},
): { xml: string; warnings: string[] } {
	const fps = options.fps && options.fps > 0 ? options.fps : 30;
	const width = options.width ?? 1920;
	const height = options.height ?? 1080;
	const name = options.name ?? "foxscreen export";
	const warnings: string[] = [];

	// Still images aren't emitted as FCPXML resources yet (they'd need an image
	// asset + video-clip, not a footage asset-clip) — drop them with a warning,
	// like text titles, rather than writing a broken video ref.
	const isFootage = (c: TimelineClip) => !isTextClip(c) && !isImageClip(c);
	if (clips.some(isImageClip)) {
		warnings.push("image/background clips are not carried to FCPXML (re-add them in the NLE)");
	}

	// Assets: one per distinct sourcePath among footage clips.
	const sources = [...new Set(clips.filter(isFootage).map((c) => c.sourcePath))];
	const assetIdOf = new Map(sources.map((src, i) => [src, `a${i + 1}`]));

	const assets = sources
		.map((src, i) => {
			// Duration is not knowable without probing; use the max outSec seen (safe upper bound).
			const maxOut = Math.max(
				...clips.filter((c) => isFootage(c) && c.sourcePath === src).map((c) => c.outSec),
			);
			return `    <asset id="a${i + 1}" name="${esc(src.split("/").pop() || src)}" src="file://${esc(
				src,
			)}" start="0s" duration="${rational(maxOut, fps)}" hasVideo="1" hasAudio="1"/>`;
		})
		.join("\n");

	// Spine = track 0 in start order; other av lanes connect to the spine clip
	// under them (lane = spineTrackIndexDelta); text clips become titles.
	const spineClips = clips
		.filter((c) => isFootage(c) && c.trackIndex === 0)
		.sort((a, b) => a.startSec - b.startSec);
	const connected = clips.filter((c) => isFootage(c) && c.trackIndex !== 0);
	const titles = clips.filter((c) => isTextClip(c));
	for (const t of titles) {
		if (t.textAnimation) {
			warnings.push(`text animation on ${t.id} not represented in FCPXML (GUI export only)`);
		}
	}

	const clipElement = (clip: TimelineClip, indent: string, laneAttr: string): string => {
		const speed = clipSpeed(clip);
		const dur = clipDuration(clip);
		const parts: string[] = [];
		// `start` names the source time of the FIRST shown frame in retimed clip
		// seconds — for a reversed clip that is outSec, keeping the attr consistent
		// with the decreasing timeMap below.
		const firstShownSec = clipReversed(clip) ? clip.outSec : clip.inSec;
		const attrs =
			`ref="${assetIdOf.get(clip.sourcePath)}" name="${esc(clip.name)}" ` +
			`offset="${rational(clip.startSec, fps)}" start="${rational(firstShownSec / speed, fps)}" ` +
			`duration="${rational(dur, fps)}"${laneAttr}`;
		// Inner adjustments
		const inner: string[] = [];
		if (
			clip.posX ||
			clip.posY ||
			(clip.scale !== undefined && clip.scale !== 1) ||
			clip.rotationDeg
		) {
			const px = (((clip.posX ?? 0) / width) * 100).toFixed(4);
			const py = ((-(clip.posY ?? 0) / height) * 100).toFixed(4); // FCP Y is up
			const sc = (clip.scale ?? 1).toFixed(4);
			const rot = (-(clip.rotationDeg ?? 0)).toFixed(4); // FCP rotation is CCW
			inner.push(
				`${indent}  <adjust-transform position="${px} ${py}" scale="${sc} ${sc}" rotation="${rot}"/>`,
			);
		}
		const crop = clipCrop(clip);
		if (hasCrop(crop)) {
			inner.push(
				`${indent}  <adjust-crop mode="trim"><trim-rect left="${(crop.left * 100).toFixed(4)}" ` +
					`right="${(crop.right * 100).toFixed(4)}" top="${(crop.top * 100).toFixed(4)}" ` +
					`bottom="${(crop.bottom * 100).toFixed(4)}"/></adjust-crop>`,
			);
		}
		if (clipReversed(clip)) {
			// Reverse retime: time ascends 0→dur while the source value DECREASES
			// outSec→inSec (Resolve/FCP read a decreasing timeMap as reverse play).
			inner.push(
				`${indent}  <timeMap>` +
					`<timept time="0s" value="${rational(clip.outSec, fps)}" interp="linear"/>` +
					`<timept time="${rational(dur, fps)}" value="${rational(clip.inSec, fps)}" interp="linear"/>` +
					`</timeMap>`,
			);
			warnings.push(
				`clip ${clip.id}: reversed exported as a decreasing timeMap — verify reverse playback after import`,
			);
		} else if (speed !== 1) {
			// Linear retime: source window [inSec, outSec] plays across `dur`.
			inner.push(
				`${indent}  <timeMap>` +
					`<timept time="0s" value="${rational(clip.inSec, fps)}" interp="linear"/>` +
					`<timept time="${rational(dur, fps)}" value="${rational(clip.outSec, fps)}" interp="linear"/>` +
					`</timeMap>`,
			);
		}
		if (clip.volume !== undefined && clip.volume !== 1) {
			const db = clip.volume <= 0 ? -96 : Math.max(-96, 20 * Math.log10(clip.volume));
			inner.push(`${indent}  <adjust-volume amount="${db.toFixed(2)}dB"/>`);
		}
		if (clip.flipH || clip.flipV) warnings.push(`clip ${clip.id}: flip not carried to FCPXML`);
		if (clip.exposure || clip.contrast || clip.saturation || clip.temperature) {
			warnings.push(`clip ${clip.id}: colour grade not carried to FCPXML (regrade in the NLE)`);
		}
		if (clip.blendMode && clip.blendMode !== "normal") {
			warnings.push(`clip ${clip.id}: blendMode "${clip.blendMode}" not carried to FCPXML`);
		}
		if (inner.length === 0) {
			parts.push(`${indent}<asset-clip ${attrs}/>`);
		} else {
			parts.push(`${indent}<asset-clip ${attrs}>`, ...inner, `${indent}</asset-clip>`);
		}
		return parts.join("\n");
	};

	const titleElement = (clip: TimelineClip, indent: string): string => {
		const dur = clipDuration(clip);
		return [
			`${indent}<title name="${esc(clip.name)}" lane="${Math.max(1, 4 - clip.trackIndex)}" ` +
				`offset="${rational(clip.startSec, fps)}" start="0s" duration="${rational(dur, fps)}">`,
			`${indent}  <text><text-style>${esc(clip.text ?? "")}</text-style></text>`,
			`${indent}</title>`,
		].join("\n");
	};

	// Build the spine with explicit gaps so offsets stay honest.
	const spineParts: string[] = [];
	let cursor = 0;
	for (const clip of spineClips) {
		if (clip.startSec - cursor > 1 / fps / 2) {
			spineParts.push(
				`          <gap name="Gap" offset="${rational(cursor, fps)}" duration="${rational(
					clip.startSec - cursor,
					fps,
				)}"/>`,
			);
		}
		spineParts.push(clipElement(clip, "          ", ""));
		cursor = Math.max(cursor, clip.startSec + clipDuration(clip));
	}
	for (const clip of connected) {
		spineParts.push(clipElement(clip, "          ", ` lane="${clip.trackIndex === 1 ? 1 : -1}"`));
	}
	for (const clip of titles) {
		spineParts.push(titleElement(clip, "          "));
	}

	const total = clipsTotalDuration(clips);
	const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.9">
  <resources>
    <format id="r1" name="FFVideoFormat" frameDuration="1/${fps}s" width="${width}" height="${height}"/>
${assets}
  </resources>
  <library>
    <event name="${esc(name)}">
      <project name="${esc(name)}">
        <sequence format="r1" duration="${rational(total, fps)}" tcStart="0s">
          <spine>
${spineParts.join("\n")}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
	return { xml, warnings };
}

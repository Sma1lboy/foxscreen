/**
 * Bridge from the segment engine to the clip timeline: converts a keep/cut
 * result (a flat {@link CuttiProject}, e.g. `runFirstCut(...).flat`) into
 * timeline clips + tracks, so a transcript-driven first cut lands as a normal
 * NLE project the GUI and `cutti edit` can keep refining.
 *
 * Each kept segment becomes one clip on track 0: the segment's source window
 * `[startSeconds, endSeconds]` maps to the clip's `[inSec, outSec]`, and clips
 * are laid back-to-back from t=0 (the composed order IS the timeline order).
 */
import type { CuttiProject, CuttiSegment } from "../types";
import { genClipId, type TimelineClip } from "./clipModel";
import { defaultTracksForClips, type TimelineTrack } from "./trackModel";

export interface TimelineFromFlatOptions {
	/** Absolute path of the source video the segments were cut from (drives playback). */
	sourcePath: string;
	/** Media-bin asset id the clips reference (default `"asset-1"`). */
	assetId?: string;
	/** Clip display name (default: `sourcePath` basename). */
	name?: string;
	makeId?: () => string;
}

export interface TimelineFromFlatResult {
	clips: TimelineClip[];
	tracks: TimelineTrack[];
	/** Lossy-conversion notes (speed ≠ 1×, hidden video, dropped empty segments). */
	warnings: string[];
}

/** The segments the composed cut is made of: the first video track's, in order. */
function primaryFlatSegments(flat: CuttiProject): CuttiSegment[] {
	const track = flat.tracks.find((t) => t.kind === "video") ?? flat.tracks[0];
	return track?.segments ?? [];
}

export function timelineFromFlat(
	flat: CuttiProject,
	opts: TimelineFromFlatOptions,
): TimelineFromFlatResult {
	const assetId = opts.assetId ?? "asset-1";
	const name = opts.name ?? (opts.sourcePath.split("/").pop() || opts.sourcePath);
	const makeId = opts.makeId ?? genClipId;

	const clips: TimelineClip[] = [];
	const warnings: string[] = [];
	let cursor = 0;

	primaryFlatSegments(flat).forEach((seg, i) => {
		const dur = seg.endSeconds - seg.startSeconds;
		if (!(dur > 0)) {
			warnings.push(`segment #${i} ("${seg.text}"): empty source window, dropped`);
			return;
		}
		if (seg.speedRate !== 1) {
			warnings.push(
				`segment #${i} ("${seg.text}"): speed ${seg.speedRate}x has no clip-timeline equivalent, placed at 1x`,
			);
		}
		if (seg.isVideoHidden) {
			warnings.push(`segment #${i} ("${seg.text}"): isVideoHidden not carried over`);
		}
		const clip: TimelineClip = {
			id: makeId(),
			assetId,
			name,
			sourcePath: opts.sourcePath,
			trackIndex: 0,
			startSec: cursor,
			inSec: seg.startSeconds,
			outSec: seg.endSeconds,
		};
		if (seg.volumeLevel !== undefined && seg.volumeLevel !== 1) {
			clip.volume = seg.volumeLevel;
		}
		clips.push(clip);
		cursor += dur;
	});

	return { clips, tracks: defaultTracksForClips(clips), warnings };
}

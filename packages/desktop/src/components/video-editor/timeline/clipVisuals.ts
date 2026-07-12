/**
 * Pure strip-slice math for timeline clip visuals (S3). Given the per-ASSET
 * filmstrip (frames extracted at a coarse interval) or the per-asset audio peaks,
 * work out which slice covers a clip's SOURCE window `[inSec, outSec)` and how to
 * lay it out across the clip's pixel width — speed/trim aware, so a trimmed or
 * sped-up clip shows exactly the frames/peaks it plays, not the whole asset.
 *
 * All logic here is DOM-free and deterministic so it can be unit-tested; the
 * React layer (ClipTimeline) only decodes media and paints the results.
 */

/** A single extracted filmstrip frame: its SOURCE timestamp + decoded image. */
export interface Filmstrip {
	/** Source duration the frames were sampled across, in seconds. */
	durationSec: number;
	/** SOURCE timestamps (ascending) each frame was captured at. */
	timesSec: number[];
	/** Decoded frame images, index-aligned with {@link timesSec}. */
	frames: CanvasImageSource[];
}

/** One tile to paint: which asset frame, and where it lands in the clip. */
export interface FilmstripTile {
	/** Index into {@link Filmstrip.frames}. */
	frameIndex: number;
	/** Left edge of the tile as a fraction [0,1] of the clip width. */
	xFrac: number;
	/** Tile width as a fraction (0,1] of the clip width. */
	wFrac: number;
}

/**
 * Coarse frame count to draw across a clip of the given PIXEL width. One frame
 * per ~`per` px, clamped so a sliver clip still gets a single frame and a very
 * wide clip doesn't spam tiles. Deterministic — drives the zoom "bucket" so the
 * offscreen canvas only re-renders when the tile count actually changes.
 */
export function tileCountForWidth(widthPx: number, per = 90, max = 24): number {
	if (!(widthPx > 0)) return 0;
	return Math.max(1, Math.min(max, Math.round(widthPx / per)));
}

/**
 * The nearest filmstrip frame index to a SOURCE time. Frames are sparse (coarse
 * interval), so a clip's window maps onto whichever captured frame sits closest —
 * a filmstrip approximates, it doesn't decode every displayed instant.
 */
function nearestFrameIndex(times: number[], sourceSec: number): number {
	if (times.length === 0) return -1;
	// times is ascending; linear scan is fine (coarse strips are short, ≤ ~40).
	let best = 0;
	let bestDist = Math.abs(times[0] - sourceSec);
	for (let i = 1; i < times.length; i++) {
		const d = Math.abs(times[i] - sourceSec);
		if (d < bestDist) {
			bestDist = d;
			best = i;
		}
	}
	return best;
}

/**
 * Lay out `tileCount` evenly-spaced tiles across a clip whose SOURCE window is
 * `[inSec, outSec)`, choosing for each tile the nearest captured frame. The
 * result is speed-agnostic on purpose: speed rescales the clip's TIMELINE width
 * (already reflected in `widthPx` → tileCount), while the SOURCE window it slices
 * is fixed — so passing the raw `[inSec, outSec)` is correct for any speed.
 *
 * Returns [] when there are no frames or an empty/inverted window (caller draws
 * the graphite fallback). Tiles tile the full width with no gaps.
 */
export function filmstripTiles(
	strip: Pick<Filmstrip, "timesSec">,
	inSec: number,
	outSec: number,
	tileCount: number,
): FilmstripTile[] {
	const times = strip.timesSec;
	if (times.length === 0 || tileCount <= 0) return [];
	const span = outSec - inSec;
	if (!(span > 0)) return [];
	const tiles: FilmstripTile[] = [];
	const wFrac = 1 / tileCount;
	for (let i = 0; i < tileCount; i++) {
		// Sample each tile at its CENTER source time so the picture reads as the
		// middle of that slice rather than its leading edge.
		const centerSrc = inSec + ((i + 0.5) / tileCount) * span;
		const frameIndex = nearestFrameIndex(times, centerSrc);
		if (frameIndex < 0) continue;
		tiles.push({ frameIndex, xFrac: i * wFrac, wFrac });
	}
	return tiles;
}

/**
 * Downsample the asset's full-length peaks (each in [0,1], sampled uniformly
 * across `assetDurationSec`) to `buckets` max-abs peaks covering ONLY the clip's
 * SOURCE window `[inSec, outSec)`. This is what makes a trimmed audio clip show
 * its own slice of the waveform instead of the whole file stretched to fit.
 *
 * Speed-independent for the same reason as {@link filmstripTiles}: the window is
 * in SOURCE seconds. Returns [] on a degenerate window / empty peaks.
 */
export function windowPeaks(
	peaks: number[],
	assetDurationSec: number,
	inSec: number,
	outSec: number,
	buckets: number,
): number[] {
	const n = peaks.length;
	if (n === 0 || buckets <= 0) return [];
	if (!(assetDurationSec > 0) || !(outSec > inSec)) return [];
	// Map the source window onto peak-array indices. Clamp to the array so a clip
	// whose window runs slightly past the decoded length degrades gracefully.
	const lo = Math.max(0, Math.min(n, (inSec / assetDurationSec) * n));
	const hi = Math.max(lo, Math.min(n, (outSec / assetDurationSec) * n));
	const windowLen = hi - lo;
	if (!(windowLen > 0)) return [];
	const out = new Array<number>(buckets);
	for (let b = 0; b < buckets; b++) {
		const start = lo + (b / buckets) * windowLen;
		const end = lo + ((b + 1) / buckets) * windowLen;
		const i0 = Math.floor(start);
		const i1 = Math.min(n - 1, Math.ceil(end) - 1);
		let peak = 0;
		for (let i = Math.max(0, i0); i <= i1; i++) {
			const v = peaks[i];
			if (v > peak) peak = v;
		}
		out[b] = peak;
	}
	return out;
}

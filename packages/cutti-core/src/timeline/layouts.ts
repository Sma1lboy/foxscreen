/**
 * Layout templates — the "don't make the agent hand-compute transforms" macro.
 *
 * A layout is named slots, each a rect in 0–1 canvas fractions. For every slot
 * we derive a ClipPatch (posX/posY/scale/crop) that places a clip's picture in
 * that region: `fit: "fill"` cover-crops the picture to the slot's aspect (no
 * stretch, symmetric crop) and `"fit"` letterboxes it whole.
 *
 * ponytail: the math assumes the clip's contain-fit picture spans the canvas —
 * i.e. source aspect ≈ canvas aspect. Sources with a very different aspect
 * land slightly loose in their slot; per-source aspect handling can be added
 * to layoutPatchForSlot when it matters.
 *
 * Stacking: the renderer draws higher track indexes first (track 0 on top),
 * so put the PIP `inset` clip on a LOWER track index than `main`.
 */
import { MIN_CLIP_SCALE } from "./clipModel";

/** The transform/crop patch a layout slot produces (subset of setClip's patch). */
export interface LayoutPatch {
	posX: number;
	posY: number;
	scale: number;
	rotationDeg: number;
	crop: { top: number; right: number; bottom: number; left: number } | null;
}

/** One slot region, 0–1 fractions of the canvas. */
export interface SlotRect {
	x: number;
	y: number;
	w: number;
	h: number;
}

const PIP_SIZE = 0.3;
const PIP_MARGIN = 0.04;
const pip = (x: number, y: number): SlotRect => ({ x, y, w: PIP_SIZE, h: PIP_SIZE });
const FULL: SlotRect = { x: 0, y: 0, w: 1, h: 1 };

/** The nine layout templates and their named slots. */
export const LAYOUT_TEMPLATES = {
	full: { main: FULL },
	side_by_side: {
		left: { x: 0, y: 0, w: 0.5, h: 1 },
		right: { x: 0.5, y: 0, w: 0.5, h: 1 },
	},
	top_bottom: {
		top: { x: 0, y: 0, w: 1, h: 0.5 },
		bottom: { x: 0, y: 0.5, w: 1, h: 0.5 },
	},
	pip_bottom_right: {
		main: FULL,
		inset: pip(1 - PIP_MARGIN - PIP_SIZE, 1 - PIP_MARGIN - PIP_SIZE),
	},
	pip_bottom_left: { main: FULL, inset: pip(PIP_MARGIN, 1 - PIP_MARGIN - PIP_SIZE) },
	pip_top_right: { main: FULL, inset: pip(1 - PIP_MARGIN - PIP_SIZE, PIP_MARGIN) },
	pip_top_left: { main: FULL, inset: pip(PIP_MARGIN, PIP_MARGIN) },
	grid_2x2: {
		top_left: { x: 0, y: 0, w: 0.5, h: 0.5 },
		top_right: { x: 0.5, y: 0, w: 0.5, h: 0.5 },
		bottom_left: { x: 0, y: 0.5, w: 0.5, h: 0.5 },
		bottom_right: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
	},
	main_sidebar: {
		main: { x: 0, y: 0, w: 0.7, h: 1 },
		sidebar: { x: 0.7, y: 0, w: 0.3, h: 1 },
	},
	three_up: {
		left: { x: 0, y: 0, w: 1 / 3, h: 1 },
		center: { x: 1 / 3, y: 0, w: 1 / 3, h: 1 },
		right: { x: 2 / 3, y: 0, w: 1 / 3, h: 1 },
	},
} as const;

export type LayoutName = keyof typeof LAYOUT_TEMPLATES;
export const LAYOUT_NAMES = Object.keys(LAYOUT_TEMPLATES) as LayoutName[];

export type LayoutFit = "fill" | "fit";

/**
 * The transform/crop patch that places a clip's picture into a slot.
 *
 * `fill` (default): scale = max(slot w, h) and symmetric crop trims the
 * picture to the slot's aspect — edge-to-edge with no stretch. `fit`:
 * scale = min(slot w, h), whole picture letterboxed inside the slot, crop
 * cleared. posX/posY are output-pixel offsets of the slot centre from the
 * canvas centre.
 */
export function layoutPatchForSlot(
	rect: SlotRect,
	canvas: { width: number; height: number },
	fit: LayoutFit = "fill",
): LayoutPatch {
	const posX = (rect.x + rect.w / 2 - 0.5) * canvas.width;
	const posY = (rect.y + rect.h / 2 - 0.5) * canvas.height;
	if (fit === "fit") {
		return {
			posX,
			posY,
			scale: Math.max(MIN_CLIP_SCALE, Math.min(rect.w, rect.h)),
			crop: null,
			rotationDeg: 0,
		};
	}
	const scale = Math.max(MIN_CLIP_SCALE, Math.max(rect.w, rect.h));
	const keepW = rect.w / scale; // fraction of the picture that survives horizontally
	const keepH = rect.h / scale;
	const lr = Math.max(0, (1 - keepW) / 2);
	const tb = Math.max(0, (1 - keepH) / 2);
	return {
		posX,
		posY,
		scale,
		rotationDeg: 0,
		crop: lr > 1e-9 || tb > 1e-9 ? { left: lr, right: lr, top: tb, bottom: tb } : null,
	};
}

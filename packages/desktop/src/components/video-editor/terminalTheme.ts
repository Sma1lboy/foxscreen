import type { ITheme } from "@xterm/xterm";

/**
 * Parse an shadcn CSS-variable value ("H S% L%" triple, e.g. "16 70% 50%")
 * into a "#rrggbb" hex string. Returns null when the value is empty or not a
 * recognisable HSL triple (so callers keep their fallback).
 */
export function hslTripleToHex(triple: string): string | null {
	const m = triple.trim().match(/^([\d.]+)\s+([\d.]+)%\s+([\d.]+)%$/);
	if (!m) return null;
	const h = Number(m[1]);
	const s = Number(m[2]) / 100;
	const l = Number(m[3]) / 100;
	if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l)) return null;

	const c = (1 - Math.abs(2 * l - 1)) * s;
	const hp = (((h % 360) + 360) % 360) / 60;
	const x = c * (1 - Math.abs((hp % 2) - 1));
	let r = 0;
	let g = 0;
	let b = 0;
	if (hp < 1) [r, g, b] = [c, x, 0];
	else if (hp < 2) [r, g, b] = [x, c, 0];
	else if (hp < 3) [r, g, b] = [0, c, x];
	else if (hp < 4) [r, g, b] = [0, x, c];
	else if (hp < 5) [r, g, b] = [x, 0, c];
	else [r, g, b] = [c, 0, x];
	const m2 = l - c / 2;
	const to255 = (v: number) =>
		Math.round((v + m2) * 255)
			.toString(16)
			.padStart(2, "0");
	return `#${to255(r)}${to255(g)}${to255(b)}`;
}

/**
 * Derive an xterm theme from the app's CSS variables resolved on `el`. The
 * terminal follows the app's light/dark palette instead of a hardcoded one.
 * Each var missing / unparseable falls back to a sane default so the terminal
 * is always readable.
 */
export function terminalThemeFromCss(el: Element): ITheme {
	const cs = getComputedStyle(el);
	const pick = (name: string, fallback: string) =>
		hslTripleToHex(cs.getPropertyValue(name)) ?? fallback;
	return {
		background: pick("--card", "#0a0a0a"),
		foreground: pick("--foreground", "#e4e4e7"),
		cursor: pick("--primary", "#cc785c"),
		cursorAccent: pick("--card", "#0a0a0a"),
		selectionBackground: pick("--accent", "#3f3f46"),
	} satisfies ITheme;
}

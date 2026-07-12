import { stat } from "@tauri-apps/plugin-fs";
import { useCallback, useEffect, useRef } from "react";
import { isTauri } from "@/lib/tauri/electronApiShim";

const POLL_MS = 1500;

interface ProjectFileWatcher {
	/** Call right after the editor writes the file itself, so the next poll
	 *  re-baselines to the just-saved mtime instead of firing onExternalChange. */
	markSelfWrite: () => void;
}

/**
 * Poll the loaded project file's mtime; when it changes on disk from something
 * other than the editor (e.g. the agent's `foxscreen edit` in the dock
 * terminal), fire `onExternalChange`. Self-writes are suppressed via
 * `markSelfWrite()` (the parent calls it after saving). No-ops outside Tauri.
 *
 * ponytail: 1.5s mtime poll, not an fs watch — one dependency-free timer,
 * upgrade to a Tauri fs watcher if sub-second latency ever matters.
 */
export function useProjectFileWatcher(
	path: string | null,
	onExternalChange: () => void,
): ProjectFileWatcher {
	// Last mtime we've acknowledged (from load, prior poll, or a self-write).
	const seenRef = useRef<number | null>(null);
	// When true, adopt the next observed mtime as the baseline without firing.
	const rebaselineRef = useRef(false);
	const onChangeRef = useRef(onExternalChange);
	onChangeRef.current = onExternalChange;
	const pathRef = useRef(path);
	pathRef.current = path;

	const markSelfWrite = useCallback(() => {
		// Capture the just-saved mtime IMMEDIATELY instead of only flagging the
		// next poll tick — a bare flag would swallow an agent write landing in
		// the save→poll gap. The flag stays as a fallback until the stat lands.
		rebaselineRef.current = true;
		const p = pathRef.current;
		if (!p || !isTauri()) return;
		void stat(p)
			.then((info) => {
				if (pathRef.current !== p || !rebaselineRef.current) return;
				seenRef.current = info.mtime ? info.mtime.getTime() : 0;
				rebaselineRef.current = false;
			})
			.catch(() => {
				// keep the flag; the next poll re-baselines
			});
	}, []);

	useEffect(() => {
		// New path (or cleared): reset baseline so the first poll just records it.
		seenRef.current = null;
		rebaselineRef.current = false;
		if (!path || !isTauri()) return;

		let cancelled = false;
		const tick = async () => {
			try {
				const info = await stat(path);
				const mtime = info.mtime ? info.mtime.getTime() : 0;
				if (cancelled) return;
				if (seenRef.current === null || rebaselineRef.current) {
					// First observation or a self-write: adopt silently.
					seenRef.current = mtime;
					rebaselineRef.current = false;
					return;
				}
				if (mtime > seenRef.current) {
					seenRef.current = mtime;
					onChangeRef.current();
				}
			} catch {
				// File momentarily missing (mid-write / moved); ignore this tick.
			}
		};
		const timer = setInterval(tick, POLL_MS);
		void tick();
		return () => {
			cancelled = true;
			clearInterval(timer);
		};
	}, [path]);

	return { markSelfWrite };
}

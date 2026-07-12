import {
	type CaptionSegment,
	clipDuration,
	computeWordLiveness,
	fillerWordSet,
	matchesFillerWords,
	parseCaptions,
	segmentSourceRanges,
	sourceRangesToTimeline,
	type TimelineClip,
} from "@foxscreen/cutti-core/timeline";
import { FileText, Loader2, Scissors, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { isTauri } from "@/lib/tauri/electronApiShim";
import { cn } from "@/lib/utils";

/**
 * Descript-style transcript panel. Renders the project's transcript.json
 * sidecar as word-level spans: cut words (no longer on the timeline) show grey +
 * struck-through, filler-word matches get a subtle warn tint, the current
 * selection highlights. Selecting words (click / shift-range) and deleting maps
 * their SOURCE spans to TIMELINE ranges (core `sourceRangesToTimeline`) and asks
 * the host to remove them with ONE atomic `rippleDeleteRanges` (one undo step).
 *
 * All heavy logic is pure core (parse / filler match / liveness / source→
 * timeline); this component only holds selection + IO. Reading the sidecar uses
 * the Tauri fs plugin, guarded by `isTauri()` so it degrades to an inline
 * "terminal/Tauri only" note under headless dev.
 */

/** Timeline ranges to remove; returns an error message (i18n'd by caller) or null on success. */
export type RemoveRangesFn = (timelineRanges: Array<[number, number]>) => string | null;

export interface TranscriptPanelProps {
	/** Current timeline clips (drives source resolution + word liveness). */
	clips: TimelineClip[];
	/** Absolute path of the loaded project file, or null (drives sidecar lookup). */
	projectPath: string | null;
	/** Apply one atomic rippleDeleteRanges through the host's history channel. */
	onRemoveRanges: RemoveRangesFn;
}

/** `/a/b/project.foxscreen` → `/a/b/transcript.json` (sibling sidecar). */
function transcriptSidecarPath(projectPath: string): string {
	const i = Math.max(projectPath.lastIndexOf("/"), projectPath.lastIndexOf("\\"));
	const dir = i >= 0 ? projectPath.slice(0, i + 1) : "";
	return `${dir}transcript.json`;
}

/**
 * Distinct source paths on the timeline, heaviest (most timeline seconds)
 * first — the default pick on a multi-source project (the voice track
 * dominates a talking-head + music edit). Words must always map against ONE
 * source: an unscoped lookup would ripple-delete unrelated footage/music.
 */
function distinctSources(clips: TimelineClip[]): Array<{ path: string; weightSec: number }> {
	const weights = new Map<string, number>();
	for (const c of clips) {
		if (!c.sourcePath || c.kind === "text" || c.kind === "image" || c.kind === "sequence") continue;
		weights.set(c.sourcePath, (weights.get(c.sourcePath) ?? 0) + clipDuration(c));
	}
	return [...weights.entries()]
		.map(([path, weightSec]) => ({ path, weightSec }))
		.sort((a, b) => b.weightSec - a.weightSec);
}

const basename = (p: string): string => p.split(/[\\/]/).pop() ?? p;

function formatDuration(sec: number): string {
	if (!Number.isFinite(sec) || sec <= 0) return "0:00";
	const m = Math.floor(sec / 60);
	const s = Math.floor(sec % 60);
	return `${m}:${String(s).padStart(2, "0")}`;
}

export function TranscriptPanel({ clips, projectPath, onRemoveRanges }: TranscriptPanelProps) {
	const t = useScopedT("editor");
	const [segments, setSegments] = useState<CaptionSegment[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [selected, setSelected] = useState<Set<number>>(() => new Set());
	const [, setAnchor] = useState<number | null>(null);

	const sources = useMemo(() => distinctSources(clips), [clips]);
	const [pickedSource, setPickedSource] = useState<string | null>(null);
	// Always scope to ONE source: the user's pick when still present, else the
	// heaviest. Only an empty timeline yields null (nothing to map anyway).
	const sourcePath = useMemo(() => {
		if (pickedSource && sources.some((s) => s.path === pickedSource)) return pickedSource;
		return sources[0]?.path ?? null;
	}, [pickedSource, sources]);

	const loadTranscript = useCallback(async () => {
		if (!projectPath) return;
		if (!isTauri()) {
			setError(t("transcript.tauriOnly"));
			return;
		}
		setLoading(true);
		setError(null);
		try {
			const { exists, readTextFile } = await import("@tauri-apps/plugin-fs");
			const path = transcriptSidecarPath(projectPath);
			if (!(await exists(path))) {
				setSegments(null);
				setError(null); // empty state (no sidecar yet) — guided below
				return;
			}
			const parsed = parseCaptions(await readTextFile(path), path);
			setSegments(parsed);
			setSelected(new Set());
			setAnchor(null);
		} catch (e) {
			setSegments(null);
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setLoading(false);
		}
	}, [projectPath, t]);

	// Auto-load once per project; re-load when the project path changes.
	useEffect(() => {
		void loadTranscript();
	}, [loadTranscript]);

	// Word survival + filler flags — one batched pass, recomputed only when the
	// clips or transcript change (NOT per render / per selection).
	const liveness = useMemo(
		() => (segments ? computeWordLiveness(clips, segments, sourcePath ?? undefined) : []),
		[clips, segments, sourcePath],
	);
	const fillers = useMemo(() => fillerWordSet(), []);
	const fillerFlags = useMemo(
		() => (segments ? segments.map((s) => matchesFillerWords(s.text, fillers)) : []),
		[segments, fillers],
	);

	const liveCount = useMemo(() => liveness.filter(Boolean).length, [liveness]);
	// Cut-aware, matching the live word count: the summed spans of SURVIVING
	// words (a footer pairing live words with the raw file length reads wrong
	// after the first deletion).
	const liveDuration = useMemo(() => {
		if (!segments) return 0;
		let total = 0;
		for (let i = 0; i < segments.length; i++) {
			if (liveness[i]) total += Math.max(0, segments[i].endSec - segments[i].startSec);
		}
		return total;
	}, [segments, liveness]);

	const toggleWord = useCallback((index: number, shift: boolean) => {
		setSelected((prev) => {
			const next = new Set(prev);
			if (shift) {
				setAnchor((a) => {
					const from = a ?? index;
					const lo = Math.min(from, index);
					const hi = Math.max(from, index);
					for (let i = lo; i <= hi; i++) next.add(i);
					return from;
				});
			} else {
				if (next.has(index) && next.size === 1) next.delete(index);
				else {
					next.clear();
					next.add(index);
				}
				setAnchor(index);
			}
			return next;
		});
	}, []);

	const removeIndices = useCallback(
		(indices: Iterable<number>) => {
			if (!segments) return;
			const sourceRanges = segmentSourceRanges(segments, indices);
			if (sourceRanges.length === 0) return;
			const timelineRanges = sourceRangesToTimeline(clips, sourceRanges, sourcePath ?? undefined);
			if (timelineRanges.length === 0) {
				setError(t("transcript.alreadyCut"));
				return;
			}
			const opError = onRemoveRanges(timelineRanges);
			if (opError) {
				setError(opError);
				return;
			}
			setError(null);
			setSelected(new Set());
			setAnchor(null);
		},
		[segments, clips, sourcePath, onRemoveRanges, t],
	);

	const deleteSelected = useCallback(() => {
		if (selected.size > 0) removeIndices(selected);
	}, [selected, removeIndices]);

	// Zero-length (point) words can't produce a deletable range — keep them
	// visible but inert instead of teasing a click that reports "already cut".
	const deletable = useCallback(
		(i: number) =>
			Boolean(liveness[i]) && segments !== null && segments[i].endSec > segments[i].startSec,
		[liveness, segments],
	);

	const clearAllFillers = useCallback(() => {
		if (!segments) return;
		const indices: number[] = [];
		for (let i = 0; i < segments.length; i++) {
			if (fillerFlags[i] && deletable(i)) indices.push(i);
		}
		removeIndices(indices);
	}, [segments, fillerFlags, deletable, removeIndices]);

	const hasFillers = useMemo(
		() => fillerFlags.some((f, i) => f && deletable(i)),
		[fillerFlags, deletable],
	);

	// ── Empty / error states ────────────────────────────────────────────────
	if (!segments) {
		return (
			<div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
				<FileText className="h-8 w-8 text-muted-foreground/60" />
				<p className="text-sm font-medium text-foreground">{t("transcript.emptyTitle")}</p>
				<p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
					{error ?? t("transcript.emptyHint")}
				</p>
				{projectPath && (
					<button
						type="button"
						onClick={() => void loadTranscript()}
						disabled={loading}
						className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent disabled:opacity-50"
					>
						{loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
						{t("transcript.reload")}
					</button>
				)}
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
				{sources.length > 1 && (
					<select
						value={sourcePath ?? ""}
						onChange={(e) => setPickedSource(e.target.value)}
						title={t("transcript.sourceLabel")}
						aria-label={t("transcript.sourceLabel")}
						className="max-w-[150px] rounded-md border border-border bg-background px-1.5 py-1 text-[11px] text-foreground"
					>
						{sources.map((s) => (
							<option key={s.path} value={s.path}>
								{basename(s.path)}
							</option>
						))}
					</select>
				)}
				<button
					type="button"
					onClick={clearAllFillers}
					disabled={!hasFillers}
					className="inline-flex items-center gap-1.5 rounded-full border border-primary/25 bg-primary/10 px-2.5 py-1 text-[11px] font-semibold text-primary hover:bg-primary/20 disabled:cursor-not-allowed disabled:opacity-40"
				>
					<Sparkles className="h-3 w-3" />
					{t("transcript.clearFillers")}
				</button>
				<button
					type="button"
					onClick={deleteSelected}
					disabled={selected.size === 0}
					className="inline-flex items-center gap-1.5 rounded-full border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-accent disabled:cursor-not-allowed disabled:opacity-40"
				>
					<Scissors className="h-3 w-3" />
					{t("transcript.deleteSelected", { count: selected.size })}
				</button>
			</div>

			<div className="min-h-0 flex-1 overflow-y-auto custom-scrollbar px-3 py-3">
				<p className="text-[13px] leading-[1.9] text-foreground">
					{segments.map((seg, i) => {
						const live = liveness[i];
						const canDelete = deletable(i);
						const isSelected = selected.has(i);
						const text = seg.text.trim();
						if (!text) return null;
						return (
							<button
								key={`${i}-${seg.startSec}`}
								type="button"
								disabled={!canDelete}
								onClick={(e) => toggleWord(i, e.shiftKey)}
								className={cn(
									"mr-1 rounded px-0.5 align-baseline transition-colors",
									canDelete ? "cursor-pointer hover:bg-primary/10" : "cursor-default",
									!live && "text-muted-foreground/50 line-through",
									live && isSelected && "bg-primary/25 text-foreground",
									// Red pill — destructive semantics; terracotta stays
									// interaction/selection-only (v3 color rules).
									live && !isSelected && fillerFlags[i] && "bg-destructive/15 text-destructive",
								)}
							>
								{text}
							</button>
						);
					})}
				</p>
			</div>

			<div className="flex items-center justify-between border-t border-border px-3 py-2 font-mono text-[11px] text-muted-foreground">
				<span>
					{t("transcript.stats", { words: liveCount, duration: formatDuration(liveDuration) })}
				</span>
				{error && <span className="text-destructive">{error}</span>}
			</div>
		</div>
	);
}

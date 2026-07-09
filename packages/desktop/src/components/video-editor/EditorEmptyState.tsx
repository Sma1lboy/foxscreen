import { AlertCircle, FilePlus, Film, FolderOpen, Upload, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useScopedT } from "@/contexts/I18nContext";
import { getProjectFolder, parentDirectoryOf, saveUserPreferences } from "@/lib/userPreferences";
import { nativeBridgeClient } from "@/native";
import type { WorkspaceProjectEntry } from "@/native/client";

interface EditorEmptyStateProps {
	onVideoImported: (videoPath: string) => void;
	/** Called with the loaded project data; handles both button click and drag-drop */
	onProjectOpened: (project: unknown, path: string | null) => void;
	/** Create a blank project and enter the editor with no video source yet. */
	onNewProject: () => void;
}

type DropError = "unsupported-format" | "load-failed" | null;

export function EditorEmptyState({
	onVideoImported,
	onProjectOpened,
	onNewProject,
}: EditorEmptyStateProps) {
	const te = useScopedT("editor");
	const tc = useScopedT("common");
	const [isDraggingOver, setIsDraggingOver] = useState(false);
	// ~/foxscreen workspace listing → launcher cards (empty array = hidden).
	const [workspaceProjects, setWorkspaceProjects] = useState<WorkspaceProjectEntry[]>([]);
	useEffect(() => {
		let alive = true;
		nativeBridgeClient.project
			.listWorkspaceProjects()
			.then((res) => {
				if (!alive) return;
				if (res.success) setWorkspaceProjects(res.projects);
				else console.warn("[launcher] listWorkspaceProjects unsuccessful:", res);
			})
			.catch((e) => {
				// Launcher degrades to the plain empty state — but never silently.
				console.warn("[launcher] listWorkspaceProjects failed:", e);
			});
		return () => {
			alive = false;
		};
	}, []);
	const openWorkspaceProject = useCallback(
		async (entry: WorkspaceProjectEntry) => {
			const result = await nativeBridgeClient.project.loadProjectFileFromPath(entry.path);
			if (!result.success || !result.project) {
				setDropError("load-failed");
				return;
			}
			onProjectOpened(result.project, result.path ?? entry.path);
		},
		[onProjectOpened],
	);
	const fmtDuration = (sec: number) => {
		const m = Math.floor(sec / 60);
		const r = Math.round(sec % 60);
		return `${m}:${String(r).padStart(2, "0")}`;
	};
	const [dropError, setDropError] = useState<DropError>(null);
	// Freeze the last non-null error type so dialog content doesn't snap to the else-branch
	// during the closing animation (same pattern as UnsavedChangesDialog).
	const lastDropErrorRef = useRef<Exclude<DropError, null>>("unsupported-format");
	if (dropError !== null) {
		lastDropErrorRef.current = dropError;
	}

	const handleImportVideo = useCallback(async () => {
		const result = await window.electronAPI.openVideoFilePicker();
		if (result.canceled || !result.success || !result.path) return;

		const setResult = await nativeBridgeClient.project.setCurrentVideoPath(result.path);
		if (!setResult.success) return;

		onVideoImported(result.path);
	}, [onVideoImported]);

	const handleLoadProject = useCallback(async () => {
		const result = await nativeBridgeClient.project.loadProjectFile(getProjectFolder());
		if (result.canceled || !result.success || !result.project) return;
		if (result.path) {
			const folder = parentDirectoryOf(result.path);
			if (folder) {
				saveUserPreferences({ projectFolder: folder });
			}
		}
		onProjectOpened(result.project, result.path ?? null);
	}, [onProjectOpened]);

	const handleDragOver = useCallback((e: React.DragEvent) => {
		e.preventDefault();
		if (e.dataTransfer.items.length > 0) {
			setIsDraggingOver(true);
		}
	}, []);

	const handleDragLeave = useCallback((e: React.DragEvent) => {
		if (!e.currentTarget.contains(e.relatedTarget as Node)) {
			setIsDraggingOver(false);
		}
	}, []);

	const handleDrop = useCallback(
		async (e: React.DragEvent) => {
			e.preventDefault();
			setIsDraggingOver(false);

			const files = Array.from(e.dataTransfer.files);
			if (files.length === 0) return;

			const projectFile = files.find(
				(f) => f.name.endsWith(".foxscreen") || f.name.endsWith(".openscreen"),
			);
			if (!projectFile) {
				setDropError("unsupported-format");
				return;
			}

			// Use Electron's webUtils.getPathForFile; File.path was removed in Electron 32+
			let filePath: string;
			try {
				filePath = window.electronAPI.getPathForFile(projectFile);
			} catch {
				setDropError("load-failed");
				return;
			}
			if (!filePath) {
				setDropError("load-failed");
				return;
			}

			let result: Awaited<ReturnType<typeof window.electronAPI.loadProjectFileFromPath>>;
			try {
				result = await window.electronAPI.loadProjectFileFromPath(filePath);
			} catch {
				setDropError("load-failed");
				return;
			}
			if (!result.success || !result.project) {
				setDropError("load-failed");
				return;
			}

			onProjectOpened(result.project, result.path ?? null);
		},
		[onProjectOpened],
	);

	return (
		<div
			className="flex h-full w-full flex-col items-center justify-center bg-card"
			onDragOver={handleDragOver}
			onDragLeave={handleDragLeave}
			onDrop={handleDrop}
		>
			{/* Drop overlay */}
			{isDraggingOver && (
				<div className="pointer-events-none absolute inset-0 z-50 flex flex-col items-center justify-center rounded-xl border-2 border-dashed border-primary bg-primary/10">
					<Upload className="mb-3 h-10 w-10 text-primary" />
					<p className="text-base font-semibold text-primary">{te("emptyState.dropOverlay")}</p>
				</div>
			)}

			{/* Drop error dialog */}
			<Dialog open={dropError !== null} onOpenChange={(open) => !open && setDropError(null)}>
				<DialogContent className="bg-card border-border rounded-2xl max-w-sm p-6 gap-0">
					<DialogHeader className="mb-4">
						<div className="flex items-center gap-3">
							<img
								src="./foxscreen-logo.png"
								alt=""
								aria-hidden="true"
								className="w-9 h-9 rounded-xl flex-shrink-0"
							/>
							<DialogTitle className="text-base font-semibold text-foreground leading-tight">
								{lastDropErrorRef.current === "unsupported-format"
									? te("emptyState.dropErrors.unsupportedFormatTitle")
									: te("emptyState.dropErrors.couldNotOpenTitle")}
							</DialogTitle>
						</div>
					</DialogHeader>

					<div className="flex flex-col items-center gap-3 mb-6 text-center">
						<div className="flex items-center justify-center w-10 h-10 rounded-full bg-muted ring-1 ring-ring">
							<AlertCircle className="w-5 h-5 text-muted-foreground flex-shrink-0" />
						</div>
						<p className="text-sm text-muted-foreground leading-relaxed">
							{lastDropErrorRef.current === "unsupported-format"
								? te("emptyState.dropErrors.unsupportedFormatMessage")
								: te("emptyState.dropErrors.couldNotOpenMessage")}
						</p>
					</div>

					<button
						type="button"
						onClick={() => setDropError(null)}
						className="flex items-center justify-center gap-2 w-full px-4 py-2.5 rounded-lg bg-muted hover:bg-accent border border-border text-foreground/80 font-medium text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
					>
						<X className="w-4 h-4" />
						{tc("actions.close")}
					</button>
				</DialogContent>
			</Dialog>

			<div className="relative flex flex-col items-center gap-8 px-6 text-center">
				{/* Brand lockup — the v3 display wordmark (mockup: fox white + screen terracotta) */}
				<div className="flex items-center gap-4">
					<img
						src="./foxscreen-logo.png"
						alt=""
						aria-hidden="true"
						className="h-11 w-11 rounded-xl opacity-90"
					/>
					<span className="text-[44px] font-bold leading-none tracking-[-0.045em] text-foreground">
						fox<span className="text-primary">screen</span>
					</span>
				</div>

				<div className="flex flex-col gap-2">
					<h2 className="text-xl font-semibold text-foreground">{te("emptyState.title")}</h2>
					<p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
						{te("emptyState.description")}
					</p>
				</div>

				{/* Workspace projects (~/foxscreen) — the launcher grid */}
				{workspaceProjects.length > 0 && (
					<div className="w-full max-w-2xl text-left">
						<p className="mb-3 text-[11px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/80">
							{te("emptyState.workspaceTitle")}
							<span className="ml-2 font-mono normal-case tracking-normal text-muted-foreground/60">
								~/foxscreen
							</span>
						</p>
						<div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
							{workspaceProjects.slice(0, 6).map((proj) => (
								<button
									key={proj.path}
									type="button"
									onClick={() => void openWorkspaceProject(proj)}
									className="group overflow-hidden rounded-xl border border-border/60 bg-panel text-left transition-colors hover:border-border"
								>
									<div className="relative h-16 bg-background/60 p-2">
										{/* Mini-timeline: the project's real clip layout, one row per track. */}
										{proj.spans && proj.spans.length > 0 ? (
											<div className="flex h-full flex-col justify-center gap-[3px]">
												{Array.from(new Set(proj.spans.map((s) => s.track).sort((a, b) => a - b)))
													.slice(0, 3)
													.map((track) => (
														<div key={track} className="relative h-[9px]">
															{proj.spans
																?.filter((s) => s.track === track)
																.map((s, i) => (
																	<div
																		key={`${track}-${i}-${s.start}`}
																		className={`absolute inset-y-0 rounded-[2px] ${
																			s.kind === "text"
																				? "bg-[hsl(var(--textclip)/0.7)]"
																				: "bg-muted-foreground/40"
																		}`}
																		style={{
																			left: `${Math.max(0, Math.min(100, s.start * 100))}%`,
																			width: `${Math.max(1.5, (Math.min(1, s.end) - Math.max(0, s.start)) * 100)}%`,
																		}}
																	/>
																))}
														</div>
													))}
											</div>
										) : (
											<div className="flex h-full items-center justify-center">
												<Film className="h-5 w-5 text-muted-foreground/40" />
											</div>
										)}
										<span className="absolute bottom-1.5 right-1.5 rounded bg-background/70 px-1.5 py-0.5 font-mono text-[10px] text-foreground/90">
											{fmtDuration(proj.durationSec)}
										</span>
									</div>
									<div className="px-3 py-2.5">
										<div className="truncate text-[13px] font-semibold text-foreground">
											{proj.name}
										</div>
										<div className="mt-0.5 text-[11px] text-muted-foreground/80">
											{te("emptyState.clipsCount", { count: String(proj.clipCount) })} ·{" "}
											{new Date(proj.mtimeMs).toLocaleDateString()}
										</div>
									</div>
								</button>
							))}
						</div>
					</div>
				)}

				{/* Actions */}
				<div className="flex flex-col gap-3 w-full max-w-xs">
					<button
						type="button"
						onClick={handleImportVideo}
						className="flex items-center justify-center gap-2.5 w-full rounded-lg bg-[hsl(16_65%_51%)] px-4 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[hsl(16_65%_56%)] active:bg-[hsl(16_65%_47%)] outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
					>
						<Film className="h-4 w-4" />
						{te("emptyState.importVideoButton")}
					</button>
					<button
						type="button"
						onClick={handleLoadProject}
						className="flex items-center justify-center gap-2.5 w-full px-4 py-3 rounded-xl bg-muted hover:bg-accent border border-border text-foreground/80 font-medium text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
					>
						<FolderOpen className="h-4 w-4" />
						{te("emptyState.loadProjectButton")}
					</button>
					<button
						type="button"
						onClick={onNewProject}
						className="flex items-center justify-center gap-2.5 w-full px-4 py-2.5 rounded-xl text-muted-foreground hover:text-foreground hover:bg-accent font-medium text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
					>
						<FilePlus className="h-4 w-4" />
						{te("emptyState.newProjectButton")}
					</button>
				</div>

				<div className="flex flex-col items-center gap-2">
					<p className="text-xs text-muted-foreground/70">{te("emptyState.supportedFormats")}</p>
					<div className="flex items-center gap-1.5 text-xs text-muted-foreground/70 mt-4">
						<Upload className="h-3 w-3" />
						<span>{te("emptyState.dragDropHint")}</span>
					</div>
				</div>
			</div>
		</div>
	);
}

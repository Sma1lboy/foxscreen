import { PanelLeftClose, PanelLeftOpen, RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { isTauri } from "@/lib/tauri/electronApiShim";
import { cn } from "@/lib/utils";
import { ClaudeTerminal } from "./ClaudeTerminal";

const COLLAPSE_KEY = "foxscreen.agentDock.collapsed";

function readCollapsed(): boolean {
	if (typeof localStorage === "undefined") return false;
	return localStorage.getItem(COLLAPSE_KEY) === "1";
}

interface AgentDockProps {
	/** The open project's directory — the terminal session's cwd. Null when the
	 *  project has no on-disk path yet (unsaved); the terminal falls back to the
	 *  sandbox dir until saved. */
	projectDir: string | null;
}

/**
 * Flagship left dock (ChatCut 01b layout, v3 skin). Hosts the real pty
 * `claude` session (ClaudeTerminal) as its primary view so the agent + the
 * video-edit skill operate on the open project's files.
 *
 * The terminal stays MOUNTED across collapse (hidden via CSS, not unmounted)
 * so the session survives — collapsing the dock never kills the agent. An
 * explicit restart button spawns a fresh session; the pty is killed on unmount
 * (window close). Outside the Tauri shell it renders an i18n'd placeholder.
 */
export function AgentDock({ projectDir }: AgentDockProps) {
	const t = useScopedT("editor");
	const [collapsed, setCollapsed] = useState(readCollapsed);
	const [restartKey, setRestartKey] = useState(0);
	const tauri = isTauri();

	useEffect(() => {
		if (typeof localStorage !== "undefined") {
			localStorage.setItem(COLLAPSE_KEY, collapsed ? "1" : "0");
		}
	}, [collapsed]);

	const toggle = useCallback(() => setCollapsed((c) => !c), []);
	const restart = useCallback(() => setRestartKey((k) => k + 1), []);

	// Collapse hides via CSS — the aside (and the pty session inside it) stays
	// MOUNTED, so collapsing the dock never kills the agent. Only the collapsed
	// rail is conditional; ClaudeTerminal's ResizeObserver re-fits on expand.
	return (
		<>
			<div
				className={cn(
					"flex w-9 flex-none flex-col items-center border-r border-border bg-chrome py-2",
					!collapsed && "hidden",
				)}
			>
				<button
					type="button"
					title={t("agentDock.expand")}
					aria-label={t("agentDock.expand")}
					onClick={toggle}
					className="flex h-8 w-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
				>
					<PanelLeftOpen size={16} />
				</button>
			</div>
			<aside
				className={cn(
					"flex w-[360px] flex-none flex-col border-r border-border bg-chrome min-h-0",
					collapsed && "hidden",
				)}
			>
				<div className="flex h-9 flex-none items-center justify-between border-b border-border px-3">
					<span className="flex items-center gap-2 text-[12px] text-muted-foreground">
						<b className="font-semibold text-foreground">{t("agentDock.title")}</b>
						<span className="font-mono text-[11px]">{t("agentDock.skillHint")}</span>
					</span>
					<span className="flex items-center gap-0.5">
						<button
							type="button"
							title={t("agentDock.restart")}
							aria-label={t("agentDock.restart")}
							onClick={restart}
							disabled={!tauri}
							className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-40"
						>
							<RotateCw size={14} />
						</button>
						<button
							type="button"
							title={t("agentDock.collapse")}
							aria-label={t("agentDock.collapse")}
							onClick={toggle}
							className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<PanelLeftClose size={14} />
						</button>
					</span>
				</div>

				{/* Mount slots for other v4 slices' dock panels land here when their
			    wave4/* branches expose components; terminal is the primary view. */}
				<div className="min-h-0 flex-1 p-1.5">
					{tauri ? (
						<ClaudeTerminal cwd={projectDir ?? ""} restartKey={restartKey} />
					) : (
						<div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
							<p className="text-sm font-medium text-foreground">{t("agentDock.needsTauri")}</p>
							<p className="text-xs text-muted-foreground">{t("agentDock.needsTauriHint")}</p>
						</div>
					)}
				</div>
			</aside>
		</>
	);
}

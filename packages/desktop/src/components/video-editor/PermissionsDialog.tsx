import { Camera, Check, FolderOpen, MonitorUp, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useScopedT } from "@/contexts/I18nContext";
import { nativeBridgeClient } from "@/native";

/**
 * 权限面板 — surfaces every access the app depends on, with live status and a
 * retry action, so a denied permission (e.g. the workspace scan behind the
 * launcher) shows up HERE instead of dying silently in the console.
 */

type PermState = "granted" | "denied" | "unavailable" | "checking";

interface PermRow {
	key: "workspace" | "screen" | "camera";
	state: PermState;
	detail?: string;
}

export function PermissionsDialog({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	const td = useScopedT("dialogs");
	const [rows, setRows] = useState<PermRow[]>([
		{ key: "workspace", state: "checking" },
		{ key: "screen", state: "checking" },
		{ key: "camera", state: "checking" },
	]);

	const probe = useCallback(async () => {
		setRows((prev) => prev.map((r) => ({ ...r, state: "checking" as PermState })));
		// Workspace fs access: the same call the launcher makes.
		const workspace: PermRow = await nativeBridgeClient.project
			.listWorkspaceProjects()
			.then(
				(res): PermRow =>
					res.success
						? { key: "workspace", state: "granted", detail: res.workspaceDir }
						: { key: "workspace", state: "denied" },
			)
			.catch((): PermRow => ({ key: "workspace", state: "denied" }));
		// Screen / camera: honest status from the native layer (recording is
		// still stubbed on Tauri — reported as unavailable, not as denied).
		const screen: PermRow = await window.electronAPI
			.requestScreenAccess()
			.then(
				(res): PermRow => ({
					key: "screen",
					state: res.granted ? "granted" : res.status === "tauri-build" ? "unavailable" : "denied",
				}),
			)
			.catch((): PermRow => ({ key: "screen", state: "unavailable" }));
		const camera: PermRow = await window.electronAPI
			.requestCameraAccess()
			.then(
				(res): PermRow => ({
					key: "camera",
					state: res.granted ? "granted" : res.status === "tauri-build" ? "unavailable" : "denied",
				}),
			)
			.catch((): PermRow => ({ key: "camera", state: "unavailable" }));
		setRows([workspace, screen, camera]);
	}, []);

	useEffect(() => {
		if (open) void probe();
	}, [open, probe]);

	const META = {
		workspace: { icon: FolderOpen, label: td("permissions.workspace") },
		screen: { icon: MonitorUp, label: td("permissions.screen") },
		camera: { icon: Camera, label: td("permissions.camera") },
	} as const;

	const stateChip = (state: PermState) => {
		switch (state) {
			case "granted":
				return (
					<span className="flex items-center gap-1 rounded-full bg-[hsl(152_40%_55%/0.15)] px-2 py-0.5 text-[11px] font-medium text-[hsl(152_40%_55%)]">
						<Check className="h-3 w-3" /> {td("permissions.granted")}
					</span>
				);
			case "denied":
				return (
					<span className="flex items-center gap-1 rounded-full bg-destructive/15 px-2 py-0.5 text-[11px] font-medium text-destructive">
						<X className="h-3 w-3" /> {td("permissions.denied")}
					</span>
				);
			case "unavailable":
				return (
					<span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
						{td("permissions.unavailable")}
					</span>
				);
			default:
				return (
					<span className="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
						…
					</span>
				);
		}
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-md gap-0 rounded-2xl border-border bg-card p-6">
				<DialogHeader className="mb-4">
					<div className="flex items-center justify-between">
						<DialogTitle className="text-base font-semibold">{td("permissions.title")}</DialogTitle>
						<button
							type="button"
							onClick={() => void probe()}
							title={td("permissions.recheck")}
							aria-label={td("permissions.recheck")}
							className="flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
						>
							<RefreshCw className="h-3.5 w-3.5" />
						</button>
					</div>
				</DialogHeader>
				<p className="mb-4 text-[12.5px] leading-relaxed text-muted-foreground">
					{td("permissions.description")}
				</p>
				<div className="flex flex-col gap-2">
					{rows.map((row) => {
						const meta = META[row.key];
						const Icon = meta.icon;
						return (
							<div
								key={row.key}
								className="flex items-center gap-3 rounded-xl border border-border/60 bg-panel px-3.5 py-3"
							>
								<Icon className="h-4 w-4 shrink-0 text-muted-foreground" />
								<div className="min-w-0 flex-1">
									<div className="text-[13px] font-medium text-foreground">{meta.label}</div>
									{row.detail && (
										<div className="truncate font-mono text-[10.5px] text-muted-foreground/70">
											{row.detail}
										</div>
									)}
								</div>
								{stateChip(row.state)}
							</div>
						);
					})}
				</div>
			</DialogContent>
		</Dialog>
	);
}

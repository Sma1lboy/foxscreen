import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState } from "react";
import { useScopedT } from "@/contexts/I18nContext";
import { useTheme } from "@/contexts/ThemeContext";
import { terminalThemeFromCss } from "./terminalTheme";

interface PtyOutput {
	id: string;
	data: string;
}

interface ClaudeTerminalProps {
	/** Working dir for the `claude` session — the open project's directory so the
	 *  agent + video-edit skill operate on the right files. Empty = sandbox dir. */
	cwd?: string;
	/** Bump to spawn a fresh session (restart button). */
	restartKey?: number;
}

/**
 * Interactive terminal bound to a real PTY (Rust `portable-pty`) running an
 * isolated `claude` session. xterm.js front end; keystrokes/resize/output flow
 * over the `pty_*` Tauri commands and the `pty://output` / `pty://exit` events.
 *
 * Only functional under the Tauri shell (the `invoke`/`listen` calls resolve
 * there). A failed spawn (e.g. `claude` not installed) surfaces as an i18n'd
 * empty state with an install hint rather than a blank pane.
 */
export function ClaudeTerminal({ cwd = "", restartKey = 0 }: ClaudeTerminalProps) {
	const containerRef = useRef<HTMLDivElement>(null);
	const termRef = useRef<Terminal | null>(null);
	const { resolvedTheme } = useTheme();
	const t = useScopedT("editor");
	const [spawnError, setSpawnError] = useState<string | null>(null);

	// (Re)create the PTY session. Re-runs on cwd or restartKey change; theme is
	// applied separately below so a light/dark switch never kills the session.
	useEffect(() => {
		const container = containerRef.current;
		if (!container) return;
		void restartKey; // bumping this is the signal to spawn a fresh session

		setSpawnError(null);
		const id = `claude-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const term = new Terminal({
			fontFamily:
				'ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace',
			fontSize: 13,
			cursorBlink: true,
			theme: terminalThemeFromCss(container),
		});
		termRef.current = term;
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(container);
		fit.fit();

		let disposed = false;
		const unlisteners: UnlistenFn[] = [];

		const onData = term.onData((data) => {
			void invoke("pty_write", { id, data });
		});

		const resizeObserver = new ResizeObserver(() => {
			if (disposed) return;
			try {
				fit.fit();
				void invoke("pty_resize", { id, cols: term.cols, rows: term.rows });
			} catch {
				// container momentarily has no size; ignore
			}
		});
		resizeObserver.observe(container);

		// The pty runs a login SHELL and types `claude\r` into it (a login shell
		// carries the user's real PATH, which GUI apps don't inherit) — so a
		// missing `claude` binary never rejects pty_open. Sniff the first seconds
		// of output for the shell's not-found error instead, so the install-hint
		// state is actually reachable.
		const probeDeadline = Date.now() + 6000;
		let probeBuffer = "";
		const probeChunk = (data: string) => {
			if (probeBuffer.length > 8192 || Date.now() > probeDeadline) return;
			probeBuffer += data;
			if (/claude:?\s.*(command not found|not recognized|no such file)/i.test(probeBuffer)) {
				setSpawnError("claude: command not found");
			}
		};

		void (async () => {
			try {
				const unOutput = await listen<PtyOutput>("pty://output", (event) => {
					if (event.payload.id === id) {
						term.write(event.payload.data);
						probeChunk(event.payload.data);
					}
				});
				const unExit = await listen<PtyOutput>("pty://exit", (event) => {
					if (event.payload.id === id) {
						term.write("\r\n\x1b[2m[process exited]\x1b[0m\r\n");
						// The shell itself dying within the probe window = spawn failure
						// (the i18n'd headers carry the guidance; this is the raw detail).
						if (Date.now() <= probeDeadline) {
							setSpawnError("session exited during startup");
						}
					}
				});
				if (disposed) {
					unOutput();
					unExit();
					return;
				}
				unlisteners.push(unOutput, unExit);

				await invoke("pty_open", {
					id,
					cwd,
					command: [],
					cols: term.cols,
					rows: term.rows,
				});
				// Auto-launch an interactive Claude session in the project dir.
				await invoke("pty_write", { id, data: "claude\r" });
			} catch (e) {
				if (!disposed) setSpawnError(e instanceof Error ? e.message : String(e));
			}
		})();

		return () => {
			disposed = true;
			resizeObserver.disconnect();
			onData.dispose();
			for (const un of unlisteners) un();
			void invoke("pty_kill", { id });
			term.dispose();
			termRef.current = null;
		};
	}, [cwd, restartKey]);

	// Recolor the live terminal on app theme change without recreating the PTY.
	// resolvedTheme is the trigger (the .dark class + CSS vars have flipped by the
	// time this runs); colors are re-read from the DOM, not from the value itself.
	useEffect(() => {
		const term = termRef.current;
		const container = containerRef.current;
		if (!term || !container) return;
		void resolvedTheme;
		term.options.theme = terminalThemeFromCss(container);
	}, [resolvedTheme]);

	return (
		<div className="relative h-full w-full min-h-0">
			<div ref={containerRef} className="h-full w-full min-h-0 bg-card" />
			{spawnError && (
				<div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-card px-6 text-center">
					<p className="text-sm font-medium text-foreground">{t("agentDock.spawnFailed")}</p>
					<p className="text-xs text-muted-foreground">{t("agentDock.installHint")}</p>
					<code className="rounded bg-muted px-2 py-1 font-mono text-[11px] text-foreground">
						npm i -g @anthropic-ai/claude-code
					</code>
					<p className="mt-1 max-w-[280px] break-all font-mono text-[10px] text-muted-foreground/70">
						{spawnError}
					</p>
				</div>
			)}
		</div>
	);
}

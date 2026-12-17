import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Loader2Icon, WifiOffIcon } from "lucide-react";
import { Toaster, toast } from "sonner";
import { TooltipProvider } from "@herd/deer-flow-ui/ui/tooltip";
import { createBridgeClient, type ConnectionState } from "../protocol/client";
import { isRecord } from "../protocol/guards";
import { createStreamBatcher } from "../protocol/stream-batcher";
import { createCatalogRefresh, type CatalogRefresh } from "../protocol/catalog-refresh";
import {
	createInitialWebState,
	frameToast,
	frameType,
	reduceWebState,
	selectModelKey,
	selectWorkingText,
} from "../protocol/store";
import type { ServerFrame, WebState } from "../protocol/types";
import { ComposerDock, type SubmitMode } from "./ComposerDock";
import { ConversationView } from "./ConversationView";
import { InteractionInline } from "./InteractionInline";
import { SessionSidebar, SessionSidebarSheet } from "./SessionSidebar";
import { ChangesPanel } from "./ChangesPanel";
import { TodoInline } from "./TodoInline";
import { TopHeader } from "./TopHeader";
import { groupSessionsByProject, mergeInstanceSessions, seedOrderBook, type OrderBook } from "../lib/projects";
import {
	capabilitiesForSession,
	normalizeManagerInstance,
	instanceSessionState,
	type ManagerInstance,
} from "../lib/instance-capabilities";
import {
	createInitialChangesState,
	filterChangedArtifacts,
	openChangesPanel,
	closeChangesPanel,
	summarizeSubagents,
	type ChangesState,
} from "../lib/changes";

const THEME_KEY = "herd.omp-ui.theme";
const SIDEBAR_KEY = "herd.omp-ui.sidebar";

function readTheme(): "dark" | "light" {
	try {
		return localStorage.getItem(THEME_KEY) === "light" ? "light" : "dark";
	} catch {
		return "dark";
	}
}

function readSidebarOpen(): boolean {
	try {
		return localStorage.getItem(SIDEBAR_KEY) !== "false";
	} catch {
		return true;
	}
}

function toastLevel(level: string): "info" | "success" | "warning" | "error" {
	if (level === "success" || level === "warning" || level === "error") return level;
	return "info";
}

export function AppShell() {
	const client = useMemo(() => createBridgeClient(), []);
	const [state, setState] = useState<WebState>(createInitialWebState);
	const [connection, setConnection] = useState<ConnectionState>(client.state);
	const [sidebarOpen, setSidebarOpen] = useState<boolean>(readSidebarOpen);
	const [mobileSidebar, setMobileSidebar] = useState(false);
	const [changes, setChanges] = useState<ChangesState>(createInitialChangesState);
	const [tokenDraft, setTokenDraft] = useState("");
	const [tokenError, setTokenError] = useState<string | null>(null);
	const [theme, setTheme] = useState<"dark" | "light">(readTheme);
	const [refreshing, setRefreshing] = useState(false);
	const [catalogStale, setCatalogStale] = useState(false);
	const [instances, setInstances] = useState<ManagerInstance[]>([]);
	const [opening, setOpening] = useState<string | null>(null);
	const [submitSeq, setSubmitSeq] = useState(0);
	const openingRef = useRef<{
		id: string;
		previousId: string | null;
		previousInstanceId?: string;
		requestId?: string;
	} | null>(null);
	const lastToast = useRef<{ key: string; at: number } | null>(null);
	const socketHydrated = useRef(false);

	useEffect(() => {
		document.documentElement.classList.toggle("dark", theme === "dark");
		try {
			localStorage.setItem(THEME_KEY, theme);
		} catch {
			// Ignore storage refusal in private browsing.
		}
	}, [theme]);

	useEffect(() => {
		try {
			localStorage.setItem(SIDEBAR_KEY, sidebarOpen ? "true" : "false");
		} catch {
			// Ignore storage refusal.
		}
	}, [sidebarOpen]);

	useEffect(() => {
		const batcher = createStreamBatcher({
			flush: (frames) =>
				setState((current) =>
					frames.reduce<WebState>(
						(next, item) => reduceWebState(next, item as ServerFrame),
						current,
					),
				),
		});
		return client.subscribe((frame, next) => {
			setConnection((previous) => (previous === next ? previous : next));
			if (!frame || typeof frame !== "object") return;
			const serverFrame = frame as ServerFrame;
			const frameKind = typeof serverFrame.kind === "string" ? serverFrame.kind : "";
			const earlyType = frameType(serverFrame);
			if (
				earlyType === "transcript.delta" &&
				(frameKind === "text_delta" || frameKind === "thinking_delta")
			) {
				batcher.push(serverFrame as unknown as Record<string, unknown>);
				return;
			}
			batcher.flushNow();
			const notice = frameToast(serverFrame);
			if (notice) {
				const key = `${notice.level}:${notice.message}`;
				const now = Date.now();
				const duplicate = lastToast.current?.key === key && now - lastToast.current.at < 1500;
				if (!duplicate) {
					lastToast.current = { key, at: now };
					const level = toastLevel(notice.level);
					if (level === "success") toast.success(notice.message);
					else if (level === "warning") toast.warning(notice.message);
					else if (level === "error") toast.error(notice.message);
					else toast.message(notice.message);
				}
			}
			const type = earlyType;
			if (type === "manager.instances" && Array.isArray(serverFrame.instances)) {
				setInstances(
					serverFrame.instances
						.map(normalizeManagerInstance)
						.filter((item): item is ManagerInstance => item !== null),
				);
			}
			if (
				type === "command.pending" &&
				openingRef.current &&
				(serverFrame.command === "manager.select" ||
					serverFrame.command === "manager.open_session" ||
					serverFrame.command === "manager.new_session") &&
				typeof serverFrame.requestId === "string"
			) {
				openingRef.current.requestId = serverFrame.requestId;
			}
			if (type === "snapshot") {
				socketHydrated.current = true;
				const session = isRecord(serverFrame.session) ? serverFrame.session : null;
				if (
					!openingRef.current ||
					session?.id === openingRef.current.id ||
					(openingRef.current.id === "" &&
						typeof session?.id === "string" &&
						session.id !== openingRef.current.previousId)
				) {
					openingRef.current = null;
					setOpening(null);
				}
			}
			if (type === "command.result" && serverFrame.ok === false) {
				const operation = openingRef.current;
				if (operation && serverFrame.requestId === operation.requestId) {
					openingRef.current = null;
					setOpening(null);
					if (operation.previousId) {
						setState((current) =>
							reduceWebState(current, {
								type: "session.select",
								sessionId: operation.previousId,
							}),
						);
						if (operation.previousInstanceId) {
							client.sendCommand("manager.select", {
								instanceId: operation.previousInstanceId,
							});
						}
					}
				}
				toast.error(`操作失败：${String(serverFrame.message ?? serverFrame.code ?? "未知错误")}`);
			}
			if (type === "interaction.error" && typeof serverFrame.code === "string") {
				toast.error(`交互被拒绝：${serverFrame.code}`);
			}
			if (type === "client.error" && typeof serverFrame.code === "string") {
				toast.error(`命令被拒绝：${serverFrame.code}`);
			}
			setState((current) => reduceWebState(current, serverFrame));
		});
	}, [client]);

	useEffect(() => {
		if (!client.token) return;
		let cancelled = false;
		void client
			.fetchBootstrap()
			.then((bootstrap) => {
				if (cancelled || socketHydrated.current) return;
				const listed = bootstrap.instances;
				if (Array.isArray(listed)) {
					setInstances(
						listed
							.map(normalizeManagerInstance)
							.filter((item): item is ManagerInstance => item !== null),
					);
				}
			})
			.catch(() => {
				// WS snapshot is authoritative.
			});
		return () => {
			cancelled = true;
		};
	}, [client]);

	const capabilities = capabilitiesForSession(instances, state.liveSession.session?.id);

	// What the composer recalls with ArrowUp: the prompts already sent in this
	// conversation, oldest first. Derived, so a resumed session recalls its own
	// history instead of a browser-local list that starts empty.
	const promptHistory = useMemo(
		() =>
			state.messages
				.filter((message) => message.role === "user")
				.map((message) => message.text ?? "")
				.filter((text) => text.trim().length > 0),
		[state.messages],
	);

	const send = useCallback(
		(type: string, payload?: Record<string, unknown>) => {
			client.sendCommand(type, payload);
		},
		[client],
	);

	const openSession = useCallback(
		(id: string) => {
			if (id === state.liveSession.session?.id && !opening) return;
			const instance = instances.find((item) => item.session?.id === id);
			const previousId = state.liveSession.session?.id ?? null;
			openingRef.current = {
				id,
				previousId,
				previousInstanceId: instances.find((item) => item.session?.id === previousId)?.instanceId,
			};
			setOpening(id);
			setState((current) => reduceWebState(current, { type: "session.select", sessionId: id }));
			if (instance) client.sendCommand("manager.select", { instanceId: instance.instanceId });
			else client.sendCommand("manager.open_session", { sessionId: id });
		},
		[client, instances, opening, state.liveSession.session?.id],
	);

	const newSession = useCallback(
		(explicitCwd?: string) => {
			const previousId = state.liveSession.session?.id ?? null;
			const instance = instances.find((item) => item.session?.id === previousId);
			const cwd = explicitCwd || instance?.session?.cwd || instances[0]?.session?.cwd;
			if (!cwd) {
				toast.error("请先选择一个项目目录");
				return;
			}
			openingRef.current = { id: "", previousId, previousInstanceId: instance?.instanceId };
			setOpening("正在启动新会话");
			client.sendCommand("manager.new_session", { cwd });
		},
		[client, instances, state.liveSession.session?.id],
	);

	const catalogRef = useRef<CatalogRefresh | null>(null);
	useEffect(() => {
		const catalog = createCatalogRefresh({
			fetchSessions: () => client.fetchSessions(),
			apply: (sessions) =>
				setState((current) => reduceWebState(current, { type: "manager.sessions", sessions })),
			error: (reason) => toast.error(reason === "offline" ? "尚未连接管理器" : "刷新会话列表失败"),
			busy: setRefreshing,
			status: (status) => {
				if (status === "stale") setCatalogStale(true);
				else if (status === "ready") setCatalogStale(false);
			},
		});
		catalogRef.current = catalog;
		return () => {
			catalogRef.current = null;
			catalog.dispose();
		};
	}, [client]);

	const refreshSessions = useCallback(() => catalogRef.current?.refresh({ manual: true }), []);

	useEffect(() => {
		catalogRef.current?.handleConnection(connection, Boolean(client.token));
	}, [client, connection]);

	const respond = useCallback(
		(requestId: string, payload: Record<string, unknown>) => {
			send("interaction.respond", { requestId, ...payload });
		},
		[send],
	);

	const submit = useCallback(
		(
			text: string,
			mode: SubmitMode = "default",
			attachments: { name: string; mimeType: string; data: string }[] = [],
		) => {
			const clean = text.trim();
			if (!clean && !attachments.length) return Promise.reject(new Error("消息为空"));
			return client.submitCommand({ text: clean, mode, attachments }).then((res) => {
				setSubmitSeq((n) => n + 1);
				return res;
			});
		},
		[client],
	);

	const loadHistory = useCallback(
		async (before: string) => {
			const page = await client.requestHistory(before);
			return Array.isArray(page.messages) && page.messages.length > 0;
		},
		[client],
	);

	const fetchSubagentTranscript = useCallback(
		(file: string) => client.fetchSubagentTranscript(file),
		[client],
	);

	const handleDraft = useCallback((text: string) => send("composer.draft", { text }), [send]);
	const handleKeys = useCallback((data: string) => send("surface.keys", { data }), [send]);
	const handleAbort = useCallback(() => send("session.abort", {}), [send]);
	const handleModel = useCallback(
		(provider: string, modelId: string) => send("session.set_model", { provider, modelId }),
		[send],
	);
	const handleThinking = useCallback(
		(level: string) => send("session.set_thinking", { level }),
		[send],
	);
	const handleMode = useCallback(
		(mode: "plan" | "vibe", action: "enter" | "exit") =>
			send("session.set_mode", { mode, action }),
		[send],
	);

	const handleInspectArtifact = useCallback((path: string) => {
		setChanges((current) => openChangesPanel(current, path));
	}, []);

	const handleInspectSubagent = useCallback((_scopeId: string) => {
		setChanges((current) => openChangesPanel(current));
	}, []);

	useEffect(() => {
		const onClose = (event: Event) => {
			const sessionId = (event as CustomEvent<string>).detail;
			const instance = instances.find((item) => item.session?.id === sessionId);
			if (!instance) {
				toast.error("找不到该会话对应的 Herdchestra 实例");
				return;
			}
			send("manager.close_instance", { instanceId: instance.instanceId });
		};
		window.addEventListener("omp-ui:close-instance", onClose);
		return () => window.removeEventListener("omp-ui:close-instance", onClose);
	}, [instances, send]);

	const unlock = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const clean = tokenDraft.trim();
		if (!clean) {
			setTokenError("请输入 TUI /web 命令打印的 token。");
			return;
		}
		setTokenError(null);
		client.unlock(clean);
		setTokenDraft("");
	};

	const composerKeyRef = useRef<string>(state.liveSession.session?.id ?? "live");
	if (state.liveSession.session?.id) {
		composerKeyRef.current = state.liveSession.session.id;
	}
	const composerKey = composerKeyRef.current;

	if (!client.token || connection === "unauthorized") {
		return (
			<main className="bg-background text-foreground grid min-h-dvh place-items-center p-4">
				<form
					className="clearlooks-frame w-[min(30rem,94vw)] overflow-hidden"
					onSubmit={unlock}
				>
					<div className="clearlooks-bar flex items-center gap-2 border-b px-4 py-2.5">
						<span aria-hidden className="text-lg">
							🐘
						</span>
						<h1 className="text-sm font-semibold tracking-tight">解锁 Herdchestra</h1>
					</div>
					<div className="clearlooks-well p-5">
						<p className="text-muted-foreground text-sm">
							把 TUI 中 <code className="tool-chip">/web</code>{" "}
							打印的带 token URL 直接打开，或在这里粘贴 token。凭据仅保存在当前浏览器标签页。
						</p>
						<input
							className="clearlooks-input text-foreground mt-4 w-full px-3 py-1.5 text-sm outline-none"
							value={tokenDraft}
							onChange={(event) => setTokenDraft(event.target.value)}
							placeholder="粘贴访问 token"
							autoFocus
							aria-invalid={Boolean(tokenError)}
						/>
						{tokenError && (
							<p data-tone="red" className="clearlooks-subframe bot-surface mt-2 px-3 py-1.5 text-xs">
								{tokenError}
							</p>
						)}
						<div className="mt-4 flex items-center gap-2">
							<button
								type="submit"
								data-primary="true"
								className="clearlooks-btn h-8 px-4 text-xs font-medium"
							>
								进入
							</button>
							<span className="text-muted-foreground text-xs">
								{connection === "unauthorized"
									? "token 未通过校验或已失效"
									: "仅监听 127.0.0.1 本机回环"}
							</span>
						</div>
					</div>
				</form>
			</main>
		);
	}

	const disabled = Boolean(opening);
	// Catalog first, then whatever the live instances add: the catalog is the
	// only source that knows a session's date, and the instance only knows the
	// project it is running in.
	const sidebarState: WebState = {
		...state,
		sessions: mergeInstanceSessions(state.sessions, instances, state.liveSession.session),
	};

	const startingInstances = instances
		.filter((item) => instanceSessionState(item) === "starting")
		.map((item) => ({
			instanceId: item.instanceId,
			title: item.session?.title,
			cwd: item.session?.cwd,
		}));
	// An instance can be registered under an older file of the same
	// conversation (resuming a continued session forks a copy). The sidebar
	// shows one row per conversation, so the live dot belongs on that row.
	const liveIds = instances.flatMap((item) => {
		const id = item.session?.id;
		if (!id) return [];
		const owner = sidebarState.sessions.find(
			(session) => session.id === id || session.alternateIds?.includes(id),
		);
		return [owner?.id ?? id];
	});
	const orderRef = useRef<OrderBook>(new Map());
	const projects = useMemo(() => {
		// Freeze row order: opening a session appends to its jsonl, and an
		// mtime-ordered list would jump the clicked row (and its project) to the
		// top on every click.
		const order = seedOrderBook(orderRef.current, sidebarState.sessions);
		orderRef.current = order;
		return groupSessionsByProject(sidebarState.sessions, {
			liveIds,
			order,
			// A launching instance has no catalog session yet, but its project
			// must already be visible and looking busy.
			pendingCwds: instances.map((item) => item.session?.cwd),
		});
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [sidebarState.sessions, instances]);
	const listDirectories = useCallback(
		(path?: string) => client.fetchDirectories(path),
		[client],
	);
	const changedCount = filterChangedArtifacts(state.artifacts).length;
	const subSummary = summarizeSubagents(state.subagents);
	const connected = connection === "connected";
	const currentCwd = state.session?.cwd ?? state.liveSession.session?.cwd ?? null;

	return (
		<TooltipProvider>
			<div className="bg-background text-foreground flex h-dvh overflow-hidden">
				<SessionSidebar
					open={sidebarOpen}
					state={sidebarState}
					connection={connection}
					onOpen={(id) => void openSession(id)}
					onRefresh={() => void refreshSessions()}
					onNew={newSession}
					onCollapse={() => setSidebarOpen(false)}
					liveIds={liveIds}
					startingInstances={startingInstances}
					projects={projects}
					currentCwd={currentCwd}
					onListDirectories={listDirectories}
					refreshing={refreshing}
					catalogStale={catalogStale}
				/>
				<SessionSidebarSheet
					open={mobileSidebar}
					onOpenChange={setMobileSidebar}
					state={sidebarState}
					connection={connection}
					onOpen={(id) => void openSession(id)}
					onRefresh={() => void refreshSessions()}
					onNew={newSession}
					liveIds={liveIds}
					startingInstances={startingInstances}
					projects={projects}
					currentCwd={currentCwd}
					onListDirectories={listDirectories}
					refreshing={refreshing}
					catalogStale={catalogStale}
				/>
				<main className="flex min-h-0 min-w-0 flex-1 flex-col">
					<TopHeader
						state={state}
						connection={connection}
						theme={theme}
						sidebarOpen={sidebarOpen}
						changesOpen={changes.open}
						changedCount={changedCount}
						runningSubagents={subSummary.runningCount}
						onToggleSidebar={() => setSidebarOpen((open) => !open)}
						onToggleTheme={() => setTheme((current) => (current === "dark" ? "light" : "dark"))}
						onMenu={() => setMobileSidebar(true)}
						onToggleChanges={() =>
							setChanges((current) => (current.open ? closeChangesPanel(current) : openChangesPanel(current)))
						}
					/>
					{connection === "offline" && (
						<div
							data-tone="red"
							className="clearlooks-bar bot-surface flex items-center gap-2 border-b px-4 py-1.5 text-xs"
						>
							<WifiOffIcon className="size-3.5" />
							连接断开，正在自动重连；界面保留最后一帧状态。
						</div>
					)}

					<ConversationView
						key={`conversation:${composerKey}`}
						hasMoreHistory={Boolean(state.liveSession.history?.hasMore)}
						historyOldestId={state.liveSession.history?.oldestId ?? null}
						messages={state.messages}
						streamRev={state.streamRev ?? 0}
						streamDirtyFrom={state.streamDirtyFrom ?? 0}
						submitSeq={submitSeq}
						toolExecutions={state.toolExecutions}
						streaming={state.streaming}
						cwd={currentCwd}
						onLoadHistory={loadHistory}
						onInspectArtifact={handleInspectArtifact}
						onInspectSubagent={handleInspectSubagent}
							onOpenWorkbench={() => setChanges((current) => openChangesPanel(current))}
					/>
					<TodoInline phases={state.todoPhases} />
					<InteractionInline
						items={state.openInteractions}
						errors={state.interactionErrors}
						onRespond={respond}
						connected={connected}
					/>
					{opening && (
						<div
							data-tone="orange"
							className="clearlooks-bar bot-surface flex items-center gap-2 border-t px-4 py-1 text-xs"
						>
							<Loader2Icon className="size-3.5 animate-spin" />
							正在启动或连接会话…
						</div>
					)}
					{connection === "connecting" && !state.messages.length && (
						<div
							data-tone="orange"
							className="clearlooks-bar bot-surface flex items-center gap-2 border-t px-4 py-1 text-xs"
						>
							<Loader2Icon className="size-3.5 animate-spin" />
							正在连接 Herdchestra…
						</div>
					)}
					<ComposerDock
						key={`composer:${composerKey}`}
						draft={state.draft}
						models={state.models}
						modelKey={selectModelKey(state.model)}
						thinkingLevel={state.thinkingLevel}
						thinkingLevels={state.thinkingLevels}
						modes={state.modes}
						streaming={state.streaming}
						working={selectWorkingText(state)}
						disabled={disabled}
						connected={connected}
						hasPendingInteraction={state.openInteractions.length > 0}
						hasError={Object.keys(state.interactionErrors).length > 0}
						capabilities={capabilities}
						queue={state.queue}
						completion={state.completion}
						history={promptHistory}
						onKeys={handleKeys}
						onDraft={handleDraft}
						onSubmit={submit}
						onAbort={handleAbort}
						onModel={handleModel}
						onThinking={handleThinking}
						onMode={handleMode}
					/>
				</main>

				<ChangesPanel
					open={changes.open}
					onClose={() => setChanges((current) => closeChangesPanel(current))}
					state={changes}
					artifacts={state.artifacts}
					subagents={state.subagents}
					toolExecutions={state.toolExecutions}
					onSelectPath={(path) => setChanges((current) => ({ ...current, selectedPath: path }))}
					onFetchSubagentTranscript={fetchSubagentTranscript}
				/>
			</div>

			<Toaster theme={theme} position="top-right" richColors />
		</TooltipProvider>
	);
}

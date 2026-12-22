import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { WifiOffIcon } from "lucide-react";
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
import type {
	CompletionState,
	DraftState,
	ServerFrame,
	WebState,
} from "../protocol/types";
import { ComposerDock, type SubmitMode } from "./ComposerDock";
import { ConversationView } from "./ConversationView";
import { InteractionInline } from "./InteractionInline";
import { SessionSidebar, SessionSidebarSheet } from "./SessionSidebar";
import { SubagentView } from "./SubagentView";
import { TodoInline } from "./TodoInline";
import { TopHeader } from "./TopHeader";
import {
	capabilitiesForSession,
	normalizeManagerInstance,
	instanceSessionState,
	type ManagerInstance,
} from "../lib/instance-capabilities";
import { collectCandidateCwds, describeClientError } from "../lib/shell-view";

const THEME_KEY = "herd.omp-ui.theme";
const SIDEBAR_KEY = "herd.omp-ui.sidebar";

const EMPTY_SUBAGENT_DRAFT: DraftState = { rev: 0, text: "", origin: "tui" };
const EMPTY_QUEUE = { steering: [] as string[], followUp: [] as string[] };
const EMPTY_COMPLETION: CompletionState = {
	open: false,
	prefix: "",
	items: [],
	selectedIndex: -1,
	enterAccepts: false,
};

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
	const [pagerSlot, setPagerSlot] = useState<HTMLDivElement | null>(null);
	const [activeSubagentId, setActiveSubagentId] = useState<string | null>(null);
	const [subagentDrafts, setSubagentDrafts] = useState<Record<string, DraftState>>({});
	const requestedSubagents = useRef<Set<string>>(new Set());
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
		switched: boolean;
	} | null>(null);
	const openingRequests = useRef<Set<string>>(new Set());
	const lastToast = useRef<{ key: string; at: number } | null>(null);
	const lastCommandFailure = useRef<{ code: string | null; at: number } | null>(null);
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
				const echoedCommandFailure =
					notice.level === "error" &&
					lastCommandFailure.current !== null &&
					now - lastCommandFailure.current.at < 1500;
				if (!duplicate && !echoedCommandFailure) {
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
			if (type === "manager.instance_gone") {
				setActiveSubagentId(null);
				composerKeyRef.current = "live";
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
				openingRequests.current.add(serverFrame.requestId);
			}
			if (type === "session.select") {
				const operation = openingRef.current;
				const sessionId =
					typeof serverFrame.sessionId === "string" ? serverFrame.sessionId : null;
				if (operation && sessionId && sessionId !== operation.previousId) {
					operation.switched = true;
				}
				// The manager announces the target session before its barrier snapshot
				// arrives, and restores the previous session when that snapshot times out.
				// Applying this frame immediately would blank the visible conversation
				// before the new session has contents and blank it again on rollback.
				// Wait for the snapshot; the conversation stays intact until then.
				return;
			}
			if (type === "snapshot") {
				socketHydrated.current = true;
				const operation = openingRef.current;
				if (operation) {
					const session = isRecord(serverFrame.session) ? serverFrame.session : null;
					if (typeof session?.id === "string" && session.id !== operation.previousId) {
						operation.switched = true;
					}
					// A new session has no known id until the server assigns one, so its
					// snapshot cannot be attributed safely during rapid switching; the
					// matching command.result clears it once the barrier completes.
					if (operation.id !== "" && session?.id === operation.id) {
						openingRef.current = null;
						setOpening(null);
					}
				}
			}
			if (type === "command.result") {
				const requestId =
					typeof serverFrame.requestId === "string" ? serverFrame.requestId : null;
				const wasOpeningRequest =
					requestId !== null && openingRequests.current.delete(requestId);
				const operation = openingRef.current;
				const matchesCurrent =
					operation !== null && requestId !== null && operation.requestId === requestId;
				if (matchesCurrent && operation) {
					openingRef.current = null;
					setOpening(null);
					// Only a selection that actually reached the server needs a switch
					// back. Launch/preflight failures leave the current session untouched.
					if (serverFrame.ok === false && operation.switched && operation.previousId && client.state === "connected") {
						if (operation.previousInstanceId) {
							client.sendCommand("manager.select", {
								instanceId: operation.previousInstanceId,
							});
						} else {
							client.sendCommand("manager.open_session", {
								sessionId: operation.previousId,
							});
						}
					}
				}
				const staleOpeningFailure = wasOpeningRequest && !matchesCurrent;
				if (serverFrame.ok === false && !staleOpeningFailure) {
					const now = Date.now();
					const recentErrorToast =
						lastToast.current?.key.startsWith("error:") === true &&
						now - lastToast.current.at < 1500;
					if (!recentErrorToast) {
						lastCommandFailure.current = {
							code: typeof serverFrame.code === "string" ? serverFrame.code : null,
							at: now,
						};
						toast.error(
							describeClientError(
								typeof serverFrame.code === "string" ? serverFrame.code : null,
								typeof serverFrame.message === "string" ? serverFrame.message : null,
							),
						);
					}
				}
			}
			if (type === "interaction.error" && typeof serverFrame.code === "string") {
				const now = Date.now();
				const last = lastCommandFailure.current;
				const echoedCommandFailure =
					last !== null &&
					now - last.at < 1500 &&
					(last.code === null || last.code === serverFrame.code);
				if (!echoedCommandFailure) {
					toast.error(describeClientError(serverFrame.code));
				}
			}
			if (type === "client.error" && typeof serverFrame.code === "string") {
				toast.error(describeClientError(serverFrame.code));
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
	const connected = connection === "connected";
	const activeSubagent = activeSubagentId
		? state.subagents.find((run) => run.id === activeSubagentId) ?? null
		: null;
	const activeSubagentView = activeSubagent
		? state.subagentViews[activeSubagent.id]
		: undefined;
	const subagentSessionKey = state.liveSession.session?.id ?? "";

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
	const subagentPromptHistory = useMemo(() => {
		if (!activeSubagent || !activeSubagentView) return [];
		return activeSubagentView.messages
			.filter((message) => message.role === "user")
			.map((message) => message.text ?? "")
			.filter((text) => text.trim().length > 0);
	}, [activeSubagent, activeSubagentView]);

	const send = useCallback(
		(type: string, payload?: Record<string, unknown>) => {
			client.sendCommand(type, payload);
		},
		[client],
	);

	const requestSubagentOpen = useCallback(
		(subagentId: string) => {
			if (!subagentId) return;
			client.sendCommand("subagent.open", { subagentId });
		},
		[client],
	);

	useEffect(() => {
		if (!activeSubagentId || !connected) return;
		if (state.subagentViews[activeSubagentId]?.loaded) return;
		const key = `${subagentSessionKey}:${activeSubagentId}`;
		if (requestedSubagents.current.has(key)) return;
		requestedSubagents.current.add(key);
		requestSubagentOpen(activeSubagentId);
	}, [
		activeSubagentId,
		connected,
		requestSubagentOpen,
		state.subagentViews,
		subagentSessionKey,
	]);

	const retryActiveSubagent = useCallback(() => {
		if (!activeSubagentId) return;
		requestedSubagents.current.delete(`${subagentSessionKey}:${activeSubagentId}`);
		requestSubagentOpen(activeSubagentId);
	}, [activeSubagentId, requestSubagentOpen, subagentSessionKey]);

	const openSession = useCallback(
		(id: string) => {
			if (id === state.liveSession.session?.id && !opening) return;
			if (openingRef.current?.id === id) return;
			const instance = instances.find((item) => item.session?.id === id);
			const previousId = state.liveSession.session?.id ?? null;
			openingRef.current = {
				id,
				previousId,
				previousInstanceId: instances.find((item) => item.session?.id === previousId)?.instanceId,
				switched: false,
			};
			setOpening(id);
			if (instance) client.sendCommand("manager.select", { instanceId: instance.instanceId });
			else client.sendCommand("manager.open_session", { sessionId: id });
		},
		[client, instances, opening, state.liveSession.session?.id],
	);

	const newSession = useCallback(
		(explicitCwd?: string) => {
			if (openingRef.current?.id === "") return;
			const previousId = state.liveSession.session?.id ?? null;
			const instance = instances.find((item) => item.session?.id === previousId);
			const cwd = explicitCwd || instance?.session?.cwd || instances[0]?.session?.cwd;
			if (!cwd) {
				toast.error("当前没有可用的运行中项目目录；请先在终端启动一个 Herdchestra 会话");
				return;
			}
			openingRef.current = {
				id: "",
				previousId,
				previousInstanceId: instance?.instanceId,
				switched: false,
			};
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

	const handleDraft = useCallback((text: string) => send("composer.draft", { text }), [send]);
	const handleKeys = useCallback((data: string) => send("surface.keys", { data }), [send]);
	const handleAbort = useCallback(() => send("session.abort", {}), [send]);
	const handleSubagentDraft = useCallback(
		(text: string) => {
			if (!activeSubagentId) return;
			setSubagentDrafts((previous) => {
				const current = previous[activeSubagentId] ?? EMPTY_SUBAGENT_DRAFT;
				return {
					...previous,
					[activeSubagentId]: {
						...current,
						rev: current.rev + 1,
						text,
						origin: "web",
					},
				};
			});
		},
		[activeSubagentId],
	);
	const dispatchDraft = useCallback(
		(text: string) => {
			if (activeSubagentId) handleSubagentDraft(text);
			else handleDraft(text);
		},
		[activeSubagentId, handleDraft, handleSubagentDraft],
	);
	const dispatchSubmit = useCallback(
		(
			text: string,
			mode: SubmitMode = "default",
			attachments: { name: string; mimeType: string; data: string }[] = [],
		) => {
			if (activeSubagentId) {
				return client
					.submitSubagentCommand({ subagentId: activeSubagentId, text, mode, attachments })
					.then((res) => {
						setSubmitSeq((n) => n + 1);
						return res;
					});
			}
			return submit(text, mode, attachments);
		},
		[activeSubagentId, client, submit],
	);
	const dispatchAbort = useCallback(() => {
		if (activeSubagentId) {
			client.sendCommand("subagent.abort", { subagentId: activeSubagentId });
			return;
		}
		handleAbort();
	}, [activeSubagentId, client, handleAbort]);
	const ignore = useCallback(() => {}, []);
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
	const handleMoveDirectory = useCallback(
		(targetCwd: string) => submit(`/move ${targetCwd}`, "default"),
		[submit],
	);

	const handleInspectSubagent = useCallback(
		(scopeId: string) => {
			const runs = state.subagents;
			const match =
				runs.find((run) => run.id === scopeId) ??
				runs.find((run) => run.parentToolCallId === scopeId) ??
				[...runs].reverse().find((run) => run.agent === scopeId);
			if (match) {
				setActiveSubagentId(match.id);
				return;
			}
			toast.error("没有找到对应的子代理；请稍候重试。");
		},
		[state.subagents],
	);

	const quitManager = useCallback(() => {
		send("manager.quit", {});
	}, [send]);

	useEffect(() => {
		const onClose = (event: Event) => {
			const sessionId = (event as CustomEvent<string>).detail;
			const instance = instances.find((item) => item.session?.id === sessionId);
			if (!instance) {
				toast.error("找不到这个会话，可能已经结束；请刷新会话列表后重试。");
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
			setTokenError("请输入终端中运行 /web 后打印的访问 token。");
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
							在终端会话中输入 <code className="tool-chip">/web</code>，直接打开它打印的链接，
							或把链接中的 token 粘贴到下面。凭据仅保存在当前浏览器标签页。
						</p>
						<input
							className="clearlooks-input text-foreground mt-4 w-full px-3 py-1.5 text-sm outline-none"
							value={tokenDraft}
							onChange={(event) => setTokenDraft(event.target.value)}
							placeholder="粘贴访问 token（来自终端 /web 命令）"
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
									? "访问 token 无效或已过期，请在终端重新运行 /web 获取新链接"
									: "仅监听 127.0.0.1 本机回环"}
							</span>
						</div>
					</div>
				</form>
			</main>
		);
	}

	const disabled = Boolean(opening);
	const sidebarState = (() => {
		const seen = new Set<string>();
		const live = state.liveSession.session;
		if (live?.id) seen.add(live.id);
		const merged: typeof state.sessions = [];
		for (const item of instances) {
			const session = item.session;
			if (!session?.id || seen.has(session.id)) continue;
			seen.add(session.id);
			merged.push({ ...session, id: session.id });
		}
		for (const session of state.sessions) {
			if (!session.id || seen.has(session.id)) continue;
			seen.add(session.id);
			merged.push(session);
		}
		return { ...state, sessions: merged };
	})();

	const startingInstances = instances
		.filter((item) => instanceSessionState(item) === "starting")
		.map((item) => ({
			instanceId: item.instanceId,
			title: item.session?.title,
			cwd: item.session?.cwd,
		}));
	const liveIds = instances.flatMap((item) => (item.session?.id ? [item.session.id] : []));
	const availableCwds = instances
		.map((item) => item.session?.cwd)
		.filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
	const currentCwd = state.session?.cwd ?? state.liveSession.session?.cwd ?? null;
	const candidateCwds = collectCandidateCwds(currentCwd, [
		...availableCwds,
		...sidebarState.sessions.map((session) => session.cwd),
	]);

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
					onQuit={quitManager}
					liveIds={liveIds}
					startingInstances={startingInstances}
					availableCwds={availableCwds}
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
					availableCwds={availableCwds}
					refreshing={refreshing}
					catalogStale={catalogStale}
				/>
				<main className="flex min-h-0 min-w-0 flex-1 flex-col">
					<TopHeader
						state={state}
						theme={theme}
						sidebarOpen={sidebarOpen}
						subagents={state.subagents}
						activeSubagentId={activeSubagent?.id ?? null}
						showPagerSlot
						onPagerSlot={setPagerSlot}
						onSelectSubagent={setActiveSubagentId}
						onToggleSidebar={() => setSidebarOpen((open) => !open)}
						onToggleTheme={() => setTheme((current) => (current === "dark" ? "light" : "dark"))}
						onMenu={() => setMobileSidebar(true)}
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

					{activeSubagent ? (
						<SubagentView
							run={activeSubagent}
							view={activeSubagentView}
							cwd={currentCwd}
							connected={connected}
							pagerSlot={pagerSlot}
							onBackToMain={() => setActiveSubagentId(null)}
							onRetry={retryActiveSubagent}
							onInspectSubagent={handleInspectSubagent}
						/>
					) : (
						<>
							<ConversationView
								key={`conversation:${composerKey}`}
								hasMoreHistory={Boolean(state.liveSession.history?.hasMore)}
								historyOldestId={state.liveSession.history?.oldestId ?? null}
								earlierTurns={state.liveSession.history?.earlierTurns ?? 0}
								pagerSlot={pagerSlot}
								messages={state.messages}
								streamRev={state.streamRev ?? 0}
								streamDirtyFrom={state.streamDirtyFrom ?? 0}
								submitSeq={submitSeq}
								toolExecutions={state.toolExecutions}
								streaming={state.streaming}
								cwd={currentCwd}
								canAttachments={capabilities?.canAttachments === true}
								onLoadHistory={loadHistory}
								onInspectSubagent={handleInspectSubagent}
							/>
							<TodoInline phases={state.todoPhases} />
							<InteractionInline
								items={state.openInteractions}
								errors={state.interactionErrors}
								onRespond={respond}
								connected={connected}
								connection={connection}
							/>
						</>
					)}
					<ComposerDock
						key={`composer:${composerKey}:${activeSubagent?.id ?? "main"}`}
						draft={activeSubagent ? subagentDrafts[activeSubagent.id] ?? EMPTY_SUBAGENT_DRAFT : state.draft}
						models={state.models}
						modelKey={selectModelKey(state.model)}
						thinkingLevel={state.thinkingLevel}
						thinkingLevels={state.thinkingLevels}
						modes={state.modes}
						hideModelControls={Boolean(activeSubagent)}
						streaming={activeSubagent ? Boolean(activeSubagentView?.busy) : state.streaming}
						working={
							activeSubagent
								? activeSubagent.status === "running" || activeSubagentView?.busy
									? `${activeSubagent.agent || "子代理"}正在工作…`
									: null
									: selectWorkingText(state)
						}
						disabled={disabled}
						connected={connected}
						connection={connection}
						hasPendingInteraction={!activeSubagent && state.openInteractions.length > 0}
						hasError={!activeSubagent && Object.keys(state.interactionErrors).length > 0}
						capabilities={
							activeSubagent && capabilities
								? { ...capabilities, canCompose: true }
								: capabilities
						}
						queue={activeSubagent ? EMPTY_QUEUE : state.queue}
						completion={activeSubagent ? EMPTY_COMPLETION : state.completion}
						history={activeSubagent ? subagentPromptHistory : promptHistory}
						cwd={currentCwd}
						candidateCwds={candidateCwds}
						onKeys={activeSubagent ? ignore : handleKeys}
						onDraft={dispatchDraft}
						onSubmit={dispatchSubmit}
						onAbort={dispatchAbort}
						onModel={activeSubagent ? ignore : handleModel}
						onThinking={activeSubagent ? ignore : handleThinking}
						onMode={activeSubagent ? ignore : handleMode}
						onMoveDirectory={activeSubagent ? undefined : handleMoveDirectory}
					/>
				</main>
			</div>

			<Toaster theme={theme} position="top-right" richColors />
		</TooltipProvider>
	);
}

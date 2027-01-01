import { deletedProjects, type DeletedProject } from "./ProjectTrash";
import { readRecovered, saveRecovered, RecoveredDrafts } from "./RecoveredDrafts";
import { lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { readReloadView, saveReloadView } from "../lib/reload-view";
import type { BrowserSession } from "./BrowserLogin";
import { WifiOffIcon } from "lucide-react";
import { Toaster, toast } from "sonner";
import { TooltipProvider } from "@herd/deer-flow-ui/ui/tooltip";
import type { BridgeClient, ConnectionState } from "../protocol/client";
import { isRecord } from "../protocol/guards";
import { createStreamBatcher } from "../protocol/stream-batcher";
import { createCatalogRefresh, type CatalogRefresh } from "../protocol/catalog-refresh";
import {
	createInitialWebState,
	frameToast,
	frameType,
	reduceWebState,
	selectModelKey,
} from "../protocol/store";
import type {
	CompletionState,
	DraftState,
	ServerFrame,
	WebState,
} from "../protocol/types";
import { ComposerDock, type SubmitMode } from "./ComposerDock";
import { NativeSource, useNativeSource } from "./NativeSource";
import { SessionDirectoryDialog } from "./SessionDirectoryDialog";
import { ConversationView } from "./ConversationView";
import { InteractionInline } from "./InteractionInline";
import { busySessions, normalizeSessionList, syncSessionList, unreadMarkers, type Placement, type SessionList } from "../lib/session-list";
import { useGlobalSearch } from "./GlobalSearch";
import { DeleteDialog, trashItems, type TrashedSession } from "./SessionTrash";
import { SessionSidebar, SessionSidebarSheet } from "./SessionSidebar";
import { SubagentView } from "./SubagentView";
import { TodoInline } from "./TodoInline";
import { selectTurnProgress } from "../lib/turn-progress";
import { ProjectFolders } from "./ProjectFolders";
import { useProjectImport } from "./useProjectImport";
import { WorkspaceFiles } from "./WorkspaceFiles";
import { Deferred } from "./Deferred";
import { PreferencesProvider, useBrowserPreferences } from "../hooks/use-preferences";
import { applyNewSessionModel, modelTarget, type ModelTarget } from "../lib/new-session-model";
import { parseVisibility, visibleModels, type ModelVisibility } from "../lib/model-visibility";
import { useReplyAlerts } from "../hooks/use-reply-alerts";
import { normalizeFrame } from "../protocol/reducers/normalize";
import { useSidebarProjects } from "../hooks/use-sidebar-projects";
import { useAppearance } from "../hooks/use-appearance";
import { TopHeader } from "./TopHeader";
import {
	capabilitiesForSession,
	normalizeManagerInstance,
	instanceSessionState,
	type ManagerInstance,
} from "../lib/instance-capabilities";
import { describeClientError } from "../lib/shell-view";


const SIDEBAR_KEY = "herd.omp-ui.sidebar";
const PINNED_KEY = "herd.omp-ui.sidebar.pinnedOpen";

const EMPTY_SUBAGENT_DRAFT: DraftState = { rev: 0, text: "", origin: "tui" };
const EMPTY_QUEUE = { steering: [] as string[], followUp: [] as string[] };
const EMPTY_COMPLETION: CompletionState = {
	open: false,
	prefix: "",
	items: [],
	selectedIndex: -1,
	enterAccepts: false,
};

function useSidebarOpen(key: string) {
	const [open, setOpen] = useState(() => {
		try {
			return localStorage.getItem(key) !== "false";
		} catch {
			return true;
		}
	});
	useEffect(() => {
		try {
			localStorage.setItem(key, String(open));
		} catch {
			// Keep the in-memory choice when storage is unavailable.
		}
	}, [key, open]);
	return [open, setOpen] as const;
}

function toastLevel(level: string): "info" | "success" | "warning" | "error" {
	if (level === "success" || level === "warning" || level === "error") return level;
	return "info";
}

const NativeFilePanel = lazy(() => import("./NativeFilePanel"));
const SettingsCenter = lazy(() => import("./SettingsCenter"));

export default function Workbench({
	token, signOut, expired, onRemember, instances: initialInstances, client,
}: BrowserSession & { client: BridgeClient }) {
	const [state, setState] = useState<WebState>(createInitialWebState);
	const [progressSession, setProgressSession] = useState<string | null>(null);
	const showSteps = useRef<(() => void) | null>(null);
	const revealSteps = useCallback(() => showSteps.current?.(), []);
	const [connection, setConnection] = useState<ConnectionState>(client.state);
	const [reloadView] = useState(readReloadView);
	const savedDraft = useRef(reloadView);
	useEffect(() => { saveReloadView(null); }, []);
	const [visibility, setVisibility] = useState<ModelVisibility>();
	const choices = useMemo(() => visibleModels(state.models, visibility?.keys), [state.models, visibility]);
	const [projectTrash, setProjectTrash] = useState<DeletedProject[]>([]);
	const [recovered, setRecovered] = useState(readRecovered);
	const edits = useRef(new Map<string, string>());
	const rememberEdit = useCallback((id: string, text: string) => {
		if (text) edits.current.set(id, text);
		else edits.current.delete(id);
	}, []);
	useEffect(() => saveRecovered(recovered), [recovered]);
	const [trash, setTrash] = useState<TrashedSession[]>();
	const [deleting, setDeleting] = useState<string>();
	const [vacant, setVacant] = useState("");
	const [sessionList, setSessionList] = useState<SessionList>({ pinned: [], archived: [] });
	const markSession = useCallback(async (id: string, unread: boolean, revision?: string) => {
		try {
			await client.setUnread(id, unread, revision);
		} catch {
			toast.error("未能同步已读状态，请检查连接后重试。");
		}
	}, [client]);
	const [sidebarOpen, setSidebarOpen] = useSidebarOpen(SIDEBAR_KEY);
	const [pinnedOpen, setPinnedOpen] = useSidebarOpen(PINNED_KEY);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [mobileSidebar, setMobileSidebar] = useState(false);
	const [pagerSlot, setPagerSlot] = useState<HTMLDivElement | null>(null);
	const subagentSessionKey = state.liveSession.session?.id ?? "";
	const [selection, setSelection] = useState<{ session: string; id: string } | null>(null);
	const setActiveSubagentId = useCallback((id: string | null) => {
		setSelection(id ? { session: subagentSessionKey, id } : null);
	}, [subagentSessionKey]);
	const [subagentDrafts, setSubagentDrafts] = useState<Record<string, DraftState>>({});
	const requestedSubagents = useRef<Set<string>>(new Set());
	const appearance = useAppearance();
	const preferences = useBrowserPreferences();
	const modelKey = selectModelKey(state.model);
	const { onSnapshot, preview } = useReplyAlerts(preferences.value);
	const { theme } = appearance;
	const { native: nativeProjects, paths: projectCwds, open: openProject, refresh: refreshProjects, cancelSelection, management } = useSidebarProjects(token, connection === "connected");
	const [refreshing, setRefreshing] = useState(false);
	const [catalogStatus, setCatalogStatus] = useState<"idle" | "ready" | "stale">("idle");
	const catalogStale = catalogStatus === "stale";
	const [instances, setInstances] = useState<ManagerInstance[]>(() =>
		initialInstances.map(normalizeManagerInstance).filter((item): item is ManagerInstance => item !== null),
	);
	const [failedSelection, setFailedSelection] = useState<string | null>(null);
	const [opening, setOpening] = useState<string | null>(null);
	const [submitSeq, setSubmitSeq] = useState(0);
	const openingRef = useRef<{
		id: string;
		previousId: string | null;
		previousInstanceId?: string;
		manualRevision?: string;
		requestId?: string;
		switched: boolean;
		selectedId?: string;
		target?: ModelTarget;
		applying?: boolean;
	} | null>(null);
	const openingRequests = useRef<Set<string>>(new Set());
	const lastToast = useRef<{ key: string; at: number } | null>(null);
	const lastCommandFailure = useRef<{ code: string | null; at: number } | null>(null);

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
			if (next !== "connected") setProgressSession(null);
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
			if (type === "manager.projects_changed") {
				refreshProjects();
				return;
			}
			if (type === "manager.model_visibility") {
				const next = parseVisibility(serverFrame);
				if (next) setVisibility(next);
				return;
			}
			if (type === "manager.trash" && Array.isArray(serverFrame.items)) {
				const items = trashItems(serverFrame.items);
				const groups = deletedProjects(serverFrame.projects);
				const members = groups.flatMap(group => group.members);
				const copies: ReturnType<typeof readRecovered> = [];
				for (const { id, title } of [...members, ...items]) {
					const text = edits.current.get(id) || localDrafts.current.get(id) ||
						(savedDraft.current?.id === id ? savedDraft.current.draft?.text : undefined);
					if (savedDraft.current?.id === id) savedDraft.current = null;
					if (text) copies.push({ id, title, text });
					edits.current.delete(id);
					localDrafts.current.delete(id);
				}
				if (copies.length) setRecovered(current => [...current, ...copies]);
				setProjectTrash(groups);
				setTrash(items);
				setDeleting(id => items.some(item => item.id === id) ? undefined : id);
				if (items.length || members.length) {
					const hidden = new Set([...items, ...members].map(item => item.id));
					setState(current => current.liveSession.session?.id && hidden.has(current.liveSession.session.id)
						? { ...createInitialWebState(), sessions: current.sessions.filter(row => !hidden.has(row.id)) }
						: { ...current, sessions: current.sessions.filter(row => !hidden.has(row.id)) });
				}
				if (serverFrame.action) void catalogRef.current?.refresh();
				return;
			}
			if (type === "manager.session_list") {
				setSessionList({
					...normalizeSessionList({ pinned: serverFrame.pinned, archived: serverFrame.archived }),
					unread: unreadMarkers(serverFrame.unread),
				});
				return;
			}
			if (type === "manager.instances" && Array.isArray(serverFrame.instances)) {
				setInstances(
					serverFrame.instances
						.map(normalizeManagerInstance)
						.filter((item): item is ManagerInstance => item !== null),
				);
			}
			if (openingRef.current?.applying && (
				type === "manager.instance_gone" || type === "session.select" || type === "session.switched"
			)) {
				openingRef.current = null;
				setOpening(null);
			}
			if (type === "manager.instance_gone") {
				setVacant(typeof serverFrame.trashCwd === "string" ? serverFrame.trashCwd : "");
				setSelection(null);
				composerKeyRef.current = "live";
			}
			if (
				type === "command.pending" &&
				openingRef.current &&
				(serverFrame.command === "manager.select" ||
					serverFrame.command === "manager.preview_session" ||
					serverFrame.command === "manager.open_session" ||
					serverFrame.command === "manager.new_session") &&
				typeof serverFrame.requestId === "string"
			) {
				openingRef.current.requestId = serverFrame.requestId;
				openingRequests.current.add(serverFrame.requestId);
			}
			if (type === "session.select") {
				setVacant("");
				const operation = openingRef.current;
				const sessionId =
					typeof serverFrame.sessionId === "string" ? serverFrame.sessionId : null;
				if (operation && sessionId && sessionId !== operation.previousId) {
					operation.switched = true;
					operation.selectedId = sessionId;
				}
				// The manager announces the target session before its barrier snapshot
				// arrives, and restores the previous session when that snapshot times out.
				// Applying this frame immediately would blank the visible conversation
				// before the new session has contents and blank it again on rollback.
				// Wait for the snapshot; the conversation stays intact until then.
				return;
			}
			if (type === "snapshot") {
				const snapshot = normalizeFrame(serverFrame);
				setProgressSession(isRecord(snapshot.session) && typeof snapshot.session.id === "string" ? snapshot.session.id : null);
				onSnapshot(snapshot);
				const operation = openingRef.current;
				if (operation) {
					const session = isRecord(snapshot.session) ? snapshot.session : null;
					if (operation.applying && operation.target?.sessionId !== session?.id) {
						openingRef.current = null;
						setOpening(null);
					} else if (operation.id === "" && !operation.applying) {
						operation.target = modelTarget(snapshot, operation.selectedId);
					}
					if (typeof session?.id === "string" && session.id !== operation.previousId) {
						operation.switched = true;
					}
					// A new session has no known id until the server assigns one, so its
					// snapshot cannot be attributed safely during rapid switching; the
					// matching command.result clears it once the barrier completes.
					if (operation.id !== "" && session?.id === operation.id) {
						if (operation.manualRevision) void markSession(operation.id, false, operation.manualRevision);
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
					if (serverFrame.ok === false && operation.id) setFailedSelection(operation.id);
					const current = () => openingRef.current === operation;
					const finish = () => {
						if (!current()) return;
						openingRef.current = null;
						setOpening(null);
					};
					if (serverFrame.ok === true && operation.target) {
						operation.applying = true;
						operation.requestId = undefined;
						setOpening("正在应用新对话设置");
						void applyNewSessionModel(client, operation.target, current).catch(() => {
							// A rejected model command already surfaced its own error.
							if (current() && Date.now() - (lastCommandFailure.current?.at ?? 0) > 1500) {
								toast.warning("未能确认新对话设置，请在发送前检查模型和运行模式。");
							}
						}).finally(finish);
					} else {
						finish();
					}
					// Only a selection that actually reached the server needs a switch
					// back. Launch/preflight failures leave the current session untouched.
					if (serverFrame.ok === false && operation.switched && operation.previousId && client.state === "connected") {
						if (operation.previousInstanceId) {
							client.sendCommand("manager.select", {
								instanceId: operation.previousInstanceId,
							});
						} else {
							client.sendCommand("manager.preview_session", {
								sessionId: operation.previousId,
							});
						}
					}
				}
				const staleOpeningFailure = wasOpeningRequest && !matchesCurrent;
				if (serverFrame.ok === false && !staleOpeningFailure && !(matchesCurrent && operation?.id)) {
					const now = Date.now();
					const recentErrorToast =
						lastToast.current?.key.startsWith("error:") === true &&
						now - lastToast.current.at < 1500;
					if (!recentErrorToast) {
						lastCommandFailure.current = {
							code: typeof serverFrame.code === "string" ? serverFrame.code : null,
							at: now,
						};
						const launchProblem = matchesCurrent && operation?.id === "" && (
							serverFrame.code === "result_unknown" ? "未确认新会话是否启动，重连后请先检查侧栏，避免重复创建。" :
							serverFrame.code === "not_connected" ? "连接已断开，未发送启动命令。请重连后从项目列表重新打开。" : null);
						toast.error(
							launchProblem || describeClientError(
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
	}, [client, markSession, refreshProjects]);

	const readOnly = state.meta.readOnlyHistory === true;
	const localDrafts = useRef(new Map<string, string>());
	const capabilities = capabilitiesForSession(instances, state.liveSession.session?.id);
	const connected = connection === "connected";
	const activeSubagent = selection?.session === subagentSessionKey
		? state.subagents.find((run) => run.id === selection.id) ?? null
		: null;
	// Route the composer to the tab that is actually visible after a snapshot.
	const activeSubagentId = activeSubagent?.id ?? null;
	const activeSubagentView = activeSubagent
		? state.subagentViews[activeSubagent.id]
		: undefined;
	const subagentKey = JSON.stringify([subagentSessionKey, activeSubagentId]);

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
		requestedSubagents.current.clear();
	}, [subagentSessionKey, connected]);

	useEffect(() => {
		if (!activeSubagentId || !connected) return;
		if (state.subagentViews[activeSubagentId]?.loaded) return;
		if (requestedSubagents.current.has(activeSubagentId)) return;
		requestedSubagents.current.add(activeSubagentId);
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
		requestedSubagents.current.add(activeSubagentId);
		requestSubagentOpen(activeSubagentId);
	}, [activeSubagentId, requestSubagentOpen]);

	const openSession = useCallback(
		(id: string) => {
			cancelSelection();
			setFailedSelection(null);
			const marker = sessionList.unread?.get(id);
			if (id === state.liveSession.session?.id && !opening && !(readOnly && instances.some(item => item.session?.id === id))) {
				if (marker) void markSession(id, false, marker.revision);
				return;
			}
			if (openingRef.current?.id === id) return;
			const instance = instances.find((item) => item.session?.id === id);
			const previousId = state.liveSession.session?.id ?? null;
			openingRef.current = {
				id,
				manualRevision: marker?.manual ? marker.revision : undefined,
				previousId,
				previousInstanceId: instances.find((item) => item.session?.id === previousId)?.instanceId,
				switched: false,
			};
			setOpening(id);
			if (instance) client.sendCommand("manager.select", { instanceId: instance.instanceId, sessionId: id });
			else client.sendCommand("manager.preview_session", { sessionId: id });
		},
		[client, instances, opening, readOnly, state.liveSession.session?.id, sessionList.unread, markSession, cancelSelection],
	);

	const newSession = useCallback(
		(explicitCwd?: string, additionalSelections?: string[]) => {
			cancelSelection();
			setFailedSelection(null);
			if (openingRef.current?.id === "") return;
			const previousId = state.liveSession.session?.id ?? null;
			const instance = instances.find((item) => item.session?.id === previousId);
			const cwd = explicitCwd || instance?.session?.cwd || instances[0]?.session?.cwd;
			if (!cwd) {
				toast.error("当前没有已打开的项目目录；请先在终端启动一个 Herdchestra 会话");
				return;
			}
			openingRef.current = {
				id: "",
				previousId,
				previousInstanceId: instance?.instanceId,
				switched: false,
			};
			setOpening("正在启动新会话");
			client.sendCommand("manager.new_session", { cwd, ...(additionalSelections?.length && { additionalSelections }) });
		},
		[client, instances, state.liveSession.session?.id, cancelSelection],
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
				if (status === "ready" || status === "stale") setCatalogStatus(status);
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
		catalogRef.current?.handleConnection(connection, true);
	}, [client, connection]);

	// When an instance closes, replace its live metadata with the saved
	// session (including sessions created since the initial catalog scan).
	const priorInstances = useRef(instances);
	useEffect(() => {
		const current = new Set(instances.map(item => item.session?.id));
		if (priorInstances.current.some(item => item.session?.id && !current.has(item.session.id))) {
			void catalogRef.current?.refresh();
		}
		priorInstances.current = instances;
	}, [instances]);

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
			if (openingRef.current) return Promise.reject(new Error("正在切换对话，消息尚未发出"));
			if (!clean && !attachments.length) return Promise.reject(new Error("消息为空"));
			const targetSessionId = state.liveSession.session?.id;
			return client.submitCommand({ text: clean, mode, attachments, targetSessionId }).then((res) => {
				if (targetSessionId) {
					localDrafts.current.delete(targetSessionId);
					edits.current.delete(targetSessionId);
				}
				setSubmitSeq((n) => n + 1);
				return res;
			});
		},
		[client, state.liveSession.session?.id],
	);

	const loadHistory = useCallback(
		async (before: string, limit?: number) => {
			const page = await client.requestHistory(before, { limit });
			return Array.isArray(page.messages) && page.messages.length > 0;
		},
		[client],
	);

	const handleDraft = useCallback((text: string) => {
		if (readOnly) {
			if (text) localDrafts.current.set(subagentSessionKey, text);
			else localDrafts.current.delete(subagentSessionKey);
			return;
		}
		send("composer.draft", { text, targetSessionId: subagentSessionKey });
	}, [readOnly, send, subagentSessionKey]);
	const handleKeys = useCallback((data: string) => send("surface.keys", { data }), [send]);
	const handleAbort = useCallback(() => send("session.abort", {}), [send]);
	const handleSubagentDraft = useCallback(
		(text: string) => {
			if (!activeSubagentId) return;
			setSubagentDrafts((previous) => {
				const current = previous[subagentKey] ?? EMPTY_SUBAGENT_DRAFT;
				return {
					...previous,
					[subagentKey]: {
						...current,
						rev: current.rev + 1,
						text,
						origin: "web",
					},
				};
			});
		},
		[activeSubagentId, subagentKey],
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
	const refreshModels = useCallback(() => send("session.refresh_models"), [send]);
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
		[state.subagents, setActiveSubagentId],
	);

	const quitManager = useCallback(() => {
		send("manager.quit", {});
	}, [send]);

	const closeInstance = (sessionId: string) => {
		const instance = instances.find(item => item.session?.id === sessionId);
		if (!instance) {
			toast.error("找不到这个会话，可能已经结束；请刷新会话列表后重试。");
			return;
		}
		send("manager.close_instance", { instanceId: instance.instanceId });
	};

	const onPlace = async (id: string, next: Placement, busy: boolean) => {
		try {
			await client.placeSession(id, next);
			if (next === "archived" && busy) toast.info("已归档，任务结束前仍显示在运行中");
		} catch {
			toast.error("未确认置顶或归档操作，请检查连接并核对侧栏。");
		}
	};

	useEffect(() => {
		if (!connected) return;
		let cancelled = false;
		void syncSessionList(client.syncSessionList).catch(() => {
			if (!cancelled) toast.error("侧栏同步失败，请刷新页面重试。");
		});
		return () => { cancelled = true; };
	}, [client, connected]);

	const resumeId = useRef(reloadView?.id);
	const takeReloadDraft = useCallback((id: string) => {
		if (savedDraft.current?.id !== id) return;
		const copy = savedDraft.current.draft;
		savedDraft.current = null;
		return copy;
	}, []);
	// Only resolve a private link against the authenticated session catalog.
	useEffect(() => {
		if (!connected || catalogStatus === "idle") return;
		const url = new URL(location.href);
		const linked = url.searchParams.get("session");
		const id = linked ?? (savedDraft.current ? resumeId.current : undefined);
		if (!id) return;
		resumeId.current = undefined;
		if (linked) {
			url.searchParams.delete("session");
			history.replaceState(history.state, "", url);
		}
		if (openingRef.current) return;
		if (state.sessions.some(item => item.id === id) || instances.some(item => item.session?.id === id)) {
			openSession(id);
		} else if (linked && id !== state.liveSession.session?.id) {
			toast.error("找不到链接中的会话，请检查工作台地址或刷新会话列表。");
		}
	}, [connected, catalogStatus, state.sessions, state.liveSession.session?.id, instances, openSession]);

	const composerKeyRef = useRef<string>(state.liveSession.session?.id ?? "live");
	if (state.liveSession.session?.id) {
		composerKeyRef.current = state.liveSession.session.id;
	}
	const composerKey = composerKeyRef.current;

	useEffect(() => {
		if (connection === "unauthorized") expired();
	}, [connection, expired]);
	const live = state.liveSession.session;
	const liveId = live?.id;
	const [directorySession, setDirectorySession] = useState<string>();
	const manageDirectories = useCallback(() => setDirectorySession(liveId), [liveId]);
	const nativeSource = useNativeSource(client, token,
		nativeProjects && connected && !activeSubagentId && opening === null ? liveId : undefined,
		live?.cwd ?? undefined, readOnly, state.meta.savedDirectories, manageDirectories);
	const showSessionDirectories = nativeProjects && connected ? (id: string) => {
		setMobileSidebar(false);
		setActiveSubagentId(null);
		openSession(id);
		setDirectorySession(id);
	} : undefined;
	// Keep the intent while the selected row loads, discard it on failure or a different selection.
	const directoryTarget = connected && !activeSubagentId ? opening ?? liveId : undefined;
	useEffect(() => {
		if (directorySession && directorySession !== directoryTarget) setDirectorySession(undefined);
	}, [directorySession, directoryTarget]);
	const replyId = state.meta.historyReplyId;
	// A new effective model or effort can retry a previously declined hint.
	const predictionScope = visibility?.predictionModel === "session" ? modelKey : visibility?.predictionModel;
	const predict = useCallback(() => {
		if (liveId && replyId && !openingRef.current && composerKeyRef.current === liveId)
			send("composer.predict", { targetSessionId: liveId, replyId });
	}, [liveId, replyId, send, predictionScope, visibility?.predictionEffort]);
	// Let history paint first. Avoid starting an OMP for every row during
	// rapid navigation, or while a background tab is still loading.
	useEffect(() => {
		if (!connected || !readOnly || !liveId || opening !== null) return;
		let timer: number | undefined;
		const schedule = () => {
			window.clearTimeout(timer);
			if (document.hidden) return;
			timer = window.setTimeout(() => {
				if (document.hidden || openingRef.current || composerKeyRef.current !== liveId) return;
				// The user can retry via either selector or by sending a message.
				void client.resumeSession(liveId, true).catch(() => {});
			}, 250);
		};
		schedule();
		document.addEventListener("visibilitychange", schedule);
		return () => {
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", schedule);
		};
	}, [client, connected, liveId, opening, readOnly]);
	const resumeForSelection = useCallback(async () => {
		if (!liveId || openingRef.current || composerKeyRef.current !== liveId) throw new Error("会话已切换");
		await client.resumeSession(liveId);
	}, [client, liveId]);
	const changeQueue = useCallback(async (id: string, action: "edit" | "withdraw", text?: string) => {
		if (!liveId || openingRef.current || composerKeyRef.current !== liveId) throw new Error("queue_changed");
		await client.changeQueue(liveId, id, action, text);
	}, [client, liveId]);
	const [branching, setBranching] = useState(false);
	const branchPending = useRef(false);
	const forkReply = useCallback(async (messageId: string, timestamp?: number) => {
		if (!liveId || branchPending.current || openingRef.current) return;
		branchPending.current = true;
		setBranching(true);
		try {
			const id = await client.forkReply(liveId, messageId, timestamp);
			if (!openingRef.current && composerKeyRef.current === liveId) openSession(id);
			toast.success("已创建对话分支");
		} catch (error) {
			const code = error instanceof Error ? error.message : "";
			toast.error(code === "stale_reply" ? "无法定位这条回复，请刷新后重试"
				: code === "branch_unavailable" ? "当前会话不支持创建分支"
				: code === "selection_superseded" ? "会话已切换或正在运行，请稍后重试"
				: "未能确认分支是否创建，请检查侧栏后再试");
		} finally {
			branchPending.current = false;
			setBranching(false);
			void refreshSessions();
		}
	}, [client, liveId, openSession, refreshSessions]);
	const marker = liveId ? sessionList.unread?.get(liveId) : undefined;
	const revision = marker?.manual ? undefined : marker?.revision;
	const readReply = useCallback(() => {
		if (liveId && revision) void markSession(liveId, false, revision);
	}, [markSession, liveId, revision]);
	const sidebarSessions = useMemo(() => {
		const catalog = new Map(state.sessions.map(item => [item.id, item]));
		function addLiveSession(session: ManagerInstance["session"] | WebState["session"], activity?: string) {
			if (!session?.id) return;
			const saved = catalog.get(session.id);
			catalog.set(session.id, {
				...saved,
				id: session.id,
				title: session.title || saved?.title,
				cwd: session.cwd || saved?.cwd,
				projectId: saved?.projectId ?? management.byPath.get(session.cwd || "")?.projectId,
				model: session.model ?? saved?.model,
				modified: activity && Date.parse(activity) > (Date.parse(saved?.modified ?? "") || 0)
					? activity : saved?.modified,
			});
		}
		// The selected snapshot supplies display fields, never a new sort time.
		for (const item of instances) addLiveSession(item.session, item.session?.modified);
		addLiveSession(live);
		for (const item of trash ?? []) catalog.delete(item.id);
		for (const group of projectTrash) for (const member of group.members) catalog.delete(member.id);
		return Array.from(catalog.values());
	}, [state.sessions, instances, live, management.byPath, trash, projectTrash]);
	const { startingInstances, busyIds, liveIds, availableCwds } = useMemo(() => {
		const startingInstances = instances
			.filter((item) => instanceSessionState(item) === "starting")
			.map((item) => ({
				instanceId: item.instanceId,
				title: item.session?.title,
				cwd: item.session?.cwd,
			}));
		const busyIds = instances.flatMap(item => item.busy && item.session?.id ? [item.session.id] : []);
		const liveIds = instances.flatMap((item) => (item.session?.id ? [item.session.id] : []));
		const availableCwds = instances
			.map((item) => item.session?.cwd)
			.filter((cwd): cwd is string => typeof cwd === "string" && cwd.length > 0);
		return { startingInstances, busyIds, liveIds, availableCwds };
	}, [instances]);
	const target = sidebarSessions.find(row => row.id === deleting);
	const askDelete = (row: { id: string }) => {
		setMobileSidebar(false);
		setDeleting(row.id);
	};
	const showSettings = () => {
		setMobileSidebar(false);
		setSettingsOpen(true);
	};
	const [foldersOpen, setFoldersOpen] = useState(false);
	const showFolders = useCallback(() => { setMobileSidebar(false); setFoldersOpen(true); }, []);
	const launchProject = useCallback((cwd: string, additionalSelections?: string[]) => {
		refreshProjects();
		newSession(cwd, additionalSelections);
	}, [newSession, refreshProjects]);
	const newSidebarSession = (cwd?: string) => {
		if (cwd && !availableCwds.includes(cwd)) void openProject(cwd, newSession);
		else newSession(cwd);
	};
	const currentSession = liveId ? sidebarSessions.find(session => session.id === liveId) : undefined;
	const refreshSidebar = () => {
		refreshProjects();
		void refreshSessions();
	};
	const projectImport = useProjectImport(token, useCallback(() => setMobileSidebar(false), []), launchProject, state.liveSession.session?.cwd);
	const globalSearch = useGlobalSearch({
		token, sessions: sidebarSessions, archived: sessionList.archived, current: liveId,
		cwd: live?.cwd ?? null, opening, refresh: refreshSessions,
		onShow: useCallback(() => setMobileSidebar(false), []),
		onChoose: id => { setActiveSubagentId(null); openSession(id); },
	});
	if (connection === "unauthorized") return null;

	const disabled = Boolean(opening);
	const selectionId = opening ?? failedSelection;
	const selectionRow = selectionId && sidebarSessions.find(row => row.id === selectionId);
	const selectionTitle = (selectionRow && selectionRow.title) || "所选对话";
	const progress = progressSession && progressSession === liveId && connected && !disabled && !activeSubagent ? selectTurnProgress(state) : null;
	const sidebarState = { ...state, sessions: sidebarSessions };
	const removedProject = projectTrash.some(group => group.cwd === vacant);
	const fallback = removedProject ? undefined : vacant;
	const currentCwd = state.session?.cwd ?? live?.cwd ?? (fallback || null);
	return (
		<PreferencesProvider value={preferences.value}>
		<TooltipProvider>
			<div className="bg-background text-foreground flex h-dvh overflow-hidden">
				<RecoveredDrafts items={recovered} dismiss={() => setRecovered(current => current.slice(1))} />
				{target && <DeleteDialog session={target} close={() => setDeleting(undefined)} confirm={async () => {
					const selected = liveId === target.id;
					await client.recycle("delete", target.id);
					toast.success("已移入回收站，30 天内可在设置中恢复");
					if (selected && target.cwd && !openingRef.current &&
						(composerKeyRef.current === "live" || composerKeyRef.current === target.id)) {
						// The last running OMP in this directory may just have exited.
						void openProject(target.cwd, newSession);
					}
				}} />}
				{globalSearch.dialog}
				{projectImport.dialog}
				{foldersOpen && <ProjectFolders deleted={projectTrash} token={token} onClose={() => setFoldersOpen(false)} onOpen={launchProject} />}
				<SessionSidebar
					onSearch={globalSearch.show}
					onSettings={showSettings}
					onSignOut={signOut}
					onRemember={onRemember}
					open={sidebarOpen}
					state={sidebarState}
					connection={connection}
					onOpen={(id) => void openSession(id)}
					onDelete={connected && trash ? askDelete : undefined}
					onRename={client.renameSession}
					sessionList={sessionList}
					pinnedOpen={pinnedOpen}
					onPinnedOpenChange={setPinnedOpen}
					onPlace={onPlace}
					onMark={markSession}
					onCloseInstance={closeInstance}
					onRefresh={refreshSidebar}
					onNew={newSidebarSession}
					projectCwds={projectCwds}
					management={management}
					onDirectories={showSessionDirectories}
					onFolders={showFolders}
					onImport={projectImport.show}
					onCollapse={() => setSidebarOpen(false)}
					onQuit={quitManager}
					liveIds={liveIds}
					busyIds={busyIds}
					startingInstances={startingInstances}
					availableCwds={availableCwds}
					refreshing={refreshing}
					catalogStale={catalogStale}
				/>
				<SessionSidebarSheet
					onSearch={globalSearch.show}
					onSettings={showSettings}
					onSignOut={signOut}
					onRemember={onRemember}
					open={mobileSidebar}
					onOpenChange={setMobileSidebar}
					onDelete={connected && trash ? askDelete : undefined}
					state={sidebarState}
					connection={connection}
					onOpen={(id) => void openSession(id)}
					onRename={client.renameSession}
					sessionList={sessionList}
					pinnedOpen={pinnedOpen}
					onPinnedOpenChange={setPinnedOpen}
					onPlace={onPlace}
					onMark={markSession}
					onCloseInstance={closeInstance}
					onRefresh={refreshSidebar}
					onNew={newSidebarSession}
					projectCwds={projectCwds}
					management={management}
					onDirectories={showSessionDirectories}
					onFolders={showFolders}
					onImport={projectImport.show}
					liveIds={liveIds}
					busyIds={busyIds}
					startingInstances={startingInstances}
					availableCwds={availableCwds}
					refreshing={refreshing}
					catalogStale={catalogStale}
				/>
				<main className="flex min-h-0 min-w-0 flex-1 flex-col">
					<NativeSource.Provider value={nativeSource}>
					<WorkspaceFiles panel={nativeSource ? NativeFilePanel : undefined} sessionId={opening !== null || (nativeProjects && !connected) ? undefined : liveId} cwd={currentCwd} token={token}>
					<TopHeader
						state={state}
						session={currentSession}
						cwd={currentCwd}
						projectName={currentCwd ? management.byPath.get(currentCwd)?.displayName : undefined}
						actions={connected && !disabled && liveId ? {
							placement: sessionList.pinned.includes(liveId) ? "pinned" : sessionList.archived.includes(liveId) ? "archived" : "normal",
							onPlace: next => onPlace(liveId, next, busySessions(liveIds, busyIds, liveId, state.streaming).has(liveId)),
							unread: Boolean(marker),
							onMark: () => markSession(liveId, !marker, marker?.revision),
							rename: client.renameSession,
						} : undefined}
						theme={theme}
						sidebarOpen={sidebarOpen}
						subagents={state.subagents}
						activeSubagentId={activeSubagentId}
						showPagerSlot
						onPagerSlot={setPagerSlot}
						onSelectSubagent={setActiveSubagentId}
						onToggleSidebar={() => setSidebarOpen((open) => !open)}
						onToggleTheme={() => appearance.change({ theme: theme === "dark" ? "light" : "dark" })}
						onMenu={() => setMobileSidebar(true)}
					/>
					{showSessionDirectories && !activeSubagentId && !opening && liveId && liveId === directorySession &&
						<SessionDirectoryDialog key={liveId} sessionId={liveId} token={token} client={client}
							onClose={() => { setDirectorySession(undefined); nativeSource?.refresh(); }} />}
					{settingsOpen && (
						<Deferred label="设置" onClose={() => setSettingsOpen(false)}>
							<SettingsCenter
								appearance={appearance}
								preferences={{ ...preferences, preview }}
								connected={connected}
								client={client}
								directory={currentCwd}
								sessionId={state.session?.id}
								models={choices}
								catalog={state.models}
								trash={trash} projectTrash={projectTrash}
								visibility={visibility}
								refresh={state.meta.canRefreshModels === true ? refreshModels : undefined}
								onClose={() => setSettingsOpen(false)}
							/>
						</Deferred>
					)}
					{failedSelection && !opening && (
						<div role="alert" data-tone="orange"
							className="clearlooks-bar bot-surface flex items-center gap-3 border-b px-4 py-2 text-xs">
							<span className="min-w-0 flex-1 truncate">未能打开「{selectionTitle}」</span>
							<button type="button" disabled={!connected} className="shrink-0 font-medium underline disabled:opacity-50"
								onClick={() => openSession(failedSelection)}>重试</button>
							<button type="button" className="shrink-0" onClick={() => setFailedSelection(null)}>关闭</button>
						</div>
					)}
					{connection === "offline" && (
						<div
							data-tone="red"
							className="clearlooks-bar bot-surface flex items-center gap-2 border-b px-4 py-1.5 text-xs"
						>
							<WifiOffIcon className="size-3.5" />
							连接已断开，正在自动重连。请在恢复后核对发送状态。
							<button type="button" className="shrink-0 font-medium underline underline-offset-4"
								onClick={() => client.reconnect()}>立即重连</button>
						</div>
					)}

					{activeSubagent ? (
						<SubagentView
							run={activeSubagent}
							foldSession={subagentSessionKey ? `subagent:${subagentKey}` : undefined}
							submitSeq={submitSeq}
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
							{globalSearch.back}
							<ConversationView
								showSteps={showSteps}
								searchVisit={globalSearch.visit}
								onRememberTurn={globalSearch.remember}
								key={`conversation:${composerKey}`}
								onReadReply={connected && revision && !opening && !mobileSidebar && !settingsOpen && !globalSearch.open ? readReply : undefined}
								foldSession={composerKey === "live" ? undefined : composerKey}
								hasPendingInteraction={state.openInteractions.length > 0}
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
								onSearchHistory={client.requestHistory}
								onForkReply={liveId ? forkReply : undefined}
								forkBlocked={branching ? "正在创建分支" : !connected ? "等待连接恢复"
									: opening !== null || state.streaming || state.openInteractions.length > 0 ? "请等待会话空闲" : undefined}
								onRetryReply={submit}
								replyStart={typeof state.meta.replyLocalStart === "number" ? state.meta.replyLocalStart : undefined}
								retryAttempt={typeof state.meta.replyRetryAttempt === "number" ? state.meta.replyRetryAttempt : undefined}
								retryBlocked={!connected ? "等待连接恢复" : disabled || capabilities?.canCompose === false
									? "当前会话暂不可发送" : state.openInteractions.length ? "请先处理待确认事项"
									: state.draft.text || state.draft.images?.length || state.draft.texts?.length ? "请先处理输入框中的草稿" : undefined}
								onInspectSubagent={handleInspectSubagent}
							/>
							{!progress && <TodoInline phases={state.todoPhases} />}
							<InteractionInline
								items={state.openInteractions}
								errors={state.interactionErrors}
								onRespond={respond}
								connected={connected && !disabled}
								connection={connection}
							/>
						</>
					)}
					{vacant && !liveId ? <div className="flex justify-center p-6">
						<button type="button" className="clearlooks-btn rounded-lg border px-4 py-2 text-sm"
							disabled={disabled || !connected} onClick={() => fallback ? newSidebarSession(fallback) : showFolders()}>
							{opening || (removedProject ? "选择其他项目" : "在原项目中新建对话")}
						</button>
					</div> : <ComposerDock
						key={`composer:${composerKey}:${activeSubagent?.id ?? "main"}`}
						reloadSessionId={activeSubagent ? undefined : liveId}
						takeReloadDraft={takeReloadDraft}
						draft={activeSubagent ? subagentDrafts[subagentKey] ?? EMPTY_SUBAGENT_DRAFT
							: readOnly ? { ...state.draft, origin: "web", text: localDrafts.current.get(composerKey) ?? "" } : state.draft}
						models={choices}
						modelsFiltered={!!visibility?.keys}
						modelKey={modelKey}
						thinkingLevel={state.thinkingLevel}
						thinkingLevels={state.thinkingLevels}
						modes={state.modes}
						onResumeForSelection={readOnly && !activeSubagent ? resumeForSelection : undefined}
						hideModelControls={Boolean(activeSubagent)}
						streaming={activeSubagent ? Boolean(activeSubagentView?.busy) : (state.turnActive ?? state.streaming)}
						progressText={progress?.text}
						progressTarget={progress?.target}
						onShowSteps={revealSteps}
						todoPhases={progress ? state.todoPhases : undefined}
						working={
							activeSubagent
								? activeSubagent.status === "running" || activeSubagentView?.busy
									? `${activeSubagent.agent || "子代理"}正在工作…`
									: null
									: null
						}
						disabled={disabled}
						loadingLabel={opening && selectionRow ? `正在加载「${selectionTitle}」的最近消息…` : undefined}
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
						onChangeQueue={activeSubagent || readOnly || opening ? undefined : changeQueue}
						onPredict={activeSubagent || readOnly || opening || !replyId ? undefined : predict}
						prediction={activeSubagent || readOnly ? null : state.meta.composerPrediction}
						completion={activeSubagent ? EMPTY_COMPLETION : state.completion}
						history={activeSubagent ? subagentPromptHistory : promptHistory}
						onKeys={activeSubagent || readOnly ? ignore : handleKeys}
						rememberEdit={activeSubagent ? undefined : rememberEdit}
						editedSessionId={activeSubagent ? undefined : liveId}
						onDraft={dispatchDraft}
						onSubmit={dispatchSubmit}
						onAbort={dispatchAbort}
						onRefreshModels={!readOnly && !activeSubagent && state.meta.canRefreshModels === true ? refreshModels : undefined}
						onModel={activeSubagent ? ignore : handleModel}
						onThinking={activeSubagent ? ignore : handleThinking}
						onMode={activeSubagent ? ignore : handleMode}
					/>}
					</WorkspaceFiles>
					</NativeSource.Provider>
				</main>
			</div>

			<Toaster theme={theme} position="top-right" richColors />
		</TooltipProvider>
		</PreferencesProvider>
	);
}

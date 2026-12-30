import type { SessionSummary, SubagentTranscriptResponse, UiMessage } from "./types";
import type { Placement, SessionList } from "../lib/session-list";
import { trackSocketConnections, watchNetworkSocket } from "../lib/network-diagnostics";
import { isRecord } from "./guards";

export type ConnectionState =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "unauthorized"
  | "offline";

export type SessionDetail = {
  session: SessionSummary & { messages?: UiMessage[] };
};

export type BridgeClient = {
  readonly state: ConnectionState;
  reconnect(): void;
  networkInfo(): { handshake: number | null; reconnects: number };
  dispose(): void;
  sendCommand(type: string, payload?: Record<string, unknown>): void;
  resumeSession(sessionId: string, background?: boolean): Promise<void>;
  submitCommand(payload: Record<string, unknown>): Promise<void>;
  submitSubagentCommand(payload: Record<string, unknown>): Promise<void>;
  saveModelVisibility(revision: number, keys: string[] | null, predictionModel?: string, predictionEffort?: string): Promise<void>;
  syncSessionList(legacy: SessionList): Promise<void>;
  setUnread(sessionId: string, unread: boolean, revision?: string): Promise<void>;
  placeSession(sessionId: string, placement: Placement): Promise<void>;
  forkReply(sessionId: string, messageId: string, timestamp?: number): Promise<string>;
  renameSession(sessionId: string, title: string): Promise<void>;
  startVibe(target: { sessionId: string; directory: string }): Promise<void>;
  setSessionModel(provider: string, modelId: string, newSession: { sessionId: string; directory: string; startupModel: string }): Promise<void>;
  projectSettings(payload: Record<string, unknown>): Promise<unknown>;
  requestHistory(before: string, options?: { windowMode?: "around" | "before" | "after" | "turn" | "outline"; search?: string; searchIds?: string[]; occurrence?: number; signal?: AbortSignal; limit?: number }): Promise<Record<string, unknown>>;
  fetchNetworkHistory(period: string, signal: AbortSignal): Promise<unknown>;
  fetchSessions(): Promise<unknown>;
  fetchSessionDetail(id: string): Promise<SessionDetail>;
  fetchSubagentTranscript(file: string): Promise<SubagentTranscriptResponse>;
  subscribe(
    listener: (frame: unknown, state: ConnectionState) => void,
  ): () => void;
};


export function createCommandRequest(type: string, payload: Record<string, unknown> = {}, requestId = crypto.randomUUID()): { requestId: string; frame: string } {
  // Interaction requestId identifies the dialog, not the command. Keep it intact.
  const body = type === "interaction.respond" ? { ...payload, commandId: requestId } : { ...payload, requestId };
  return { requestId, frame: JSON.stringify({ type, ts: Date.now(), payload: body }) };
}

export function createBridgeClient(legacyToken: string | null): BridgeClient {
  const headers: Record<string, string> = legacyToken
    ? { Authorization: `Bearer ${legacyToken}` }
    : { "X-Herd-Browser": "1" };
  const listeners = new Set<
    (frame: unknown, state: ConnectionState) => void
  >();
  let state: ConnectionState = "connecting";
  let socket: WebSocket | null = null;
  const network = trackSocketConnections();
  let stopNetwork: (() => void) | undefined;
  let attempt = 0;
  let closed = false;
  let reconnectTimer: number | undefined;
  let pending: unknown[] = [];
  let hydrated = false;
  let latestSnapshot: unknown = null;
  let selectionVersion = 0;
  // Only the selected preview can start an OMP. All its callers share one launch.
  let preview: { id: string; attempted: boolean; ready?: Promise<unknown> } | undefined;
  let latestVisibility: unknown = null;
  let latestInstances: unknown = null;
  let latestSessionList: unknown = null;
  let overflow = false;
  const startup = new AbortController();
  let initialCatalog: Promise<unknown> | undefined;
  const discardCatalog = () => {
    initialCatalog = undefined;
    startup.abort();
  };
  const commands = new Map<string, number>();
  const submissions = new Map<string, { settings: boolean; privateResult: boolean; resolve: (value?: unknown) => void; reject: (error: Error) => void; timer: number }>();
  let historyRequest: { promise: Promise<Record<string, unknown>>; detached: boolean; id: string; resolve: (page: Record<string, unknown>) => void; reject: (error: Error) => void; timer: number } | null = null;
  const cancelHistory = () => { if (historyRequest) { const p = historyRequest; historyRequest = null; clearTimeout(p.timer); p.reject(new Error("历史请求已取消")); } };
  const rejectSubmissions = () => {
    preview = undefined;
    latestSnapshot = null;
    selectionVersion++;
    cancelHistory();
    for (const entry of submissions.values()) { clearTimeout(entry.timer); entry.reject(new Error("连接断开，提交结果未知")); }
    submissions.clear();
  };

  const emit = (frame?: unknown) => {
    if (frame !== undefined) {
      // These describe the whole manager. A snapshot replaces only the
      // selected conversation, even if the bundle is still downloading.
      if (isRecord(frame) && frame.type === "manager.model_visibility") {
        latestVisibility = frame;
      } else if (isRecord(frame) && frame.type === "manager.instances") {
        latestInstances = frame;
      } else if (isRecord(frame) && frame.type === "manager.session_list") {
        latestSessionList = frame;
      } else if (isRecord(frame) && frame.type === "snapshot") {
        latestSnapshot = frame;
        const id = isRecord(frame.session) ? frame.session.id : null;
        if (frame.readOnlyHistory !== true || typeof id !== "string") preview = undefined;
        else if (preview?.id !== id) preview = { id, attempted: false };
        if (listeners.size === 0) {
          pending = [frame];
          overflow = false;
        }
      } else if (isRecord(frame) && frame.type === "manager.instance_gone") {
        preview = undefined;
        latestSnapshot = null;
        selectionVersion++;
        if (!listeners.size) pending = [frame];
      } else if (listeners.size === 0 && !overflow) {
        if (pending.length < 200) pending.push(frame);
        else {
          // Dropping arbitrary deltas would render a truncated conversation.
          pending = [];
          overflow = true;
        }
      }
    }
    for (const listener of listeners) listener(frame, state);
  };

  const rejectCommands = () => {
    for (const [requestId, timer] of commands) {
      clearTimeout(timer);
      emit({ type: "command.result", requestId, ok: false, code: "result_unknown", message: "连接断开，操作结果未知" });
    }
    commands.clear();
  };

  const changeState = (next: ConnectionState) => {
    if (state === next) return;
    state = next;
    emit();
  };

  const disconnect = () => {
    discardCatalog();
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    stopNetwork?.();
    stopNetwork = undefined;
    const old = socket;
    socket = null;
    rejectSubmissions();
    rejectCommands();
    if (old) {
      try {
        old.close();
      } catch {
        // Already closed.
      }
    }
  };

  const invalidate = () => {
    closed = true;
    disconnect();
    changeState("unauthorized");
  };

  const probeAuth = async (): Promise<boolean | null> => {
    try {
      const response = await fetch("/api/bootstrap", {
        headers, cache: "no-store",
      });
      if (response.status === 401) {
        if (!closed) invalidate();
        return false;
      }
      return true;
    } catch {
      // The server may be restarting; an unreachable probe is not a bad token.
      return null;
    }
  };

  const connect = () => {
    if (closed) return;
    if (
      socket &&
      (socket.readyState === WebSocket.OPEN ||
        socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    changeState(attempt > 0 ? "reconnecting" : "connecting");
    const url = new URL("/ws", location.origin);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    if (legacyToken) url.searchParams.set("token", legacyToken);
    const started = performance.now();
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = ws;

    ws.onopen = () => {
      if (socket !== ws) return;
      network.opened(performance.now() - started);
      attempt = 0;
      changeState("connected");

    };
    ws.onmessage = (event) => {
      if (socket !== ws) return;
      try {
        const frame = JSON.parse(String(event.data));
        if (isRecord(frame) && frame.type === "manager.session_renamed" && initialCatalog) {
          discardCatalog();
        }
        if (isRecord(frame) && frame.type === "network.ready") {
          stopNetwork ??= watchNetworkSocket(ws);
          return;
        }
        if (isRecord(frame) && frame.type === "network.probe") {
          if (stopNetwork && !document.hidden && Number.isSafeInteger(frame.seq) && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "network.pong", seq: frame.seq }));
          }
          return;
        }
        if (isRecord(frame) && frame.type === "command.result" && typeof frame.requestId === "string") {
          const timer = commands.get(frame.requestId);
          if (timer !== undefined) { clearTimeout(timer); commands.delete(frame.requestId); }
          const entry = submissions.get(frame.requestId);
          if (entry) {
            submissions.delete(frame.requestId);
            clearTimeout(entry.timer);
            if (frame.ok === true) entry.resolve(entry.settings ? frame.settings : frame.branchSessionId);
            else entry.reject(new Error(String(frame.code ?? "提交失败")));
            if (entry.settings || entry.privateResult) return;
          }
        }
        if (isRecord(frame) && frame.type === "history.page" && (!historyRequest || frame.requestId !== historyRequest.id)) return;
        if (isRecord(frame) && historyRequest && frame.requestId === historyRequest.id) {
          const request = historyRequest;
          if (frame.type === "history.page") {
            historyRequest = null;
            clearTimeout(request.timer);
            // A search or isolated history window must never
            // move the scrollback cursor or prepend a non-contiguous page.
            if (!request.detached) emit(frame);
            request.resolve(frame);
            return;
          }
          if (frame.type === "command.result" && frame.ok === false) {
            historyRequest = null;
            clearTimeout(request.timer);
            request.reject(new Error(String(frame.message ?? frame.code ?? "历史请求失败")));
          }
        }
        emit(frame);
      } catch {
        // A malformed frame is dropped; the snapshot on reconnect repairs state.
      }
    };
    ws.onclose = (event) => {
      if (socket !== ws) return;
      discardCatalog();
      stopNetwork?.();
      stopNetwork = undefined;
      socket = null;
      rejectSubmissions();
      rejectCommands();
      if (closed) return;
      if (event.code === 4401 || event.code === 1008) {
        invalidate();
        return;
      }
      // Browsers surface a rejected WebSocket handshake (HTTP 401) as 1006,
      // never as a useful auth code. Probe with the HTTP API so a
      // bad token stops the reconnect loop instead of retrying forever.
      void probeAuth().then((authorized) => {
        if (closed) return;
        if (authorized === false) return;
        changeState("offline");
        scheduleReconnect();
      });
    };
    ws.onerror = () => {
      // `onclose` follows and owns reconnection.
    };
  };

  const scheduleReconnect = () => {
    if (closed) return;
    changeState("offline");
    attempt += 1;
    const delay = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5));
    clearTimeout(reconnectTimer);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = undefined;
      connect();
    }, delay);
  };

  const httpErrorReason = async (response: Response): Promise<string> => {
    try {
      const payload = await response.clone().json();
      if (
        isRecord(payload) &&
        typeof payload.message === "string" &&
        /[\u3400-\u9fff]/.test(payload.message)
      ) {
        const message = payload.message.trim();
        if (message) return message;
      }
    } catch {
      // Body is not JSON or already consumed; fall back to the status mapping.
    }
    if (response.status === 403) return "无权限读取该资源。";
    if (response.status === 404) return "请求的资源不存在。";
    if (response.status >= 500) return "本地服务暂时出错，请稍后重试。";
    return `请求失败（HTTP ${response.status}）。`;
  };

  const request = async (path: string, signal?: AbortSignal): Promise<unknown> => {
    const response = await fetch(path, { headers, cache: "no-store", signal });
    if (response.status === 401) {
      if (!closed) invalidate();
      throw new Error("访问凭据已失效，请重新解锁。");
    }
    if (!response.ok) throw new Error(await httpErrorReason(response));
    return response.json();
  };

  const authed = async (path: string): Promise<Record<string, unknown>> => {
    const value = await request(path);
    return isRecord(value) ? value : { value };
  };

  const submitTracked = (type: string, payload: Record<string, unknown>): Promise<unknown> => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("未连接，未发送"));
    const requestId = crypto.randomUUID();
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    const timer = window.setTimeout(() => { submissions.delete(requestId); reject(new Error("提交超时，结果未知")); }, 30000);
    submissions.set(requestId, {
      settings: type.startsWith("project.settings.") || type === "manager.set_model_visibility",
      privateResult: type === "manager.open_session" || type === "session.fork" || type === "manager.sync_session_list" || type === "manager.place_session" || type === "manager.set_unread",
      resolve, reject, timer,
    });
    try { socket!.send(JSON.stringify({ type, payload: { ...payload, requestId } })); }
    catch (error) { clearTimeout(timer); submissions.delete(requestId); reject(error); }
    return promise;
  };

  const startPreview = (current: NonNullable<typeof preview>) => {
    if (current.ready) return current.ready;
    current.attempted = true;
    cancelHistory();
    const ready = submitTracked("manager.open_session", { sessionId: current.id, fromPreview: true });
    current.ready = ready;
    // A failed launch may be retried explicitly, never in an automatic loop.
    const clear = () => { current.ready = undefined; };
    void ready.then(clear, clear);
    return ready;
  };

  // A selection is acknowledged after its live snapshot. A newer selection
  // wins even if its own snapshot hasn't arrived yet.
  const withSession = async (type: string | null, payload: Record<string, unknown>, id: unknown) => {
    if (id && preview) {
      if (preview.id !== id) throw new Error("会话已切换");
      const version = selectionVersion;
      try {
        await startPreview(preview);
      } catch (error) {
        // Even an uncertain open result precedes the actual message submission.
        if (type === "composer.submit") throw new Error("会话暂时无法恢复，消息尚未发出，请稍后重试。", { cause: error });
        throw error;
      }
      const live = latestSnapshot;
      if (version !== selectionVersion || !isRecord(live) || live.readOnlyHistory || !isRecord(live.session) || live.session.id !== id) {
        throw new Error("未连接到目标会话，操作已取消");
      }
    }
    if (type) return submitTracked(type, payload);
  };

  const client: BridgeClient = {
    get state() {
      return state;
    },
    networkInfo: network.read,
    reconnect() {
      if (closed || state !== "offline") return;
      clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
      connect();
    },
    dispose() {
      closed = true;
      disconnect();
    },
    sendCommand(type, payload = {}) {
      // A best-effort hint has no receipt, retries or visible pending state.
      if (type === "composer.predict") {
        try {
          if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type, payload }));
        } catch { /* Connection transitions discard speculative work. */ }
        return;
      }
      if (type === "manager.preview_session" || type === "manager.select" || type === "manager.open_session" || type === "manager.new_session") {
        selectionVersion++;
        cancelHistory();
      }
      const { requestId, frame } = createCommandRequest(type, payload);
      // Interaction responses use their own request identity; the manager must
      // support commandId before they can have an independent receipt.
      const tracked = type !== "interaction.respond" && type !== "draft.update" && type !== "surface.keys" && type !== "manager.history";
      if (tracked) emit({ type: "command.pending", requestId, command: type });
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          if (tracked) {
            const timer = window.setTimeout(() => {
              commands.delete(requestId);
              emit({ type: "command.result", requestId, ok: false, code: "result_unknown", message: "操作超时，结果未知" });
            }, 30000);
            commands.set(requestId, timer);
          }
          socket.send(frame);
          return;
        } catch {
          const timer = commands.get(requestId);
          if (timer !== undefined) { clearTimeout(timer); commands.delete(requestId); }
          // A failed send is reported, never replayed after reconnection.
        }
      }
      if (tracked) emit({ type: "command.result", requestId, ok: false, code: "not_connected", message: "未连接，命令未发送" });
      else emit({ type: "client.error", code: "not_connected" });
    },
    async resumeSession(sessionId, background = false) {
      const current = preview;
      if (!current || current.id !== sessionId) return;
      if (background) {
        // Do not interrupt a search or page read that started from the preview.
        const version = selectionVersion;
        while (historyRequest && preview === current && version === selectionVersion) {
          await historyRequest.promise.catch(() => {});
        }
        if (preview !== current || version !== selectionVersion || current.attempted) return;
      }
      await withSession(null, {}, sessionId);
    },
    requestHistory(before, { windowMode, search, searchIds, occurrence, signal, limit = 50 } = {}) {
      if (signal?.aborted) return Promise.reject(new Error("历史请求已取消"));
      if (historyRequest?.detached) cancelHistory();
      if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("未连接，未发送"));
      if (historyRequest) return Promise.reject(new Error("历史请求正在进行"));
      const { requestId, frame } = createCommandRequest("manager.history", { before, limit, windowMode, search, searchIds, occurrence });
      const abort = () => { if (historyRequest?.id === requestId) cancelHistory(); };
      const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
      signal?.addEventListener("abort", abort, { once: true });
      const timer = window.setTimeout(() => {
        if (historyRequest?.id === requestId) historyRequest = null;
        reject(new Error("历史请求超时"));
      }, 30000);
      historyRequest = { promise, id: requestId, detached: search !== undefined || windowMode !== undefined, resolve, reject, timer };
      try { socket.send(frame); } catch (error) {
        historyRequest = null;
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
      return promise.finally(() => signal?.removeEventListener("abort", abort));
    },
    async saveModelVisibility(revision, keys, predictionModel, predictionEffort) {
      await submitTracked("manager.set_model_visibility", { revision, keys, predictionModel, predictionEffort });
    },
    async syncSessionList(legacy) {
      await submitTracked("manager.sync_session_list", legacy);
    },
    async setUnread(sessionId, unread, revision) {
      await submitTracked("manager.set_unread", { sessionId, unread, revision });
    },
    async placeSession(sessionId, placement) {
      await submitTracked("manager.place_session", { sessionId, placement });
    },
    async forkReply(sessionId, messageId, timestamp) {
      const id = await withSession("session.fork", { targetSessionId: sessionId, messageId, timestamp }, sessionId);
      if (typeof id !== "string" || !id || id === sessionId) throw new Error("branch_failed");
      return id;
    },
    async renameSession(sessionId, title) {
      await submitTracked("manager.rename_session", { sessionId, title });
    },
    async startVibe(target) {
      await withSession("session.set_mode", { targetSessionId: target.sessionId, newSession: target, mode: "vibe", action: "enter" }, target.sessionId);
    },
    async setSessionModel(provider, modelId, newSession) {
      await submitTracked("session.set_model", { provider, modelId, newSession });
    },
    projectSettings(payload) {
      return withSession(payload.patch ? "project.settings.save" : "project.settings.read", { ...payload, targetSessionId: payload.sessionId }, payload.sessionId);
    },
    async submitCommand(payload) {
      await withSession("composer.submit", payload, payload.targetSessionId);
    },
    async submitSubagentCommand(payload) {
      await submitTracked("subagent.submit", payload);
    },
    fetchNetworkHistory: (period, signal) => request("/api/network-history?period=" + encodeURIComponent(period), signal),
    fetchSessions() {
      const first = initialCatalog;
      initialCatalog = undefined;
      return first ?? request("/api/sessions");
    },
    fetchSubagentTranscript: async (file) => {
      const value = await authed(`/api/subagent-transcript?file=${encodeURIComponent(file)}`);
      return value as unknown as SubagentTranscriptResponse;
    },
    fetchSessionDetail: async (id) => {
      const value = await authed(`/api/sessions/${encodeURIComponent(id)}`);
      const nested = isRecord(value.session) ? value.session : undefined;
      const messages = nested?.messages ?? value.messages;
      const session = nested
        ? { ...nested, ...(messages !== undefined ? { messages } : {}) }
        : { ...value, messages };
      return { session: session as SessionDetail["session"] };
    },
    subscribe(listener) {
      listeners.add(listener);
      listener(undefined, state);
      if (latestVisibility !== null) listener(latestVisibility, state);
      if (latestInstances !== null) listener(latestInstances, state);
      if (latestSessionList !== null) listener(latestSessionList, state);
      if (overflow && !closed) {
        overflow = false;
        latestSnapshot = null;
        disconnect();
        connect();
      }
      if (!hydrated) {
        hydrated = true;
        const buffered = pending;
        pending = [];
        for (const frame of buffered) listener(frame, state);
      } else if (latestSnapshot !== null) {
        listener(latestSnapshot, state);
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };

  connect();
  // The first catalog can travel with the handshake. Only the first connected
  // refresh consumes it. Reconnects, manual refreshes and retries use fresh data.
  if (socket) {
    initialCatalog = request("/api/sessions", startup.signal);
    void initialCatalog.catch(() => { initialCatalog = undefined; });
  }

  return client;
}

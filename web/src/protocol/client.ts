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
  submitCommand(payload: Record<string, unknown>): Promise<void>;
  submitSubagentCommand(payload: Record<string, unknown>): Promise<void>;
  syncSessionList(legacy: SessionList): Promise<void>;
  setUnread(sessionId: string, unread: boolean, revision?: string): Promise<void>;
  placeSession(sessionId: string, placement: Placement): Promise<void>;
  renameSession(sessionId: string, title: string): Promise<void>;
  setSessionModel(provider: string, modelId: string, newSession: { sessionId: string; directory: string; startupModel: string }): Promise<void>;
  projectSettings(payload: Record<string, unknown>): Promise<unknown>;
  requestHistory(before: string, options?: { windowMode?: "around" | "before" | "after" | "turn" | "outline"; search?: string; searchIds?: string[]; occurrence?: number; signal?: AbortSignal; limit?: number }): Promise<Record<string, unknown>>;
  fetchNetworkHistory(period: string, signal: AbortSignal): Promise<unknown>;
  fetchBootstrap(): Promise<Record<string, unknown>>;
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
  const commands = new Map<string, number>();
  const submissions = new Map<string, { settings: boolean; sidebar: boolean; resolve: (value?: unknown) => void; reject: (error: Error) => void; timer: number }>();
  let historyRequest: { detached: boolean; id: string; resolve: (page: Record<string, unknown>) => void; reject: (error: Error) => void; timer: number } | null = null;
  const cancelHistory = () => { if (historyRequest) { const p = historyRequest; historyRequest = null; clearTimeout(p.timer); p.reject(new Error("历史请求已取消")); } };
  const rejectSubmissions = () => {
    cancelHistory();
    for (const entry of submissions.values()) { clearTimeout(entry.timer); entry.reject(new Error("连接断开，提交结果未知")); }
    submissions.clear();
  };

  const emit = (frame?: unknown) => {
    if (frame !== undefined) {
      if (isRecord(frame) && frame.type === "snapshot") {
        latestSnapshot = frame;
        if (listeners.size === 0) pending = [frame];
      } else if (listeners.size === 0) {
        pending.push(frame);
        if (pending.length > 200) {
          const snapshotIndex = pending.findIndex(
            (item) => isRecord(item) && item.type === "snapshot",
          );
          pending = snapshotIndex >= 0
            ? [pending[snapshotIndex], ...pending.slice(snapshotIndex + 1).slice(-199)]
            : pending.slice(-200);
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
            if (frame.ok === true) entry.resolve(entry.settings ? frame.settings : undefined);
            else entry.reject(new Error(String(frame.code ?? "提交失败")));
            if (entry.settings || entry.sidebar) return;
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
      settings: type.startsWith("project.settings."),
      sidebar: type === "manager.sync_session_list" || type === "manager.place_session" || type === "manager.set_unread",
      resolve, reject, timer,
    });
    try { socket!.send(JSON.stringify({ type, payload: { ...payload, requestId } })); }
    catch (error) { clearTimeout(timer); submissions.delete(requestId); reject(error); }
    return promise;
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
      if (type === "manager.select" || type === "manager.open_session" || type === "manager.new_session") cancelHistory();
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
    requestHistory(before, { windowMode, search, searchIds, occurrence, signal, limit = 50 } = {}) {
      if (signal?.aborted) return Promise.reject(new Error("历史请求已取消"));
      if (historyRequest?.detached) cancelHistory();
      if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("未连接，未发送"));
      if (historyRequest) return Promise.reject(new Error("历史请求正在进行"));
      const { requestId, frame } = createCommandRequest("manager.history", { before, limit, windowMode, search, searchIds, occurrence });
      const abort = () => { if (historyRequest?.id === requestId) cancelHistory(); };
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        signal?.addEventListener("abort", abort, { once: true });
        const timer = window.setTimeout(() => {
          if (historyRequest?.id === requestId) historyRequest = null;
          reject(new Error("历史请求超时"));
        }, 30000);
        historyRequest = { id: requestId, detached: search !== undefined || windowMode !== undefined, resolve, reject, timer };
        try { socket!.send(frame); } catch (error) {
          historyRequest = null;
          clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      }).finally(() => signal?.removeEventListener("abort", abort));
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
    async renameSession(sessionId, title) {
      await submitTracked("manager.rename_session", { sessionId, title });
    },
    async setSessionModel(provider, modelId, newSession) {
      await submitTracked("session.set_model", { provider, modelId, newSession });
    },
    projectSettings(payload) {
      return submitTracked(payload.patch ? "project.settings.save" : "project.settings.read", payload);
    },
    async submitCommand(payload) {
      await submitTracked("composer.submit", payload);
    },
    async submitSubagentCommand(payload) {
      await submitTracked("subagent.submit", payload);
    },
    fetchNetworkHistory: (period, signal) => request("/api/network-history?period=" + encodeURIComponent(period), signal),
    fetchBootstrap: () => authed("/api/bootstrap"),
    fetchSessions: () => request("/api/sessions"),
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

  return client;
}

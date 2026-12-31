import { localReplyStart, replyTiming } from "../../lib/reply-time";
import type {
  DraftState,
  InteractionError,
  InteractionRequest,
  MessageBlock,
  MessageRole,
  MetaState,
  ModelRef,
  Notification,
  ServerFrame,
  SessionModeState,
  SessionSummary,
  TodoBudgetItem,
  TodoItem,
  TodoPhase,
  ToolExecution,
  ToolStatus,
  UiMessage,
  UsageState,
} from "../types";
import { asNumber, asString, asStringArray, isRecord } from "../guards";
import { basename } from "../tool-view";

export function normalizeFrame(frame: ServerFrame): ServerFrame {
  if (!frame || typeof frame !== "object") return { type: "unknown" };
  const payload = isRecord(frame.payload) ? frame.payload : undefined;
  // `{type, payload:{...}}` and `{type, ...fields}` both end up flat. Explicit
  // outer fields win so a future envelope cannot hide the discriminator.
  return payload ? { ...payload, ...frame } : frame;
}

export function normalizeModel(raw: unknown): ModelRef | null {
  if (!isRecord(raw)) return null;
  const provider = asString(raw.provider);
  const id = asString(raw.id ?? raw.modelId ?? raw.model);
  if (!provider && !id) return null;
  return {
    ...raw,
    provider,
    id,
    name: typeof raw.name === "string" ? raw.name : undefined,
  };
}

export function normalizeModels(raw: unknown): ModelRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeModel)
    .filter((model): model is ModelRef => model !== null);
}

export function normalizeSession(raw: unknown): SessionSummary | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id ?? raw.sessionId);
  if (!id) return null;
  const rawSubagentCount = asNumber(raw.subagentCount);
  return {
    id,
    ...(typeof raw.projectId === "string" && { projectId: raw.projectId }),
    title: typeof raw.title === "string" ? raw.title.trim() || null : null,
    cwd: typeof raw.cwd === "string" ? raw.cwd : null,
    path: typeof raw.path === "string" ? raw.path : null,
    model: normalizeModel(raw.model),
    modified:
      typeof raw.modified === "string"
        ? raw.modified
        : typeof raw.modified === "number" &&
            Number.isFinite(raw.modified) &&
            Math.abs(raw.modified) <= 8.64e15
          ? new Date(raw.modified).toISOString()
          : null,
    messageCount: asNumber(raw.messageCount),
    subagentCount:
      typeof rawSubagentCount === "number" && rawSubagentCount >= 0
        ? Math.floor(rawSubagentCount)
        : undefined,
  };
}

export function normalizeSessions(raw: unknown): SessionSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeSession)
    .filter((session): session is SessionSummary => session !== null);
}

// A full catalog replaces membership, but a missing native title must not
// erase a name already supplied by the live session or a rename event.
export function replaceCatalog(previous: SessionSummary[], incoming: unknown): SessionSummary[] {
  const titles = new Map(previous.map(item => [item.id, item.title]));
  return normalizeSessions(incoming).map(item => ({
    ...item,
    title: item.title ?? titles.get(item.id) ?? null,
  }));
}

export function mergeSessions(
  previous: SessionSummary[],
  incoming: unknown,
): SessionSummary[] {
  const merged = new Map(previous.map((item) => [item.id, item]));
  for (const item of normalizeSessions(incoming)) {
    const old = merged.get(item.id);
    const currentTime = Date.parse(item.modified ?? "") || 0;
    const oldTime = Date.parse(old?.modified ?? "") || 0;
    if (!old || currentTime >= oldTime) {
      merged.set(item.id, {
        ...item,
        // The host's project list reports file writes, including a bare resume.
        // Only the machine catalog and live message events own activity order.
        modified: old?.modified ?? item.modified,
        // Project snapshots often omit the first-question title derived by the catalog.
        title: item.title ?? old?.title ?? null,
        cwd: item.cwd || old?.cwd,
        model: item.model ?? old?.model,
        subagentCount: item.subagentCount ?? old?.subagentCount,
      });
    } else if ((!old.title && item.title) || (old.subagentCount === undefined && item.subagentCount !== undefined)) {
      merged.set(item.id, {
        ...old,
        title: old.title ?? item.title,
        subagentCount: old.subagentCount ?? item.subagentCount,
      });
    }
  }
  return [...merged.values()];
}

function statusFromRaw(
  raw: Record<string, unknown>,
  defaultStatus: ToolStatus = "completed",
): ToolStatus {
  return raw.isError
    ? "failed"
    : raw.status
      ? normalizeToolStatus(raw.status)
      : raw.result !== undefined
        ? "completed"
        : defaultStatus;
}

export function normalizeBlock(
  raw: unknown,
  messageStreaming = false,
): MessageBlock | null {
  if (!isRecord(raw)) return null;
  const type = asString(raw.type);
  if (type === "text") {
    return { type: "text", text: asString(raw.text) };
  }
  if (type === "thinking") {
    return { type: "thinking", text: asString(raw.text ?? raw.thinking) };
  }
  if (type === "toolCall") {
    const id = asString(raw.id ?? raw.toolCallId);
    if (!id) return null;
    return {
      type: "toolCall",
      id,
      toolCallId: id,
      name: asString(raw.name ?? raw.toolName, "tool"),
      args: raw.args ?? raw.arguments,
      argsText: typeof raw.argsText === "string" ? raw.argsText : undefined,
      result: raw.result,
      resultText:
        typeof raw.resultText === "string" ? raw.resultText : undefined,
      isError: Boolean(raw.isError),
      status: statusFromRaw(raw, messageStreaming ? "running" : "completed"),
      // A `js` call carries its inner calls here; the card and the artifact
      // pane rebuild file writes from them, so the field must survive
      // normalization.
      ...(raw.details !== undefined ? { details: raw.details } : {}),
    };
  }
  if (type === "tool") {
    const id = asString(raw.toolCallId ?? raw.id);
    if (!id) return null;
    return {
      type: "tool",
      toolCallId: id,
      name: asString(raw.name ?? raw.toolName, "tool"),
      status: statusFromRaw(raw, messageStreaming ? "running" : "completed"),
      args: raw.args,
      result: raw.result,
      ...(raw.details !== undefined ? { details: raw.details } : {}),
    };
  }
  if (type === "image") {
    return {
      type: "image",
      url: typeof raw.url === "string" ? raw.url : undefined,
      alt: typeof raw.alt === "string" ? raw.alt : undefined,
    };
  }
  if (typeof raw.text === "string") {
    return { type: "text", text: raw.text };
  }
  return null;
}

export function normalizeMessage(
  raw: unknown,
  index = 0,
): UiMessage | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id, `message-${index}`);
  const role = asString(raw.role, "assistant") as MessageRole;
  const failure = raw.replyFailure ?? (role === "assistant" && raw.isError ? "failed" : undefined);
  const replyFailure = failure === "auth" || failure === "network" || failure === "timeout" ||
    failure === "rate_limit" || failure === "failed" || failure === "empty" ? failure : undefined;
  const timing = replyTiming(raw.replyTiming);
  const isStreaming = Boolean(raw.streaming);
  const blocks = Array.isArray(raw.blocks)
    ? raw.blocks
        .map((block) => normalizeBlock(block, isStreaming))
        .filter((block): block is MessageBlock => block !== null)
    : [];
  if (!blocks.length && typeof raw.text === "string" && raw.text.length > 0) {
    blocks.push({ type: "text", text: raw.text });
  }
  return {
    id,
    role,
    ...(raw.truncated === true || (Array.isArray(raw.blocks) &&
      raw.blocks.some((block) => isRecord(block) && block.truncated === true)) ? { truncated: true } : {}),
    ...(timing ? { replyTiming: timing } : {}),
    ...(replyFailure ? { replyFailure } : {}),
    attribution:
      typeof raw.attribution === "string" ? raw.attribution : undefined,
    synthetic: raw.synthetic === true,
    steering: raw.steering === true,
    herdSkill: raw.herdSkill === true,
    blocks,
    streaming: isStreaming,
    timestamp: asNumber(raw.timestamp) ?? (typeof raw.timestamp === "string" ? asNumber(Date.parse(raw.timestamp)) : undefined),
    toolCallId:
      typeof raw.toolCallId === "string" ? raw.toolCallId : undefined,
    toolName: typeof raw.toolName === "string" ? raw.toolName : undefined,
    isError: Boolean(raw.isError),
    ...(raw.details !== undefined ? { details: raw.details } : {}),
    command: typeof raw.command === "string" ? raw.command : undefined,
    output: typeof raw.output === "string" ? raw.output : undefined,
    exitCode: asNumber(raw.exitCode),
    code: typeof raw.code === "string" ? raw.code : undefined,
    customType: typeof raw.customType === "string" ? raw.customType : undefined,
    excludeFromContext: Boolean(raw.excludeFromContext),
    path: typeof raw.path === "string" ? raw.path : undefined,
    content: typeof raw.content === "string" ? raw.content : undefined,
    summary: typeof raw.summary === "string" ? raw.summary : undefined,
  };
}

export function normalizeMessages(raw: unknown): UiMessage[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((message, index) => normalizeMessage(message, index))
    .filter((message): message is UiMessage => message !== null);
}

export function normalizeToolStatus(
  raw: unknown,
  isError = false,
): ToolStatus {
  if (isError) return "failed";
  if (raw === "completed" || raw === "failed" || raw === "error") return raw;
  return "running";
}

export function normalizeToolExecution(
  raw: unknown,
  fallbackId: string,
): ToolExecution | null {
  if (!isRecord(raw)) return null;
  const id = asString(raw.id ?? raw.toolCallId, fallbackId);
  if (!id) return null;
  const isError = Boolean(raw.isError);
  const hasResult = raw.result !== undefined;
  const status = raw.status
    ? normalizeToolStatus(raw.status, isError)
    : isError
      ? "failed"
      : hasResult
        ? "completed"
        : "running";
  return {
    id,
    name: asString(raw.name ?? raw.toolName, "tool"),
    status,
    toolCallId: asString(raw.toolCallId ?? raw.id, id),
    toolName: asString(raw.toolName ?? raw.name, "tool"),
    args: raw.args,
    argsText: typeof raw.argsText === "string" ? raw.argsText : undefined,
    partialResult: raw.partialResult,
    result: raw.result,
    isError,
    messageId: typeof raw.messageId === "string" ? raw.messageId : undefined,
  };
}

export function normalizeToolMap(
  raw: unknown,
): Record<string, ToolExecution> | null {
  if (!isRecord(raw)) return null;
  const tools: Record<string, ToolExecution> = {};
  for (const [key, value] of Object.entries(raw)) {
    const tool = normalizeToolExecution(value, key);
    if (tool) tools[tool.id] = tool;
  }
  return tools;
}

export function normalizeUsage(raw: unknown): UsageState | null {
  if (!isRecord(raw)) return null;
  return raw as UsageState;
}

function queueIds(ids: unknown, texts: unknown): (string | null)[] {
  if (!Array.isArray(texts) || !texts.every(t => typeof t === "string") || !Array.isArray(ids) || ids.length !== texts.length) return [];
  return ids.filter((_, index) => texts[index].length > 0)
    .map(id => typeof id === "string" ? id : null);
}

export function normalizeQueue(raw: unknown): import("../types").QueueState {
  const value = isRecord(raw) ? raw : {};
  return {
    ...(isRecord(value.itemIds) ? {itemIds: {
      steering: queueIds(value.itemIds.steering, value.steering), followUp: queueIds(value.itemIds.followUp, value.followUp),
    }} : {}),
    steering: asStringArray(value.steering),
    followUp: asStringArray(value.followUp),
  };
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeTodoTask(raw: unknown): TodoItem | null {
  if (!isRecord(raw)) return null;
  const content = asString(raw.content ?? raw.task ?? raw.title);
  if (!content) return null;
  const todoId = asString(raw.todoId ?? raw.id);
  const description = typeof raw.description === "string" ? raw.description : undefined;
  const budget = finiteNumber(raw.budget);
  const spent = finiteNumber(raw.spent);
  const remaining = finiteNumber(raw.remaining);
  const overdraft = finiteNumber(raw.overdraft);
  return {
    content,
    status: asString(raw.status, "pending"),
    ...(description !== undefined ? { description } : {}),
    ...(todoId ? { todoId } : {}),
    ...(budget !== undefined ? { budget } : {}),
    ...(spent !== undefined ? { spent } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(overdraft !== undefined ? { overdraft } : {}),
  };
}

export function normalizeTodoBudget(raw: unknown): TodoBudgetItem[] {
  const source = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.items)
      ? raw.items
      : [];
  const out: TodoBudgetItem[] = [];
  for (const entry of source) {
    if (!isRecord(entry)) continue;
    const content = asString(entry.content ?? entry.task ?? entry.title);
    if (!content) continue;
    const item: TodoBudgetItem = { content };
    const id = asString(entry.id);
    if (id) item.id = id;
    const phase = asString(entry.phase);
    if (phase) item.phase = phase;
    const status = asString(entry.status);
    if (status) item.status = status;
    const budget = finiteNumber(entry.budget);
    if (budget !== undefined) item.budget = budget;
    const spent = finiteNumber(entry.spent);
    if (spent !== undefined) item.spent = spent;
    const remaining = finiteNumber(entry.remaining);
    if (remaining !== undefined) item.remaining = remaining;
    const overdraft = finiteNumber(entry.overdraft);
    if (overdraft !== undefined) item.overdraft = overdraft;
    out.push(item);
  }
  return out;
}

function mergeTaskBudget(task: TodoItem, item: TodoBudgetItem): TodoItem {
  const next: TodoItem = { ...task };
  const todoId = task.todoId ?? item.id;
  if (todoId) next.todoId = todoId;
  if (item.budget !== undefined) next.budget = item.budget;
  if (item.spent !== undefined) next.spent = item.spent;
  if (item.remaining !== undefined) next.remaining = item.remaining;
  if (item.overdraft !== undefined) next.overdraft = item.overdraft;
  return next;
}

function attachTodoBudget(phases: TodoPhase[], budget: TodoBudgetItem[]): {
  phases: TodoPhase[];
  tasks: TodoItem[];
} {
  const remaining = [...budget];
  const nextPhases = phases.map((phase) => ({
    ...phase,
    tasks: phase.tasks.map((task) => {
      let index = -1;
      if (task.todoId) index = remaining.findIndex((item) => item.id === task.todoId);
      if (index < 0) {
        index = remaining.findIndex(
          (item) => item.phase === phase.name && item.content === task.content,
        );
      }
      if (index < 0) index = remaining.findIndex((item) => item.content === task.content);
      if (index < 0) return task;
      const item = remaining.splice(index, 1)[0];
      return mergeTaskBudget(task, item);
    }),
  }));
  return { phases: nextPhases, tasks: nextPhases.flatMap((phase) => phase.tasks) };
}

export function normalizeTodos(raw: unknown, budgetRaw?: unknown): {
  phases: TodoPhase[];
  tasks: TodoItem[];
} {
  const source = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.phases)
      ? raw.phases
      : isRecord(raw) && Array.isArray(raw.tasks)
        ? [raw]
        : [];
  const phases: TodoPhase[] = [];
  for (const entry of source) {
    if (!isRecord(entry)) continue;
    if (Array.isArray(entry.tasks)) {
      phases.push({
        name: asString(entry.name ?? entry.title, "Todo"),
        tasks: entry.tasks
          .map((task) => normalizeTodoTask(task))
          .filter((task): task is TodoItem => task !== null),
      });
    } else if (entry.content || entry.status) {
      const task = normalizeTodoTask(entry);
      if (task) {
        const last = phases[phases.length - 1];
        if (last && last.name === "Todo") last.tasks.push(task);
        else phases.push({ name: "Todo", tasks: [task] });
      }
    }
  }
  const budget = normalizeTodoBudget(budgetRaw);
  if (budget.length > 0) return attachTodoBudget(phases, budget);
  return { phases, tasks: phases.flatMap((phase) => phase.tasks) };
}

export function normalizeModes(
  raw: unknown,
): SessionModeState | Record<string, unknown> {
  return isRecord(raw) ? (raw as SessionModeState) : {};
}

export function normalizeDraft(
  raw: unknown,
  current?: DraftState,
): DraftState {
  if (!isRecord(raw))
    return current ?? { rev: 0, text: "", origin: "tui" };
  const cursor = raw.cursor;
  return {
    rev: asNumber(raw.rev) ?? 0,
    text: asString(raw.text),
    cursor:
      typeof cursor === "number" || isRecord(cursor)
        ? (cursor as DraftState["cursor"])
        : undefined,
    origin: raw.origin === "web" ? "web" : "tui",
    images: Array.isArray(raw.images) ? raw.images : [],
    texts: Array.isArray(raw.texts) ? raw.texts : [],
    composer: isRecord(raw.composer) ? raw.composer : {},
  };
}

export function normalizeNotifications(raw: unknown): Notification[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((entry, index): Notification | null => {
      if (typeof entry === "string") {
        return { id: `notice-${index}`, level: "info", message: entry };
      }
      if (!isRecord(entry)) return null;
      const message = asString(entry.message);
      if (!message) return null;
      return {
        id: asString(entry.id, `notice-${index}`),
        level: asString(entry.level, "info"),
        message,
      };
    })
    .filter((entry): entry is Notification => entry !== null);
}

export function normalizeInteractionError(
  raw: unknown,
): InteractionError | null {
  if (!isRecord(raw)) return null;
  const errors = isRecord(raw.errors)
    ? Object.fromEntries(
        Object.entries(raw.errors).map(([key, value]) => [key, String(value)]),
      )
    : null;
  return {
    code: typeof raw.code === "string" ? raw.code : undefined,
    message: typeof raw.message === "string" ? raw.message : undefined,
    errors,
  };
}

export function normalizeInteraction(
  raw: unknown,
): InteractionRequest | null {
  if (!isRecord(raw)) return null;
  const request = isRecord(raw.request) ? raw.request : raw;
  const payload = request.payload;
  const payloadRecord = isRecord(payload) ? payload : undefined;
  const id = asString(
    request.id ??
      request.requestId ??
      (isRecord(raw) ? raw.requestId : undefined) ??
      payloadRecord?.id ??
      payloadRecord?.requestId ??
      payloadRecord?.reviewId,
  );
  if (!id) return null;
  return {
    id,
    kind: asString(request.kind ?? request.type, "confirm"),
    payload,
  };
}

export function normalizeInteractions(raw: unknown): InteractionRequest[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(normalizeInteraction)
    .filter((entry): entry is InteractionRequest => entry !== null);
}

export function pickSnapshot(frame: ServerFrame): ServerFrame {
  if (isRecord(frame.snapshot)) {
    return {
      ...frame.snapshot,
      type: frame.type,
      models: frame.models ?? frame.snapshot.models,
      modes: frame.modes ?? frame.snapshot.modes,
      sessions: frame.sessions ?? frame.snapshot.sessions,
    };
  }
  return frame;
}

export function metaFromSnapshot(
  snap: ServerFrame,
  previous: MetaState,
): MetaState {
  const raw = isRecord(snap.meta) ? snap.meta : {};
  const rawThinking = raw.thinkingLevel !== undefined ? raw.thinkingLevel : snap.thinkingLevel;
  const model = normalizeModel(raw.model) ?? normalizeModel(snap.model) ?? previous.model ?? null;
  const changedModel = model && (model.id !== previous.model?.id || model.provider !== previous.model?.provider);
  return {
    ...previous,
    ...raw,
    setWorkingMessage: typeof raw.setWorkingMessage === "string" ? raw.setWorkingMessage : null,
    historyReplyId: typeof raw.historyReplyId === "string" ? raw.historyReplyId : null,
    composerPrediction: typeof raw.composerPrediction === "string" ? raw.composerPrediction : null,
    savedDirectories: snap.readOnlyHistory === true && Array.isArray(raw.savedDirectories) &&
      raw.savedDirectories.every(path => typeof path === "string") ? raw.savedDirectories : undefined,
    replyLocalStart: localReplyStart(raw.replyElapsedMs),
    model,
    thinkingLevel:
      rawThinking === null
        ? null
        : typeof rawThinking === "string"
          ? rawThinking
          : changedModel ? null : previous.thinkingLevel ?? null,
    thinkingLevels: Array.isArray(raw.thinkingLevels)
      ? raw.thinkingLevels.map(String)
      : Array.isArray(snap.thinkingLevels)
        ? snap.thinkingLevels.map(String)
        : changedModel ? [] : previous.thinkingLevels,
    modes: isRecord(raw.modes)
      ? normalizeModes(raw.modes)
      : snap.modes !== undefined
        ? normalizeModes(snap.modes)
        : previous.modes ?? {},
    busy:
      typeof raw.busy === "boolean"
        ? raw.busy
        : typeof snap.streaming === "boolean"
          ? snap.streaming
          : previous.busy,
    title:
      typeof raw.title === "string"
        ? raw.title
        : typeof snap.session === "object" && isRecord(snap.session)
          ? typeof snap.session.title === "string"
            ? snap.session.title
            : previous.title
          : previous.title,
    fence: isRecord(raw.fence)
      ? raw.fence
      : isRecord(snap.fence)
        ? snap.fence
        : previous.fence ?? null,
  };
}

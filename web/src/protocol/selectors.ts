import type {
  DisplayGroup,
  ModelRef,
  UsageState,
  WebState,
} from "./types";
import { asNumber, isRecord } from "./guards";

export function selectDisplayGroups(state: WebState): DisplayGroup[] {
  const groups: DisplayGroup[] = [];
  for (const message of state.messages) {
    if (message.role === "user") {
      groups.push({ kind: "user", id: message.id, messages: [message] });
      continue;
    }
    if (message.role === "bashExecution" || message.role === "pythonExecution") {
      groups.push({ kind: "terminal", id: message.id, messages: [message] });
      continue;
    }
    if (
      message.role === "compactionSummary" ||
      message.role === "branchSummary"
    ) {
      groups.push({ kind: "boundary", id: message.id, messages: [message] });
      continue;
    }
    const blocks = message.blocks ?? [];
    const hasTool = blocks.some(
      (block) => block.type === "tool" || block.type === "toolCall",
    );
    const hasText = blocks.some(
      (block) => block.type === "text" && block.text.length > 0,
    );
    if (hasTool && !hasText) {
      groups.push({ kind: "processing", id: message.id, messages: [message] });
    } else if (hasText) {
      groups.push({ kind: "assistant", id: message.id, messages: [message] });
    } else {
      groups.push({ kind: "other", id: message.id, messages: [message] });
    }
  }
  return groups;
}

export type UsageView = {
  percent: number;
  percentKnown: boolean;
  tokens: number | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  contextWindow: number | null;
  cost: number | null;
};

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function selectUsage(state: WebState): UsageView {
  const usage = state.usage;
  const tokenValue = usage?.tokens;
  const tokenRecord = isRecord(tokenValue) ? tokenValue : undefined;
  const context = usage?.context;
  const input = asNumber(tokenRecord?.input) ?? 0;
  const output = asNumber(tokenRecord?.output) ?? 0;
  const cacheRead = asNumber(tokenRecord?.cacheRead) ?? 0;
  const cacheWrite = asNumber(tokenRecord?.cacheWrite) ?? 0;
  const summed = input + output + cacheRead + cacheWrite;
  const total =
    finiteNumber(tokenValue) ??
    asNumber(tokenRecord?.total) ??
    (summed > 0 ? summed : null);
  const contextTokensRaw =
    finiteNumber(context?.tokens) ?? finiteNumber(context?.token_count);
  const contextTokens = contextTokensRaw ?? 0;
  const contextWindow =
    finiteNumber(usage?.contextWindow) ??
    finiteNumber(context?.contextWindow) ??
    finiteNumber(context?.max_context_tokens) ??
    null;
  const explicitPercent =
    finiteNumber(usage?.percent) ?? finiteNumber(context?.percent);
  const percentFromContext =
    contextTokensRaw !== null && contextWindow !== null && contextWindow > 0
      ? (contextTokensRaw / contextWindow) * 100
      : null;
  const percentRawValue = explicitPercent ?? percentFromContext;
  const percentKnown = percentRawValue !== null;
  const cost = isRecord(usage?.cost)
    ? asNumber(usage.cost.total)
    : asNumber(usage?.cost);
  return {
    percent:
      percentRawValue === null
        ? 0
        : Math.max(0, Math.min(100, Math.floor(percentRawValue))),
    percentKnown,
    tokens: total ?? (contextTokens || null),
    input,
    output,
    cacheRead,
    cacheWrite,
    contextWindow,
    cost: cost ?? null,
  };
}

export function selectModelKey(model: ModelRef | null): string {
  return model ? `${model.provider}/${model.id}` : "";
}

export function selectModeStatus(
  modes: WebState["modes"] | null | undefined,
  mode: "plan" | "vibe" | "goal" | "loop",
): string {
  const entry = isRecord(modes) ? modes[mode] : undefined;
  if (isRecord(entry) && typeof entry.status === "string") return entry.status;
  if (typeof entry === "string") return entry;
  return "inactive";
}

export function selectWorkingText(state: WebState): string | null {
  const working = state.meta.setWorkingMessage;
  if (typeof working === "string" && working.trim()) return working.trim();
  const status = state.meta.setStatus;
  return typeof status === "string" && status.trim() ? status.trim() : null;
}


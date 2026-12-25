// Pure paging decisions. The Station owns the transcript and commits pages;
// this module only answers "which messages does this window contain?".

import { isRealUser } from "../../shared/transcript-groups.mjs";

export const MAX_HISTORY_LIMIT = 200;
const DEFAULT_PAGE_LIMIT = 50;

// A page must not start in the middle of a turn. When the first message is not
// a real user, walk back to the nearest real user and include it. Legacy
// transcripts without attribution have no real-user boundary, so they keep the
// requested window instead of backtracking to the beginning.
//
// Exported because a caller that rebuilds only part of a transcript has to know
// how far back the walk can reach; asking for exactly the page would cut the
// walk short and start the frame inside a turn.
export const TURN_ALIGN_LIMIT = 400;

/**
 * The page size a request asks for, or null when the request is invalid.
 *
 * Paging validates the limit before it looks for the cursor, and a caller that
 * resolves the cursor against its own index has to keep that order: an
 * impossible limit is the answer whether or not the cursor exists, so reporting
 * `stale_cursor` first would tell a caller to refetch a page it never asked for.
 */
export function normalizeHistoryLimit(limit) {
  const requested = limit === undefined ? DEFAULT_PAGE_LIMIT : Number(limit);
  return Number.isInteger(requested) && requested > 0
    ? Math.min(requested, MAX_HISTORY_LIMIT)
    : null;
}

export function alignToTurnStart(messages, start) {
  if (start <= 0) return start;
  if (isRealUser(messages[start])) return start;
  const floor = Math.max(0, start - TURN_ALIGN_LIMIT);
  for (let index = start - 1; index >= floor; index -= 1) {
    if (isRealUser(messages[index])) return index;
  }
  return start;
}

// Returns either { ok: false, code } or the raw page slice plus its cursor
// metadata. The caller maps entries to its own capped view; paging stays pure.
//
// `origin` is the ordinal of `messages[0]` within the whole transcript. A caller
// that holds only a window passes where that window starts, and the answer is
// still expressed in whole-transcript ordinals — so a cursor resolves against
// the same numbers whether the caller kept everything or one page.
export function planHistoryPage({ messages, before, limit, origin = 0 } = {}) {
  const pageLimit = normalizeHistoryLimit(limit);
  if (pageLimit === null) return { ok: false, code: "invalid_limit" };

  const base = Number.isInteger(origin) && origin > 0 ? origin : 0;
  const cursor = String(before ?? "");
  const local = messages.findIndex((message) => message.id === cursor);
  if (local < 0) return { ok: false, code: "stale_cursor" };

  const index = base + local;
  const rawStart = Math.max(0, index - pageLimit);
  const start = base + alignToTurnStart(messages, Math.max(0, rawStart - base));
  const page = messages.slice(start - base, local);
  return {
    ok: true,
    start,
    index,
    messages: page,
    history: {
      hasMore: start > 0,
      oldestId: page[0]?.id ?? null,
    },
  };
}

// Search jumps use the branch's sorted turn boundaries. Only the selected
// interval needs to be projected. Keep the requested row even when one
// unusually long turn spans more than a page.
export function planHistoryWindow({ at, total, turns, mode, limit }) {
  if (at < 0 || at >= total) return { ok: false, code: "stale_cursor" };
  if (!["around", "before", "after"].includes(mode)) return { ok: false, code: "invalid_window" };
  const size = normalizeHistoryLimit(limit);
  if (!size) return { ok: false, code: "invalid_limit" };
  const left = mode === "before" ? size : Math.floor(size / 2);
  const right = mode === "after" ? size : size - left;
  let start = mode === "after" ? at + 1 : Math.max(0, at - left);
  let end = mode === "before" ? at : Math.min(total, at + (mode === "after" ? 1 : 0) + right);
  // Move the outer edges inward to complete turns where possible. Never
  // move a continuation's shared edge, which would skip or repeat a row.
  if (mode !== "after" && start > 0) {
    const aligned = turns[lowerBound(turns, start)];
    if (aligned < end && aligned <= at) start = aligned;
  }
  if (mode !== "before" && end < total) {
    const aligned = turns[lowerBound(turns, end + 1) - 1];
    if (aligned > at && aligned > start) end = aligned;
  }
  return { ok: true, start, end };
}

function lowerBound(list, value) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const middle = Math.floor((lo + hi) / 2);
    if (list[middle] < value) lo = middle + 1;
    else hi = middle;
  }
  return lo;
}

// Include finalized live prompts the host has not appended to its branch yet.
// The common case reuses the sorted index without copying or walking history.
export function turnOrdinals(index, base, messages) {
  const stored = index?.turnMessageOrdinals ?? [];
  const tail = [];
  for (let i = Math.max(0, (index?.entryOfMessage.length ?? 0) - base); i < messages.length; i++) {
    if (isRealUser(messages[i])) tail.push(base + i);
  }
  return tail.length ? stored.concat(tail) : stored;
}

// Cross-window folding needs durable prompt IDs and status, never bodies,
// tool arguments, attachments or the intervening rendered pages.
export function turnOutline(turns, start, limit, total, entryAt) {
  const outline = [];
  for (let i = start; i < turns.length && i < start + limit; i++) {
    const prompt = entryAt(turns[i]);
    const end = turns[i + 1] ?? total;
    let failed = false;
    let blocked = end === turns[i] + 1;
    for (let at = turns[i] + 1; at < end; at++) {
      const msg = entryAt(at)?.message;
      if (msg?.role === "assistant") failed = Boolean(msg.isError || msg.stopReason === "error" || msg.replyFailure || msg.errorMessage);
      if (msg?.streaming) blocked = true;
    }
    outline.push({
      id: prompt.id, failed, blocked, steering: Boolean(prompt.message?.steering),
      attachments: Array.isArray(prompt.message?.content) && prompt.message.content.some((b) => b.type === "image"),
    });
  }
  return outline;
}

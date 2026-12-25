import type { UiMessage } from "../protocol/types";
import { MessageLog } from "../protocol/message-log";
import { normalizeMessages } from "../protocol/reducers/normalize";
import { isRecord } from "../protocol/guards";
import { isRealUser } from "../../../src/shared/transcript-groups.mjs";
import { boundMessages, messageWeight } from "./message-budget";
import { WeightedCache } from "./weighted-cache";
import { projectTurns, turnBookmarks, type TurnPage } from "./turn-pages";
import type { SearchHistory } from "./conversation-search";

const PAGE_SIZE = 24;
export type HistoryDirection = "before" | "after";

export function historyEdge(before: boolean, after: boolean, height: number, top: number, bottom: number,
	motion?: HistoryDirection, evicted?: HistoryDirection): HistoryDirection | undefined {
	if (height <= 0) return;
	const margin = Math.min(320, height / 3);
	// If even a full window fits (e.g. all turns folded), don't immediately
	// re-fetch the opposite edge just evicted by the memory budget.
	if (!motion && top <= 1 && bottom <= margin && evicted) {
		if (evicted === "before") return after ? "after" : undefined;
		return before ? "before" : undefined;
	}
	if (before && motion === "before" && top <= margin) return "before";
	if (after && bottom <= margin && (motion !== "before" || bottom <= 1)) return "after";
	// A jump may land exactly at the first prompt, with no room to scroll up.
	if (before && top <= 1) return "before";
}

// The visible history range is separate from the live log. Mixing two
// non-adjacent ranges would give the next snapshot a false prepend cursor.
export type HistoryWindow = {
	messages: MessageLog;
	start: number;
	earlierTurns: number;
	hasLater: boolean;
	comparison?: TurnPage[];
	evicted?: HistoryDirection;
};

// Keep a fold as one lightweight interval when both neighbors survive.
// Once an endpoint is evicted the remaining messages are contiguous again.
function retainComparison(previous: TurnPage[], projected: TurnPage[]) {
	const first = previous.findIndex((p) => p.outline);
	if (first < 1) return;
	const right = previous.findLastIndex((p) => p.outline) + 1;
	const split = projected.findIndex((p) => p.id === previous[right].id);
	if (split <= 0 || projected[split - 1].id !== previous[first - 1].id) return;
	return [...projected.slice(0, split), ...previous.slice(first, right), ...projected.slice(split)];
}

// A slow request may complete after a direction change. Protect the visible
// turn, but never grow the minimum with every page of a giant single reply.
function protectedCount(rows: UiMessage[], prepend: boolean, edge?: string) {
	const index = edge ? rows.findIndex((m) => m.id === edge) : -1;
	if (index < 0) return 2;
	let length = rows.length - index;
	if (prepend) {
		length = index + 1;
		while (length < rows.length && !isRealUser(rows[length])) length++;
	}
	return Math.max(2, Math.min(length, PAGE_SIZE));
}

export async function readWindow(request: SearchHistory, anchor: string, signal: AbortSignal,
	mode: "around" | "before" | "after" | "turn" = "around", previous?: HistoryWindow,
	visibleEdge?: () => string | undefined): Promise<HistoryWindow | null> {
	const page = await request(anchor, { windowMode: mode, limit: PAGE_SIZE, signal });
	if (signal.aborted) return null;
	if (mode === "turn" && (page.code === "invalid_window" || page.code === "stale_cursor")) return null;
	if (page.ok === false) throw new Error("历史记录已变化");
	const meta = page.history;
	// A legacy agent interprets the anchor as an ordinary before cursor.
	// Discard its reply and let the existing paged reader handle the jump.
	if (isRecord(meta) && !meta.windowMode && Array.isArray(page.messages)) return null;
	if (!isRecord(meta) || meta.windowMode !== mode || meta.anchorId !== anchor ||
		typeof meta.start !== "number" || !Number.isSafeInteger(meta.start) || meta.start < 0 ||
		typeof meta.earlierTurns !== "number" || !Number.isSafeInteger(meta.earlierTurns) || meta.earlierTurns < 0) {
		throw new Error("历史定位响应不完整");
	}
	const incoming = normalizeMessages(page.messages);
	const { start, earlierTurns } = meta;
	const hasLater = meta.hasLater === true;
	if (!incoming.length) throw new Error("历史记录已变化");
	if (mode === "around" || mode === "turn") {
		const present = mode === "turn" ? Number(anchor) > earlierTurns &&
			Number(anchor) <= earlierTurns + incoming.filter(isRealUser).length : incoming.some((m) => m.id === anchor);
		if (!present) throw new Error("消息已不在当前对话中");
		return { messages: MessageLog.from(incoming), start, earlierTurns, hasLater };
	}
	if (!previous) throw new Error("缺少历史窗口");
	const prepend = mode === "before";
	const rows = Array.from(previous.messages);
	// A comparison contains real messages on both sides of a gap. Validate
	// the join in turn coordinates there, not by counting missing bodies.
	let adjacent: boolean;
	if (previous.comparison) {
		adjacent = prepend
			? earlierTurns + incoming.filter(isRealUser).length === previous.earlierTurns
			: earlierTurns === previous.earlierTurns + turnBookmarks(previous.comparison).length;
	} else {
		adjacent = prepend
			? previous.start === -1 || start + incoming.length === previous.start
			: previous.start + rows.length === start;
	}
	if (!adjacent) throw new Error("历史记录已变化");

	const protect = protectedCount(rows, prepend, visibleEdge?.());
	const all = prepend ? [...incoming, ...rows] : [...rows, ...incoming];
	const chunk = boundMessages(all, prepend ? "head" : "tail", incoming.length + protect);
	const messages = MessageLog.from(chunk.rows);
	const result: HistoryWindow = {
		messages, start: prepend ? start : start + incoming.length - chunk.rows.length,
		earlierTurns: prepend ? earlierTurns : previous.earlierTurns + chunk.turns,
		hasLater: prepend ? previous.hasLater || chunk.rows.length < all.length : hasLater,
	};
	if (chunk.rows.length < all.length) result.evicted = prepend ? "after" : "before";
	if (previous.comparison) {
		const projected = projectTurns(messages, null).pages;
		result.comparison = retainComparison(previous.comparison, projected);
		if (result.comparison) {
			if (!prepend) result.start = previous.start + chunk.dropped;
		} else if (!prepend) {
			// Both edges are now on the far side of the skipped interval.
			result.earlierTurns = earlierTurns + incoming.filter(isRealUser).length - turnBookmarks(projected).length;
		}
	}
	return result;
}

// Scoped to a single live history lineage. Never cache the active stream,
// sparse comparison views, or ranges built by paging.
export class RecentHistory {
	private readonly ranges = new WeightedCache<number, HistoryWindow>(4, 8 * 1024 * 1024);

	async open(request: SearchHistory, target: number | string, signal: AbortSignal) {
		if (signal.aborted) return null;
		const hit = this.ranges.find((range) => typeof target === "string"
			? range.messages.some((m) => m.id === target)
			: range.earlierTurns < target && target <= range.earlierTurns + range.messages.filter(isRealUser).length);
		if (hit) return hit;
		const page = await readWindow(request, String(target), signal, typeof target === "string" ? "around" : "turn");
		if (page && page.hasLater && !page.messages.some((m) => Boolean(m.streaming))) {
			let weight = 0;
			for (const row of page.messages) weight += messageWeight(row);
			this.ranges.set(page.start, page, weight);
		}
		return page;
	}
}

function outlinePage(raw: unknown, number: number): TurnPage {
	if (!isRecord(raw) || typeof raw.id !== "string") throw new Error("无效的轮次索引");
	const id = raw.id;
	return {
		id, number, isSteer: raw.steering === true, preview: "第 " + number + " 轮",
		user: { kind: "user", id, message: { id, role: "user" } }, processing: null, extras: [],
		outline: { blocked: raw.blocked === true, failed: raw.failed === true, attachments: raw.attachments === true },
	};
}

// A comparison must not download, parse or temporarily render the gap.
// Preserve IDs so the normal fold/expand machinery and session storage work.
export async function compareTurns(request: SearchHistory, cache: RecentHistory, first: number, last: number,
	total: number, signal: AbortSignal, available: HistoryWindow[]) {
	const endpoint = async (number: number) => {
		let range = available.find((item) => !item.comparison && number > item.earlierTurns &&
			number <= item.earlierTurns + item.messages.filter(isRealUser).length);
		if (!range) range = await cache.open(request, number, signal) ?? undefined;
		if (!range || signal.aborted) return null;
		// Do not retain a live log or project its unrelated turns merely
		// because one endpoint came from that log.
		const messages = [];
		let turn = range.earlierTurns;
		for (const message of range.messages) {
			if (isRealUser(message)) turn++;
			if (turn > number) break;
			if (turn === number) messages.push(message);
		}
		const page = turnBookmarks(projectTurns(MessageLog.from(messages), null).pages)[0];
		if (!page) throw new Error("轮次已变化");
		return { page, messages, start: range.start + range.messages.findIndex((m) => m.id === page.id) };
	};
	const a = await endpoint(first);
	if (!a) return null;
	const b = await endpoint(last);
	if (!b) return null;
	const comparison = [a.page];
	for (let number = first + 1; number < last; number += 200) {
		const limit = Math.min(200, last - number);
		const result = await request(String(number), { windowMode: "outline", limit, signal });
		if (signal.aborted) return null;
		if (result.first !== number || !Array.isArray(result.outline) || result.outline.length !== limit) {
			throw new Error("历史轮次已变化");
		}
		comparison.push(...result.outline.map((item, i) => outlinePage(item, number + i)));
	}
	comparison.push(b.page);
	return {
		start: a.start, earlierTurns: first - 1, hasLater: last < total, comparison,
		messages: MessageLog.from([...a.messages, ...b.messages]),
	};
}

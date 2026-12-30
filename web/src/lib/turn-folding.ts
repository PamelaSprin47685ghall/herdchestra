import { failedReply } from "./reply-failure";
import type { TurnPage } from "./turn-pages";

export type TurnRow = {
	first: number;
	last: number;
	folded: boolean;
	steering: boolean;
	attachments: boolean;
	failed: boolean;
};

// UI numbers are absolute. A slot in the rail may represent many prompts.
export type TurnBookmark = {
	first: number;
	last: number;
	folded: boolean;
	page?: TurnPage;
};

export function groupedBookmarks(pages: readonly TurnPage[], rows: readonly TurnRow[], earlierTurns: number, totalTurns = 0) {
	const items: TurnBookmark[] = [];
	for (let number = 1; number <= earlierTurns; number++) {
		items.push({ first: number, last: number, folded: false });
	}
	let number = earlierTurns + 1;
	for (const row of rows) {
		const page = pages[row.first];
		if (!page.user) continue; // A leading response fragment has no bookmark.
		const last = number + row.last - row.first;
		items.push({ first: number, last, folded: row.folded, page });
		number = last + 1;
	}
	for (; number <= totalTurns; number++) items.push({ first: number, last: number, folded: false });
	return items;
}

export function turnRangeLabel(first: number, last: number) {
	return first === last ? String(first) : first + "–" + last;
}

export function expandRow(pages: readonly TurnPage[], folded: ReadonlySet<string>, row: TurnRow) {
	const next = new Set(folded);
	for (let i = row.first; i <= row.last; i++) next.delete(pages[i].id);
	return next;
}

export function hasTurnError(page: TurnPage) {
	return Boolean(
		page.processing?.messages.findLast((message) => message.role === "assistant")?.isError ||
		page.extras.some((group) => group.message.isError),
	);
}

// Interactions live outside the transcript and have no message ID. Keep the
// active prompt visible as well as the separate interaction controls.
export function foldBlockers(
	pages: readonly TurnPage[],
	running: ReadonlySet<string>,
	streaming: boolean,
	hasPendingInteraction: boolean,
	retrying = false,
) {
	const blocked = new Map<string, string>();
	for (const page of pages) {
		if (!page.user) continue;
		const latest = page === pages.at(-1);
		if (latest && hasPendingInteraction) blocked.set(page.id, "等待确认");
		else if (running.has(page.id) || (latest && streaming)) blocked.set(page.id, "正在生成");
		else if (latest && retrying) blocked.set(page.id, "正在重试");
		// A settled model failure is a complete turn even when it has no output.
		else if (page.outline) {
			if (page.outline.blocked) blocked.set(page.id, "暂无回复");
		}
		else if (failedReply(page)) continue;
		else if (hasTurnError(page)) blocked.set(page.id, "回复出错");
		else if (!page.processing && !page.extras.length) blocked.set(page.id, "暂无回复");
	}
	return blocked;
}

// The transcript and the bookmark rail share these groups. Never use
// the position of a visible group as a durable identifier.
export function visibleTurnRows(
	pages: readonly TurnPage[],
	folded: ReadonlySet<string>,
	blocked: ReadonlyMap<string, string>,
) {
	const rows: TurnRow[] = [];
	const rowByPage: number[] = [];
	const hidden = new Set<string>();
	for (const [index, page] of pages.entries()) {
		const hide = Boolean(page.user && (page.outline || folded.has(page.id)) && !blocked.has(page.id));
		let row = rows.at(-1);
		if (!hide || !row?.folded) {
			row = { first: index, last: index, folded: hide, steering: false, attachments: false, failed: false };
			rows.push(row);
		}
		if (hide) {
			hidden.add(page.id);
			row.last = index;
			row.steering ||= page.isSteer;
			row.failed ||= page.outline?.failed ?? Boolean(failedReply(page));
			row.attachments ||= page.outline?.attachments ?? Boolean(page.user?.message.blocks?.some((block) => block.type === "image"));
		}
		rowByPage.push(rows.length - 1);
	}
	return { rows, rowByPage, hidden };
}

type FoldView = ReturnType<typeof visibleTurnRows>;

// Gesture endpoints are absolute, one-based bookmark numbers. Resolve them
// against the loaded window only when applying the change.
export type FoldSource = "rail" | "gutter";
export type FoldRange = { source: FoldSource; from: number; to: number };
type Selection = FoldRange & { firstGroupEnd?: number; lastGroupEnd?: number };

// A comparison keeps both endpoint groups open. Recompute their extents
// after prepending older history, where adjacent groups may have merged.
export function resolveSelection(range: FoldRange, view?: FoldView, base = 0): Selection {
	if (range.source !== "rail" || !view) return range;
	const rowAt = (n: number) => view.rows[view.rowByPage[n - base]];
	const from = rowAt(range.from);
	const to = rowAt(range.to);
	const fromEnd = from ? from.last + base : range.from;
	const toEnd = to ? to.last + base : range.to;
	return {
		source: range.source,
		from: from ? from.first + base : range.from,
		to: to ? to.first + base : range.to,
		firstGroupEnd: Math.min(fromEnd, toEnd),
		lastGroupEnd: Math.max(fromEnd, toEnd),
	};
}

export function foldBounds(range: Selection) {
	const first = Math.min(range.from, range.to);
	const last = Math.max(range.from, range.to);
	const inset = range.source === "rail" ? 1 : 0;
	return { first, last, low: (range.firstGroupEnd ?? first) + inset, high: last - inset };
}

export function foldMark(range: Selection | null, number: number, blocked = false) {
	if (!range) return;
	const { first, last, low, high } = foldBounds(range);
	if (number < first || number > (range.lastGroupEnd ?? last)) return;
	if (number < low || number > high) return "keep";
	return blocked ? "skip" : "fold";
}

export function describeFold(range: Selection) {
	const { first, last, low, high } = foldBounds(range);
	if (first === last) return range.source === "rail"
		? "左右拖到另一轮，保留两端"
		: "上下拖动，收起选中的回复";
	if (low > high) return "书签相邻，中间没有回复";
	const label = "松开收起第 " + turnRangeLabel(low, high) + " 轮";
	if (range.source !== "rail") return label;
	return label + "，保留 " + turnRangeLabel(first, range.firstGroupEnd ?? first) +
		" 和 " + turnRangeLabel(last, range.lastGroupEnd ?? last);
}

export function foldBetween(
	pages: readonly TurnPage[],
	folded: ReadonlySet<string>,
	blocked: ReadonlyMap<string, string>,
	a: number,
	b: number,
	source: FoldSource = "rail",
	view?: FoldView,
) {
	const range = resolveSelection({ source, from: a, to: b }, view);
	const { first, last, low, high } = foldBounds(range);
	if (first === last || low > high || !pages[first]?.user || !pages[last]?.user) return null;
	const next = new Set(folded);
	const skipped = new Set<string>();
	if (source === "rail") {
		for (let i = first; i < low; i++) next.delete(pages[i].id);
		const rightEnd = range.lastGroupEnd ?? last;
		for (let i = last; i <= rightEnd; i++) next.delete(pages[i].id);
	}
	for (let i = low; i <= high; i++) {
		const id = pages[i].id;
		const reason = blocked.get(id);
		if (reason) {
			next.delete(id);
			skipped.add(reason);
		} else next.add(id);
	}
	return { first, next, skipped: [...skipped] };
}

// Only IDs are stored. No transcript content, cross-tab state or server writes.
export function readFolds(session?: string): Set<string> {
	if (session) {
		try {
			const ids: unknown = JSON.parse(sessionStorage.getItem("herd.folded." + session) ?? "[]");
			if (Array.isArray(ids)) return new Set(ids.filter((id) => typeof id === "string"));
		} catch { /* Private or restricted browsing. */ }
	}
	return new Set();
}

export function saveFolds(session: string | undefined, ids: ReadonlySet<string>) {
	if (!session) return;
	try {
		const key = "herd.folded." + session;
		if (ids.size) sessionStorage.setItem(key, JSON.stringify([...ids]));
		else sessionStorage.removeItem(key);
	} catch { /* The view still works in memory. */ }
}

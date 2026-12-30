import { findMessage, literalPattern, searchPage, resultIds, type SearchHit } from "../../../src/shared/conversation-search.mjs";
import type { BridgeClient } from "../protocol/client";
import { isRecord } from "../protocol/guards";
import type { UiMessage } from "../protocol/types";
import type { TurnPage } from "./turn-pages";

export type { SearchHit };
export { resultIds };
export type SearchTarget = { hit: SearchHit; occurrence: number };
export type SearchHistory = BridgeClient["requestHistory"];

// Streaming creates a new message object only at the tail. Do not rescan
// settled Markdown and tool output whenever another token arrives.
export function messageMatcher(query: string) {
	const pattern = literalPattern(query);
	const cache = new WeakMap<UiMessage, SearchHit | null>();
	return (message: UiMessage, paired: ReadonlySet<string>) => {
		// A later result can change the owner of an earlier call's preview.
		if (message.blocks?.some((block) => block.type === "tool" || block.type === "toolCall")) {
			return findMessage(message, pattern, paired);
		}
		if (!cache.has(message)) cache.set(message, findMessage(message, pattern));
		return cache.get(message) ?? null;
	};
}

// Fetch only the matched context, even if the entire conversation already
// fits in one page. Older servers may ignore searchIds and return a page.
export async function searchOriginals(ids: string[], search: string, request: SearchHistory,
	signal: AbortSignal, occurrence = 0) {
	const hits = new Map<string, SearchHit | null>();
	for (let i = 0; i < ids.length && !signal.aborted; i += 32) {
		const batch = ids.slice(i, i + 32);
		const page = await request(batch[0], { search, searchIds: batch, signal, occurrence });
		if (signal.aborted) break;
		const checked = page.searchedIds;
		if (page.ok === false || !Array.isArray(page.hits) || !Array.isArray(checked) ||
			checked.length !== batch.length || batch.some((id, index) => id !== checked[index])) {
			throw new Error("未能搜索消息原文");
		}
		for (const id of batch) hits.set(id, null);
		for (const hit of page.hits) hits.set(hit.id, hit);
	}
	return hits;
}

export async function scanHistory(before: string, search: string, request: SearchHistory,
	signal: AbortSignal, append: (hits: SearchHit[]) => void) {
	const visited = new Set<string>();
	while (!signal.aborted) {
		if (!before || visited.has(before)) throw new Error("历史加载进度异常");
		visited.add(before);
		const page = await request(before, { limit: 200, search, signal });
		if (signal.aborted) return;
		if (page.ok === false) throw new Error("历史记录已变化");
		// An older agent can return an ordinary history page. Search it locally
		// without ever committing the page to the live transcript.
		const hits = Array.isArray(page.hits) ? page.hits :
			Array.isArray(page.messages) ? searchPage({ ...page, ok: true }, search).hits : null;
		if (!hits) throw new Error("历史搜索响应不完整");
		if (hits.length) append(hits.slice().reverse());
		const cursor = isRecord(page.history) ? page.history : page;
		if (!cursor.hasMore) return;
		before = typeof cursor.oldestId === "string" ? cursor.oldestId : "";
	}
}

export function locateMessage(pages: readonly TurnPage[], id: string) {
	return pages.findIndex((page) => (!page.outline && page.user?.message.id === id) ||
		page.processing?.messages.some((message) => message.id === id) ||
		page.extras.some((extra) => extra.message.id === id));
}

export function targetPart(page: TurnPage, target: SearchTarget) {
	const { hit } = target;
	if (hit.excerpt) return { part: "excerpt", occurrence: 0 };
	let occurrence = target.occurrence;
	if (page.user?.message.id === hit.id) return { part: "prompt", occurrence };
	if (page.extras.some((item) => item.message.id === hit.id)) return { part: "extra", occurrence };
	const message = page.processing?.messages.find((item) => item.id === hit.id);
	const pattern = literalPattern(hit.match);
	const paired = resultIds(page.processing?.messages ?? []);
	for (const segment of page.processing?.segments ?? []) {
		for (const step of segment.steps) {
			if (step.kind === "tool") {
				const toolId = step.tool.toolCallId ?? step.tool.id;
				if (message?.toolCallId && message.toolCallId === toolId) return { part: "step", key: step.key, occurrence };
				if (step.messageId !== hit.id) continue;
				const block = message?.blocks?.find((item) => (item.type === "toolCall" || item.type === "tool") &&
					(item.toolCallId === toolId || ("id" in item && item.id === toolId)));
				const count = block ? findMessage({ id: hit.id, blocks: [block] }, pattern, paired)?.count ?? 0 : 0;
				if (occurrence < count) return { part: "step", key: step.key, occurrence };
				occurrence -= count;
			} else if (step.messageId === hit.id) {
				const count = step.text.match(pattern)?.length ?? 0;
				if (occurrence < count) return { part: "step", key: step.key, occurrence };
				occurrence -= count;
			}
		}
	}
	return { part: "body", occurrence };
}

// A phrase can cross Markdown emphasis or multiple Shiki tokens. Resolve a
// DOM Range over text nodes without rewriting React's children.
export function matchRange(root: Element, query: string, occurrence: number) {
	const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
	const nodes: Text[] = [];
	let text = "";
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (node.parentElement?.closest('button, [aria-hidden=true], .clearlooks-code-bar')) continue;
		nodes.push(node as Text);
		text += node.nodeValue;
	}
	const pattern = literalPattern(query);
	let match = pattern.exec(text);
	while (match && occurrence-- > 0) match = pattern.exec(text);
	if (!match) return null;
	const range = document.createRange();
	const end = match.index + match[0].length;
	let offset = 0;
	for (const node of nodes) {
		const next = offset + node.length;
		if (match.index >= offset && match.index < next) range.setStart(node, match.index - offset);
		if (end <= next) {
			range.setEnd(node, end - offset);
			return range;
		}
		offset = next;
	}
	return null;
}

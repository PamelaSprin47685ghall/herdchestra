import type { SessionSummary } from "../protocol/types";
import type { SearchTarget } from "./conversation-search";

export type MessageResult = SearchTarget & { sessionId: string; count: number; kind: string };
export type Results = { hits: MessageResult[]; partial: boolean; total: number };
export type SearchVisit = { id: string; query: string; target?: SearchTarget; turn?: number };
export type SearchFilters = { cwd: string; role: string; extras: boolean };
export const defaults: SearchFilters = { cwd: "", role: "all", extras: false };

export function globalSearchKey(event: KeyboardEvent) {
	return !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 &&
		!event.shiftKey && !event.altKey && event.metaKey !== event.ctrlKey && event.key.toLowerCase() === "k";
}

export function matchingSessions(sessions: SessionSummary[], query: string, cwd: string, recent: string[]) {
	const needle = query.toLowerCase();
	const words = needle.split(/\s+/);
	const rank = new Map(recent.map((id, i) => [id, recent.length - i]));
	const matches = [];
	for (const session of sessions) {
		if (cwd && session.cwd !== cwd) continue;
		const title = session.title?.toLowerCase() || "";
		const path = session.cwd?.toLowerCase() || "";
		const id = session.id.toLowerCase();
		const score = !needle ? rank.get(session.id) ?? 0 :
			title === needle || id === needle ? 6 : title.startsWith(needle) ? 5 :
			title.includes(needle) ? 4 : path.includes(needle) ? 3 : id.includes(needle) ? 2 :
			words.length > 1 && words.every(word => title.includes(word) || path.includes(word)) ? 1 : -1;
		if (score >= 0) matches.push({ session, score, modified: Date.parse(session.modified ?? "") || 0 });
	}
	return matches.sort((a, b) => b.score - a.score || b.modified - a.modified).map(item => item.session);
}

export async function searchMessages(token: string | null, query: string, filters: SearchFilters, limit: number, signal: AbortSignal): Promise<Results> {
	const headers: Record<string, string> = { "Content-Type": "application/json" };
	if (token) headers.Authorization = "Bearer " + token;
	else headers["X-Herd-Browser"] = "1";
	const response = await fetch("/api/search", {
		method: "POST", headers, cache: "no-store", signal,
		body: JSON.stringify({ query, ...filters, limit }),
	});
	if (!response.ok) throw new Error(response.status === 403 ? "该管理器不支持搜索历史消息" : "消息搜索失败");
	return response.json();
}

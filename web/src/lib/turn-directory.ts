import type { SearchHistory } from "./conversation-search";
import { normalizeMessages } from "../protocol/reducers/normalize";
import { isRecord } from "../protocol/guards";
import { promptTitle } from "./turn-pages";

export async function* readDirectoryTitles(request: SearchHistory, first: number, count: number, signal: AbortSignal) {
	const data = await request(String(first), { windowMode: "outline", limit: count, signal });
	if (signal.aborted) return;
	if (data.first !== first || !Array.isArray(data.outline) || data.outline.length !== count) throw new Error("轮次已变化");
	for (const item of data.outline) {
		if (signal.aborted) return;
		if (!isRecord(item) || typeof item.id !== "string") throw new Error("历史索引无效");
		// The deployed outline provides stable IDs. An around window of one returns only its prompt.
		const page = await request(item.id, { windowMode: "around", limit: 1, signal });
		if (signal.aborted) return;
		const prompt = normalizeMessages(page.messages)[0];
		if (prompt?.id !== item.id || prompt.role !== "user") throw new Error("提问已变化");
		yield { id: item.id, title: promptTitle(prompt) };
	}
}

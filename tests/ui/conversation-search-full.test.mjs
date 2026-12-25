import { describe, expect, test } from "bun:test";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { capMessage } from "../../src/ui/domain/snapshot.mjs";
import { normalizeMessage } from "../../web/src/protocol/reducers/normalize";
import { searchOriginals, targetPart } from "../../web/src/lib/conversation-search";

const limit = 128 * 1024;
const row = (id, content, role = "user") => ({ type: "message", id, message: { role, content } });
function open(entries) {
	const station = createUiBridgeStation({ capabilities: { dispatch() {} } });
	station.onSessionHydrate({ id: "test" }, entries);
	return station;
}

describe("original transcript search", () => {
	test("exact boundary, crossing the cutoff, and a repeated word beyond the preview", async () => {
		const first = "开头🙂同词";
		const text = first.padEnd(limit - 1, "中") + "跨界" + "文".repeat(20000) + "同词";
		const station = open([row("a", text.slice(0, limit)), row("b", text, "assistant")]);
		const snap = station.snapshot();
		expect(snap.history.hasMore).toBe(false);
		expect(normalizeMessage(snap.messages[0]).truncated).toBeUndefined();
		expect(normalizeMessage(snap.messages[1]).truncated).toBe(true);
		expect(JSON.stringify(snap)).not.toContain("跨界");
		async function find(search, occurrence = 0) {
			const items = await searchOriginals(["b"], search, async (before, options) =>
				station.historyPage({ before, ...options }), new AbortController().signal, occurrence);
			return items.get("b");
		}
		expect(await find("跨界")).toMatchObject({ excerpt: true, offset: limit - 1 });
		expect(await find("同词")).toMatchObject({ full: true, count: 2, excerpt: false, offset: 4 });
		const hit = await find("同词", 1);
		expect(hit).toMatchObject({ excerpt: true, offset: text.length - 2, count: 2 });
		expect(targetPart({}, { hit, occurrence: 1 })).toEqual({ part: "excerpt", occurrence: 0 });
		expect(hit.prefix.length).toBeLessThanOrEqual(160);
		expect(await find("[truncated]")).toBeNull();
		expect(station.snapshot().messages).toEqual(snap.messages);
	});

	test("entries outside the window retain their tails without sending a full message", () => {
		const text = "a".repeat(limit + 200) + "老记录";
		const station = open([row("q", text), ...Array.from({ length: 620 }, (_, i) => row(String(i), "正文"))]);
		const page = station.historyPage({ before: "1", search: "老记录" });
		expect(page.hits).toMatchObject([{ id: "q", excerpt: true, match: "老记录" }]);
		expect(page.messages).toBeUndefined();
		expect(JSON.stringify(page).length).toBeLessThan(1000);
		expect(JSON.stringify(station.historyPage({ before: "1" }))).not.toContain("老记录");
	});

	test("a finalized live message is searchable before the next branch hydration", () => {
		const station = open([]);
		const text = "x".repeat(limit + 100) + "刚完成";
		station.onAgentEvent({ type: "message_end", message: { role: "assistant", id: "live", content: [{ type: "text", text }] } });
		expect(JSON.stringify(station.snapshot())).not.toContain("刚完成");
		const result = station.historyPage({ searchIds: ["live"], search: "刚完成" });
		expect(result.hits).toMatchObject([{ id: "live", excerpt: true }]);
	});

	test("long tool arguments and results stay searchable without duplicate output or trace data", () => {
		const station = open([
			row("call", [{ type: "toolCall", id: "tool", name: "cat", arguments: { path: "x".repeat(65536) + "路径尾" } }], "assistant"),
			{ type: "message", id: "res", message: { role: "toolResult", toolCallId: "tool",
				content: [{ type: "text", text: "中".repeat(limit + 1) + "输出尾" }], details: { trace: ["内部记录"] } } },
		]);
		const messages = station.snapshot().messages;
		expect(messages.map((m) => normalizeMessage(m).truncated)).toEqual([true, true]);
		expect(JSON.stringify(messages)).not.toContain("路径尾");
		expect(JSON.stringify(messages)).not.toContain("输出尾");
		const search = (term, id) => station.historyPage({ searchIds: [id], search: term }).hits;
		expect(search("路径尾", "call")).toMatchObject([{ id: "call", excerpt: true }]);
		expect(search("输出尾", "call")).toEqual([]);
		expect(search("输出尾", "res")).toMatchObject([{ id: "res", excerpt: true }]);
		expect(search("内部记录", "res")).toEqual([]);
		expect(normalizeMessage(capMessage({ id: "t", blocks: [{ type: "thinking", text: "a".repeat(limit + 1) }] })).truncated).toBe(true);
	});

	test("queries are scoped to the branch and incomplete responses cannot claim zero matches", async () => {
		const station = open([row("one", "text")]);
		const search = (searchIds, occurrence) => station.historyPage({ searchIds, occurrence, search: "text" });
		expect(search(["foreign"]).code).toBe("stale_cursor");
		expect(search(["one"], -1).code).toBe("invalid_search");
		expect(search(Array(33).fill("one")).code).toBe("invalid_search");
		const signal = new AbortController().signal;
		await expect(searchOriginals(["one"], "text", async () => ({ ok: true, hits: [] }), signal)).rejects.toThrow("原文");
		const batches = [];
		const result = await searchOriginals(Array.from({ length: 65 }, (_, i) => String(i)), "text", async (_, { searchIds }) => {
			batches.push(searchIds.length);
			return { ok: true, hits: [], searchedIds: searchIds };
		}, signal);
		expect(batches).toEqual([32, 32, 1]);
		expect(result.size).toBe(65);
	});
});

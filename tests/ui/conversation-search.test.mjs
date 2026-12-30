import { describe, expect, test } from "bun:test";
import { findMessage, literalPattern, searchPage } from "../../src/shared/conversation-search.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { locateMessage, scanHistory, targetPart } from "../../web/src/lib/conversation-search";
import { buildTurnPages } from "../../web/src/lib/turn-pages";
import { buildTurnGroups } from "../../web/src/lib/build-steps";

const text = value => ({ type: "text", text: value });
const message = (id, value) => ({ id, role: "assistant", blocks: [text(value)] });

describe("conversation find", () => {
	test("Unicode, literal punctuation, repeated matches and bounded context", () => {
		const item = message("a", "İ" + "中".repeat(100) + "🙂 [A+B].* (x) [a+b].*" + "文".repeat(500));
		const match = findMessage(item, literalPattern("[a+b].*"));
		expect(match.match).toBe("[A+B].*");
		expect(match.prefix.endsWith("🙂 ")).toBe(true);
		expect(match.count).toBe(2);
		expect(match.suffix.length).toBeLessThanOrEqual(56);
		expect(findMessage(item, literalPattern("中文"))).toBeNull();
		expect(searchPage({ ok: true, messages: [item] }, " ")).toEqual({ ok: false, code: "invalid_search" });
	});

	test("paired tool output, summaries and terminal output are counted once, without trace or image payloads", () => {
		const messages = [
			{ id: "c", role: "assistant", blocks: [{ type: "toolCall", id: "call", name: "bash", resultText: "目标" }] },
			{ id: "r", role: "toolResult", toolCallId: "call", blocks: [text("目标")], details: { trace: ["目标"] } },
			{ id: "t", role: "bashExecution", output: "目标", blocks: [text("目标")] },
			{ id: "s", role: "branchSummary", summary: "目标", blocks: [text("目标")] },
			{ id: "i", role: "user", blocks: [{ type: "image", url: "目标" }] },
		];
		const { hits } = searchPage({ ok: true, messages }, "目标");
		expect(hits.map(hit => [hit.id, hit.count])).toEqual([["r", 1], ["t", 1], ["s", 1]]);
	});

	test("message IDs resolve prompts, processing steps, tools, final answers and extra records", () => {
		const items = [
			{ id: "q", role: "user", text: "开始" },
			{ id: "a", role: "assistant", blocks: [{ type: "thinking", text: "目标" }, text("目标")] },
			{ id: "cmd", role: "assistant", blocks: [{ type: "toolCall", id: "abc", name: "read" }] },
			{ id: "res", role: "toolResult", toolCallId: "abc", blocks: [text("目标")] },
			message("final", "目标"),
			{ id: "q2", role: "user", text: "继续" },
			{ id: "summary", role: "compactionSummary", summary: "目标" },
		];
		const pages = buildTurnPages(buildTurnGroups(items));
		const where = (id, occurrence = 0) => targetPart(pages[locateMessage(pages, id)], { hit: { id, match: "目标" }, occurrence });
		expect(where("q").part).toBe("prompt");
		expect(where("a").key).toBe("a-think-0");
		expect(where("a", 1).key).toBe("body-a");
		expect(where("res").key).toBe("tool-abc");
		expect(where("final").part).toBe("body");
		expect(where("summary").part).toBe("extra");
		expect(locateMessage(pages, "unknown")).toBe(-1);
	});

	test("the live bridge finds records outside its 512-message window and sends only hits to the requesting client", async () => {
		const entries = Array.from({ length: 500 }, (_, i) => [
			{ type: "message", id: "q" + i, message: { role: "user", content: "问题" + i } },
			{ type: "message", id: "a" + i, message: { role: "assistant", content: i % 100 === 1 ? "大象" + i : "正文" } },
		]).flat();
		let reply;
		const station = createUiBridgeStation({ capabilities: { dispatch(event) {
			if (event.type === "sendClientFrame") reply = event.payload;
		} } });
		station.onSessionHydrate({ id: "local" }, entries);
		const { history } = station.snapshot(80);
		const hits = [];
		let calls = 0;
		await scanHistory(history.oldestId, "大象", async (before, { search, limit }) => {
			const requestId = "search" + ++calls;
			station.onClientCommand("reader", { type: "manager.history", before, search, limit, requestId });
			expect(reply.clientId).toBe("reader");
			expect(reply.frame.requestId).toBe(requestId);
			expect(reply.frame.messages).toBeUndefined();
			return reply.frame;
		}, new AbortController().signal, batch => hits.push(...batch));
		expect(hits.map(item => item.id)).toEqual(["a401", "a301", "a201", "a101", "a1"]);
		expect(calls).toBe(5);
		expect(station.snapshot(80).history).toEqual(history);
		station.onClientCommand("reader", { type: "manager.history", before: history.oldestId, requestId: "load" });
		expect(reply.frame.messages).toHaveLength(50);
		expect(reply.frame.hits).toBeUndefined();
	});

	test("legacy pages work, cancelled searches do not append, and bad cursors stop", async () => {
		const old = { ok: true, messages: [message("a", "abc")], history: { hasMore: false } };
		const controller = new AbortController();
		const hits = [];
		const append = batch => hits.push(...batch);
		await scanHistory("b", "ABC", async () => old, controller.signal, append);
		expect(hits.map(item => item.id)).toEqual(["a"]);
		await expect(scanHistory("b", "abc", async () => ({ hits: [], history: { hasMore: true, oldestId: "b" } }),
			controller.signal, append)).rejects.toThrow("进度异常");
		await expect(scanHistory("b", "abc", async () => ({ ok: false }), controller.signal, append)).rejects.toThrow("已变化");
		await scanHistory("b", "abc", async () => { controller.abort(); return old; }, controller.signal, append);
		expect(hits).toHaveLength(1);
	});
});

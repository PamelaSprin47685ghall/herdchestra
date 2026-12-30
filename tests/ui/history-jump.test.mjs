import { describe, expect, test } from "bun:test";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { planHistoryWindow } from "../../src/ui/domain/history-page.mjs";
import { readWindow } from "../../web/src/lib/history-window";
import { projectTurns } from "../../web/src/lib/turn-pages";
import { locateMessage } from "../../web/src/lib/conversation-search";

const signal = new AbortController().signal;
const entry = (id, role, content) => ({ type: "message", id, message: { role, content } });

function fixture() {
	let reply;
	const requests = [];
	const station = createUiBridgeStation({ capabilities: { dispatch(event) {
		if (event.type === "sendClientFrame") reply = event.payload.frame;
	} } });
	const entries = Array.from({ length: 500 }, (_, i) => [
		entry("q" + i, "user", i === 2 ? "背景 ".repeat(50000) + "古老尾标" : "提问 " + i),
		entry("a" + i, "assistant", "回答 " + i),
	]).flat();
	station.onSessionHydrate({ id: "bench" }, entries);
	const request = async (before, { windowMode, limit }) => {
		requests.push([before, windowMode]);
		station.onClientCommand("viewer", { type: "manager.history", requestId: "jump", before, limit, windowMode });
		return reply;
	};
	return { station, request, requests };
}

describe("jump directly to a conversation result", () => {
	test("500 to 3 needs one bounded read, with no changes to the latest cursor or preview caps", async () => {
		const { station, request, requests } = fixture();
		const live = station.snapshot(80);
		expect(live.messages.at(-1).id).toBe("a499");
		expect(live.history.oldestId).toBe("q460");
		const window = await readWindow(request, "q2", signal);
		expect(requests).toEqual([["q2", "around"]]);
		expect(window.messages.length).toBe(16);
		expect(window.earlierTurns).toBe(0);
		expect(window.hasLater).toBe(true);
		expect(window.messages[4].truncated).toBe(true);
		expect(window.messages[4].blocks[0].text).not.toContain("古老尾标");
		expect(locateMessage(projectTurns(window.messages, null).pages, "q2")).toBe(2);
		expect(station.snapshot(80).history).toEqual(live.history);
		expect(station.historyPage({ before: "q460", search: "回答 459" }).hits[0].id).toBe("a459");
	});

	test("an answer keeps its prompt, absolute turn number, and contiguous neighbors in either direction", async () => {
		const { request } = fixture();
		const middle = await readWindow(request, "a240", signal);
		const { pages } = projectTurns(middle.messages, null);
		const local = locateMessage(pages, "a240");
		expect(pages[local].id).toBe("q240");
		expect(middle.earlierTurns + local + 1).toBe(241);
		const later = await readWindow(request, middle.messages[middle.messages.length - 1].id, signal, "after", middle);
		const both = await readWindow(request, later.messages[0].id, signal, "before", later);
		expect(both.start).toBeLessThan(middle.start);
		expect(both.messages.length).toBeGreaterThan(later.messages.length);
		const expected = Array.from({ length: both.messages.length }, (_, i) =>
			((i + both.start) % 2 ? "a" : "q") + Math.floor((both.start + i) / 2));
		expect(both.messages.map((m) => m.id)).toEqual(expected);
		expect((await readWindow(request, "a499", signal)).hasLater).toBe(false);
	});

	test("turn alignment never loses the anchor or exceeds the limit inside a giant turn", () => {
		for (const at of [0, 1, 12, 23, 350, 707, 708, 799]) {
			for (const limit of [1, 5, 24, 200]) {
				const args = { total: 800, turns: [0, 5, 11, 708, 710, 780], limit };
				const { start, end } = planHistoryWindow({ ...args, mode: "around", at });
				expect(start <= at && at < end && end - start <= limit).toBe(true);
				const next = planHistoryWindow({ ...args, mode: "after", at: end - 1 });
				const prev = planHistoryWindow({ ...args, mode: "before", at: start });
				expect(next.start).toBe(end);
				expect(prev.end).toBe(start);
			}
		}
	});

	test("stale or invalid cursors, legacy pages, cancellation and non-adjacent replies", async () => {
		const { station, request } = fixture();
		expect(station.historyPage({ before: "gone", windowMode: "around" }).code).toBe("stale_cursor");
		expect(station.historyPage({ before: "a0", windowMode: "bad" }).code).toBe("invalid_window");
		await expect(readWindow(request, "gone", signal)).rejects.toThrow("已变化");
		expect(await readWindow(async () => station.historyPage({ before: "q2" }), "q2", signal)).toBeNull();
		const controller = new AbortController();
		const delayed = readWindow(request, "q2", controller.signal);
		controller.abort();
		expect(await delayed).toBeNull();
		const window = await readWindow(request, "q2", signal);
		await expect(readWindow(request, "q218", signal, "after", window)).rejects.toThrow("已变化");
	});
});

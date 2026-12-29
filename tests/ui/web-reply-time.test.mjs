import { describe, expect, test } from "bun:test";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { wireHooks } from "../../src/ui/hooks.mjs";
import { buildHistoryIndex, extendHistoryIndex, reconstructRange } from "../../src/ui/domain/transcript.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { dayDivider, durationText, messageTime, replyTiming } from "../../web/src/lib/reply-time";
import { normalizePreferences } from "../../web/src/lib/preferences";

function setup() {
	const hooks = new Map();
	const entries = [];
	let now = 100000;
	const bridge = createUiBridgeStation({ now: () => now, schedule: fn => fn() });
	bridge.onSessionHydrate({ id: "demo" }, []);
	const ctx = { sessionManager: { appendCustomEntry: (customType, data) => entries.push({ type: "custom", customType, data }) } };
	wireHooks({ pi: { on: (name, handler) => hooks.set(name, handler) }, getStation: () => bridge });
	const emit = (type, extra) => hooks.get(type)({ type, ...extra }, ctx);
	function message(role, extra) {
		const raw = { role, timestamp: now, content: "test", ...extra };
		entries.push({ type: "message", id: "saved-" + entries.length, message: raw });
		return emit("message_end", { message: raw });
	}
	function read() {
		return reduceWebState(createInitialWebState(), { type: "snapshot", ...bridge.snapshot() });
	}
	return { message, emit, entries, read, bridge, tick: ms => { now += ms; } };
}

describe("server reply timing", () => {
	test("queue is excluded, elapsed survives a new client, steering and continuations keep the original start", async () => {
		const { emit, message, tick, read, entries, bridge } = setup();
		await emit("queue_update", { followUp: ["later"] });
		tick(5000);
		expect(read().meta.replyLocalStart).toBeNull();
		await emit("agent_start");
		await message("user");
		tick(1000);
		await message("assistant", { stopReason: "toolUse" });
		tick(1000);
		await message("user", { steering: true });
		await emit("agent_end", { willContinue: true });
		tick(1000);
		await emit("agent_start");
		expect(read().meta.replyElapsedMs).toBe(3000);
		expect(Date.now() - read().meta.replyLocalStart).toBeCloseTo(3000, -2);
		await message("assistant");
		tick(5000);
		await emit("agent_end");
		const expected = { startedAt: 105000, endedAt: 113000, outcome: "completed" };
		expect(read().messages.toArray().at(-1).replyTiming).toEqual(expected);
		expect(read().meta.replyLocalStart).toBeNull();
		expect(entries.filter(e => e.type === "custom")).toHaveLength(1);
		bridge.onSessionHydrate({ id: "demo" }, entries);
		expect(read().messages.toArray().at(-1).replyTiming).toEqual(expected);
		const branch = entries.slice(0, -1);
		const index = buildHistoryIndex(branch);
		branch.push(entries.at(-1));
		expect(reconstructRange(branch, 3, 4, extendHistoryIndex(index, branch))[0].replyTiming).toEqual(expected);
		branch[3].message.timestamp += 1;
		expect(reconstructRange(branch, 3, 4)[0].replyTiming).toBeUndefined();
	});
	test("automatic retry counts the failed attempt and backoff, the next reply starts fresh", async () => {
		const { emit, message, tick, read } = setup();
		await emit("agent_start");
		await message("user");
		tick(2000);
		await message("assistant", { stopReason: "error" });
		await emit("agent_end");
		expect(read().messages.toArray().at(-1).replyTiming.outcome).toBe("failed");
		await emit("auto_retry_start", { attempt: 1 });
		tick(5000);
		await emit("agent_start");
		await emit("auto_retry_end");
		tick(1000);
		await message("assistant");
		await emit("agent_end");
		expect(read().messages.toArray().at(-1).replyTiming).toEqual({ startedAt: 100000, endedAt: 108000, outcome: "completed" });
		await emit("agent_start");
		await message("user");
		tick(3000);
		await message("assistant", { stopReason: "aborted", content: [] });
		await emit("agent_end");
		expect(read().messages.toArray().at(-1).replyTiming).toEqual({ startedAt: 108000, endedAt: 111000, outcome: "aborted" });
	});
	test("a session switch drops unfinished clocks and old transcripts have no estimated duration", async () => {
		const { emit, message, bridge, read, entries } = setup();
		await emit("agent_start");
		await message("user");
		bridge.onSessionHydrate({ id: "other" }, []);
		await message("assistant");
		await emit("agent_end");
		expect(read().messages.toArray().at(-1).replyTiming).toBeUndefined();
		expect(entries).toHaveLength(2);
	});
});

test("local day boundaries, 24-hour precision and independent display defaults", () => {
	const today = new Date(2026, 0, 1, 0, 3, 7);
	const yesterday = new Date(2025, 11, 31, 23, 59).getTime();
	expect(dayDivider(+today, yesterday, today)).toBe("今天");
	expect(dayDivider(yesterday, undefined, today)).toBe("昨天");
	expect(dayDivider(+today, +today - 1, today)).toBeUndefined();
	expect(dayDivider(new Date(2025, 9, 4).getTime(), undefined, today)).toBe("2025 年 10 月 4 日");
	expect(messageTime(+today).full).toBe("2026-01-01 00:03:07");
	expect(durationText(156999)).toBe("2 分 36 秒");
	expect(durationText(3600000)).toBe("1 小时 0 分 0 秒");
	expect(replyTiming({ startedAt: 2, endedAt: 1, outcome: "completed" })).toBeUndefined();
	expect(normalizePreferences(null)).toMatchObject({ time: true, duration: true });
	expect(normalizePreferences({ time: false })).toMatchObject({ time: false, duration: true });
});

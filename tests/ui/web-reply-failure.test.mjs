import { describe, expect, test } from "bun:test";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createHostTickets } from "../../src/ui/tickets/host-tickets.mjs";
import { wireHooks } from "../../src/ui/hooks.mjs";
import { uiMessageFromAgentMessage } from "../../src/ui/domain/transcript.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { buildTurnGroups } from "../../web/src/lib/build-steps";
import { buildTurnPages } from "../../web/src/lib/turn-pages";
import { failedReply, retryText } from "../../web/src/lib/reply-failure";
import { expandRow, foldBetween, foldBlockers, visibleTurnRows } from "../../web/src/lib/turn-folding";

const user = { id: "u", role: "user", content: "查一下结果" };
const error = { id: "a", role: "assistant", stopReason: "error", content: [], errorMessage: "connect ECONNREFUSED private-details" };
function setup(entries = []) {
	const frames = [];
	let state = createInitialWebState();
	const bridge = createUiBridgeStation({
		capabilities: { dispatch: frame => frames.push(JSON.parse(JSON.stringify(frame))) },
		schedule: fn => fn(),
	});
	bridge.onSessionHydrate({ id: "example" }, entries);
	const send = message => bridge.onAgentEvent({ type: "message_end", message });
	const read = () => {
		while (frames.length) state = reduceWebState(state, frames.shift());
		return state;
	};
	const page = () => buildTurnPages(buildTurnGroups(read().messages)).at(-1);
	return { bridge, frames, send, read, page };
}

describe("failed replies", () => {
	test("an empty failed message survives the bridge and reload without raw diagnostics", () => {
		const { bridge, frames, send, page, read } = setup();
		send(user);
		send(error);
		bridge.onAgentEvent({ type: "agent_end", messages: [error] });
		expect(JSON.stringify(frames)).not.toContain("private-details");
		expect(read().streaming).toBe(false);
		expect(read().messages.length).toBe(2);
		const turn = page();
		expect(failedReply(turn)?.replyFailure).toBe("network");
		expect(foldBlockers([turn], new Set(), false, false).has(turn.id)).toBe(false);
		expect(retryText(failedReply(turn), turn.user.message)).toBe("/retry");
		const restored = setup([user, error].map(message => ({ type: "message", id: message.id, message })));
		expect(failedReply(restored.page())?.replyFailure).toBe("network");
	});

	test("a settled network error folds alone or in a range, then expands with retry intact", () => {
		const { bridge, send, page } = setup();
		send(user);
		send(error);
		bridge.onAgentEvent({ type: "agent_end", messages: [error] });
		const turn = page();
		const folded = new Set([turn.id]);
		const blocked = foldBlockers([turn], new Set(), false, false);
		const view = visibleTurnRows([turn], folded, blocked);
		expect(view.hidden).toEqual(folded);
		expect(view.rows[0].failed).toBe(true);
		expect(expandRow([turn], folded, view.rows[0]).size).toBe(0);
		expect(retryText(failedReply(turn), turn.user.message)).toBe("/retry");

		const first = buildTurnPages(buildTurnGroups([
			{ id: "u0", role: "user", text: "第一问" },
			{ id: "a0", role: "assistant", text: "已完成" },
		]))[0];
		const pages = [first, turn];
		const range = foldBetween(pages, new Set(), foldBlockers(pages, new Set(), false, false), 0, 1, "gutter");
		expect(range.skipped).toEqual([]);
		const grouped = visibleTurnRows(pages, range.next, new Map());
		expect(grouped.rows).toHaveLength(1);
		expect(grouped.rows[0].failed).toBe(true);
		for (const flags of [[true, false, false], [false, true, false], [false, false, true]]) {
			const active = foldBlockers([turn], new Set(), ...flags);
			expect(visibleTurnRows([turn], folded, active).hidden.size).toBe(0);
		}
	});

	test("preserves partial output and clears the old failure when a later reply succeeds", () => {
		const { bridge, send, page } = setup();
		send(user);
		bridge.onAgentEvent({ type: "message_start", message: error });
		bridge.onAgentEvent({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "已完成一项" } });
		send(error);
		bridge.onAgentEvent({ type: "agent_end" });
		expect(page().processing.body).toBe("已完成一项");
		expect(failedReply(page()).replyFailure).toBe("network");
		send({ id: "b", role: "assistant", content: "已完成两项", stopReason: "stop" });
		bridge.onAgentEvent({ type: "agent_end" });
		expect(failedReply(page())).toBeUndefined();
		expect(page().processing.body).toBe("已完成两项");
		const current = page();
		expect(visibleTurnRows([current], new Set([current.id]), new Map()).rows[0].failed).toBe(false);
	});

	test("settlement-only failures and unanswered prompts are visible, continuations and stops are not failures", () => {
		const { bridge, send, page } = setup();
		send(user);
		bridge.onAgentEvent({ type: "agent_end", willContinue: true });
		expect(failedReply(page())).toBeUndefined();
		bridge.onAgentEvent({ type: "agent_end", messages: [user] });
		expect(failedReply(page()).replyFailure).toBe("empty");
		expect(foldBlockers([page()], new Set(), false, false).size).toBe(0);
		bridge.onAgentEvent({ type: "agent_end", messages: [user, error] });
		expect(failedReply(page()).replyFailure).toBe("network");
		send({ id: "b", role: "assistant", content: [], stopReason: "aborted" });
		bridge.onAgentEvent({ type: "agent_end" });
		expect(failedReply(page())).toBeUndefined();
	});

	test("classifies provider failures and protects tool calls and commands from resubmission", () => {
		for (const [errorMessage, kind] of [["429", "rate_limit"], ["401", "auth"], ["ETIMEDOUT", "timeout"], ["other", "failed"]]) {
			expect(uiMessageFromAgentMessage({ ...error, errorMessage }).replyFailure).toBe(kind);
		}
		const empty = uiMessageFromAgentMessage({ role: "assistant", stopReason: "stop", content: [] });
		expect(empty.replyFailure).toBe("empty");
		expect(retryText(empty, { text: "原问题" })).toBe("原问题");
		for (const text of ["/clear", "!echo test", "$cmd", "内容… [truncated]"]) {
			expect(retryText(empty, { text })).toBeNull();
		}
		expect(retryText(empty, { text: "看图", blocks: [{ type: "image" }] })).toBeNull();
		expect(uiMessageFromAgentMessage({ role: "assistant", stopReason: "stop", content: [{ type: "toolCall", id: "t" }] }).replyFailure).toBeUndefined();
	});

	test("auto retry only forwards the attempt; manual retry cannot replace a terminal draft", async () => {
		const { bridge, read } = setup();
		const handlers = {};
		wireHooks({ pi: { on: (key, handler) => { handlers[key] = handler; } }, getStation: () => bridge });
		await handlers.auto_retry_start({ attempt: 2, errorMessage: "private" });
		expect(read().meta.replyRetryAttempt).toBe(2);
		await handlers.auto_retry_end({ success: false });
		expect(read().meta.replyRetryAttempt).toBeNull();
		const sent = [];
		let draft = "未发送的内容";
		const tickets = createHostTickets({ getEditor: () => ({ getText: () => draft, submitRemote: text => sent.push(text) }) });
		expect((await tickets.submitComposerTicket({ text: "/retry" })).code).toBe("draft_conflict");
		draft = "";
		expect((await tickets.submitComposerTicket({ text: "/retry" })).ok).toBe(true);
		expect(sent).toEqual(["/retry"]);
	});
});

import { expect, test } from "bun:test";
import { selectTurnProgress } from "../../web/src/lib/turn-progress";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";

const runningSnapshot = {
	type: "snapshot", session: { id: "A" }, streaming: true,
	toolExecutions: { t1: { toolName: "bash", status: "running", args: { command: "sleep 60" } } },
};

test("progress follows the snapshot barrier, late events and reconnect across two sessions", () => {
	let state = reduceWebState(createInitialWebState(), runningSnapshot);
	expect(selectTurnProgress(state)).toEqual({ text: "正在执行 sleep 60", target: "steps" });
	state = reduceWebState(state, { type: "snapshot", session: { id: "B" }, streaming: false });
	state = reduceWebState(state, { type: "meta.update", sessionId: "A", busy: true });
	expect(selectTurnProgress(state)).toBeNull();
	state = reduceWebState(state, runningSnapshot);
	expect(selectTurnProgress(state)?.text).toContain("sleep 60");
	state = reduceWebState(state, { ...runningSnapshot, streaming: false, meta: { setWorkingMessage: "old" } });
	expect(selectTurnProgress(state)).toBeNull();
	state = reduceWebState(state, { type: "transcript.delta", kind: "message_start", messageId: "late", role: "assistant" });
	expect(selectTurnProgress(state)).toBeNull();
});

test("interactions take priority and unfinished model arguments do not imply tool execution", () => {
	const state = reduceWebState(createInitialWebState(), runningSnapshot);
	const tool = state.toolExecutions.t1;
	expect(selectTurnProgress({ ...state, toolExecutions: { t1: { ...tool, preparing: true } } })?.text).toBe("正在处理…");
	expect(selectTurnProgress({ ...state, toolExecutions: { t1: tool, t2: { ...tool, id: "t2" } } })?.text).toBe("正在执行 2 项操作");
	expect(selectTurnProgress({ ...state, openInteractions: [{ id: "confirm" }] })?.target).toBe("interaction");
	state.meta.readOnlyHistory = true;
	expect(selectTurnProgress(state)).toBeNull();
});

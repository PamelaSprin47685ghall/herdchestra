import { expect, test } from "bun:test";
import { bindComposerBridge } from "../../src/ui/runtime/tui-fence/editor.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createUiBridge } from "../../src/ui/tickets/interaction-bridge.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store.ts";

test("a late native prediction is separate from the draft and tracks only a matching prefix", () => {
	const events = [];
	const station = createUiBridgeStation({ capabilities: { dispatch: event => events.push(event) } });
	const effects = [];
	let text = "";
	let props = { placeholder: "输入消息" };
	const refresh = () => effects.forEach(fn => fn());
	const binding = bindComposerBridge({
		composer: { field: { props: () => props }, text: () => text, setText() {} },
		bridge: createUiBridge({ station }),
		reactive: {
			createRoot: fn => fn(() => { effects.length = 0; }),
			effect(fn) { effects.push(fn); fn(); },
		},
	});
	props = { ghost: "继续下一步" };
	refresh();
	refresh();
	expect(events.filter(e => e.type === "meta.update")).toEqual([{ type: "meta.update", payload: { composerPrediction: "继续下一步" } }]);
	const snap = station.snapshot();
	expect(snap.draft.text).toBe("");
	expect(snap.meta.composerPrediction).toBe("继续下一步");
	text = "继续";
	props = { ghost: "下一步" };
	refresh();
	expect(station.snapshot().meta.composerPrediction).toBe("继续下一步");
	props = { ghost: "其他单词" };
	refresh();
	expect(station.snapshot().meta.composerPrediction).toBeNull();
	text = "";
	props = { ghost: "普通提示", placeholder: "输入消息" };
	refresh();
	expect(station.snapshot().meta.composerPrediction).toBeNull();
	binding.dispose();
	props = { ghost: "过时建议" };
	refresh();
	expect(station.snapshot().meta.composerPrediction).toBeNull();
});

test("rejects commands, skipped predictions, malformed values and stale predictions during a run", () => {
	const station = createUiBridgeStation();
	for (const text of [null, "", " ", 5, "NO_PREDICTION", "a\nb", "a".repeat(501), " /model", "!command", "$command"]) {
		station.onTuiPredictionChanged(text);
		expect(station.snapshot().meta.composerPrediction).toBeNull();
	}
	station.onTuiPredictionChanged("下一步");
	station.onAgentEvent({ type: "agent_start" });
	station.onTuiPredictionChanged("上轮延迟消息");
	expect(station.snapshot().meta.composerPrediction).toBeNull();
	station.onAgentEvent({ type: "agent_end" });
	station.onTuiPredictionChanged("新建议");
	expect(station.snapshot().meta.composerPrediction).toBe("新建议");
	station.onSessionSwitch({ sessionManager: { getSessionId: () => "other" } });
	expect(station.snapshot().meta.composerPrediction).toBeNull();
});

test("web metadata carries a prediction through patches but never into another snapshot", () => {
	const initial = createInitialWebState();
	let state = reduceWebState(initial, { type: "meta.update", composerPrediction: "怎么验证？" });
	state = reduceWebState(state, { type: "meta.update", title: "题目" });
	expect(state.meta.composerPrediction).toBe("怎么验证？");
	expect(state.draft).toEqual(initial.draft);
	state = reduceWebState(state, { type: "snapshot", session: { id: "other" }, messages: [] });
	expect(state.meta.composerPrediction).toBeNull();
});

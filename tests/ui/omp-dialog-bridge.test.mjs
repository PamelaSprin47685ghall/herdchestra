import { describe, expect, test } from "bun:test";
import { toServerFrame } from "../../src/ui/domain/protocol.mjs";
import { createClientCommandHandler } from "../../src/ui/runtime/client-command.mjs";
import { decorateUiContext } from "../../src/ui/runtime/tui-fence/capture.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { createUiBridge } from "../../src/ui/tickets/interaction-bridge.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { normalizeForm, serializeForm } from "../../web/src/components/interaction/form-model";

const html = `<form><fieldset><legend>选一个</legend>
	<label><input type="radio" name="pick" value="a" required>甲</label>
	<label><input type="radio" name="pick" value="b">乙</label>
	<label><input type="radio" name="pick" value="c">丙</label>
</fieldset></form>`;

// OMP's extension sees an owner-specific view. Its tools have a separate
// wait-tracking proxy over the same session object and never read that view.
function extensionUi(host) {
	const tracked = new Proxy(host, {
		get(target, name) {
			const value = target[name];
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const view = Object.create(tracked);
	Object.defineProperty(view, "setWidget", { value() {}, configurable: true });
	return new Proxy(view, {});
}

function setup(method, native) {
	let state = createInitialWebState();
	const receive = frame => {
		state = reduceWebState(state, JSON.parse(JSON.stringify(frame)));
	};
	const station = createUiBridgeStation({ capabilities: { dispatch: event => receive(toServerFrame(event)) }, schedule: fn => fn() });
	station.onSessionHydrate({ id: "test" }, []);
	const server = { clientCount: 1, sendToClient: (_, frame) => receive(frame) };
	const bridge = createUiBridge({ station, getServer: () => server });
	const handle = createClientCommandHandler({
		getStation: () => station, getBridge: () => bridge, getServer: () => server,
		record: (_, error) => { throw error; },
	});
	let signal;
	const host = {
		setOwnedWidget() {},
		[method]: native ?? ((...args) => new Promise(resolve => {
			signal = args.at(-1).signal;
			signal.addEventListener("abort", () => resolve(undefined), { once: true });
		})),
	};
	const ui = extensionUi(host);
	const decoration = decorateUiContext({ ui, mode: "tui", bridge });
	const tool = new Proxy(host, {});
	return {
		host, ui, server, bridge, decoration,
		run: (...args) => tool[method](...args),
		read: () => state.openInteractions,
		aborted: () => signal?.aborted,
		answer: (requestId, payload) => handle({ type: "interaction.respond", payload: { requestId, ...payload } }, "web"),
	};
}

describe("OMP session UI bridge", () => {
	test("HTML Ask reaches the web form, retries invalid input and returns the chosen value once", async () => {
		const s = setup("formDialog");
		expect(s.decoration.ok).toBe(true);
		expect(Object.hasOwn(s.ui, "formDialog")).toBe(false);
		const result = s.run(html);
		await Promise.resolve();
		const [item] = s.read();
		expect(item.kind).toBe("formDialog");
		const { fields } = normalizeForm(item.payload);
		expect(fields[0].options.map(option => option.label)).toEqual(["甲", "乙", "丙"]);
		expect(fields[0].label).toBe("选一个");
		expect(fields[0].required).toBe(true);
		await s.answer(item.id, { data: {} });
		expect(s.read()).toHaveLength(1);
		await s.answer(item.id, { data: serializeForm(fields, { pick: "b" }, {}) });
		expect(await result).toEqual({ data: { pick: "b" } });
		expect(s.aborted()).toBe(true);
		expect(s.read()).toHaveLength(0);
		expect(s.bridge.resolve(item.id, {})).toEqual({ ok: false, code: "not_found" });
	});

	for (const [method, args, payload, expected] of [
		["select", ["选择", ["A", "B"]], { value: "B" }, "B"],
		["confirm", ["确认", "继续？"], { value: true }, true],
		["input", ["姓名", "请输入"], { text: "甲" }, "甲"],
		["editor", ["正文", "草稿"], { value: "一\n二" }, "一\n二"],
		["approve", [{ full: "测试" }], { value: "once" }, "once"],
		["approve", [{ full: "测试" }], { value: "session" }, "deny"],
		["approve", [{ full: "测试" }], { cancelled: true }, "deny"],
		["askDialog", [[{ id: "q", question: "选项", options: [{ label: "A" }] }]],
			{ answers: [{ id: "q", selectedOptions: ["A"] }] },
			{ kind: "submit", results: [{ id: "q", question: "选项", multi: false, options: ["A"], selectedOptions: ["A"] }] }],
		["formDialog", [html], { cancelled: true }, undefined],
		["declinableFormDialog", [html], { data: { pick: "a" } }, { data: { pick: "a" } }],
		["declinableFormDialog", [html], { declined: true }, "decline"],
		["declinableFormDialog", [html], { cancelled: true }, "cancel"],
	]) {
		test(method + " " + JSON.stringify(payload), async () => {
			const s = setup(method);
			const result = s.run(...args);
			await Promise.resolve();
			const [item] = s.read();
			if (method === "declinableFormDialog") {
				expect(item.kind).toBe("formDialog");
				expect(item.payload.declinable).toBe(true);
			} else expect(item.kind).toBe(method);
			await s.answer(item.id, payload);
			expect(await result).toEqual(expected);
			expect(s.aborted()).toBe(true);
			expect(s.read()).toHaveLength(0);
		});
	}

	test("terminal wins, offline fallback, cancellation and simultaneous sessions stay independent", async () => {
		const s = setup("confirm", async () => true);
		const other = setup("confirm");
		const controller = new AbortController();
		const pending = other.run("确认", "继续", { signal: controller.signal });
		expect(await s.run("确认", "继续")).toBe(true);
		expect(s.read()).toHaveLength(0);
		expect(other.read()).toHaveLength(1);
		controller.abort();
		expect(await pending).toBeUndefined();
		expect(other.read()).toHaveLength(0);
		s.server.clientCount = 0;
		expect(await s.run("确认", "继续")).toBe(true);
		expect(s.read()).toHaveLength(0);
	});

	test("mirrors one-way calls once and restores the actual owner without clobbering later changes", () => {
		const events = [];
		const bridge = { mirror: name => events.push(name) };
		const original = () => {};
		const host = { setOwnedWidget() {}, confirm: original, notify: original, setStatus: original, setTitle: original, setWorkingMessage: original };
		const ui = extensionUi(host);
		const first = decorateUiContext({ ui, mode: "tui", bridge });
		const second = decorateUiContext({ ui, mode: "tui", bridge });
		first.dispose();
		host.notify();
		host.setStatus();
		host.setTitle();
		host.setWorkingMessage();
		ui.setWidget();
		expect(events).toEqual(["notify", "setStatus", "setTitle", "setWorkingMessage", "setWidget"]);
		const replacement = () => {};
		host.notify = replacement;
		second.dispose();
		expect(host.notify).toBe(replacement);
		expect(host.confirm).toBe(original);
		expect(host.setStatus).toBe(original);
	});

	test("direct hosts still work, shared prototypes and read-only methods are left alone", () => {
		class Host { confirm() {} setOwnedWidget() {} }
		const shared = Host.prototype.confirm;
		const view = extensionUi(Host.prototype);
		expect(decorateUiContext({ ui: view, mode: "tui" }).ok).toBe(false);
		expect(Host.prototype.confirm).toBe(shared);
		const ui = { confirm: shared };
		expect(decorateUiContext({ ui, mode: "tui", isSubagent: true }).installed).toBe(false);
		expect(decorateUiContext({ ui, mode: "rpc" }).installed).toBe(false);
		expect(ui.confirm).toBe(shared);
		const direct = decorateUiContext({ ui, mode: "tui" });
		expect(direct.ok).toBe(true);
		direct.dispose();
		expect(ui.confirm).toBe(shared);
		expect(decorateUiContext({ ui: Object.freeze(ui), mode: "tui" }).ok).toBe(false);
	});
});

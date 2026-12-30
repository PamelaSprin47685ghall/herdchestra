import { describe, expect, test } from "bun:test";
import { bindComposerBridge } from "../../src/ui/runtime/tui-fence/editor.mjs";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store.ts";
import { isCompletionMenuVisible, slashCommandDraft } from "../../web/src/lib/composer-action.ts";

describe("slash menu selection", () => {
	test("inserts the picked command once and leaves space for arguments", () => {
		expect(slashCommandDraft("/", "help")).toBe("/help ");
		expect(slashCommandDraft("/mo", "/model")).toBe("/model ");
		expect(slashCommandDraft("/s", "skill:")).toBe("/skill:");
		expect(slashCommandDraft("/skill:", "skill:team/review")).toBe("/skill:team/review ");
	});

	test("leaves arguments, paths and other input to native completion", () => {
		expect(slashCommandDraft("/model ab", "abc")).toBeNull();
		expect(slashCommandDraft("/tmp", "/tmp/a")).toBeNull();
		expect(slashCommandDraft("/a\nnotes", "abc")).toBeNull();
		expect(slashCommandDraft("ordinary text", "abc")).toBeNull();
	});

	test("a stale slash popup no longer intercepts keys or obscures the new command", () => {
		const menu = { open: true, prefix: "/", items: [{}] };
		expect(isCompletionMenuVisible(menu, "/")).toBe(true);
		expect(isCompletionMenuVisible(menu, "/model ")).toBe(false);
		expect(isCompletionMenuVisible({ ...menu, prefix: "ab" }, "/model ab")).toBe(true);
		expect(isCompletionMenuVisible({ ...menu, prefix: "/tmp" }, "/move /tmp")).toBe(true);
		expect(isCompletionMenuVisible({ ...menu, open: false }, "/")).toBe(false);
	});
});

describe("native slash argument completion", () => {
	test("routes command names, trailing spaces and arguments through the native editor without submitting", () => {
		let text = "";
		const edits = [];
		const composer = {
			node: {}, field: {}, text: () => text,
			setText: (value) => { text = value; },
		};
		const handle = bindComposerBridge({
			composer,
			dispatch: {
				pathTo: () => [composer.node, composer.field],
				keypathOf: () => "composer",
				bubbleEvent: (_, event) => {
					expect(event.type).toBe("edit");
					expect([event.from, event.to, event.cursor]).toEqual([0, text.length, event.text.length]);
					edits.push(event.text);
					text = event.text;
					return true;
				},
			},
		});
		try {
			const commands = ["/", "/mo", "/model ", "/model son", "/effort ", "/foo one two"];
			for (const draft of [...commands, "//literal", "/ text", "/foo x\ny", "normal", ""]) {
				expect(handle.applyRemoteDraft({ text: draft })).toBe(true);
				expect(text).toBe(draft);
			}
			expect(edits).toEqual(commands);
		} finally {
			handle.dispose();
		}
	});

	test("an empty model query is valid only for the matching draft, even when the next command also has an empty query", () => {
		let frame;
		const handle = bindComposerBridge({
			composer: {
				text: () => "/model ",
				setText: () => {},
				completing: () => true,
				node: {
					key: () => "complete", kind: "picker",
					props: () => ({ query: "", items: [{ id: "opaque-id", title: "Example" }] }),
				},
			},
			bridge: { completion: (payload) => { frame = { type: "completion.state", payload }; } },
		});
		handle.refreshCompletion({ fresh: true });
		handle.dispose();
		const { completion } = reduceWebState(createInitialWebState(), frame);
		expect(isCompletionMenuVisible(completion, "/model ")).toBe(true);
		for (const draft of ["/", "/effort ", "/model x", "/model provider/id "]) {
			expect(isCompletionMenuVisible(completion, draft)).toBe(false);
		}
	});
});

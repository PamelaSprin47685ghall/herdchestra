import { expect, test } from "bun:test";
import {
	keepAgentToolDescriptors,
	releaseSessionToolDescriptors,
	setSessionToolDescriptors,
} from "../../src/host/tool-descriptors.mjs";

test("engaged sessions disable pruning, keep descriptions through runtime refreshes, and release local override", () => {
	let override;
	let onChange;
	const settings = {
		rawValue: () => override ?? "on",
		underlyingValue: () => "on",
		writeValue(definition, value, layer) {
			expect(definition.id).toBe("inlineToolDescriptors");
			expect(layer).toBe("override");
			override = value;
			onChange?.();
		},
		clearOverrideValue() { override = undefined; onChange?.(); },
		onAnyEffectiveChange(fn) { onChange = fn; return () => { onChange = undefined; }; },
	};
	const agent = () => ({
		pruneToolDescriptions: true,
		wireTools: { pruned: true, tools: ["unchanged"] },
		commitWireTools() { this.wireTools.pruned = this.pruneToolDescriptions; },
	});
	const root = { agent: agent() };
	const child = { agent: agent() };
	const criticizer = agent();
	setSessionToolDescriptors(root, settings, false);
	keepAgentToolDescriptors(criticizer, root);
	expect(override).toBeUndefined();
	expect(root.agent.wireTools.pruned).toBe(true);
	expect(criticizer.wireTools.pruned).toBe(true);
	setSessionToolDescriptors(root, settings, true);
	setSessionToolDescriptors(child, settings, true);
	expect(override).toBe("off");
	keepAgentToolDescriptors(criticizer, root);
	for (const role of [root.agent, child.agent, criticizer]) {
		expect(role.wireTools.pruned).toBe(false);
		expect(role.wireTools.tools).toEqual(["unchanged"]);
	}
	settings.clearOverrideValue(); // /reload, model setting change, etc.
	expect(override).toBe("off");
	releaseSessionToolDescriptors(child);
	expect(override).toBe("off");
	releaseSessionToolDescriptors(root);
	expect(override).toBeUndefined();
	expect(root.agent.wireTools.pruned).toBe(true);
	expect(criticizer.wireTools.pruned).toBe(true);
});

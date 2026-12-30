import { expect, test } from "bun:test";
import { composerEnter, normalizePreferences, preferenceDefaults } from "../../web/src/lib/preferences";
import { resolveComposerSubmit, resolveComposerPlaceholder } from "../../web/src/lib/composer-action";
import { shortcutGuide } from "../../web/src/lib/keyboard-shortcuts";
import { resolvePagePaneState } from "../../web/src/lib/turn-pages";

test("reading and interaction preferences accept only known fields and safe defaults", () => {
	expect(normalizePreferences(null)).toEqual(preferenceDefaults);
	expect(normalizePreferences({
		thinking: true, tokens: false, wrap: 1, emptyStop: "false", notify: "yes",
		delivery: "interrupt", sendKey: "constructor", model: "unknown", font: "serif",
	})).toEqual({ ...preferenceDefaults, thinking: true, tokens: false });
});

test("Enter matches only the selected chord and never submits during composition", () => {
	const enter = { key: "Enter", ctrlKey: false, metaKey: false };
	for (const sendKey of ["enter", "ctrl", "meta"]) {
		const prefs = { ...preferenceDefaults, sendKey };
		const intent = (extra, empty = false) => composerEnter({ ...enter, ...extra }, prefs, empty, true);
		expect(intent({})).toBe(sendKey === "enter" ? "native" : "newline");
		expect(intent({ ctrlKey: true })).toBe(sendKey === "ctrl" ? "native" : "ignore");
		expect(intent({ metaKey: true })).toBe(sendKey === "meta" ? "native" : "ignore");
		expect(intent({ ctrlKey: true, metaKey: true })).toBe("ignore");
		expect(intent({ repeat: true }, true)).toBe("ignore");
		expect(intent({}, true)).toBe("stop");
		for (const extra of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) {
			expect(intent(extra, true)).toBe("native");
		}
		expect(composerEnter(enter, { ...prefs, emptyStop: false }, true, true)).not.toBe("stop");
	}
});

test("submit, placeholder and shortcut help use the same defaults", () => {
	const preferences = { ...preferenceDefaults, delivery: "followUp", sendKey: "ctrl", emptyStop: false };
	expect(resolveComposerSubmit({ working: true, hasContent: true, preferences })).toBe("followUp");
	expect(resolveComposerSubmit({ working: true, hasContent: false, preferences })).toBe("disabled");
	expect(resolveComposerSubmit({ working: false, hasContent: true, preferences })).toBe("send");
	const hint = resolveComposerPlaceholder({ working: true, preferences });
	expect(hint).toContain("Ctrl+Enter 默认排队");
	expect(hint).not.toContain("停止");
	const rows = shortcutGuide(true, preferences).columns.flat().flatMap(group => group.rows);
	expect(rows.some(row => row.action.includes("默认排队") && row.keys.includes("Ctrl+Enter"))).toBe(true);
	expect(rows.some(row => row.action.includes("停止任务"))).toBe(false);
});

test("expanded history keeps the reply visible and honors manual or search pane selection", () => {
	const page = { hasSteps: true, hasOutput: true, stepRunning: false, showAlongside: true };
	expect(resolvePagePaneState(page)).toMatchObject({ stepsExpanded: true, bodyExpanded: true });
	expect(resolvePagePaneState({ ...page, override: { body: false } }).stepsExpanded).toBe(true);
	expect(resolvePagePaneState({ ...page, override: { steps: false } })).toMatchObject({ stepsExpanded: false, bodyExpanded: true });
	expect(resolvePagePaneState({ ...page, showAlongside: false }).stepsExpanded).toBe(false);
});

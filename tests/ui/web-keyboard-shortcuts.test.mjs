import { describe, expect, test } from "bun:test";
import { isShortcutHelp, shortcutGuide } from "../../web/src/lib/keyboard-shortcuts";

describe("workbench shortcut guide", () => {
	const slash = { key: "/", code: "Slash", ctrlKey: false, metaKey: false };
	test("matches Ctrl or Command plus slash including full-width input", () => {
		expect(isShortcutHelp({ ...slash, ctrlKey: true })).toBe(true);
		expect(isShortcutHelp({ ...slash, metaKey: true, key: "、" })).toBe(true);
		expect(isShortcutHelp({ ...slash, ctrlKey: true, code: "NumpadDivide" })).toBe(true);
	});

	test("leaves slash commands, composition and other shortcuts alone", () => {
		expect(isShortcutHelp(slash)).toBe(false);
		for (const extra of [
			{ isComposing: true }, { keyCode: 229 }, { defaultPrevented: true },
			{ altKey: true }, { metaKey: true }, { shiftKey: true }, { key: "f", code: "KeyF" },
		]) expect(isShortcutHelp({ ...slash, ctrlKey: true, ...extra })).toBe(false);
	});

	test("counts unique bindings separately from contextual actions", () => {
		const guide = shortcutGuide(false);
		const groups = guide.columns.flat();
		const rows = groups.flatMap(group => group.rows);
		expect(guide.actions).toBe(rows.length);
		expect(guide.bindings).toBe(new Set(rows.flatMap(row => row.keys)).size);
		expect(rows.filter(row => row.keys.includes("Mod+/"))).toHaveLength(1);
		expect(rows.some(row => row.keys.includes("Enter") && row.action.includes("停止任务"))).toBe(false);
		expect(rows.some(row => row.keys.includes("Enter") && row.action.includes("择机"))).toBe(true);
		expect(rows.some(row => row.keys.includes("Shift+空格"))).toBe(true);
		expect(rows.some(row => row.keys.includes("Mod+F"))).toBe(false);
		const withSearch = shortcutGuide(true);
		expect(withSearch.bindings).toBe(guide.bindings + 1);
		expect(withSearch.actions).toBe(guide.actions + 3);
		expect(withSearch.columns.flat().flatMap(group => group.rows).flatMap(row => row.keys)).toContain("Mod+F");
	});
});

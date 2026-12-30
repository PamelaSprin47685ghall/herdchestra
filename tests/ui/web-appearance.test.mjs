import { expect, test } from "bun:test";
import {
	appearanceKey, appearanceStyles, defaults, legacyThemeKey,
	normalizeAppearance, readAppearance, resolveTheme, sizes,
} from "../../web/src/lib/appearance.ts";

function storage(json, theme) {
	const data = new Map([[appearanceKey, json], [legacyThemeKey, theme]]);
	return { getItem: key => data.get(key) ?? null };
}

test("appearance respects existing theme until the browser saves its first preference", () => {
	expect(readAppearance(storage())).toEqual(defaults);
	expect(readAppearance(storage(null, "light")).theme).toBe("light");
	expect(readAppearance(storage("{", "light")).theme).toBe("light");
	const saved = { ...defaults, theme: "system", textSize: 19, font: "serif", density: "compact" };
	expect(readAppearance(storage(JSON.stringify(saved), "light"))).toEqual(saved);
	expect(resolveTheme("system", true)).toBe("dark");
	expect(resolveTheme("system", false)).toBe("light");
	expect(resolveTheme("light", true)).toBe("light");
	expect(resolveTheme("dark", false)).toBe("dark");
});

test("invalid browser values fall back per field and cannot import project settings", () => {
	expect(normalizeAppearance(null)).toEqual(defaults);
	expect(normalizeAppearance({
		textSize: 21, codeSize: 11.5, uiSize: "14", width: "auto", theme: "constructor",
		leading: "loose", font: false, density: null, herdchestra: true, retries: 12,
	})).toEqual({ ...defaults, textSize: 21, leading: "loose" });
	for (const [key, { min, max }] of Object.entries(sizes)) {
		for (const size of [min, max]) expect(normalizeAppearance({ [key]: size })[key]).toBe(size);
		for (const size of [min - 1, max + 1]) expect(normalizeAppearance({ [key]: size })).toEqual(defaults);
	}
});

test("UI scaling is independent of prose, code and column width", () => {
	const normal = appearanceStyles(defaults);
	expect(normal["--conversation-size"]).toBe("14px");
	expect(normal["--conversation-leading"]).toBe("22px");
	expect(appearanceStyles({ ...defaults, uiSize: 20 })).toEqual({ ...normal, "font-size": "125%" });
	const large = appearanceStyles({ ...defaults, textSize: 24, codeSize: 11, width: "full", leading: "loose" });
	expect(large["--conversation-size"]).toBe("24px");
	expect(large["--conversation-leading"]).toBe("46px");
	expect(large["--code-size"]).toBe("11px");
	expect(large["--conversation-width"]).toBe("100%");
});

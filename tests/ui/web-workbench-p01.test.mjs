import { expect, test } from "bun:test";
import { inputSuggestion } from "../../web/src/lib/input-suggestion";
import { favoriteModels, matchingModels, pickerRows } from "../../web/src/lib/model-picker";
import { normalizePreferences } from "../../web/src/lib/preferences";
import { resolveComposerPlaceholder, resolveComposerSubmit } from "../../web/src/lib/composer-action";
import { shortcutGuide } from "../../web/src/lib/keyboard-shortcuts";

test("diagnostics in live or restored predictions cannot become drafts", () => {
	for (const bad of [
		"⚠ You do not have a valid license of this product. Please contact your administrator to request a license. (#3501)",
		"⚠️ API Error: 401 Unauthorized", "HTTP 502 Bad Gateway", "429 Too Many Requests",
		'{"error":{"message":"Invalid key"}}', "无法连接模型服务，请检查网络或稍后重试。",
		"模型请求失败：请稍后重试", null, "", "   ",
	]) expect(inputSuggestion(bad)).toBeNull();
	for (const text of ["帮我排查一下 502 Bad Gateway", "How do we handle API errors?", "继续检查授权失败的原因。", "继续"]) {
		expect(inputSuggestion(text)).toBe(text);
	}
});

test("empty Enter stops by default and respects a saved opt-out across submit, hint and help", () => {
	for (const saved of [undefined, false, true]) {
		const preferences = normalizePreferences({ emptyStop: saved });
		const input = { working: true, hasContent: false, canAttachments: true, preferences };
		expect(resolveComposerSubmit(input)).toBe(saved === false ? "disabled" : "stop");
		expect(resolveComposerPlaceholder(input).includes("回车停止")).toBe(saved !== false);
		expect(shortcutGuide(true, preferences).columns.flat().flatMap(group => group.rows)
			.some(row => row.action.includes("停止任务"))).toBe(saved !== false);
	}
});

test("model search uses route, window and ID and favorites cannot add hidden models", () => {
	const models = [
		{ provider: "kw", id: "a/1", name: "Nova (AGY Native) via ZProxy" },
		{ provider: "kw", id: "b/2", name: "Nova (Mac Hermes) via ZProxy" },
		{ provider: "kw", id: "c/3", name: "Astra via ZProxy [1M]" },
		{ provider: "kw", id: "d/4", name: "Astra via ZProxy [272k]" },
	];
	const rows = pickerRows(models);
	const fav = favoriteModels([false, "kw/a/1", "kw/c/3", "kw/c/3", "hidden/1"]);
	const find = query => matchingModels(rows, "kw/d/4", fav, query);
	expect(find("").map(r => r.key)).toEqual(["kw/d/4", "kw/a/1", "kw/c/3", "kw/b/2"]);
	expect(find("hermes NOVA")[0]).toMatchObject({ label: "Nova", route: "Mac Hermes", key: "kw/b/2" });
	expect(find("1m")[0]).toMatchObject({ label: "Astra", route: "1M" });
	expect(find("kw/a/1")[0].route).toBe("AGY Native");
	expect(find("hidden")).toEqual([]);
	expect(favoriteModels({})).toEqual(new Set());
	expect(models[0].name).toContain("via ZProxy");
});

test("duplicate display names keep a visible full ID after filtering", () => {
	const rows = pickerRows(["x", "y"].map(provider => ({ provider, id: "model", name: "Nova" })));
	expect(matchingModels(rows, "", new Set(), "x/model")).toMatchObject([{ key: "x/model", ambiguous: true }]);
});

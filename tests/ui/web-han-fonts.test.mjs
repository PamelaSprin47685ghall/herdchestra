import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { hanFontFaces } from "../../web/scripts/prepare-fonts.mjs";

test("the Han alias reuses Noto shards without taking Latin, numbers or emoji", () => {
	const face = (name, range) => `@font-face {
		font-family: "Noto Sans CJK SC";
		font-weight: 100 900;
		src: url("/dist/fonts/${name}.woff2");
		unicode-range: ${range};
	}`;
	const input = [
		face("mixed", "U+20-7e,U+3002,U+4dff-4e02,U+1f600"),
		face("more", "U+FF0C, U+20000-20002"),
		face("latin", "U+0000-00FF"),
	].join("\n");
	expect(hanFontFaces(input)).toBe([
		face("mixed", "U+3002,U+4e00-4e02"),
		face("more", "U+ff0c,U+20000-20002"),
	].join("\n").replaceAll('"Noto Sans CJK SC"', '"Herdchestra Han"'));
});

test("workbench prefers PingFang, then bundled Han, with system fallback and independent numbers", () => {
	const css = readFileSync(new URL("../../web/src/styles/deerflow.css", import.meta.url), "utf8");
	expect(css).toMatch(/--font-sans:[^;]*"PingFang SC",\s*"Herdchestra Han",\s*"Microsoft YaHei UI"[^;]*system-ui/);
	expect(css).toContain('--font-number: "Noto Sans CJK SC"');
});

test("UI and prose share native Latin faces without changing code and number fonts", () => {
	const css = readFileSync(new URL("../../web/src/styles/deerflow.css", import.meta.url), "utf8");
	expect(css).toMatch(/--font-latin:\s*-apple-system, BlinkMacSystemFont, "Segoe UI Variable Text", "Segoe UI",\s*"Noto Sans"/);
	expect(css).toContain('--font-sans: var(--font-latin), "PingFang SC", "Herdchestra Han"');
	expect(css).toContain("--font-prose: var(--font-sans)");
	expect(css).toContain("--font-mono: ui-monospace");
	expect(css).toContain("-webkit-font-smoothing: auto");
	expect(css).toContain("-moz-osx-font-smoothing: auto");
});

import { describe, expect, test } from "bun:test";
import { MarkdownCache } from "../../web/src/lib/markdown-cache";
import { svgPreview } from "../../web/src/lib/svg-preview";

function documentText(image) {
	expect(image.src).toStartWith("data:image/svg+xml;charset=utf-8,");
	return decodeURIComponent(image.src.slice(image.src.indexOf(",") + 1));
}

describe("SVG in conversation Markdown", () => {
	test("the original fenced fragment stays available alongside a themed standalone image", () => {
		const fragment = '<svg viewBox="0 0 660 226" aria-label="图标三方案">\n<path fill="var(--accent)"/>\n</svg>';
		const text = "三个方向\n\n```svg\n" + fragment + "\n```\n\n你喜欢哪一个？";
		const cache = new MarkdownCache();
		const block = cache.read(text).blocks[1];
		expect(block.status).toBe("completed");
		expect(block.node.lang).toBe("svg");
		const image = svgPreview(block.node.value, false);
		expect(image.alt).toBe("图标三方案");
		const light = documentText(image);
		expect(light).toContain('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 660 226"');
		expect(light).toContain("--accent:");
		expect(documentText(svgPreview(block.node.value, true))).not.toBe(light);
		expect(cache.read(text).blocks[1].node.value).toBe(fragment);
	});

	test("existing namespaces, authored styles and quoted > remain intact", () => {
		const svg = '<svg xmlns="http://www.w3.org/2000/svg" aria-label="a > b"><style>:root {--fg: red}</style><text fill="var(--fg)">A #1</text></svg>';
		const image = svgPreview('<?xml version="1.0"?>\n<!-- icon -->\n' + svg, true);
		const xml = documentText(image);
		expect(image.alt).toBe("a > b");
		expect(xml.match(/xmlns=/g)).toHaveLength(1);
		expect(xml).toEndWith(svg.slice(svg.indexOf("<style>")));
		expect(image.src).not.toContain("#");
	});

	test("non-images, partial blocks, DTDs and excessive payloads stay as code", () => {
		for (const text of ["<svg><path/>", "<svg/> extra", "<html><svg/></html>", "<!DOCTYPE svg><svg/>",
			"<svg>" + " ".repeat(256 * 1024) + "</svg>"]) {
			expect(svgPreview(text, false)).toBeNull();
		}
	});
});

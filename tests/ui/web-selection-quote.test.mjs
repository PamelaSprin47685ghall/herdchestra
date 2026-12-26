import { describe, expect, test } from "bun:test";
import { quoteText, quotedDraft, splitQuotedPrompt } from "../../web/src/lib/quote";
import { resolveComposerSubmit } from "../../web/src/lib/composer-action";

describe("quoting conversation text", () => {
	test("ignore empty selections and preserve code indentation and internal blank lines", () => {
		expect(quoteText(" \n\t ")).toBe("");
		const text = quoteText("\r\n  if (x) {\r\n    run();\r\n\r\n  }\r\n");
		expect(quotedDraft([{ id: 1, text }], "为什么？")).toBe(
			">   if (x) {\n>     run();\n> \n>   }\n\n为什么？",
		);
	});

	test("keep excerpts in selection order and leave the original draft alone after removal", () => {
		const first = { id: 1, text: "/model example" };
		const second = { id: 2, text: "原文\n!echo" };
		const draft = "  草稿\n第二行";
		expect(quotedDraft([first, second], draft)).toBe("> /model example\n\n> 原文\n> !echo\n\n" + draft);
		expect(quotedDraft([second], draft)).toBe("> 原文\n> !echo\n\n" + draft);
		expect(quotedDraft([], draft)).toBe(draft);
	});

	test("sent previews separate the question without losing text, blanks or nested quotes", () => {
		const parts = ["  code\n\n    next", "> nested\n" + "很长的文字".repeat(3000)];
		const excerpts = parts.map((text, id) => ({ id, text }));
		for (const text of ["", "  问题\n\n> 正文中的引用"]) {
			const draft = quotedDraft(excerpts, text);
			const prompt = splitQuotedPrompt(draft);
			expect(prompt.excerpts.map(item => item.text)).toEqual(parts);
			expect(prompt.body).toBe(text);
			expect(quotedDraft(prompt.excerpts, prompt.body)).toBe(draft);
		}
	});

	test("leave ordinary prompts and incomplete quote syntax visible", () => {
		for (const body of ["a > b", ">no space", "> cmd\noutput", "问题\n\n> 示例", ">  "]) {
			expect(splitQuotedPrompt(body)).toEqual({ excerpts: [], body });
		}
	});

	test("a standalone excerpt is a message, even while running", () => {
		const draft = quotedDraft([{ id: 1, text: "这句话" }], "");
		expect(draft).toBe("> 这句话");
		expect(resolveComposerSubmit({ working: true, hasContent: Boolean(draft.trim()) })).toBe("aside");
	});
});

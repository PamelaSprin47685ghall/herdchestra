import { codeToHtml, type BundledLanguage } from "shiki";
import type { HighlightRequest, HighlightResult } from "./lib/code-highlight";
import { createCachedHighlighter } from "./lib/highlight-cache";

// Use Shiki directly so the vendor helper doesn't retain a second HTML cache.
const highlight = createCachedHighlighter((code, lang) => codeToHtml(code, {
	lang: lang as BundledLanguage,
	themes: { light: "one-light", dark: "one-dark-pro" },
	defaultColor: "light",
}));

self.onmessage = async ({ data }: MessageEvent<HighlightRequest>) => {
	let result: HighlightResult = null;
	try {
		result = await highlight(data);
	} catch {
		// Unknown languages and unavailable grammars leave the source readable.
	}
	self.postMessage({ id: data.id, result });
};

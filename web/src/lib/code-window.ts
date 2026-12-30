// Keep a single natural-height code block. Only nearby bands need token spans.
// A minified line can produce millions of tokens with no useful vertical cut.
export const BAND_LINES = 64;
export function codeMode(code: string) {
	if (code.length > 256 * 1024) return "plain";
	let lines = 1;
	let start = 0;
	for (let i = 0; i <= code.length; i++) {
		if (i < code.length && code.charCodeAt(i) !== 10) continue;
		if (i - start > 16 * 1024) return "plain";
		if (i < code.length) lines++;
		start = i + 1;
	}
	return lines > 5 * BAND_LINES || code.length > 32 * 1024 ? "bands" : "full";
}

export function lineBands(text: string): string[] {
	const result: string[] = [];
	let start = 0;
	let lines = 0;
	for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) {
		if (++lines % BAND_LINES === 0) {
			result.push(text.slice(start, index + 1));
			start = index + 1;
		}
	}
	if (start < text.length) result.push(text.slice(start));
	return result;
}

// Shiki emits one self-contained span per line. Split *after* tokenization
// so multi-line strings and comments retain the grammar state of earlier lines.
export function highlightedBands(html: string, code: string) {
	const start = html.indexOf("<code>");
	const end = html.lastIndexOf("</code>");
	if (start < 0 || end < start) return null;
	const lines = html.slice(start + 6, end).split("\n");
	if (lines.length !== code.split("\n").length ||
		lines.some((line) => !line.startsWith('<span class="line">') || !line.endsWith("</span>"))) return null;
	if (code.endsWith("\n")) lines[lines.length - 1] = "";
	return lineBands(lines.join("\n"));
}

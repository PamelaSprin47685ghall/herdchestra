export type Excerpt = { id: number; text: string };

export function quoteText(selection: string): string {
	return selection.replace(/\r\n?/g, "\n").replace(/^\s*\n/, "").trimEnd();
}

// The terminal, draft sync and submission all use the same plain Markdown.
export function quotedDraft(excerpts: readonly Excerpt[], text: string): string {
	if (!excerpts.length) return text;
	const blocks = excerpts.map(excerpt => excerpt.text.replace(/^/gm, "> "));
	if (text) blocks.push(text);
	return blocks.join("\n\n");
}

// Only recognize complete leading blocks in the format produced by quotedDraft.
// Leave comparisons, shell prompts followed by output, and inline ">" alone.
export function splitQuotedPrompt(text: string) {
	const excerpts: Excerpt[] = [];
	let start = 0;
	while (text.startsWith("> ", start)) {
		const end = text.indexOf("\n\n", start);
		const block = text.slice(start, end < 0 ? undefined : end);
		if (/\n(?!> )/.test(block)) break;
		const quote = block.replace(/^> /gm, "");
		if (!quote.trim()) break;
		excerpts.push({ id: start, text: quote });
		start = end < 0 ? text.length : end + 2;
	}
	return { excerpts, body: text.slice(start) };
}

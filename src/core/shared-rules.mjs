// OMP renders shared AGENTS.md files inside the project context. A later
// block contains the worker's role and delegation context and must stay local.
function blocks(prompt) {
	return Array.isArray(prompt) ? prompt : typeof prompt === "string" ? [prompt] : [];
}

export function sharedRules(prompt) {
	const rules = [];
	for (const block of blocks(prompt)) {
		if (typeof block !== "string") continue;
		const context = block.match(/<project-context>([\s\S]*?)<\/project-context>/)?.[1];
		const source = context ?? (block.trimStart().startsWith("<repo-rules>") ? block : "");
		for (const [, body] of source.matchAll(/<repo-rules>([\s\S]*?)<\/repo-rules>/g)) {
			const files = [...body.matchAll(/<file path="([^"]+)">([\s\S]*?)<\/file>/g)];
			if (files.length) {
				for (const [raw, path, text] of files) rules.push({ path, text: text.trim(), raw });
			} else if (!body.includes("<file ") && body.trim()) {
				rules.push({ text: body.trim(), raw: body.trim() });
			}
		}
	}
	return rules;
}

export function addMissingRules(prompt, inherited) {
	if (!inherited?.length || (!Array.isArray(prompt) && typeof prompt !== "string")) return prompt;
	const paths = new Set(sharedRules(prompt).map(rule => rule.path).filter(Boolean));
	const content = blocks(prompt).filter(b => typeof b === "string").join("\n").replaceAll("\r\n", "\n");
	const missing = [];
	const seen = new Set();
	for (const { path, text, raw } of inherited) {
		const key = text.replaceAll("\r\n", "\n");
		if (!key || paths.has(path) || seen.has(key) || `\n${content}\n`.includes(`\n${key}\n`)) continue;
		if (path) paths.add(path);
		seen.add(key);
		missing.push(raw);
	}
	if (!missing.length) return prompt;
	const extra = ["<repo-rules>", ...missing, "</repo-rules>"].join("\n");
	if (typeof prompt === "string") return prompt ? `${prompt}\n\n${extra}` : extra;
	const result = prompt.slice();
	const index = result.findIndex(b => typeof b === "string" && b.includes("</project-context>"));
	result.splice(index < 0 ? result.length : index + 1, 0, extra);
	return result;
}

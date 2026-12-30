// Model role overrides (e.g. a reviewer) are not the composer's selection.
export function savedModel(entry) {
	if (entry?.type !== "model_change" || (entry.role ?? "default") !== "default") return;
	const key = entry.model;
	const split = typeof key === "string" ? key.indexOf("/") : -1;
	if (split > 0 && split < key.length - 1) return { provider: key.slice(0, split), id: key.slice(split + 1) };
	if (typeof entry.provider === "string" && entry.provider && typeof entry.modelId === "string" && entry.modelId) {
		return { provider: entry.provider, id: entry.modelId };
	}
}

export function assistantModel(entry) {
	if (entry?.type !== "message" || entry.message?.role !== "assistant") return;
	const { provider, model } = entry.message;
	if (typeof provider === "string" && provider && typeof model === "string" && model && model !== "<synthetic>") {
		return { provider, id: model };
	}
}

export function savedSelection(branch) {
	let model, lastAssistant, thinkingLevel;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		model ??= savedModel(entry);
		lastAssistant ??= assistantModel(entry);
		if (entry.type === "thinking_level_change" && thinkingLevel === undefined) {
			const level = entry.thinkingLevel;
			if (level === null || (typeof level === "string" && level)) thinkingLevel = level;
		}
		if (model && thinkingLevel !== undefined) break;
	}
	return { model: model ?? lastAssistant, thinkingLevel: thinkingLevel ?? null };
}

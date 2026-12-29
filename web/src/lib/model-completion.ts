import type { CompletionState, ModelRef } from "../protocol/types";
import { modelNickname } from "./model-display";

// A model argument is one selector. Keep OMP's own role (@...) and
// effort/speed suffix completions, as well as other slash commands.
export function modelArgument(text: string): string | null {
	const query = /^\/models?[ \t]+([^\s]*)$/.exec(text)?.[1];
	return query === undefined || query.startsWith("@") ? null : query;
}

export function modelCompletion(text: string, models: ModelRef[], filtered = false): CompletionState | null {
	const query = modelArgument(text);
	if (query === null || (!filtered && !models.length)) return null;
	const needle = query.toLowerCase();
	const matches = [];
	for (const model of models) {
		if (!model.provider || !model.id) continue;
		const value = model.provider + "/" + model.id;
		const label = modelNickname(model);
		if (query === value) {
			// Suppress even a stale native popup so Enter can submit the full selector.
			return { open: false, sourceText: text, prefix: query, items: [], selectedIndex: -1, enterAccepts: false };
		}
		const key = value.toLowerCase();
		const name = label.toLowerCase();
		const id = model.id.toLowerCase();
		if (!key.includes(needle) && !name.includes(needle)) continue;
		const rank = id === needle || name === needle ? 0 :
			id.startsWith(needle) || name.startsWith(needle) || key.startsWith(needle) ? 1 : 2;
		matches.push({ value, label: value, description: label, rank });
	}
	if (!matches.length && query.includes(":")) return null;
	return {
		open: matches.length > 0, sourceText: text, prefix: query,
		selectedIndex: matches.length ? 0 : -1, enterAccepts: true,
		items: matches.sort((a, b) => a.rank - b.rank),
	};
}

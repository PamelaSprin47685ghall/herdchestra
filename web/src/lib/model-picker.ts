import { selectModelKey } from "../protocol/selectors";
import type { ModelRef } from "../protocol/types";
import { modelNickname } from "./model-display";

export const favoritesKey = "herd.omp-ui.favorite-models.v1";

export function favoriteModels(raw: unknown): Set<string> {
	return new Set(Array.isArray(raw) ? raw.filter(key => typeof key === "string" && key.includes("/")) : []);
}

// Keep provider/id as the identity. Disambiguate before filtering so the
// same route is recognizable with and without an active search.
export function pickerRows(models: ModelRef[]) {
	const counts = new Map<string, number>();
	const rows = models.map(model => {
		const key = selectModelKey(model);
		const full = modelNickname(model);
		const name = full.replace(/\s+via\s+ZProxy(?=\s+\[|$)/i, "");
		const parts = /^(.+?)\s+(?:\(([^()]+)\)|\[([^\]]+)\])(?:\s+\[([^\]]+)\])?$/.exec(name);
		const label = parts?.[1] ?? name;
		const route = parts ? parts.slice(2).filter(Boolean).join(" · ") : "";
		const identity = (label + "\t" + route).toLowerCase();
		counts.set(identity, (counts.get(identity) ?? 0) + 1);
		return { key, label, route, identity, search: (full + " " + key).toLowerCase() };
	});
	return rows.map(({ identity, ...row }) => ({
		...row, ambiguous: (counts.get(identity) ?? 0) > 1,
	}));
}

export function matchingModels(rows: ReturnType<typeof pickerRows>, current: string, favorites: Set<string>, query: string) {
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
	const rank = (key: string) => key === current ? 0 : favorites.has(key) ? 1 : 2;
	return rows.filter(row => terms.every(term => row.search.includes(term)))
		.sort((a, b) => rank(a.key) - rank(b.key));
}

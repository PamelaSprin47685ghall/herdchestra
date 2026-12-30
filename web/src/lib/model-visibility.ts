import { selectModelKey } from "../protocol/selectors";
import type { ModelRef, ServerFrame } from "../protocol/types";

export type ModelVisibility = { revision: number; keys: string[] | null; predictionModel?: string; predictionEffort?: string };

export function parseVisibility({ revision, keys, predictionModel, predictionEffort }: ServerFrame): ModelVisibility | undefined {
	if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) return;
	if (keys === null || (Array.isArray(keys) && keys.length && keys.every(key => typeof key === "string"))) {
		return {
			revision, keys,
			predictionModel: typeof predictionModel === "string" ? predictionModel : undefined,
			predictionEffort: typeof predictionEffort === "string" ? predictionEffort : undefined,
		};
	}
}

export function visibleModels(models: ModelRef[], keys?: string[] | null) {
	if (!keys) return models;
	const allowed = new Set(keys);
	return models.filter(model => allowed.has(selectModelKey(model)));
}

// null tracks the entire catalog, including models discovered after opening settings.
export function selectedModelKeys(keys: string[] | null, catalog: Iterable<string>) {
	return new Set(keys ?? catalog);
}

export function changeModelSelection(
	selected: ReadonlySet<string>, scope: Iterable<string>, action: "invert" | "select" | "clear",
) {
	const next = new Set(selected);
	for (const key of scope) {
		if (action === "select" || (action === "invert" && !selected.has(key))) next.add(key);
		else next.delete(key);
	}
	return [...next];
}

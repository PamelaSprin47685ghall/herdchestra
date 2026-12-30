// The selector API includes the host's ceiling and special modes. Some OMP
// extension hosts only expose the active model's thinking declaration.
function read(fn) {
	try { return fn(); } catch { return undefined; }
}

function levelsFrom(ctx, pi, method) {
	for (const host of [ctx?.session, pi, ctx]) {
		const levels = read(() => host?.[method]?.());
		if (Array.isArray(levels) && levels.length) return levels.filter(item => typeof item === "string");
	}
}

export function availableEffortLevels(ctx, pi, selected) {
	const current = read(() => ctx?.models?.current?.()) ?? ctx?.model;
	const model = selected?.thinking || typeof selected?.reasoning === "boolean" ? selected : current;
	if (model?.reasoning === false) return [];
	const declared = model?.thinking?.efforts ?? model?.thinking?.levels;
	const selectors = levelsFrom(ctx, pi, "getAvailableEffortSelectors");
	const efforts = selectors ? undefined : levelsFrom(ctx, pi, "getAvailableThinkingLevels");
	const choices = selectors ?? (efforts && ["off", ...efforts]);
	if (choices) {
		const supported = choices.filter(level => !Array.isArray(declared) ||
			["off", "auto", "inherit"].includes(level) || declared.includes(level));
		return [...new Set(supported)];
	}
	if (!Array.isArray(declared)) return undefined;
	const levels = declared.filter(level => typeof level === "string");
	return levels.length ? [...new Set(["off", ...levels])] : [];
}

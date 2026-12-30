// Only publish concrete effort names. No raw model configuration crosses the bridge.
export const PREDICTION_EFFORTS = Object.freeze(["minimal", "low", "medium", "high", "xhigh", "max"]);

export function predictionEfforts(model) {
	if (model?.reasoning === false) return [];
	const levels = model?.thinking?.efforts ?? model?.thinking?.levels ?? model?.predictionEfforts;
	return Array.isArray(levels) ? PREDICTION_EFFORTS.filter(level => levels.includes(level)) : [];
}

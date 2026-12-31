import { isPredictionDiagnostic } from "../../../src/shared/prediction-diagnostic.mjs";

// Some providers return a successful completion containing a diagnostic.
// Filter at the common display boundary, including restored OMP/cache values.
// Keep the original prediction in state so a rejected offer cannot trigger another request.
export function inputSuggestion(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const text = value.trim();
	if (!text || text.length > 500 || /[\r\n]/.test(text)) return null;
	return isPredictionDiagnostic(text) ? null : value;
}

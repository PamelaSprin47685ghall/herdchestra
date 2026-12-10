// Shared model-facing contract for the two local-first Select tools.
export const selectEconomics = "When local evidence is enough, take it directly. There is no extra model call; only the evidence you keep takes up context. A read-only Scout is reserved for a question the local result cannot settle.";

export const selectPredicate = "Test the evidence needed for your next step. True returns it directly, even if the result is empty; false or NULL asks Scout to follow intent. If you use a constant predicate such as 0 or 1, cite in intent the evidence that justifies deciding before seeing the result. A predicate that actually tests the evidence needs no separate justification.";

export const selectIntent = "State the question the evidence must settle and what Scout should establish if it falls short.";

export function hasSelectContract({ accept, intent }) {
	return typeof accept === "string" && accept.trim() !== "" && typeof intent === "string" && intent.trim() !== "";
}

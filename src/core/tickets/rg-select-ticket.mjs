import { errorResult, textResult } from "../results.mjs";
import { hasSelectContract, selectEconomics, selectIntent, selectPredicate } from "../domain/select-guidance.mjs";

const field = (description) => ({ type: "string", minLength: 1, description });
const searchFields = {
	intent: field(selectIntent),
	rg: {
		type: "object", additionalProperties: false, required: ["pattern"],
		properties: {
			pattern: field("Initial ripgrep pattern."),
			path: field("Optional workspace-relative file or directory; defaults to the workspace root."),
			glob: field("Optional ripgrep file filter."),
			literal: { type: "boolean", description: "Match pattern literally." },
			ignoreCase: { type: "boolean", description: "Ignore letter case." },
		},
	},
	sql: field("One read-only SQLite SELECT over evidence(path,start_line,end_line,body) and coverage(complete). Return those four evidence columns. Use SQL LIMIT to bound returned blocks."),
	accept: field("SQLite boolean expression over result (the selected rows) and coverage(complete). " + selectPredicate),
	body: { type: "string", enum: ["line", "block", "file"], description: "Verbatim source per evidence row: matching line, complete enclosing declaration (default), or whole file." },
};

export const tailSearchParameters = {
	type: "object", additionalProperties: false,
	required: ["intent", "rg", "sql", "accept"], properties: searchFields,
};

export const rgSelectSpec = {
	description: "Get the exact code you need in one call. Start here instead of chaining grep and read: local ripgrep and SQLite return matching lines, enclosing declarations, or whole files. " + selectEconomics + " Set intent and accept to make that choice explicit.",
	parameters: {
		...tailSearchParameters,
		properties: {
			...searchFields,
			mode: { type: "string", enum: ["sync", "async"], description: "Wait for the result (default), or receive a later report if a Scout is needed." },
			name: field("Optional label for an investigation."),
		},
	},
};

export async function rgSelectTicket(station, args, { ctx, signal, launchScout, tail = false } = {}) {
	if (station?.capturedShell?.()) return errorResult("READ_ONLY", "This Scout analyzes captured shell output only. Use bash_select with intent, accept, and a focused sql query.");
	if (!hasSelectContract(args ?? {})) return errorResult("INVALID_RG_SELECT", "intent and accept are required.");
	const search = station?.host?.search;
	if (typeof search !== "function") return errorResult("SEARCH_UNAVAILABLE", "Code search is unavailable in this host.");
	try {
		const verdict = await search(args, ctx, signal);
		if (verdict.accepted) return textResult(verdict.output);
		if (!tail && station.role?.() === "worker" && station.workerRole?.() === "steward") {
			return errorResult("SCOUT_REFINEMENT_REQUIRED", "This evidence did not satisfy accept. Revise your query here, or use break.exec with rg_select to hand off the remaining investigation.");
		}
		if (typeof launchScout !== "function") return errorResult("SCOUT_UNAVAILABLE", "Cannot start an investigation here.");
		return await launchScout(station, args, verdict.output, ctx, signal, { tail });
	} catch (error) {
		return errorResult("SEARCH_FAILED", String(error?.message ?? error));
	}
}

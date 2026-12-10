import { errorResult, textResult } from "../results.mjs";

const field = (description) => ({ type: "string", minLength: 1, description });
const searchFields = {
	intent: field("What the evidence must establish if the direct search is insufficient."),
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
	accept: field("SQLite boolean expression over result (the selected rows) and coverage(complete). True returns the rows directly, even when empty; false or NULL follows intent. Ask what evidence would let you take the next step. If you know what would settle the question, test for that evidence and make the judgment yourself. Bring in Scout to find where to look or connect clues, not simply to read evidence you already know how to find. If you set accept to 0, cite in intent the evidence that justifies delegating regardless of what this search returns."),
	body: { type: "string", enum: ["line", "block", "file"], description: "Verbatim source per evidence row: matching line, complete enclosing declaration (default), or whole file." },
};

export const tailSearchParameters = {
	type: "object", additionalProperties: false,
	required: ["intent", "rg", "sql", "accept"], properties: searchFields,
};

export const rgSelectSpec = {
	description: "Find the exact code you need in one call. Start here instead of chaining grep and read: choose matching lines, enclosing declarations, or whole files. When accept says the selected evidence is enough, local ripgrep and SQLite return it directly. There is no extra model call; the returned text costs only what it adds to your context. If accept is false or NULL, a read-only Scout follows intent to fill the gap.",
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
	if (station?.capturedShell?.()) return errorResult("READ_ONLY", "This Scout analyzes captured shell output only. Use bash_select with sql.");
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

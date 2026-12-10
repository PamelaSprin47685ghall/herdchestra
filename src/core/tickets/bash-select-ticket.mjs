import { errorResult } from "../results.mjs";
import { hasSelectContract, selectEconomics, selectIntent, selectPredicate } from "../domain/select-guidance.mjs";

const text = (description) => ({ type: "string", minLength: 1, description });
export const bashSelectSpec = {
	description: "Run your command once and bring back the output you actually need. Optional SQLite selects exact log lines. Set intent and accept, as in rg_select. " + selectEconomics + " Scout reads the captured output without rerunning the command. Native approvals and background receipts are unchanged.",
	parameters: {
		type: "object", additionalProperties: false, required: ["intent", "accept"],
		properties: {
			command: text("Shell command. Required except inside a Scout already analyzing captured shell output."),
			timeout: { type: "number", description: "Native shell timeout in seconds." },
			async: { type: "boolean", description: "Request the native shell's background behavior." },
			pty: { type: "boolean", description: "Request the native terminal when available." },
			notify: text("Native notification pattern."),
			name: text("Native background service name."),
			ready: { type: "object", properties: { log: { type: "string" }, port: { type: "number" }, host: { type: "string" }, timeout: { type: "number" } } },
			sql: text("Optional SQLite SELECT returning stream, line, and text from lines. The run table exposes status, exit_code, and complete. Do not pipe command output through head, tail, or grep to select what to return. Use SQL to filter, order, or limit the captured lines instead."),
			accept: text("SQLite boolean expression over result (selected lines) and run (status, exit_code, complete). " + selectPredicate + " A background-start receipt is returned as-is; a Scout reading captured output refines its query rather than delegating again."),
			intent: text(selectIntent),
		},
	},
};

export async function bashSelectTicket(station, args, { callId, ctx, signal, onUpdate, launchScout } = {}) {
	const { sql, accept, intent, ...nativeArgs } = args ?? {};
	const captured = station?.capturedShell?.();
	let native = null;
	try {
		if (captured && nativeArgs.command != null) return errorResult("READ_ONLY", "This Scout can query captured output but cannot run commands.");
		if (!captured && station?.workerRole?.() === "steward") return errorResult("READ_ONLY", "Scout cannot run commands.");
		if (!captured && (typeof nativeArgs.command !== "string" || !nativeArgs.command.trim())) return errorResult("INVALID_BASH_SELECT", "command is required.");
		if (!hasSelectContract({ accept, intent })) return errorResult("INVALID_BASH_SELECT", "intent and accept are required.");
		const direct = sql == null && accept.trim() === "1";
		if (!direct) station.host.validateShellSelection({ sql, accept });
		native = captured ?? await station.host.tools.executeBash(callId, nativeArgs, signal, onUpdate, ctx);
		if (direct || native?.details?.async || native?.details?.service) return native;
		const verdict = station.host.selectShell(native, { sql, accept });
		if (verdict.accepted) return sql == null ? native : verdict.result;
		if (captured) return errorResult("SCOUT_REFINEMENT_REQUIRED", "The captured output did not satisfy accept. Refine your query here; do not delegate the same log.");
		if (!launchScout) return verdict.result;
		const analysis = await launchScout(station, { intent }, verdict.result.content.map((x) => x.text ?? "").join("\n"), ctx, signal, { capturedShell: native });
		return {
			...verdict.result,
			content: [...verdict.result.content, ...analysis.content],
			...(analysis.isError ? { isError: true } : {}),
		};
	} catch (error) {
		const failure = errorResult("BASH_SELECT_FAILED", String(error?.message ?? error));
		if (!native) return failure;
		return {
			...native, isError: true,
			content: [...native.content, { type: "text", text: "The command was not rerun. " + failure.content[0].text }],
		};
	}
}

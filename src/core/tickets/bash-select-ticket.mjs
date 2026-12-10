import { errorResult } from "../results.mjs";

const text = (description) => ({ type: "string", minLength: 1, description });
export const bashSelectSpec = {
	description: "Run the native shell once, with its normal approvals, auto-backgrounding, and job receipts. Optionally select output lines using SQLite. If accept rejects those lines, a read-only Scout analyzes the same output without rerunning the command.",
	parameters: {
		type: "object", additionalProperties: false,
		properties: {
			command: text("Shell command. Required except inside a Scout already analyzing captured shell output."),
			timeout: { type: "number", description: "Native shell timeout in seconds." },
			async: { type: "boolean", description: "Request the native shell's background behavior." },
			pty: { type: "boolean", description: "Request the native terminal when available." },
			notify: text("Native notification pattern."),
			name: text("Native background service name."),
			ready: { type: "object", properties: { log: { type: "string" }, port: { type: "number" }, host: { type: "string" }, timeout: { type: "number" } } },
			sql: text("Optional SQLite SELECT returning stream, line, text from lines. The run table contains status, exit_code, and complete."),
			accept: text("SQLite boolean expression over result and run. Supply with intent to enable read-only follow-up."),
			intent: text("What to establish from the existing output if accept is false or NULL."),
		},
	},
};

export async function bashSelectTicket(station, args, { callId, ctx, signal, onUpdate, launchScout } = {}) {
	const { sql, accept, intent, ...nativeArgs } = args ?? {};
	const captured = station?.capturedShell?.();
	let native = null;
	try {
		if ((accept == null) !== (intent == null)) return errorResult("INVALID_BASH_SELECT", "Supply accept and intent together.");
		if (captured && nativeArgs.command != null) return errorResult("READ_ONLY", "This Scout can query captured output but cannot run commands.");
		if (!captured && station?.workerRole?.() === "steward") return errorResult("READ_ONLY", "Scout cannot run commands.");
		if (!captured && (typeof nativeArgs.command !== "string" || !nativeArgs.command.trim())) return errorResult("INVALID_BASH_SELECT", "command is required.");
		if (captured && accept != null) return errorResult("INVALID_BASH_SELECT", "Use sql to query captured output; no further analysis is needed.");
		if (sql != null || accept != null) station.host.validateShellSelection({ sql, accept });
		native = captured ?? await station.host.tools.executeBash(callId, nativeArgs, signal, onUpdate, ctx);
		if ((!sql && accept == null) || native?.details?.async || native?.details?.service) return native;
		const verdict = station.host.selectShell(native, { sql, accept });
		if (verdict.accepted || !launchScout) return verdict.result;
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

// Registered extension tool catalog: `js`, `todo`, `break`.
// Native tool calls and `js` `api.*` calls route through one handler and one admission gate.

import { errorResult } from "../results.mjs";
import { executeControlTicket, stewardControlSpecs } from "../tickets/control-ticket.mjs";
import {
	JS_DEFAULT_TIMEOUT_MS,
	JS_MAX_TIMEOUT_MS,
	jsTicket,
} from "../tickets/js-ticket.mjs";

export const JS_TOOL_NAME = "js";
const ESSENTIAL = "essential";

export const jsParameters = Object.freeze({
	type: "object",
	additionalProperties: false,
	required: ["code"],
	properties: Object.freeze({
		inputs: Object.freeze({
			type: ["object", "array", "string"],
			additionalProperties: true,
			description: "Data for tool calls: pass long text and file contents here.",
		}),
		code: Object.freeze({
			type: "string",
			minLength: 1,
			description: "Short JavaScript calling the current api. Await each tool call.",
		}),
		timeout_ms: Object.freeze({
			type: "number",
			description: `Optional wall-clock timeout in milliseconds (default ${JS_DEFAULT_TIMEOUT_MS}, capped at ${JS_MAX_TIMEOUT_MS}). Pauses automatically while waiting on interactive ask/wait calls.`,
		}),
	}),
});

export const JS_TOOL_DESCRIPTION = [
	"Run short async JavaScript against the current api and state. Pass long tool arguments through inputs rather than embedding them in code. If a scope is open, break is its only exit.",
	"Every api.<name>(args) call settles to a non-throwing result { ok: true, value, output } or { ok: false, error, code, output }, so one failing call inside Promise.all never discards sibling results.",
	"Put independent calls in one Promise.all: rg_select, read, glob, and writes/edits to disjoint files execute concurrently (many at once), while overlapping writes to the same file serialize automatically in FIFO call order.",
	'Batch example: const [a, b] = await Promise.all([api.rg_select(inputs.a), api.rg_select(inputs.b)]); return [a.output, b.output];',
	`Filter large read outputs in JS and return only the compact summary you need. Default timeout_ms is ${JS_DEFAULT_TIMEOUT_MS}ms (max ${JS_MAX_TIMEOUT_MS}ms); interactive ask/wait time does not count against it.`,
].join("\n");

export function createTools({
	stationFor,
	onLaunchQa = null,
	launchScout = null,
	onDeliverQa = null,
	onEnterSyncScope = null,
	onExitSyncScope = null,
} = {}) {
	const resolveStation = typeof stationFor === "function" ? stationFor : () => null;

	const jsTool = {
		name: JS_TOOL_NAME,
		label: "JS",
		description: JS_TOOL_DESCRIPTION,
		parameters: jsParameters,
		loadMode: ESSENTIAL,
		interruptible: true,
		handlesToolInterrupt: true,
		execute: (toolCallId, params, signal, _onUpdate, ctx) => {
			const station = resolveStation(ctx);
			if (!station) {
				return Promise.resolve(errorResult("NO_STATION", "No station is bound to this context."));
			}
			const host = {
				dispatchInnerTool: (name, innerId, args, innerCtx, innerSignal) => {
					if (Object.hasOwn(stewardControlSpecs, name)) {
						return executeControlTicket(station, name, args, {
							callId: innerId,
							ctx: innerCtx ?? ctx,
							signal: innerSignal ?? signal ?? null,
							onLaunchQa,
							launchScout,
							onDeliverQa,
							onEnterSyncScope,
							onExitSyncScope,
						});
					}
					const execute = station?.host?.tools?.execute;
					if (typeof execute === "function") {
						const baseCtx = innerCtx ?? ctx;
						const settings =
							typeof station?.host?.session?.settingsOf === "function"
								? station.host.session.settingsOf(baseCtx)
								: null;
						const callCtx =
							settings && baseCtx
								? Object.assign(Object.create(baseCtx), { settings })
								: baseCtx;
						return execute(
							name,
							innerId,
							args,
							innerSignal ?? signal ?? null,
							undefined,
							callCtx,
						);
					}
					return Promise.resolve(
						errorResult("TOOL_UNAVAILABLE", `No tool named "${name}" is bound this turn.`),
					);
				},
				report: station?.host?.report,
			};
			return jsTicket(station, toolCallId, params, ctx, signal, host);
		},
	};

	const controlTool = (name, spec) => ({
		name,
		label: name,
		description: spec.description,
		parameters: spec.parameters,
		loadMode: ESSENTIAL,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			executeControlTicket(resolveStation(ctx), name, params, {
				callId: toolCallId,
				onUpdate,
				ctx,
				signal: signal ?? null,
				onLaunchQa,
				launchScout,
				onDeliverQa,
				onEnterSyncScope,
				onExitSyncScope,
			}),
	});

	return Object.freeze([
		jsTool,
		controlTool("bash_select", stewardControlSpecs.bash_select),
		controlTool("rg_select", stewardControlSpecs.rg_select),
		controlTool("todo", stewardControlSpecs.todo),
		controlTool("break", stewardControlSpecs.break),
		controlTool("relax", stewardControlSpecs.relax),
	]);
}

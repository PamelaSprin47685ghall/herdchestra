// Registered extension tool catalog: thin wrappers over native omp `task` and `yield`.
// Native tool calls route through one handler and one admission gate.

import { executeControlTicket, stewardControlSpecs } from "../tickets/control-ticket.mjs";
import { executeTodoTicket, TODO_TOOL_SPECS } from "../tickets/todo-ticket.mjs";

const ESSENTIAL = "essential";

export function createTools({ stationFor, blogFor = null, beatFor = null } = {}) {
	const resolveStation = typeof stationFor === "function" ? stationFor : () => null;

	const controlTool = (name, spec) => ({
		name,
		label: name,
		description: spec.description,
		parameters: spec.parameters,
		loadMode: ESSENTIAL,
		execute: (toolCallId, params, signal, onUpdate, ctx) =>
			executeControlTicket(resolveStation(ctx), name, params, {
				callId: toolCallId,
				ctx,
				signal: signal ?? null,
				onUpdate: onUpdate ?? null,
			}),
	});

	const todoTool = {
		name: "todo",
		label: "todo",
		description: TODO_TOOL_SPECS.description,
		parameters: TODO_TOOL_SPECS.parameters,
		loadMode: ESSENTIAL,
		execute: (toolCallId, params, signal, onUpdate, ctx) => {
			const beat = typeof beatFor === "function" ? beatFor(ctx, toolCallId) : null;
			const beatKey = typeof beat === "string" ? beat : beat?.beatKey ?? null;
			return executeTodoTicket({
				station: resolveStation(ctx),
				blogFor,
				args: params,
				ctx,
				callId: toolCallId,
				signal: signal ?? null,
				onUpdate: onUpdate ?? null,
				beatKey,
			});
		},
	};

	return Object.freeze([
		controlTool("task", stewardControlSpecs.task),
		controlTool("yield", stewardControlSpecs.yield),
		todoTool,
	]);
}

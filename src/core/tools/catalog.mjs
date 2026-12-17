// Registered extension tool catalog: thin wrappers over native omp `task` and `yield`.
// Native tool calls route through one handler and one admission gate.

import { executeControlTicket, stewardControlSpecs } from "../tickets/control-ticket.mjs";

const ESSENTIAL = "essential";

export function createTools({
	stationFor,
	onLaunchQa = null,
	onDeliverQa = null,
} = {}) {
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
				onLaunchQa,
				onDeliverQa,
			}),
	});

	return Object.freeze([
		controlTool("task", stewardControlSpecs.task),
		controlTool("yield", stewardControlSpecs.yield),
	]);
}

// Locate the assistant beat that owns a tool call so same-beat admission and
// charge shares are deterministic. Pure host-side adapter over session messages.

import { messagesOf } from "./adapter.mjs";
import { planBeatShares } from "../core/domain/todo-budget.mjs";

function rawMessagesOf(ctx) {
	const direct = messagesOf(ctx);
	if (Array.isArray(direct)) return direct;
	if (Array.isArray(ctx?.messages)) return ctx.messages;
	if (Array.isArray(ctx?.session?.agent?.state?.messages)) return ctx.session.agent.state.messages;
	if (Array.isArray(ctx?.agent?.state?.messages)) return ctx.agent.state.messages;
	return [];
}

export function beatInfoFor(ctx, callId) {
	const messages = rawMessagesOf(ctx);
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const message = messages[index];
		if (!message || message.role !== "assistant" || !Array.isArray(message.content)) continue;
		const toolCalls = [];
		let contains = false;
		for (const block of message.content) {
			if (!block || block.type !== "toolCall" || typeof block.id !== "string") continue;
			const name = typeof block.name === "string" ? block.name : "";
			const args = block.arguments ?? block.args ?? {};
			toolCalls.push({ id: block.id, name, args });
			if (block.id === callId) contains = true;
		}
		if (!contains) continue;
		const shares = planBeatShares(toolCalls);
		const ids = toolCalls.map((entry) => entry.id).join(",");
		const beatKey = `${message.timestamp ?? ""}:${message.responseId ?? ""}:${ids}`;
		return {
			beatKey,
			shareCp: typeof shares[callId] === "number" ? shares[callId] : 100,
		};
	}
	return { beatKey: null, shareCp: 100 };
}

// Child conversation shared-tool bridges.
// Wire parity makes the parent's ask/todo/goal declarations visible to child
// sessions; these wrappers execute child calls with the required semantics:
// ask -> parent /btw side question, todo -> shared parent session todo store,
// goal -> parent goal state read-only.

import { CHILD_GOAL_WRITE_REFUSAL } from "./goal-adapter.mjs";
import { stripLedgerMetadata } from "./tool-augmentation.mjs";

export const CHILD_SHARED_TOOL_NAMES = Object.freeze(["ask", "todo", "goal"]);

const SHARED_CHILD_TOOL = Symbol.for("herdchestra.childSharedTool");
const BTW_READ_TOOLS = { names: ["read", "grep", "glob"] };

function parentToolsOf(parentSession) {
	const tools = parentSession?.agent?.state?.tools;
	return Array.isArray(tools) ? tools : [];
}

function nativePrototypeExecute(tool) {
	let proto = tool ? Object.getPrototypeOf(tool) : null;
	while (proto && proto !== Object.prototype) {
		const desc = Object.getOwnPropertyDescriptor(proto, "execute");
		if (typeof desc?.value === "function") return desc.value;
		proto = Object.getPrototypeOf(proto);
	}
	return null;
}

function cloneTool(parentTool) {
	const clone = Object.create(Object.getPrototypeOf(parentTool));
	Object.assign(clone, parentTool);
	return clone;
}

function formatGoalState(session) {
	const state = session?.goalRuntime?.getState?.() ?? session?.getGoalModeState?.() ?? null;
	const goal = state?.goal ?? null;
	if (!goal) return "No active goal.";
	const tokens = goal.tokensUsed ?? goal.tokenUsage?.total ?? 0;
	const budget = typeof goal.tokenBudget === "number" ? ` / ${goal.tokenBudget}` : "";
	return [
		`Goal: ${typeof goal.objective === "string" ? goal.objective : "(unnamed)"}`,
		`Status: ${goal.status ?? "unknown"}`,
		`Tokens: ${tokens}${budget}`,
	].join("\n");
}

function formatAskPrompt(args) {
	const clean = stripLedgerMetadata(args);
	let body;
	try {
		body = JSON.stringify(clean ?? {}, null, 2);
	} catch {
		body = String(clean);
	}
	return [
		"A delegated subagent called the ask tool and needs an answer from the parent session's /btw side question.",
		"Answer from the parent conversation context using read-only inspection. Reply with the answer text only; do not modify files or state.",
		"",
		"ask arguments:",
		body,
	].join("\n");
}

function createAskExecutor({ parentSession }) {
	return async function executeChildAsk(_callId, args, signal, _onUpdate, _ctx) {
		if (!parentSession || typeof parentSession.runEphemeralTurn !== "function") {
			return {
				content: [{ type: "text", text: "Parent /btw side question is unavailable for this child session." }],
				isError: true,
			};
		}
		try {
			const result = await parentSession.runEphemeralTurn({
				promptText: formatAskPrompt(args),
				purpose: "btw",
				readTools: BTW_READ_TOOLS,
				replyMaxBytes: Number.POSITIVE_INFINITY,
				signal,
			});
			const answer = typeof result?.replyText === "string" ? result.replyText.trim() : "";
			return {
				content: [{ type: "text", text: answer || "(no answer from parent /btw)" }],
				details: { source: "parent-btw", answer },
			};
		} catch (error) {
			if (signal?.aborted) throw error;
			const message = error instanceof Error ? error.message : String(error);
			return {
				content: [{ type: "text", text: `Parent /btw ask bridge failed: ${message}` }],
				isError: true,
			};
		}
	};
}

function createTodoExecutor({ parentTool }) {
	return async function executeChildTodo(callId, args, signal, onUpdate, ctx) {
		if (!parentTool) {
			return { content: [{ type: "text", text: "Shared todo tool is unavailable." }], isError: true };
		}
		const clean = stripLedgerMetadata(args);
		const native = nativePrototypeExecute(parentTool);
		if (native) return native.call(parentTool, callId, clean, signal, onUpdate, ctx);
		if (typeof parentTool.execute === "function") {
			return parentTool.execute(callId, clean, signal, onUpdate, ctx);
		}
		return { content: [{ type: "text", text: "Shared todo execution is unavailable." }], isError: true };
	};
}

function createGoalExecutor({ parentSession, parentTool }) {
	return async function executeChildGoal(callId, args, signal, onUpdate, ctx) {
		const clean = stripLedgerMetadata(args);
		const op = typeof clean?.op === "string" ? clean.op.trim() : "";
		if (op !== "get") {
			return {
				content: [{ type: "text", text: CHILD_GOAL_WRITE_REFUSAL }],
				details: { op, blocked: true, childGoalWriteBlocked: true },
			};
		}
		const native = nativePrototypeExecute(parentTool);
		if (parentTool && native) {
			try {
				return await native.call(parentTool, callId, clean, signal, onUpdate, ctx);
			} catch (error) {
				if (error instanceof Error && /goal mode is not active/i.test(error.message)) {
					return { content: [{ type: "text", text: formatGoalState(parentSession) }] };
				}
				throw error;
			}
		}
		return { content: [{ type: "text", text: formatGoalState(parentSession) }] };
	};
}

export function ensureChildSharedTools({ childAgent, parentSession }) {
	const childTools = childAgent?.state?.tools;
	if (!Array.isArray(childTools) || !parentSession) return [];
	const parentTools = parentToolsOf(parentSession);
	const injected = [];
	for (const name of CHILD_SHARED_TOOL_NAMES) {
		const existingIndex = childTools.findIndex((tool) => tool?.name === name);
		const existing = existingIndex >= 0 ? childTools[existingIndex] : null;
		if (existing?.[SHARED_CHILD_TOOL] === true) continue;
		const parentTool = parentTools.find((tool) => tool?.name === name) ?? null;
		const baseTool = parentTool ?? existing;
		if (!baseTool) continue;
		const wrapper = cloneTool(baseTool);
		Object.defineProperty(wrapper, SHARED_CHILD_TOOL, { value: true, enumerable: false });
		wrapper.approval = "read";
		if (name === "ask") {
			wrapper.execute = createAskExecutor({ parentSession });
		} else if (name === "todo") {
			wrapper.execute = createTodoExecutor({ parentTool });
		} else if (name === "goal") {
			wrapper.execute = createGoalExecutor({ parentSession, parentTool });
		}
		if (existingIndex >= 0) {
			childTools[existingIndex] = wrapper;
		} else {
			childTools.push(wrapper);
		}
		injected.push(wrapper);
	}
	return injected;
}

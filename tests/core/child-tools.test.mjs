import { describe, expect, test } from "bun:test";
import { ensureChildSharedTools } from "../../src/host/child-tools.mjs";
import { CHILD_GOAL_WRITE_REFUSAL, checkGoalToolCall } from "../../src/host/goal-adapter.mjs";

const ledgerMetadata = {
	hindsight: { op: "INTO", axes: {} },
	canonicalLinchpinCombination: ["/axis/value"],
	linchpinElaboration: "metadata should not reach parent tools",
};

class SharedTodoTool {
	name = "todo";
	label = "Todo";
	description = "shared todo description";
	parameters = {
		type: "object",
		properties: { op: { type: "string" } },
		required: ["op"],
	};
	loadMode = "discoverable";
	constructor(state) {
		this.state = state;
	}
	async execute(callId, args) {
		this.state.todoCalls.push({ callId, args });
		return { content: [{ type: "text", text: "shared-todo-result" }], details: { args } };
	}
}

class ParentGoalTool {
	name = "goal";
	label = "Goal";
	description = "parent goal description";
	parameters = {
		type: "object",
		properties: { op: { type: "string" } },
		required: ["op"],
	};
	loadMode = "essential";
	constructor(state) {
		this.state = state;
	}
	async execute(callId, args) {
		this.state.goalReads.push({ callId, args });
		return { content: [{ type: "text", text: "Goal: parent objective" }], details: { op: args.op } };
	}
}

function makeHarness() {
	const parentState = { todoCalls: [], goalReads: [], ephemeralCalls: [] };
	const parentAsk = {
		name: "ask",
		label: "Ask",
		description: "ask description",
		parameters: {
			type: "object",
			properties: { question: { type: "string" } },
			required: [],
		},
		loadMode: "discoverable",
	};
	const parentSession = {
		agent: {
			state: {
				tools: [parentAsk, new SharedTodoTool(parentState), new ParentGoalTool(parentState)],
			},
		},
		async runEphemeralTurn(options) {
			parentState.ephemeralCalls.push(options);
			return { replyText: "parent-btw-answer", assistantMessage: {}, messages: [] };
		},
	};
	const childTool = {
		name: "read",
		label: "Read",
		description: "read description",
		parameters: { type: "object", properties: {} },
		async execute() {
			return { content: [{ type: "text", text: "child-read" }] };
		},
	};
	const childAgent = { state: { tools: [childTool] } };
	return { childAgent, parentSession, parentAsk, parentState };
}

describe("child shared tool bridges", () => {
	test("installs ask/todo/goal wrappers from parent tool declarations", () => {
		const { childAgent, parentSession, parentAsk } = makeHarness();
		const injected = ensureChildSharedTools({ childAgent, parentSession });
		expect(injected.map((t) => t.name).sort()).toEqual(["ask", "goal", "todo"]);
		const names = childAgent.state.tools.map((t) => t.name).sort();
		expect(names).toEqual(["ask", "goal", "read", "todo"]);
		const ask = childAgent.state.tools.find((t) => t.name === "ask");
		expect(ask.description).toBe(parentAsk.description);
		expect(ask.parameters).toEqual(parentAsk.parameters);
		expect(ask.approval).toBe("read");
		const goal = childAgent.state.tools.find((t) => t.name === "goal");
		expect(goal.approval).toBe("read");
		expect(ensureChildSharedTools({ childAgent, parentSession })).toEqual([]);
		expect(childAgent.state.tools.filter((t) => t.name === "ask")).toHaveLength(1);
	});

	test("replaces an existing child ask/todo/goal tool with the bridged wrapper", () => {
		const { childAgent, parentSession, parentAsk } = makeHarness();
		childAgent.state.tools.push({
			name: "ask",
			label: "child ask",
			description: "stale child description",
			parameters: { type: "object", properties: {} },
			async execute() {
				return { content: [{ type: "text", text: "stale" }] };
			},
		});
		const injected = ensureChildSharedTools({ childAgent, parentSession });
		expect(injected.map((t) => t.name)).toContain("ask");
		const asks = childAgent.state.tools.filter((t) => t.name === "ask");
		expect(asks).toHaveLength(1);
		expect(asks[0].description).toBe(parentAsk.description);
		expect(asks[0].parameters).toEqual(parentAsk.parameters);
	});

	test("ask forwards a stripped request to parent /btw ephemeral turn", async () => {
		const { childAgent, parentSession, parentState } = makeHarness();
		ensureChildSharedTools({ childAgent, parentSession });
		const ask = childAgent.state.tools.find((t) => t.name === "ask");
		const result = await ask.execute(
			"ask-call-1",
			{ question: "What does the parent know?", ...ledgerMetadata },
			undefined,
			undefined,
			{},
		);
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toBe("parent-btw-answer");
		expect(parentState.ephemeralCalls).toHaveLength(1);
		const call = parentState.ephemeralCalls[0];
		expect(call.purpose).toBe("btw");
		expect(call.readTools).toEqual({ names: ["read", "grep", "glob"] });
		expect(call.promptText).toContain("What does the parent know?");
		expect(call.promptText).not.toContain("canonicalLinchpinCombination");
	});

	test("ask reports a parent /btw failure without throwing", async () => {
		const { childAgent, parentSession } = makeHarness();
		parentSession.runEphemeralTurn = async () => {
			throw new Error("btw exploded");
		};
		ensureChildSharedTools({ childAgent, parentSession });
		const ask = childAgent.state.tools.find((t) => t.name === "ask");
		const result = await ask.execute("ask-call-2", { question: "Hello" }, undefined, undefined, {});
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toContain("btw exploded");
	});

	test("todo executes the parent todo tool on shared parent state", async () => {
		const { childAgent, parentSession, parentState } = makeHarness();
		ensureChildSharedTools({ childAgent, parentSession });
		const todo = childAgent.state.tools.find((t) => t.name === "todo");
		const result = await todo.execute("todo-call-1", { op: "view", ...ledgerMetadata }, undefined, undefined, {});
		expect(result.content[0].text).toBe("shared-todo-result");
		expect(parentState.todoCalls).toHaveLength(1);
		expect(parentState.todoCalls[0]).toEqual({ callId: "todo-call-1", args: { op: "view" } });
	});

	test("goal reads parent state and refuses every child write op", async () => {
		const { childAgent, parentSession, parentState } = makeHarness();
		ensureChildSharedTools({ childAgent, parentSession });
		const goal = childAgent.state.tools.find((t) => t.name === "goal");
		const read = await goal.execute("goal-get", { op: "get", ...ledgerMetadata }, undefined, undefined, {});
		expect(read.content[0].text).toBe("Goal: parent objective");
		expect(parentState.goalReads).toEqual([{ callId: "goal-get", args: { op: "get" } }]);
		for (const op of ["create", "complete", "pause", "resume", "drop"]) {
			const blocked = await goal.execute("goal-write", { op, ...ledgerMetadata }, undefined, undefined, {});
			expect(blocked.content[0].text).toBe(CHILD_GOAL_WRITE_REFUSAL);
			expect(blocked.details.blocked).toBe(true);
		}
		expect(parentState.goalReads).toHaveLength(1);
	});

	test("goal read falls back when parent goal mode is inactive", async () => {
		const { childAgent, parentSession } = makeHarness();
		const goalTool = parentSession.agent.state.tools.find((t) => t.name === "goal");
		const inactiveTool = Object.assign(
			Object.create({
				async execute() {
					throw new Error("Goal mode is not active.");
				},
			}),
			goalTool,
		);
		parentSession.agent.state.tools = parentSession.agent.state.tools.map((t) =>
			t === goalTool ? inactiveTool : t,
		);
		parentSession.getGoalModeState = () => ({ goal: null });
		ensureChildSharedTools({ childAgent, parentSession });
		const goal = childAgent.state.tools.find((t) => t.name === "goal");
		const read = await goal.execute("goal-get", { op: "get" }, undefined, undefined, {});
		expect(read.content[0].text).toBe("No active goal.");
	});
});

describe("child goal gate", () => {
	test("allows get and blocks all write ops for child sessions", () => {
		expect(checkGoalToolCall("get", { child: true })).toEqual({ allowed: true, park: false });
		for (const op of ["create", "complete", "pause", "resume", "drop"]) {
			expect(checkGoalToolCall(op, { child: true })).toEqual({
				allowed: false,
				park: false,
				reason: CHILD_GOAL_WRITE_REFUSAL,
			});
		}
	});
});

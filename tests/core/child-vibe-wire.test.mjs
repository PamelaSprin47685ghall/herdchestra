import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { activateHerd } from "../../src/host/activate.mjs";

function stubSchema(jsonSchema = { type: "object" }) {
	const node = {
		optional: () => node,
		regex: () => node,
		max: () => node,
		min: () => node,
		describe: () => node,
		strict: () => node,
		parse: (v) => v,
		toJsonSchema: () => jsonSchema,
	};
	return node;
}

const z = {
	string: () => stubSchema({ type: "string" }),
	enum: (values) => stubSchema({ enum: values }),
	literal: (value) => stubSchema({ const: value }),
	object: () => stubSchema({ type: "object" }),
	array: () => stubSchema({ type: "array" }),
	record: () => stubSchema({ type: "object" }),
	union: () => stubSchema({ anyOf: [] }),
};

function makePi() {
	const handlers = new Map();
	const tools = new Map();
	return {
		zod: z,
		on(evt, fn) {
			if (!handlers.has(evt)) handlers.set(evt, []);
			handlers.get(evt).push(fn);
		},
		registerTool(def) {
			tools.set(def.name, def);
		},
		emit(evt, event = {}, ctx = {}) {
			let out;
			for (const fn of handlers.get(evt) ?? []) {
				const r = fn(event, ctx);
				if (r !== undefined) out = r;
			}
			return out;
		},
		tools,
		handlers,
	};
}

function makeManager(id, { sessionFile = null, parentSession = null } = {}) {
	const entries = [];
	return {
		entries,
		getSessionId: () => id,
		getSessionFile: () => sessionFile,
		getHeader: () => (parentSession ? { parentSession } : {}),
		getBranch: () => entries,
		appendCustomEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
		flushSync: () => {},
	};
}

function makeManagerPair() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herd-vibe-wire-"));
	const parentFile = path.join(dir, "parent.jsonl");
	fs.writeFileSync(parentFile, JSON.stringify({ type: "session", id: "parent" }) + "\n");
	const parentMgr = makeManager("parent", { sessionFile: parentFile });
	const childMgr = makeManager("child", { parentSession: parentFile });
	const parentPi = makePi();
	const childPi = makePi();
	const parentApi = activateHerd(parentPi, { status: false });
	activateHerd(childPi, { status: false });
	const parentSession = { sessionManager: parentMgr, agent: { state: { tools: [] } } };
	const childSession = {
		sessionManager: childMgr,
		agent: { parentId: "parent-agent", depth: 1, state: { tools: [] } },
	};
	const parentCtx = { session: parentSession, sessionManager: parentMgr };
	const childCtx = { session: childSession, sessionManager: childMgr };
	parentPi.emit("session_start", {}, parentCtx);
	childPi.emit("session_start", {}, childCtx);
	return {
		dir,
		parentFile,
		parentMgr,
		childMgr,
		parentPi,
		childPi,
		parentApi,
		parentCtx,
		childCtx,
	};
}

const model = { api: "anthropic-messages", provider: "anthropic", id: "claude", baseUrl: "https://api.example" };
const fullTools = [
	{ name: "task", description: "task", input_schema: { type: "object" } },
	{ name: "yield", description: "yield", input_schema: { type: "object" } },
	{ name: "read", description: "read", input_schema: { type: "object" } },
	{ name: "ask", description: "ask", input_schema: { type: "object" } },
	{ name: "todo", description: "todo", input_schema: { type: "object" } },
	{ name: "goal", description: "goal", input_schema: { type: "object" } },
	{ name: "bash", description: "bash", input_schema: { type: "object" } },
	{ name: "write", description: "write", input_schema: { type: "object" } },
];

describe("child wire parity under /herd vibe", () => {
	test("keeps cache parity and vibe filtering when vibe toggles after child frame pin", () => {
		const env = makeManagerPair();
		try {
			const payload = { model: "claude", messages: [{ role: "user", content: "hi" }], tools: fullTools };
			env.parentPi.emit("before_provider_request", { model, payload }, env.parentCtx);
			env.parentApi.setHerdModeFlag(env.parentMgr, "vibe", true);
			const childOut = env.childPi.emit("before_provider_request", { model, payload }, env.childCtx);
			const parentOut = env.parentPi.emit("before_provider_request", { model, payload }, env.parentCtx);
			expect(childOut).toBeDefined();
			expect(parentOut).toBeDefined();
			expect(childOut.tools).toEqual(parentOut.tools);
			const names = childOut.tools.map((t) => t.name);
			for (const kept of ["task", "yield", "read", "ask", "todo", "goal"]) expect(names).toContain(kept);
			for (const dropped of ["bash", "write"]) expect(names).not.toContain(dropped);
		} finally {
			fs.rmSync(env.dir, { recursive: true, force: true });
		}
	});

	test("filters privileged tools when vibe is already on before child request", () => {
		const env = makeManagerPair();
		try {
			env.parentApi.setHerdModeFlag(env.parentMgr, "vibe", true);
			const payload = { model: "claude", messages: [{ role: "user", content: "hi" }], tools: fullTools };
			const parentOut = env.parentPi.emit("before_provider_request", { model, payload }, env.parentCtx);
			const childOut = env.childPi.emit("before_provider_request", { model, payload }, env.childCtx);
			expect(childOut.tools).toEqual(parentOut.tools);
			const names = childOut.tools.map((t) => t.name);
			expect(names).not.toContain("bash");
			expect(names).not.toContain("write");
			expect(names).toContain("ask");
		} finally {
			fs.rmSync(env.dir, { recursive: true, force: true });
		}
	});
});

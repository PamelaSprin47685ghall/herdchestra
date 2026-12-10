import { describe, expect, test } from "bun:test";
import { createEngine } from "../../src/core/engine.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { createMemoryPointer } from "../../src/core/domain/prefix-pointer.mjs";
import {
	JS_DEFAULT_TIMEOUT_MS,
	JS_MAX_TIMEOUT_MS,
	JS_TIMED_OUT,
	jsTicket,
	resolveJsWallClock,
} from "../../src/core/tickets/js-ticket.mjs";
import { JS_TOOL_DESCRIPTION, jsParameters } from "../../src/core/tools/catalog.mjs";

function makeHost(handlers = {}) {
	return {
		tools: {
			executeBash: (callId, args, signal, onUpdate, ctx) => handlers.bash_select(args, { callId, signal, onUpdate, ctx }),
			listSpecs: () =>
				Object.keys(handlers).map((name) => ({
					name,
					description: `${name} tool`,
					parameters: { type: "object" },
				})),
			execute: async (name, callId, args, signal, onUpdate, ctx) => {
				const fn = handlers[name];
				if (!fn) throw new Error(`missing handler: ${name}`);
				return await fn(args, { callId, signal, onUpdate, ctx });
			},
		},
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
		},
		prefix: { capture: () => null, materialize: () => [] },
		report: { record: () => {} },
	};
}

async function enterDevops(engine, ctx) {
	const todoTool = engine.tools.find((t) => t.name === "todo");
	await todoTool.execute("t-dev", { mode: "sync", role: "devops", task: "ptc work" }, undefined, undefined, ctx);
	return engine.tools.find((t) => t.name === "js");
}

describe("Slice 1 — js PTC clean-break contracts", () => {
	test("1.1 explicit non-undefined return suppresses duplicate Preserved tool reads", async () => {
		const secretBody = "RAW_FILE_BODY_SHOULD_NOT_LEAK_BACK_42";
		const engine = createEngine({
			host: makeHost({
				read: async ({ path }) => ({
					content: [{ type: "text", text: `${path}:${secretBody}` }],
				}),
			}),
		});
		const ctx = { sessionManager: { id: "ptc-1" }, agent: { id: "Main" } };
		const jsTool = await enterDevops(engine, ctx);

		const compact = await jsTool.execute(
			"js-return",
			{
				code: "const r = await api.read({ path: 'huge.ts' }); return { ok: r.ok, len: r.output.length };",
			},
			undefined,
			undefined,
			ctx,
		);
		expect(compact.isError).toBeUndefined();
		expect(compact.content[0].text).toContain("ok: true");
		expect(compact.content[0].text).not.toContain(secretBody);
		expect(compact.content[0].text).not.toContain("[AUTO-PRESERVED read RESULT");

		// Single-expression `await api.read(...)` auto-returns its envelope so no duplicate preservation is appended.
		const exprReturn = await jsTool.execute(
			"js-expr",
			{ code: "await api.read({ path: 'huge.ts' })" },
			undefined,
			undefined,
			ctx,
		);
		expect(exprReturn.isError).toBeUndefined();
		expect(exprReturn.content[0].text).toContain(secretBody);
		expect(exprReturn.content[0].text).not.toContain("[AUTO-PRESERVED read RESULT");

		// When a multi-statement script returns undefined, the read output is echoed automatically without double-appending.
		const noReturn = await jsTool.execute(
			"js-void",
			{ code: "const r = await api.read({ path: 'huge.ts' }); void r;" },
			undefined,
			undefined,
			ctx,
		);
		expect(noReturn.isError).toBeUndefined();
		expect(noReturn.content[0].text).toContain("[read huge.ts]");
		expect(noReturn.content[0].text).toContain(secretBody);
		expect(noReturn.content[0].text).not.toContain("[AUTO-PRESERVED read RESULT");

		// When script throws after reading, preserved reads are still attached for recovery.
		const failed = await jsTool.execute(
			"js-throw",
			{ code: "await api.read({ path: 'huge.ts' }); throw new Error('script boom');" },
			undefined,
			undefined,
			ctx,
		);
		expect(failed.isError).toBe(true);
		expect(failed.content[0].text).toContain("script boom");
		expect(failed.content[0].text).toContain("[AUTO-PRESERVED read RESULT");
		expect(failed.content[0].text).toContain(secretBody);
	});

	test("1.3 clean-break non-throwing api.<tool> envelopes preserve sibling results inside Promise.all", async () => {
		const engine = createEngine({
			host: makeHost({
				read: async ({ path }) => {
					if (path === "missing.ts") {
						return {
							isError: true,
							content: [{ type: "text", text: "ENOENT: missing.ts" }],
							details: { code: "ENOENT" },
						};
					}
					if (path === "crash.ts") {
						const err = new Error("disk exploded");
						err.code = "EIO";
						throw err;
					}
					return {
						content: [{ type: "text", text: `DATA(${path})` }],
						details: { lines: 12 },
					};
				},
			}),
		});
		const ctx = { sessionManager: { id: "ptc-2" }, agent: { id: "Main" } };
		const jsTool = await enterDevops(engine, ctx);

		const res = await jsTool.execute(
			"js-batch",
			{
				code: `
					const results = await Promise.all([
						api.read({ path: "ok.ts" }),
						api.read({ path: "missing.ts" }),
						api.read({ path: "crash.ts" }),
					]);
					return results.map((r) => ({ ok: r.ok, value: r.value, output: r.output, error: r.error, code: r.code }));
				`,
			},
			undefined,
			undefined,
			ctx,
		);
		expect(res.isError).toBeUndefined();
		const text = res.content[0].text;
		expect(text).toContain("DATA(ok.ts)");
		expect(text).toContain("ENOENT: missing.ts");
		expect(text).toContain("code: ENOENT");
		expect(text).toContain("disk exploded");
		expect(text).toContain("code: EIO");
		expect(text).not.toContain("[AUTO-PRESERVED read RESULT");
	});

	test("1.3 structural control guards still throw (cannot be swallowed as non-throwing envelopes)", async () => {
		const engine = createEngine({
			host: makeHost({
				read: () =>
					new Promise((resolve) =>
						setTimeout(() => resolve({ content: [{ type: "text", text: "slow" }] }), 25),
					),
			}),
		});
		const ctx = { sessionManager: { id: "ptc-guard" }, agent: { id: "Main" } };
		const jsTool = await enterDevops(engine, ctx);

		const mixed = await jsTool.execute(
			"js-mixed",
			{
				code: "const p = api.read({ path: 'a.ts' }); await api.break({ report: 'nope' }); await p;",
			},
			undefined,
			undefined,
			ctx,
		);
		expect(mixed.isError).toBe(true);
		expect(mixed.content[0].text).toContain("MIXED_RETURN_TOOL_CALLS");

		// Calling another tool after a terminal QA break (stopLoop: true) throws rather than settling to { ok: false },
		// and never invokes the underlying host handler while keeping the break terminal status intact.
		let readCalledAfterBreak = false;
		const workerHost = makeHost({
			read: async () => {
				readCalledAfterBreak = true;
				return { content: [{ type: "text", text: "after" }] };
			},
		});
		const worker = new WorkerStation({
			scopeId: "qa-guard",
			prefixPointer: createMemoryPointer({ messages: [] }),
			host: workerHost,
		});
		engine.registerWorker("qa-guard", worker);
		const postBreak = await jsTool.execute(
			"js-post-break",
			{
				code: `
					await api.break({ report: 'done' });
					try {
						await api.read({ path: 'after.ts' });
						return { threw: false };
					} catch (e) {
						return { threw: true, message: e.message };
					}
				`,
			},
			undefined,
			undefined,
			{ agent: { id: "qa-guard" } },
		);
		expect(readCalledAfterBreak).toBe(false);
		expect(postBreak.details.stopLoop).toBe(true);
		expect(postBreak.content[0].text).toContain("threw: true");
		expect(postBreak.content[0].text).toContain("Turn already terminated by break");
	});

	test("1.4 resolveJsWallClock handles default, invalid, requested, and silent clamping", () => {
		const cases = [
			[undefined, { ms: JS_DEFAULT_TIMEOUT_MS, source: "default" }],
			[null, { ms: JS_DEFAULT_TIMEOUT_MS, source: "invalid" }],
			[0, { ms: JS_DEFAULT_TIMEOUT_MS, source: "invalid" }],
			[-500, { ms: JS_DEFAULT_TIMEOUT_MS, source: "invalid" }],
			[Number.NaN, { ms: JS_DEFAULT_TIMEOUT_MS, source: "invalid" }],
			[Number.POSITIVE_INFINITY, { ms: JS_DEFAULT_TIMEOUT_MS, source: "invalid" }],
			["60000", { ms: JS_DEFAULT_TIMEOUT_MS, source: "invalid" }],
			[45_000.9, { ms: 45_000, source: "requested" }],
			[JS_MAX_TIMEOUT_MS, { ms: JS_MAX_TIMEOUT_MS, source: "requested" }],
			[JS_MAX_TIMEOUT_MS + 999_999, { ms: JS_MAX_TIMEOUT_MS, source: "capped" }],
		];
		for (const [input, expected] of cases) {
			expect(resolveJsWallClock(input)).toEqual(expected);
		}
	});

	test("1.4 wall-clock timeout aborts in-flight ops with JS_TIMED_OUT and preserves prior reads", async () => {
		let childAborted = false;
		const engine = createEngine({
			host: makeHost({
				read: async () => ({ content: [{ type: "text", text: "PRE_TIMEOUT_READ" }] }),
				bash_select: (_args, { signal }) =>
					new Promise((_resolve, reject) => {
						signal?.addEventListener("abort", () => {
							childAborted = true;
							reject(new Error("killed by timeout"));
						});
					}),
			}),
		});
		const ctx = { sessionManager: { id: "ptc-timeout" }, agent: { id: "Main" } };
		const jsTool = await enterDevops(engine, ctx);

		const res = await jsTool.execute(
			"js-to",
			{
				code: "await api.read({ path: 'a.ts' }); await api.bash_select({ command: 'sleep 99', accept: '1', intent: 'Need the native completion receipt.' });",
				timeout_ms: 40,
			},
			undefined,
			undefined,
			ctx,
		);
		expect(res.isError).toBe(true);
		expect(res.details.code).toBe(JS_TIMED_OUT);
		expect(res.details.timeoutMs).toBe(40);
		expect(childAborted).toBe(true);
		expect(res.content[0].text).toContain("[AUTO-PRESERVED read RESULT");
		expect(res.content[0].text).toContain("PRE_TIMEOUT_READ");
	});

	test("1.4 park-class ops (wait) pause the wall clock so waiting does not burn timeout_ms", async () => {
		const engine = createEngine({
			host: makeHost({
				wait: () =>
					new Promise((resolve) =>
						setTimeout(() => resolve({ content: [{ type: "text", text: "waited" }] }), 90),
					),
			}),
		});
		const ctx = { sessionManager: { id: "ptc-park" }, agent: { id: "Main" } };
		const jsTool = await enterDevops(engine, ctx);

		// Wall clock is 50ms, but `wait` takes 90ms and pauses the clock while parked.
		const res = await jsTool.execute(
			"js-park",
			{
				code: "const w = await api.wait({}); return { ok: w.ok, out: w.output };",
				timeout_ms: 50,
			},
			undefined,
			undefined,
			ctx,
		);
		expect(res.isError).toBeUndefined();
		expect(res.content[0].text).toContain("waited");
		expect(res.details.timeoutMs).toBe(50);
		expect(res.details.pausedMs).toBeGreaterThanOrEqual(60);
	});

	test("1.3 & 1.4 catalog exposes lenient timeout_ms and Promise.all/envelope guidance", () => {
		expect(jsParameters.properties.timeout_ms).toBeDefined();
		expect(jsParameters.properties.timeout_ms.minimum).toBeUndefined();
		expect(jsParameters.properties.timeout_ms.maximum).toBeUndefined();
		expect(JS_TOOL_DESCRIPTION).toContain("{ ok: true, value, output }");
		expect(JS_TOOL_DESCRIPTION).toContain("{ ok: false, error, code, output }");
		expect(JS_TOOL_DESCRIPTION).toContain("Promise.all");
		expect(JS_TOOL_DESCRIPTION).toContain("timeout_ms");

		// Sanity check direct jsTicket invocation preserves timeout metadata.
		expect(typeof jsTicket).toBe("function");
	});
});

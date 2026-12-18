// Adversarial regression contract for yield count-mismatch retries and
// control-tool/tool-result relax-count annotations.
//
// Bug under test (v5.2.0):
// - A rejected yield call stays in history and becomes visible before the next
//   retry, so the old "Rewrite relax with exactly <current expected>" message
//   was stale by at least one (and by the whole same-turn sibling count when
//   the rejected turn contained parallel tool calls).
// - Yield/task control results and intercepted tool results skipped the
//   NUL+BOM visible-count annotation promised by the schema and constitution.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { WorkerStation } from "../../src/core/station/worker-station.mjs";
import { executeControlTicket, stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";
import { createTools } from "../../src/core/tools/catalog.mjs";
import { loadConstitution } from "../../src/core/prompts.mjs";
import {
	RELAX_ANNOTATION_SEPARATOR,
	noneRule,
	planRelax,
} from "../../src/core/domain/relax.mjs";
import { createToolGateway, prepareToolWrappers, WAIT_NOOP_TEXT } from "../../src/host/tool-gateway.mjs";

function makeHost(messages) {
	return {
		tools: { listSpecs: () => [{ name: "read" }, { name: "bash" }, { name: "yield" }, { name: "task" }] },
		session: {
			isReadOnlySubagent: () => false,
			agentIdOf: (ctx) => ctx?.agent?.id ?? null,
			sessionKeyOf: (ctx) => ctx?.sessionManager ?? ctx,
			messagesOf: () => messages,
		},
		prefix: { capture: () => null, materialize: () => [] },
		report: { record: () => {} },
	};
}

function makeCtx(messages, extra = {}) {
	return {
		agent: { id: "Main" },
		sessionManager: { id: "yield-retry-contract" },
		messages,
		...extra,
	};
}

let callSeq = 0;
function call(id, name, args = {}) {
	callSeq += 1;
	return { type: "toolCall", id, name, arguments: { _seq: callSeq, ...args } };
}

function assistantTurn(calls, extra = {}) {
	return { role: "assistant", stopReason: "toolUse", content: calls, ...extra };
}

function toolResultMessage(callId, toolName, result, extra = {}) {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName,
		...(result?.isError === true ? { isError: true } : {}),
		...(result?.details !== undefined ? { details: result.details } : {}),
		content: result?.content ?? [{ type: "text", text: String(result ?? "") }],
		...extra,
	};
}

function textBlocks(result) {
	return (Array.isArray(result?.content) ? result.content : [])
		.filter((block) => block?.type === "text")
		.map((block) => block.text ?? "");
}

function bodyText(result) {
	return textBlocks(result)
		.filter((text) => !text.startsWith(RELAX_ANNOTATION_SEPARATOR))
		.join("\n");
}

function annotationTexts(result) {
	return textBlocks(result).filter((text) => text.startsWith(RELAX_ANNOTATION_SEPARATOR));
}

function visibleCountFromAnnotation(result) {
	const annotations = annotationTexts(result);
	expect(annotations).toHaveLength(1);
	const match = /Visible tool calls before a yield: (\d+)/.exec(annotations[0]);
	expect(match, `missing visible-count annotation in:\n${textBlocks(result).join("\n---\n")}`).not.toBeNull();
	return Number(match[1]);
}

function expectMismatchFeedback(result, expected, nextExpected) {
	expect(result.isError).toBe(true);
	expect(result.details?.code).toBe("RELAX_COUNT_MISMATCH");
	const body = bodyText(result);
	expect(body).toContain(`exactly ${expected}`);
	// The old prompt told the model to rewrite with the *current* check count.
	expect(body).not.toMatch(new RegExp(`Rewrite relax with exactly ${expected} line\\(s\\)`, "i"));
	// The receipt must state the next attempt's target (after the rejected call
	// and same-turn siblings become visible), not reuse the stale check count.
	expect(body).toMatch(new RegExp(`(?:next|retry|retrying)[\\s\\S]{0,200}?\\b${nextExpected}\\b`, "i"));
	expect(visibleCountFromAnnotation(result)).toBe(nextExpected);
	// Annotation must be machine-appended once, never duplicated.
	expect(annotationTexts(result)).toHaveLength(1);
}

function relaxFromCalls(calls, rule = "compact 0.6 retained visible call") {
	return calls.map((item, index) => `${index + 1}. ${item.name}, ${rule}`).join("\n");
}

describe("yield count-mismatch retry contract", () => {
	test("sync role retry: rejected [sibling read, yield] turn makes next target expected+2 and a semantic retry exits once", async () => {
		const prior = assistantTurn([call("r1", "read"), call("b1", "bash")]);
		const current = assistantTurn([
			call("sib1", "read"),
			call("Y1", "yield", { data: null, error: null, key: null, relax: "1. read, compact 0.6 prior r1 findings" }),
		]);
		const messages = [
			{ role: "user", content: [{ type: "text", text: "exit sync after retry" }] },
			prior,
			toolResultMessage("r1", "read", { content: [{ type: "text", text: "r1 body" }] }),
			toolResultMessage("b1", "bash", { content: [{ type: "text", text: "b1 output" }] }),
			current,
		];
		const station = new StewardStation({ host: makeHost(messages) });
		station.syncScope = { role: "devops" };
		const ctx = makeCtx(messages);

		// Two prior calls are visible before this call; the sibling read + yield
		// turn is truncated for the current check, but both become visible later.
		const first = await executeControlTicket(
			station,
			"yield",
			{ data: { draft: true }, error: null, key: null, relax: "1. read, compact 0.6 prior r1 findings" },
			{ callId: "Y1", ctx },
		);
		expectMismatchFeedback(first, 2, 4);
		expect(station.syncScopeRole()).toBe("devops");
		expect(station.relaxRulesSnapshot()).toEqual({});
		expect(JSON.stringify(first.details ?? {})).not.toMatch(/0\.6[^"]*prior r1/);

		// Record the rejected call/result in history exactly like the host does.
		messages.push(toolResultMessage("Y1", "yield", first));

		const retry = assistantTurn([
			call("Y2", "yield", {
				data: { done: true },
				error: null,
				key: "sync-retry",
				relax: [
					"1. read, compact 0.7 prior r1 findings",
					"2. bash, compact 0.8 prior b1 output",
					"3. write, none",
					"4. yield, none",
				].join("\n"),
			}),
		]);
		messages.push(retry);
		const second = await executeControlTicket(
			station,
			"yield",
			retry.content[0].arguments,
			{ callId: "Y2", ctx },
		);
		expect(second.isError).toBeUndefined();
		expect(second.details?.status).toBe("success");
		expect(second.details?.result?.exitedScope).toBe(true);
		expect(second.details?.result?.visibleCalls).toBe(4);
		expect(second.details?.result?.sameSession).toBe(true);
		expect(second.details?.result?.role).toBe("devops");
		expect(station.syncScopeRole()).toBeNull();
		expect(station.relaxRulesSnapshot().Y1).toEqual(noneRule());
		expect(visibleCountFromAnnotation(second)).toBe(station.countVisibleToolCalls(ctx));
		expect(textBlocks(second)[0]).toContain("Exited sync devops");

		// Only one exit attempt succeeded; a later yield in MAIN is not a sync exit.
		messages.push(toolResultMessage("Y2", "yield", second));
		const after = await executeControlTicket(
			station,
			"yield",
			{ data: null, error: null, key: null, relax: "1. read, none\n2. bash, none\n3. write, none\n4. yield, none" },
			{ callId: "Y3", ctx },
		);
		expect(after.isError).toBeUndefined();
		expect(after.details?.result?.exitedScope).not.toBe(true);
		expect(station.syncScopeRole()).toBeNull();
	});

	test("async WorkerStation retry delivers once and handles outer#inner currentCallId", async () => {
		const prior = assistantTurn([call("wr1", "bash"), call("wr2", "read")]);
		const current = assistantTurn([
			call("wsib", "read"),
			call("outerEval", "eval"),
		]);
		const messages = [
			{ role: "user", content: [{ type: "text", text: "finish worker" }] },
			prior,
			toolResultMessage("wr1", "bash", { content: [{ type: "text", text: "ok" }] }),
			toolResultMessage("wr2", "read", { content: [{ type: "text", text: "ok" }] }),
			current,
		];
		const worker = new WorkerStation({
			scopeId: "qa-retry-contract",
			workerRole: "qa",
			host: makeHost(messages),
		});
		const ctx = makeCtx(messages);

		const failed = await executeControlTicket(
			worker,
			"yield",
			{ data: { report: "draft" }, error: null, key: null, relax: "1. bash, none" },
			{ callId: "outerEval#innerYield", ctx },
		);
		expectMismatchFeedback(failed, 2, 4);
		expect(worker.hasDelivered()).toBe(false);
		expect(worker.relaxRulesSnapshot()).toEqual({});

		messages.push(toolResultMessage("outerEval", "eval", failed));
		const retry = assistantTurn([
			call("W2", "yield", {
				data: { report: "complete" },
				error: null,
				key: "worker-retry",
				relax: [
					"1. bash, compact 0.5 prior worker bash output",
					"2. read, compact 0.7 prior worker read output",
					"3. read, none",
					"4. eval, none",
				].join("\n"),
			}),
		]);
		messages.push(retry);
		const ok = await executeControlTicket(worker, "yield", retry.content[0].arguments, {
			callId: "W2",
			ctx,
		});
		expect(ok.isError).toBeUndefined();
		expect(ok.details?.stopLoop).toBe(true);
		expect(ok.details?.result?.delivered).toBe(true);
		expect(ok.details?.result?.visibleCalls).toBe(4);
		expect(worker.hasDelivered()).toBe(true);
		expect(visibleCountFromAnnotation(ok)).toBe(worker.countVisibleToolCalls(ctx));
	});

	test("same-turn [read, yield]: sibling read result and yield failure report the same visible total", async () => {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "parallel turn" }] },
			assistantTurn([call("g1", "grep")]),
			toolResultMessage("g1", "grep", { content: [{ type: "text", text: "grep hits" }] }),
			assistantTurn([call("R1", "read"), call("Y1", "yield")]),
		];
		const station = new StewardStation({ host: makeHost(messages) });
		station.syncScope = { role: "devops" };
		const ctx = makeCtx(messages);

		const readTool = {
			name: "read",
			description: "",
			execute: async () => ({ content: [{ type: "text", text: "read sibling body" }] }),
		};
		const bashTool = {
			name: "bash",
			description: "",
			execute: async () => ({ content: [{ type: "text", text: "bash sibling body" }] }),
		};
		const yieldTool = {
			name: "yield",
			description: "",
			execute: async () => ({ content: [] }),
		};
		const taskTool = {
			name: "task",
			description: "",
			execute: async () => ({ content: [] }),
		};
		const agent = { id: "Main", state: { tools: [readTool, bashTool, yieldTool, taskTool] } };
		ctx.agent = agent;
		const getEngine = () => ({
			hasStation: () => true,
			peekStation: () => station,
			station: () => station,
		});
		prepareToolWrappers(getEngine, ctx);

		const readResult = await readTool.execute("R1", {}, undefined, undefined, ctx);
		expect(bodyText(readResult)).toBe("read sibling body");
		expect(visibleCountFromAnnotation(readResult)).toBe(3); // g1 + current R1 + Y1

		// Yield check excludes the whole current turn: expected=1 (g1 only),
		// but the rejected call's next target is the same 3 the sibling saw.
		const yieldResult = await executeControlTicket(
			station,
			"yield",
			{
				data: null,
				error: null,
				key: null,
				relax: "1. grep, none\n2. read, compact 0.7 R1 body",
			},
			{ callId: "Y1", ctx },
		);
		expectMismatchFeedback(yieldResult, 1, 3);
		expect(visibleCountFromAnnotation(yieldResult)).toBe(visibleCountFromAnnotation(readResult));
		expect(visibleCountFromAnnotation(yieldResult)).toBe(station.countVisibleToolCalls(ctx));

		messages.push(toolResultMessage("R1", "read", readResult));
		messages.push(toolResultMessage("Y1", "yield", yieldResult));
		const retry = assistantTurn([
			call("Y2", "yield", {
				data: { ok: true },
				error: null,
				key: null,
				relax: "1. grep, compact 0.5 grep hits\n2. read, compact 0.7 read sibling body\n3. yield, none",
			}),
		]);
		messages.push(retry);
		const ok = await executeControlTicket(station, "yield", retry.content[0].arguments, {
			callId: "Y2",
			ctx,
		});
		expect(ok.isError).toBeUndefined();
		expect(ok.details?.result?.exitedScope).toBe(true);
		expect(ok.details?.result?.visibleCalls).toBe(3);

		// Same-turn ordinary tools report the identical visible total.
		const messages2 = [
			assistantTurn([call("p1", "bash")]),
			toolResultMessage("p1", "bash", { content: [{ type: "text", text: "prior" }] }),
			assistantTurn([call("r2", "read"), call("b2", "bash")]),
		];
		const station2 = new StewardStation({ host: makeHost(messages2) });
		station2.syncScope = { role: "devops" };
		const ctx2 = makeCtx(messages2);
		const readTool2 = {
			name: "read",
			description: "",
			execute: async () => ({ content: [{ type: "text", text: "read sibling body" }] }),
		};
		const bashTool2 = {
			name: "bash",
			description: "",
			execute: async () => ({ content: [{ type: "text", text: "bash sibling body" }] }),
		};
		const yieldTool2 = { name: "yield", description: "", execute: async () => ({ content: [] }) };
		const taskTool2 = { name: "task", description: "", execute: async () => ({ content: [] }) };
		const agent2 = { id: "Main", state: { tools: [readTool2, bashTool2, yieldTool2, taskTool2] } };
		ctx2.agent = agent2;
		prepareToolWrappers(
			() => ({ hasStation: () => true, peekStation: () => station2, station: () => station2 }),
			ctx2,
		);
		const r2 = await readTool2.execute("r2", {}, undefined, undefined, ctx2);
		const b2 = await bashTool2.execute("b2", {}, undefined, undefined, ctx2);
		expect(visibleCountFromAnnotation(r2)).toBe(3); // p1 + r2 + b2
		expect(visibleCountFromAnnotation(b2)).toBe(3);
		expect(visibleCountFromAnnotation(r2)).toBe(visibleCountFromAnnotation(b2));
		expect(visibleCountFromAnnotation(r2)).toBe(station2.countVisibleToolCalls(ctx2));
	});

	test("control ticket and gateway intercept results all receive exactly one count annotation", async () => {
		const messages = [
			{ role: "user", content: [{ type: "text", text: "task annotation" }] },
			assistantTurn([call("p1", "read")]),
			toolResultMessage("p1", "read", { content: [{ type: "text", text: "p1" }] }),
			assistantTurn([call("T1", "task")]),
		];
		const station = new StewardStation({ host: makeHost(messages) });
		const ctx = makeCtx(messages);
		const taskResult = await executeControlTicket(
			station,
			"task",
			{
				context: "shared context",
				sync: { agent: "devops", name: "inline", task: "do work", solutionSpace: "narrow" },
			},
			{ callId: "T1", ctx },
		);
		expect(taskResult.isError).toBeUndefined();
		expect(station.syncScopeRole()).toBe("devops");
		expect(visibleCountFromAnnotation(taskResult)).toBe(2); // p1 + T1
		expect(annotationTexts(taskResult)).toHaveLength(1);

		// Stub station with a count method exercises gateway intercept paths.
		let mode = "dispatch";
		let terminated = false;
		const stubStation = {
			stewardMode: () => mode,
			isTurnTerminated: () => terminated,
			countVisibleToolCalls: () => 7,
		};
		const getEngine = () => ({
			hasStation: () => true,
			peekStation: () => stubStation,
			station: () => stubStation,
		});
		const waitTool = {
			name: "wait",
			description: "native wait",
			execute: async () => ({ content: [{ type: "text", text: "native-wait" }] }),
		};
		const readTool = {
			name: "read",
			description: "read",
			execute: async () => ({ content: [{ type: "text", text: "read" }] }),
		};
		const taskTool = {
			name: "task",
			description: "task",
			execute: async () => ({ content: [{ type: "text", text: "native-task" }] }),
		};
		const agent = { id: "Main", state: { tools: [waitTool, readTool, taskTool] } };
		const gwCtx = {
			agent,
			sessionManager: { id: "intercept-annotations" },
			messages: [],
		};
		prepareToolWrappers(getEngine, gwCtx);

		// Wait noop: direct wrapped tool path.
		const waitRes = await waitTool.execute("w1", {}, undefined, undefined, gwCtx);
		expect(waitRes.details?.noOp).toBe(true);
		expect(textBlocks(waitRes)[0]).toBe(WAIT_NOOP_TEXT);
		expect(visibleCountFromAnnotation(waitRes)).toBe(7);

		// Wait noop: gateway.execute path.
		const gatewayWait = await createToolGateway(getEngine).execute(
			"wait",
			"w2",
			{},
			undefined,
			undefined,
			gwCtx,
		);
		expect(gatewayWait.details?.noOp).toBe(true);
		expect(visibleCountFromAnnotation(gatewayWait)).toBe(7);

		// Task refusal: worker mode intercepts task before raw execute.
		mode = "worker";
		const taskRefused = await taskTool.execute("t1", {}, undefined, undefined, gwCtx);
		expect(taskRefused.isError).toBe(true);
		expect(bodyText(taskRefused)).toMatch(/refus|denied|only MAIN|dispatch/i);
		expect(visibleCountFromAnnotation(taskRefused)).toBe(7);

		// TURN_TERMINATED intercept result.
		mode = "dispatch";
		terminated = true;
		const blocked = await readTool.execute("r1", {}, undefined, undefined, gwCtx);
		expect(blocked.isError).toBe(true);
		expect(blocked.details?.code).toBe("TURN_TERMINATED");
		expect(visibleCountFromAnnotation(blocked)).toBe(7);
	});

	test("consecutive stale retries keep advancing nextExpected by the actual visible set until a compliant retry exits", async () => {
		const messages = [
			assistantTurn([call("p1", "read")]),
			toolResultMessage("p1", "read", { content: [{ type: "text", text: "prior read" }] }),
		];
		const station = new StewardStation({ host: makeHost(messages) });
		station.syncScope = { role: "devops" };
		const ctx = makeCtx(messages);

		// Attempt 1: check expects 1 (p1), next target is 2 (p1 + Y1).
		const y1Turn = assistantTurn([call("Y1", "yield")]);
		messages.push(y1Turn);
		const r1 = await executeControlTicket(
			station,
			"yield",
			{ data: null, error: null, key: null, relax: "" },
			{ callId: "Y1", ctx },
		);
		expectMismatchFeedback(r1, 1, 2);
		messages.push(toolResultMessage("Y1", "yield", r1));

		// Attempt 2: model follows the *old* expected (1) instead of the new target (2).
		// Validation now requires 2 (p1 + Y1) and next target is 3 (+ Y2).
		const y2Turn = assistantTurn([call("Y2", "yield")]);
		messages.push(y2Turn);
		const r2 = await executeControlTicket(
			station,
			"yield",
			{ data: null, error: null, key: null, relax: "1. read, none" },
			{ callId: "Y2", ctx },
		);
		expectMismatchFeedback(r2, 2, 3);
		messages.push(toolResultMessage("Y2", "yield", r2));
		expect(station.syncScopeRole()).toBe("devops");

		// Attempt 3: follow the latest target (3) with semantically named entries.
		const y3Turn = assistantTurn([call("Y3", "yield")]);
		messages.push(y3Turn);
		const r3 = await executeControlTicket(
			station,
			"yield",
			{
				data: { ok: true },
				error: null,
				key: null,
				relax: [
					"1. read, compact 0.8 prior read contents",
					"2. yield, none",
					"3. yield, none",
				].join("\n"),
			},
			{ callId: "Y3", ctx },
		);
		expect(r3.isError).toBeUndefined();
		expect(r3.details?.result?.exitedScope).toBe(true);
		expect(r3.details?.result?.visibleCalls).toBe(3);
		expect(station.syncScopeRole()).toBeNull();
	});

	test("nextExpected respects compactionSummary, existing none rules, excludeFromContext, and parked goal", async () => {
		const messages = [
			assistantTurn([call("old", "bash")]),
			{ role: "compactionSummary", summary: "compacted earlier work", timestamp: 10 },
			assistantTurn([call("hiddenNone", "grep")]),
			assistantTurn([call("hiddenCtx", "edit")], { excludeFromContext: true }),
			assistantTurn([call("hiddenGoal", "goal")]),
			{
				role: "toolResult",
				toolCallId: "hiddenGoal",
				toolName: "goal",
				content: [{ type: "text", text: "parked" }],
				details: { stewardPark: true },
			},
			assistantTurn([call("kept", "read")]),
			toolResultMessage("kept", "read", { content: [{ type: "text", text: "kept read" }] }),
			assistantTurn([call("sib", "read"), call("Y1", "yield")]),
		];
		const station = new StewardStation({
			host: makeHost(messages),
			restoredState: { relax: { hiddenNone: noneRule() } },
		});
		station.syncScope = { role: "devops" };
		const ctx = makeCtx(messages);
		expect(station.relaxRulesSnapshot().hiddenNone).toEqual(noneRule());

		const failed = await executeControlTicket(
			station,
			"yield",
			{ data: null, error: null, key: null, relax: "" },
			{ callId: "Y1", ctx },
		);
		// Current visible: kept = 1. Next visible: kept + sib + Y1 = 3.
		expectMismatchFeedback(failed, 1, 3);
		messages.push(toolResultMessage("Y1", "yield", failed));

		const retryTurn = assistantTurn([call("Y2", "yield")]);
		messages.push(retryTurn);
		const ok = await executeControlTicket(
			station,
			"yield",
			{
				data: { ok: true },
				error: null,
				key: null,
				relax: [
					"1. read, compact 0.9 kept read contents",
					"2. read, compact 0.7 sibling read",
					"3. yield, none",
				].join("\n"),
			},
			{ callId: "Y2", ctx },
		);
		expect(ok.isError).toBeUndefined();
		expect(ok.details?.result?.exitedScope).toBe(true);
		expect(ok.details?.result?.visibleCalls).toBe(3);
	});

	test("catalog-registered yield wrapped by the gateway keeps a single annotation block", async () => {
		const messages = [
			assistantTurn([call("p1", "read")]),
			toolResultMessage("p1", "read", { content: [{ type: "text", text: "prior read" }] }),
			assistantTurn([call("C1", "yield")]),
		];
		const station = new StewardStation({ host: makeHost(messages) });
		station.syncScope = { role: "devops" };
		const [taskControl, yieldControl] = createTools({ stationFor: () => station });
		const agent = { id: "Main", state: { tools: [taskControl, yieldControl] } };
		const ctx = makeCtx(messages, { agent });
		const getEngine = () => ({
			hasStation: () => true,
			peekStation: () => station,
			station: () => station,
		});
		prepareToolWrappers(getEngine, ctx);

		const result = await yieldControl.execute(
			"C1",
			{
				data: { ok: true },
				error: null,
				key: "wrapped-control",
				relax: "1. read, compact 0.8 prior read contents",
			},
			undefined,
			undefined,
			ctx,
		);
		expect(result.isError).toBeUndefined();
		expect(result.details?.result?.exitedScope).toBe(true);
		expect(annotationTexts(result)).toHaveLength(1);
		expect(visibleCountFromAnnotation(result)).toBe(station.countVisibleToolCalls(ctx));
		expect(station.syncScopeRole()).toBeNull();
	});

	test("compact ranks normalize to 0..1, higher ranks stay more important, and duplicate ranks silently tie", () => {
		const messages = [
			assistantTurn([
				call("c1", "bash"),
				call("c2", "read"),
				call("c3", "read"),
				call("c4", "edit"),
			]),
		];
		const plan = planRelax(
			[
				"1. bash, compact 3 listed files",
				"2. read, compact 1 low read",
				"3. read, compact 1 tied read",
				"4. edit, compact 4 final edit",
			].join("\n"),
			{ messages },
		);
		expect(plan.ok).toBe(true);
		const rules = plan.aligned.incomingRules;
		for (const rule of Object.values(rules)) {
			if (rule.kind === "compact") {
				expect(rule.importance).toBeGreaterThanOrEqual(0);
				expect(rule.importance).toBeLessThanOrEqual(1);
			}
		}
		expect(rules.c2.importance).toBe(rules.c3.importance);
		expect(rules.c4.importance).toBeGreaterThan(rules.c1.importance);
		expect(rules.c1.importance).toBeGreaterThan(rules.c2.importance);

		const outOfRange = planRelax(
			[
				"1. bash, compact 5 out of range",
				"2. read, compact 1 low read",
				"3. read, compact 2 mid read",
				"4. edit, compact 3 edit",
			].join("\n"),
			{ messages },
		);
		expect(outOfRange.ok).toBe(false);
		expect(outOfRange.code).toBe("INVALID_RELAX_RANK");
	});

	test("schema and constitution forbid mechanical relax filling and retain exact-count semantics", () => {
		const relaxDescription = stewardControlSpecs.yield.parameters.properties.relax.description;
		expect(relaxDescription).toMatch(/(?:never|do not|must not|forbid)[\s\S]{0,120}mechanical/i);
		expect(relaxDescription).toMatch(/semantic/i);
		expect(relaxDescription).toMatch(/actual visible tool call|visible tool call/i);
		expect(relaxDescription).toMatch(/rejected yield[\s\S]{0,160}(?:next|visible)/i);
		expect(relaxDescription).toMatch(/exactly one entry per tool call visible before this call/i);

		const constitution = loadConstitution();
		const steward = constitution.steward;
		expect(steward).toMatch(/(?:never|do not|must not|forbid)[\s\S]{0,120}mechanical/i);
		expect(steward).toMatch(/semantic/i);
		expect(steward).not.toContain("`FULL`");
		expect(steward).not.toMatch(/leave[^\n]{0,120}unlisted/i);
		expect(steward).not.toMatch(/leaves unlisted/i);
		expect(steward).not.toMatch(/`NONE`/);
		expect(steward).toMatch(/exactly one entry per tool call visible before this call/i);

		// Keep the schema documentation synchronised with the parser/fix.
		const rawConstitution = readFileSync(
			new URL("../../resources/prompts/constitution.md", import.meta.url),
			"utf8",
		);
		expect(rawConstitution).not.toContain("keep target verbatim edit anchors `FULL`");
		expect(steward).toContain("none");
		expect(steward).toContain("compact <rank> <note>");
	});
});

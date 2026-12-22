import { describe, expect, test } from "bun:test";
import { StewardStation } from "../../src/core/station/steward-station.mjs";
import { createEngine } from "../../src/core/engine.mjs";
import {
	applyStateDelta,
	checkpointSnapshot,
	diffStateSnapshot,
	mergePersistedStateRecords,
} from "../../src/core/domain/state-delta.mjs";
import { makeFakeHost } from "../helpers/engine-harness.mjs";

const HINDSIGHT = Object.freeze({ keep: [], append: [] });

function makeStation(restoredState = null, hostOverrides = {}) {
	return new StewardStation({
		host: makeFakeHost(hostOverrides),
		env: {},
		restoredState,
	});
}

function phaseSnapshot(content, status = "in_progress", phase = "P1") {
	return [{ name: phase, tasks: [{ content, status }] }];
}

function startedItem({
	station,
	content = "Edit src/x.mjs to add persistence",
	budget = 4,
	status = "in_progress",
	phase = "P1",
} = {}) {
	const prep = station.prepareTodoCall(
		{
			op: "init",
			list: [{ phase, items: [{ content, budget }] }],
			blogHindsight: HINDSIGHT,
		},
		{},
	);
	expect(prep.ok).toBe(true);
	const committed = station.commitTodoCall(prep.prepared, phaseSnapshot(content, status, phase));
	expect(committed.ok).toBe(true);
	return { prep, committed, content };
}

describe("StewardStation todo budget ledger and attribution", () => {
	test("prepareTodoCall validates the new todo shape, positive integer budget, O(1) impact gate, and required blogHindsight", () => {
		const station = makeStation();
		const prep = station.prepareTodoCall(
			{
				op: "init",
				list: [
					{
						phase: "P1",
						items: [
							{ content: "Edit src/x.mjs to add persistence", budget: 4 },
							{ content: "Fix empty-slice guard in parser", budget: 2 },
						],
					},
				],
				blogHindsight: HINDSIGHT,
			},
			{},
		);
		expect(prep.ok).toBe(true);
		expect(prep.prepared.op).toBe("init");
		expect(prep.prepared.blogHindsight).toEqual(HINDSIGHT);
		expect(Array.isArray(prep.prepared.canonicalArgs.list[0].items)).toBe(true);
		expect(prep.prepared.canonicalArgs.list[0].items).toEqual([
			"Edit src/x.mjs to add persistence",
			"Fix empty-slice guard in parser",
		]);

		const badExploration = station.prepareTodoCall(
			{
				op: "init",
				list: [{ phase: "P1", items: [{ content: "Read src/core/engine.mjs", budget: 1 }] }],
				blogHindsight: HINDSIGHT,
			},
			{},
		);
		expect(badExploration.ok).toBe(false);
		expect(typeof badExploration.code).toBe("string");
		expect(typeof badExploration.message).toBe("string");

		const missingHindsight = station.prepareTodoCall(
			{
				op: "init",
				list: [{ phase: "P1", items: [{ content: "Edit src/x.mjs to add persistence", budget: 1 }] }],
			},
			{},
		);
		expect(missingHindsight.ok).toBe(false);

		for (const blogHindsight of [
			{ keep: [0], append: [] },
			{ keep: [], append: [{ q: "", a: "x" }] },
			{ keep: [], append: [{ q: "q", a: "   " }] },
		]) {
			const res = station.prepareTodoCall(
				{
					op: "init",
					list: [{ phase: "P1", items: [{ content: "Edit src/x.mjs to add persistence", budget: 1 }] }],
					blogHindsight,
				},
				{},
			);
			expect(res.ok).toBe(false);
		}

		const stringItems = station.prepareTodoCall(
			{ op: "append", items: ["Fix x"], blogHindsight: HINDSIGHT },
			{},
		);
		expect(stringItems.ok).toBe(false);

		for (const budget of [0, -1, 1.5, "2", undefined]) {
			const res = station.prepareTodoCall(
				{
					op: "init",
					list: [{ phase: "P1", items: [{ content: "Edit src/x.mjs to add persistence", budget }] }],
					blogHindsight: HINDSIGHT,
				},
				{},
			);
			expect(res.ok, `budget ${String(budget)} must be rejected`).toBe(false);
		}
		const largeBudget = station.prepareTodoCall(
			{
				op: "init",
				list: [{ phase: "P1", items: [{ content: "Edit src/x.mjs to add persistence", budget: 10 }] }],
				blogHindsight: HINDSIGHT,
			},
			{},
		);
		expect(largeBudget.ok).toBe(true);

		expect(
			station.prepareTodoCall({ op: "bogus", blogHindsight: HINDSIGHT }, {}).ok,
		).toBe(false);
	});

	test("commitTodoCall assigns stable T ids and budget snapshot in point decimals", () => {
		const station = makeStation();
		const prep = station.prepareTodoCall(
			{
				op: "init",
				list: [
					{
						phase: "P1",
						items: [
							{ content: "Edit src/x.mjs to add persistence", budget: 4 },
							{ content: "Fix empty-slice guard in parser", budget: 2 },
						],
					},
				],
				blogHindsight: HINDSIGHT,
			},
			{},
		);
		expect(prep.ok).toBe(true);
		const committed = station.commitTodoCall(prep.prepared, [
			{
				name: "P1",
				tasks: [
					{ content: "Edit src/x.mjs to add persistence", status: "in_progress" },
					{ content: "Fix empty-slice guard in parser", status: "pending" },
				],
			},
		]);
		expect(committed.ok).toBe(true);
		const snapshot = station.todoBudgetSnapshot();
		expect(snapshot.items).toHaveLength(2);
		expect(snapshot.items.map((item) => item.id)).toEqual(["T1", "T2"]);
		expect(snapshot.items.map((item) => item.content)).toEqual([
			"Edit src/x.mjs to add persistence",
			"Fix empty-slice guard in parser",
		]);
		expect(snapshot.items.map((item) => item.budget)).toEqual([4, 2]);
		expect(snapshot.items.map((item) => item.spent)).toEqual([0, 0]);
		expect(snapshot.items.map((item) => item.remaining)).toEqual([4, 2]);
		expect(snapshot.items.map((item) => item.overdraft)).toEqual([0, 0]);
		expect(snapshot.items.map((item) => item.status)).toEqual(["in_progress", "pending"]);
		expect(snapshot.sunk).toEqual({ spent: 0, overdraft: 0 });
	});

	test("attribution is required even with no open todo; missing/unknown/closed targets do not charge", () => {
		const station = makeStation();
		const { content } = startedItem({ station, budget: 4 });

		const idle = makeStation();
		expect(
			idle.admitToolAction({ callId: "idle-1", toolName: "read", args: { path: "src/a.mjs" }, shareCp: 100 }),
		).toMatchObject({ allowed: false, code: "TODO_ATTRIBUTION_REQUIRED" });

		const before = station.todoBudgetSnapshot();
		const missing = station.admitToolAction({
			callId: "c-1",
			toolName: "read",
			args: { path: "src/a.mjs" },
			shareCp: 100,
		});
		expect(missing).toMatchObject({ allowed: false, code: "TODO_ATTRIBUTION_REQUIRED" });
		expect(station.todoBudgetSnapshot()).toEqual(before);

		const unknown = station.admitToolAction({
			callId: "c-2",
			toolName: "read",
			args: { path: "src/a.mjs", for: "T99" },
			shareCp: 100,
		});
		expect(unknown).toMatchObject({ allowed: false, code: "INVALID_TODO_TARGET" });
		expect(station.todoBudgetSnapshot()).toEqual(before);

		// Free calls are never charged and may omit attribution.
		for (const call of [
			{ callId: "free-1", toolName: "todo", args: { op: "view" }, shareCp: 100 },
			{ callId: "free-2", toolName: "read", args: { path: "skill://fork-join" }, shareCp: 100 },
		]) {
			const free = station.admitToolAction(call);
			expect(free.allowed).toBe(true);
			expect(station.todoBudgetSnapshot()).toEqual(before);
		}

		const charged = station.admitToolAction({
			callId: "c-3",
			toolName: "read",
			args: { path: "src/a.mjs", for: "T1" },
			shareCp: 100,
		});
		expect(charged).toMatchObject({ allowed: true, charged: true, todoId: "T1", amountCp: 100 });
		expect(charged.notice).toBe("Todo T1 remaining: 3.");
		expect(station.todoBudgetSnapshot().items[0]).toMatchObject({
			spent: 1,
			remaining: 3,
			overdraft: 0,
		});

		// Add a second open item and complete the first; a closed id is not a valid target.
		const append = station.prepareTodoCall(
			{
				op: "append",
				items: [{ content: "Run tests and fix failures", budget: 3 }],
				blogHindsight: HINDSIGHT,
			},
			{},
		);
		expect(append.ok).toBe(true);
		const afterAppend = station.commitTodoCall(append.prepared, [
			{ name: "P1", tasks: [{ content, status: "completed" }, { content: "Run tests and fix failures", status: "pending" }] },
		]);
		expect(afterAppend.ok).toBe(true);
		expect(
			station.admitToolAction({
				callId: "c-4",
				toolName: "read",
				args: { path: "src/a.mjs", for: "T1" },
				shareCp: 100,
			}),
		).toMatchObject({ allowed: false, code: "INVALID_TODO_TARGET" });
		expect(
			station.admitToolAction({
				callId: "c-5",
				toolName: "read",
				args: { path: "src/a.mjs", for: "T2" },
				shareCp: 100,
			}),
		).toMatchObject({ allowed: true, charged: true, todoId: "T2" });
	});

	test("mild overdraft warns, heavy overdraft circuit-breaks exploratory calls only, and convergent writes remain allowed", () => {
		const station = makeStation();
		startedItem({ station, budget: 2, content: "Edit src/x.mjs to add persistence" });

		const first = station.admitToolAction({
			callId: "ov-1",
			toolName: "read",
			args: { path: "src/a.mjs", for: "T1" },
			shareCp: 150,
		});
		expect(first.allowed).toBe(true);
		expect(station.todoBudgetSnapshot().items[0]).toMatchObject({ spent: 1.5, remaining: 0.5, overdraft: 0 });

		const mild = station.admitToolAction({
			callId: "ov-2",
			toolName: "read",
			args: { path: "src/a.mjs", for: "T1" },
			shareCp: 100,
		});
		expect(mild.allowed).toBe(true);
		expect(typeof mild.warning).toBe("string");
		expect(mild.warning.length).toBeGreaterThan(0);
		expect(station.todoBudgetSnapshot().items[0]).toMatchObject({ remaining: 0, overdraft: 0.5 });

		const beforeReject = station.todoBudgetSnapshot();
		const heavyExploration = station.admitToolAction({
			callId: "ov-3",
			toolName: "grep",
			args: { pattern: "budget", for: "T1" },
			shareCp: 100,
		});
		expect(heavyExploration).toMatchObject({ allowed: false, code: "TODO_BUDGET_EXHAUSTED" });
		expect(station.todoBudgetSnapshot()).toEqual(beforeReject);

		const write = station.admitToolAction({
			callId: "ov-4",
			toolName: "edit",
			args: { path: "src/a.mjs", for: "T1" },
			shareCp: 100,
		});
		expect(write.allowed).toBe(true);
		expect(typeof write.warning).toBe("string");
		expect(station.todoBudgetSnapshot().items[0].overdraft).toBeGreaterThanOrEqual(1.5);
	});

	test("deleting and re-creating (or normalized rewording) a todo never resets spent budget or sunk totals", () => {
		const station = makeStation();
		const content = "Edit src/x.mjs to add persistence";
		startedItem({ station, budget: 4, content });
		expect(
			station.admitToolAction({
				callId: "spend-1",
				toolName: "read",
				args: { path: "src/x.mjs", for: "T1" },
				shareCp: 150,
			}).allowed,
		).toBe(true);

		const rm = station.prepareTodoCall({ op: "rm", task: content, blogHindsight: HINDSIGHT }, {});
		expect(rm.ok).toBe(true);
		expect(station.commitTodoCall(rm.prepared, []).ok).toBe(true);
		const closedSnapshot = station.todoBudgetSnapshot();
		expect(closedSnapshot.sunk.spent).toBeGreaterThanOrEqual(1.5);

		const recreatedContent = "EDIT src/x.mjs to add persistence";
		const recreate = station.prepareTodoCall(
			{
				op: "init",
				list: [{ phase: "P1", items: [{ content: recreatedContent, budget: 4 }] }],
				blogHindsight: HINDSIGHT,
			},
			{},
		);
		expect(recreate.ok).toBe(true);
		const recreated = station.commitTodoCall(
			recreate.prepared,
			phaseSnapshot(recreatedContent, "in_progress", "P1"),
		);
		expect(recreated.ok).toBe(true);
		const snapshot = station.todoBudgetSnapshot();
		const active = snapshot.items.find(
			(item) => item.status === "pending" || item.status === "in_progress",
		);
		expect(active).toBeTruthy();
		expect(active.spent).toBeGreaterThanOrEqual(1.5);
		expect(active.remaining).toBeLessThanOrEqual(2.5);
		expect(snapshot.sunk.spent).toBeGreaterThanOrEqual(1.5);
	});

	test("todoLedger persists through station serializeState, deltas, checkpoints, and restore", () => {
		const station = makeStation();
		const content = "Edit src/x.mjs to add persistence";
		startedItem({ station, budget: 4, content });
		station.admitToolAction({
			callId: "persist-1",
			toolName: "read",
			args: { path: "src/x.mjs", for: "T1" },
			shareCp: 100,
		});
		const base = station.serializeState();
		expect(base.todoLedger).toBeTruthy();

		const restored = new StewardStation({
			host: makeFakeHost(),
			env: {},
			restoredState: base,
		});
		expect(restored.todoBudgetSnapshot()).toEqual(station.todoBudgetSnapshot());

		station.admitToolAction({
			callId: "persist-2",
			toolName: "read",
			args: { path: "src/x.mjs", for: "T1" },
			shareCp: 100,
		});
		const next = station.serializeState();
		const delta = diffStateSnapshot(base, next);
		expect(Object.hasOwn(delta, "todoLedger")).toBe(true);
		const folded = applyStateDelta(base, delta);
		expect(folded.todoLedger).toEqual(next.todoLedger);
		const checkpoint = checkpointSnapshot(next);
		expect(checkpoint.todoLedger).toEqual(next.todoLedger);
		const merged = mergePersistedStateRecords([checkpoint]);
		expect(merged.todoLedger).toEqual(next.todoLedger);
	});

	test("extension todo tool is registered with required blogHindsight and budgeted item schema", () => {
		const engine = createEngine({ host: makeFakeHost() });
		const todoTool = engine.tools.find((tool) => tool.name === "todo");
		expect(todoTool).toBeTruthy();
		expect(todoTool.parameters.required).toContain("blogHindsight");
		const blogHindsight = todoTool.parameters.properties?.blogHindsight;
		expect(blogHindsight).toBeTruthy();
		const blogText = JSON.stringify(blogHindsight);
		expect(blogText).toContain("keep");
		expect(blogText).toContain("append");
		expect(blogText).toContain('"q"');
		expect(blogText).toContain('"a"');
		const itemsText = JSON.stringify(todoTool.parameters.properties?.list ?? todoTool.parameters.properties?.items ?? {});
		expect(itemsText).toContain("content");
		expect(itemsText).toContain("budget");
	});
});

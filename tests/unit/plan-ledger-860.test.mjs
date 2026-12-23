import { describe, expect, test } from "bun:test";
import {
	commitTodoCallOnLedger,
	createTodoBudgetLedger,
	localTodoResult,
	prepareTodoCallOnLedger,
	restoreTodoBudgetLedger,
	serializeTodoBudgetLedger,
	todoBudgetSnapshot,
} from "../../src/core/domain/todo-budget.mjs";
import { getPlanLedger, projectPlanLedger } from "../../src/core/domain/plan-ledger.mjs";
import { TODO_TOOL_SPECS } from "../../src/core/tickets/todo-ticket.mjs";

const perform = (ledger, args) => {
	const prepared = prepareTodoCallOnLedger(ledger, args);
	expect(prepared.ok).toBe(true);
	const result = localTodoResult(ledger, prepared.prepared);
	expect(result.isError).not.toBe(true);
	const committed = commitTodoCallOnLedger(ledger, prepared.prepared, result.details.phases);
	expect(committed.ok).toBe(true);
	return committed.ledger;
};
const todo = (content, budget = 3) => ({ content, budget });
const getLeafPath = (tree, id) => Object.keys(tree).find((key) => tree[key].id === id);

describe("8.6.0 read-only plan projection", () => {
	test("native todo schema has only task planning fields; no legacy blog metadata required", () => {
		expect(TODO_TOOL_SPECS.parameters.required).toEqual(["op"]);
		expect(Object.keys(TODO_TOOL_SPECS.parameters.properties)).toEqual(["op", "list", "items", "task", "phase"]);
		expect(TODO_TOOL_SPECS.description).not.toContain("blogHindsight");
	});
	test("an empty native budget ledger has an empty plan; malformed snapshots do not masquerade as empty", () => {
		const snap = todoBudgetSnapshot(createTodoBudgetLedger());
		expect(projectPlanLedger(snap)).toEqual({ "/todo": { text: "Todo" } });
		expect(getPlanLedger(snap)).toEqual({ ok: true, view: { "/todo": { text: "Todo" } } });
		expect(getPlanLedger(null)).toMatchObject({ ok: false, code: "INVALID_PLAN_SNAPSHOT" });
		expect(getPlanLedger(snap, "/hindsight")).toMatchObject({ ok: false, code: "INVALID_PLAN_PATH" });
	});
	test("real native init/append/start changes immediately project with exact stable IDs and original phase text", () => {
		let ledger = createTodoBudgetLedger();
		const content = "Fix rounding for ties; verify expected result";
		ledger = perform(ledger, { op: "init", list: [{ phase: "Fee / phase", items: [todo(content)] }] });
		const snap = todoBudgetSnapshot(ledger);
		const first = projectPlanLedger(snap);
		const key = getLeafPath(first, "T1");
		expect(key).toMatch(/^\/todo\/[a-z0-9-]+\/t1$/);
		expect(first[key]).toEqual({ text: content, id: "T1", status: "pending", budget: 3, spent: 0, remaining: 3, overdraft: 0 });
		expect(first[key.slice(0, key.lastIndexOf("/"))]).toEqual({ text: "Fee / phase" });
		ledger = perform(ledger, { op: "append", phase: "Fee - phase", items: [todo("Fix records; verify parse result", 2)] });
		ledger = perform(ledger, { op: "start", phase: "Fee / phase", task: content });
		const after = projectPlanLedger(todoBudgetSnapshot(ledger));
		expect(getLeafPath(after, "T1")).toBe(key);
		expect(after[key].status).toBe("in_progress");
		expect(getLeafPath(after, "T2").split("/")[2]).not.toBe(key.split("/")[2]);
		expect(getPlanLedger(snap, key)).toEqual({ ok: true, view: { [key]: first[key] } });
	});
	test("budget values are read unchanged; completed tasks remain while rm/drop never resurrect history", () => {
		let ledger = perform(createTodoBudgetLedger(), { op: "init", list: [{ phase: "输入校验", items: [
			todo("Fix rounding; verify ties", 3), todo("Fix blanks; verify parser", 2), todo("Fix ordering; verify sort", 1),
		] }] });
		// Restore a real native serialized accounting record to test the view.
		const serialized = serializeTodoBudgetLedger(ledger);
		serialized.items.T1.spentCp = 125;
		serialized.items.T2.spentCp = 250;
		ledger = restoreTodoBudgetLedger(serialized);
		const snap = todoBudgetSnapshot(ledger);
		const before = projectPlanLedger(snap);
		const t1 = getLeafPath(before, "T1");
		expect(before[t1]).toMatchObject({ budget: 3, spent: 1.25, remaining: 1.75, overdraft: 0 });
		expect(before[getLeafPath(before, "T2")]).toMatchObject({ budget: 2, spent: 2.5, remaining: 0, overdraft: 0.5 });
		ledger = perform(ledger, { op: "done", phase: "输入校验", task: "Fix rounding; verify ties" });
		ledger = perform(ledger, { op: "rm", phase: "输入校验", task: "Fix blanks; verify parser" });
		ledger = perform(ledger, { op: "drop", phase: "输入校验", task: "Fix ordering; verify sort" });
		const newSnap = todoBudgetSnapshot(ledger);
		const after = projectPlanLedger(newSnap);
		expect(after[t1]).toMatchObject({ status: "completed", spent: 1.25 });
		expect(getLeafPath(after, "T2")).toBeUndefined();
		expect(getLeafPath(after, "T3")).toBeUndefined();
		expect(newSnap.items.find(x => x.id === "T2")).toMatchObject({ status: "removed", spent: 2.5 });
		expect(newSnap.items.find(x => x.id === "T3")).toMatchObject({ status: "abandoned" });
		expect(newSnap.sunk).toMatchObject({ spent: 3.75, overdraft: 0.5 });
		expect(getPlanLedger(newSnap, getLeafPath(before, "T2"))).toMatchObject({ ok: false, code: "PLAN_PATH_NOT_FOUND" });
	});
	test("projection is a detached, deterministic read and rejects unknown paths", () => {
		const ledger = perform(createTodoBudgetLedger(), { op: "init", list: [{ phase: "A", items: [
			todo("Fix invoice and verify total"),
		] }] });
		const s = todoBudgetSnapshot(ledger);
		const saved = structuredClone(s);
		const view = projectPlanLedger(s);
		const key = getLeafPath(view, "T1");
		view[key].text = "Changed display only";
		view[key].budget = 999;
		expect(s).toEqual(saved);
		expect(projectPlanLedger(s)[key].budget).toBe(3);
		const p = key.slice(0, key.lastIndexOf("/"));
		expect(Object.keys(getPlanLedger(s, p).view)).toEqual([p, key]);
		expect(getPlanLedger(s, "/todo/unknown/t1")).toMatchObject({ ok: false, code: "PLAN_PATH_NOT_FOUND" });
		expect(getPlanLedger(s, "/todo/../t1")).toMatchObject({ ok: false, code: "INVALID_PLAN_PATH" });
	});
});

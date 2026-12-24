import { describe, expect, test } from "bun:test";
import {
	PANHANDLE_WARNING,
	commitTodoCallOnLedger,
	createTodoBudgetLedger,
	localTodoResult,
	prepareTodoCallOnLedger,
	recordPanhandleOnLedger,
	restoreTodoBudgetLedger,
	serializeTodoBudgetLedger,
	todoBudgetSnapshot,
} from "../../src/core/domain/todo-budget.mjs";
import { projectPlanLedger } from "../../src/core/domain/plan-ledger.mjs";

const applyTodo = (ledger, args) => {
	const prepared = prepareTodoCallOnLedger(ledger, args);
	expect(prepared.ok).toBe(true);
	const result = localTodoResult(ledger, prepared.prepared);
	expect(result.isError).not.toBe(true);
	const committed = commitTodoCallOnLedger(ledger, prepared.prepared, result.details.phases);
	expect(committed.ok).toBe(true);
	return committed.ledger;
};

const seedLedger = () => {
	let ledger = createTodoBudgetLedger();
	ledger = applyTodo(ledger, {
		op: "init",
		list: [
			{
				phase: "Invoice",
				items: [{ content: "Reconcile invoice totals", budget: 5 }],
			},
		],
	});
	ledger.items.T1.spentCp = 400; // 4.00 spent, 1.00 remaining
	return ledger;
};

describe("v8.6.5 panhandle accounting", () => {
	test("in-budget and exact-budget demands record no incident and never mutate budget or spent", () => {
		let ledger = seedLedger();
		const r1 = recordPanhandleOnLedger(ledger, { id: "e1", task: "T1", points: 0.25 });
		expect(r1.ok).toBe(true);
		expect(r1.duplicate).toBe(false);
		expect(r1.incident).toBeNull();
		expect(r1.feedback).toBeNull();
		expect(r1.panhandle).toEqual({ count: 0, points: 0, incidents: [] });
		expect(r1.ledger.items.T1.budgetCp).toBe(500);
		expect(r1.ledger.items.T1.spentCp).toBe(400);

		const r2 = recordPanhandleOnLedger(r1.ledger, { id: "e2", task: "T1", points: 1 });
		expect(r2.ok).toBe(true);
		expect(r2.incident).toBeNull();
		expect(todoBudgetSnapshot(r2.ledger).panhandle).toBeUndefined();
		expect(projectPlanLedger(todoBudgetSnapshot(r2.ledger))["/todo"].panhandle).toBeUndefined();
	});

	test("over-budget and unassigned demands accumulate shortfalls with Lite 2 warning", () => {
		let ledger = seedLedger();
		const r1 = recordPanhandleOnLedger(ledger, { id: "n1", task: "T1", points: 3 });
		expect(r1.ok).toBe(true);
		expect(r1.incident).toEqual({
			event: "n1",
			task: "T1",
			requested: 3,
			available: 1,
			shortfall: 2,
		});
		expect(r1.feedback.startsWith(PANHANDLE_WARNING)).toBe(true);
		expect(r1.feedback).toContain("1 incident(s) / 2 points");
		expect(r1.ledger.items.T1.budgetCp).toBe(500);
		expect(r1.ledger.items.T1.spentCp).toBe(400);

		const r2 = recordPanhandleOnLedger(r1.ledger, { id: "n2", task: null, points: 0.75 });
		expect(r2.ok).toBe(true);
		expect(r2.panhandle).toEqual({
			count: 2,
			points: 2.75,
			incidents: [
				{ event: "n1", task: "T1", requested: 3, available: 1, shortfall: 2 },
				{ event: "n2", task: null, requested: 0.75, available: 0, shortfall: 0.75 },
			],
			warning: PANHANDLE_WARNING,
		});
		expect(r2.feedback).toContain("2 incident(s) / 2.75 points");

		const snap = todoBudgetSnapshot(restoreTodoBudgetLedger(serializeTodoBudgetLedger(r2.ledger)));
		expect(snap.panhandle).toEqual(r2.panhandle);
		expect(projectPlanLedger(snap)["/todo"].panhandle).toEqual(r2.panhandle);
	});

	test("duplicate event IDs are idempotent and conflicts reject without mutating state", () => {
		let ledger = seedLedger();
		const r1 = recordPanhandleOnLedger(ledger, { id: "e1", task: "T1", points: 0.5 });
		expect(r1.ok).toBe(true);
		const dupOk = recordPanhandleOnLedger(r1.ledger, { id: "e1", task: "T1", points: 0.5 });
		expect(dupOk.ok).toBe(true);
		expect(dupOk.duplicate).toBe(true);
		expect(dupOk.ledger).toBe(r1.ledger);

		const conflict = recordPanhandleOnLedger(r1.ledger, { id: "e1", task: "T1", points: 0.75 });
		expect(conflict.ok).toBe(false);
		expect(conflict.code).toBe("PANHANDLE_EVENT_CONFLICT");

		const r2 = recordPanhandleOnLedger(r1.ledger, { id: "n1", task: "T1", points: 3 });
		expect(r2.ok).toBe(true);
		const dupIncident = recordPanhandleOnLedger(r2.ledger, { id: "n1", task: "T1", points: 3 });
		expect(dupIncident.ok).toBe(true);
		expect(dupIncident.duplicate).toBe(true);
		expect(dupIncident.panhandle.count).toBe(1);
		expect(dupIncident.panhandle.points).toBe(2);
	});

	test("completed items have zero available remaining points; unknown tasks and invalid points reject", () => {
		let ledger = seedLedger();
		ledger = applyTodo(ledger, { op: "done", task: "Reconcile invoice totals" });
		const doneReq = recordPanhandleOnLedger(ledger, { id: "d1", task: "T1", points: 1.5 });
		expect(doneReq.ok).toBe(true);
		expect(doneReq.incident).toEqual({
			event: "d1",
			task: "T1",
			requested: 1.5,
			available: 0,
			shortfall: 1.5,
		});

		expect(recordPanhandleOnLedger(ledger, { id: "u1", task: "T99", points: 1 })).toMatchObject({
			ok: false,
			code: "UNKNOWN_TODO_TARGET",
		});
		expect(recordPanhandleOnLedger(ledger, { id: "bad1", task: "T1", points: -1 })).toMatchObject({
			ok: false,
			code: "INVALID_PANHANDLE_POINTS",
		});
		expect(recordPanhandleOnLedger(ledger, { id: "bad2", task: "T1", points: 1.234 })).toMatchObject({
			ok: false,
			code: "INVALID_PANHANDLE_POINTS",
		});
		expect(recordPanhandleOnLedger(ledger, { id: "", task: "T1", points: 1 })).toMatchObject({
			ok: false,
			code: "INVALID_PANHANDLE_EVENT",
		});
	});
});

import { describe, expect, test } from "bun:test";
import {
	BUDGET_SCALE,
	MAX_TODO_BUDGET_POINTS,
	OVERDRAFT_CIRCUIT_BREAKER_POINTS,
	createTodoBudgetLedger,
	isFreeCall,
	isFreeTool,
	planBeatShares,
	restoreTodoBudgetLedger,
	serializeTodoBudgetLedger,
	validateTodoImpactGate,
} from "../../src/core/domain/todo-budget.mjs";

describe("todo budget pure domain", () => {
	test("exports the locked budget constants", () => {
		expect(BUDGET_SCALE).toBe(100);
		expect(MAX_TODO_BUDGET_POINTS).toBe(4);
		expect(OVERDRAFT_CIRCUIT_BREAKER_POINTS).toBe(1);
	});

	test("create/restore/serialize round-trips and restores missing or corrupt snapshots safely", () => {
		const ledger = createTodoBudgetLedger();
		const serialized = serializeTodoBudgetLedger(ledger);
		expect(serialized).toEqual(ledger);
		expect(serialized).not.toBe(ledger);
		expect(restoreTodoBudgetLedger(serialized)).toEqual(ledger);
		expect(restoreTodoBudgetLedger(null)).toEqual(createTodoBudgetLedger());
		expect(restoreTodoBudgetLedger({ garbage: true })).toEqual(createTodoBudgetLedger());
	});

	test("free tools and internal protocol reads/writes never spend budget", () => {
		for (const name of ["todo", "task", "yield", "goal", "ask", "wait", "BlogGet"]) {
			expect(isFreeTool(name), `${name} should be free`).toBe(true);
		}
		for (const name of ["read", "write", "edit", "bash", "grep", "glob", "lsp"]) {
			expect(isFreeTool(name), `${name} should be chargeable`).toBe(false);
		}
		expect(isFreeCall("read", { path: "skill://fork-join" })).toBe(true);
		expect(isFreeCall("write", { path: "proc://abc/streams" })).toBe(true);
		expect(isFreeCall("read", { path: "file://local.txt" })).toBe(false);
		expect(isFreeCall("read", { path: "https://example.com" })).toBe(false);
		expect(isFreeCall("read", { path: "src/core/engine.mjs" })).toBe(false);
		expect(isFreeCall("edit", { path: "skill://fork-join" })).toBe(false);
	});

	test("impact gate rejects pure exploration items and accepts concrete environment changes", () => {
		const rejected = [
			"Read src/core/engine.mjs",
			"Inspect test coverage",
			"调研 parser 行为",
			"探索 repo 结构",
		];
		const accepted = [
			"Edit src/core/engine.mjs to add persistence",
			"Fix empty-slice guard in parser",
			"Run tests and fix failures",
			"Implement todo budget ledger",
			"修改 src/core/engine.mjs 增加持久化",
		];
		for (const content of rejected) {
			const verdict = validateTodoImpactGate(content);
			expect(verdict.ok, `should reject: ${content}`).toBe(false);
			expect(typeof verdict.reason).toBe("string");
			expect(verdict.reason.length).toBeGreaterThan(0);
		}
		for (const content of accepted) {
			const verdict = validateTodoImpactGate(content);
			expect(verdict.ok, `should accept: ${content}`).toBe(true);
		}
	});

	test("planBeatShares splits exactly 100 centipoints across chargeable calls and excludes free calls", () => {
		const calls = [
			{ id: "c1", name: "read", args: { path: "src/a.mjs" } },
			{ id: "c2", name: "todo", args: { op: "view" } },
			{ id: "c3", name: "read", args: { path: "src/b.mjs" } },
			{ id: "c4", name: "edit", args: { path: "src/c.mjs" } },
			{ id: "c5", name: "write", args: { path: "src/d.mjs" } },
			{ id: "c6", name: "read", args: { path: "skill://free" } },
		];
		const shares = planBeatShares(calls);
		expect(shares).toEqual({ c1: 25, c2: 0, c3: 25, c4: 25, c5: 25, c6: 0 });
		expect(
			Object.entries(shares)
				.filter(([, amount]) => amount > 0)
				.reduce((sum, [, amount]) => sum + amount, 0),
		).toBe(100);

		// Remainder distribution must still sum to exactly 100.
		const three = planBeatShares([
			{ id: "a", name: "read", args: { path: "src/a" } },
			{ id: "b", name: "read", args: { path: "src/b" } },
			{ id: "c", name: "edit", args: { path: "src/c" } },
		]);
		expect(Object.values(three).reduce((sum, value) => sum + value, 0)).toBe(100);
		expect(planBeatShares([{ id: "only", name: "todo", args: {} }])).toEqual({ only: 0 });
		expect(planBeatShares([])).toEqual({});
	});
});

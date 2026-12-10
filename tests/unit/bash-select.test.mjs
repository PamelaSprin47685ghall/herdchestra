import { expect, test } from "bun:test";
import { createEngine } from "../../src/core/engine.mjs";
import { selectShell, validateShellSelection } from "../../src/host/bash-select.mjs";

const log = { content: [{ type: "text", text: "noise\nfailure detail" }], details: { exitCode: 9 }, isError: true };
const select = "SELECT * FROM lines WHERE text LIKE 'failure%'";

test("bash_select selects original lines without erasing exit status", () => {
	const args = { sql: select, accept: "EXISTS (SELECT 1 FROM result) AND (SELECT exit_code FROM run)=9" };
	const { accepted, result } = selectShell(log, args);
	expect(accepted).toBe(true);
	expect(result.isError).toBe(true);
	expect(result.content[0].text).toBe("Shell status: exited (exit 9).\n2: failure detail");
	expect(selectShell(log, { ...args, accept: "NULL" }).accepted).toBe(false);
	expect(() => validateShellSelection({ sql: "SELECT wrong FROM lines" })).toThrow();
});

test("Scout reads the same captured output and cannot rerun the shell through break.exec", async () => {
	let runs = 0;
	const root = {};
	const engine = createEngine({
		host: {
			tools: { executeBash: async () => (++runs, log) },
			selectShell, validateShellSelection,
		},
		tickets: {
			createWorkerSubSession: async ({ scopeId }) => ({
				ok: true,
				session: {
					agent: { state: { messages: [] } },
					prompt: async () => {
						const ctx = { agent: { id: scopeId } };
						const blocked = await invoke("bash_select", { command: "do not run" }, ctx);
						expect(blocked.details.code).toBe("READ_ONLY");
						await invoke("break", { report: "Found failure", exec: { tool: "bash_select", args: { sql: select, intent: "Need the selected failure line.", accept: "EXISTS (SELECT 1 FROM result)" } } }, ctx);
					},
				},
			}),
		},
	});
	const invoke = (tool, args, ctx = root) => engine.tools.find((x) => x.name === tool).execute("id", args, null, null, ctx);
	const result = await invoke("bash_select", { command: "once", sql: "SELECT * FROM lines LIMIT 0", accept: "0", intent: "inspect" });
	expect(runs).toBe(1);
	expect(result.content.map((x) => x.text).join("\n")).toContain("Found failure");
	expect(result.content.map((x) => x.text).join("\n")).toContain("2: failure detail");
	// Malformed SQL must not launch a command.
	const invalid = await invoke("bash_select", { command: "bad", sql: "SELECT no_such_column FROM lines", accept: "EXISTS (SELECT 1 FROM result)", intent: "Find failure." });
	expect(invalid.isError).toBe(true);
	expect(runs).toBe(1);
});

test("a native background-start receipt is returned unchanged and never analyzed as completed", async () => {
	const pending = { content: [{ type: "text", text: "running" }], details: { async: { state: "running", jobId: "native-id" } } };
	const engine = createEngine({ host: { tools: { executeBash: async () => pending }, validateShellSelection } });
	const tool = engine.tools.find((x) => x.name === "bash_select");
	expect(await tool.execute("a", { command: "job", sql: select, accept: "0", intent: "analysis" }, null, null, {})).toBe(pending);
});

test("both Select tools require intent and accept before running host work", async () => {
	let runs = 0;
	const engine = createEngine({ host: { tools: { executeBash: async () => (++runs, log) }, search: async () => (++runs, { accepted: true, output: "matched" }) } });
	for (const [name, args, error] of [
		["bash_select", { command: "once" }, "INVALID_BASH_SELECT"],
		["rg_select", { rg: { pattern: "needle" }, sql: "SELECT * FROM evidence" }, "INVALID_RG_SELECT"],
	]) {
		const tool = engine.tools.find((entry) => entry.name === name);
		expect(tool.parameters.required).toEqual(expect.arrayContaining(["intent", "accept"]));
		for (const partial of [{}, { accept: "1" }, { intent: "Need exact output." }, { intent: " ", accept: "1" }]) {
			expect((await tool.execute("id", { ...args, ...partial }, null, null, {})).details.code).toBe(error);
		}
	}
	expect(runs).toBe(0);
});

test("bash_select takes the native fast path without reshaping an accepted raw receipt", async () => {
	const engine = createEngine({ host: { tools: { executeBash: async () => log }, selectShell, validateShellSelection } });
	const bash = engine.tools.find((entry) => entry.name === "bash_select");
	for (const accept of ["1", "(SELECT exit_code FROM run) = 9"]) {
		expect(await bash.execute("id", { command: "once", accept, intent: "Record the native exit status and output." }, null, null, {})).toBe(log);
	}
});

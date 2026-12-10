import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "../../src/core/engine.mjs";
import { createRgSelect, formatEvidence, selectEvidence } from "../../src/host/rg-select.mjs";

const sample = { path: "f.py", start_line: 2, end_line: 3, body: "def f():\n    return 'needle'" };
const query = { sql: "SELECT * FROM evidence ORDER BY start_line LIMIT 1", accept: "EXISTS (SELECT 1 FROM result)" };

test("SQLite separates acceptance from output, including NULL, negative evidence and post-LIMIT results", () => {
	expect(selectEvidence([sample], true, query)).toEqual({ accepted: true, selected: [sample] });
	expect(selectEvidence([sample], true, { ...query, accept: "NULL" })).toEqual({ accepted: false, selected: [sample] });
	expect(selectEvidence([sample], true, { ...query, sql: "SELECT * FROM evidence LIMIT 0" })).toEqual({ accepted: false, selected: [] });
	expect(selectEvidence([], true, { ...query, accept: "NOT EXISTS (SELECT 1 FROM result) AND (SELECT complete FROM coverage)" })).toEqual({ accepted: true, selected: [] });
	expect(() => selectEvidence([], true, { ...query, accept: "1; SELECT 1" })).toThrow();
	expect(() => selectEvidence([sample], true, { ...query, sql: "SELECT path,start_line,end_line,'invented' AS body FROM evidence" })).toThrow();
	expect(formatEvidence([sample])).toBe("@ \"f.py\" 2..3\n" + sample.body);
});

test("rg expands and deduplicates all hits in a complete declaration before SQL LIMIT", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "herd-rg-"));
	try {
		await mkdir(join(cwd, "src"));
		await writeFile(join(cwd, "src", "f.py"), "def f():\n    print('needle')\n    return 'needle'\n");
		let parses = 0;
		const search = createRgSelect({ match: async () => {
			parses++;
			return { matches: [{ startLine: 1, endLine: 3 }] };
		} });
		const res = await search({ ...query, intent: "find f", rg: { pattern: "needle", path: "src" } }, { cwd });
		expect(res.accepted).toBe(true);
		expect(res.output).toBe("@ \"src/f.py\" 1..3\ndef f():\n    print('needle')\n    return 'needle'");
		expect(parses).toBe(1);
	} finally {
		await rm(cwd, { force: true, recursive: true });
	}
});

test("sync and async Scout settle prose and tail evidence through the registered tool", async () => {
	const launched = [];
	const ctx = {};
	const engine = createEngine({
		host: {
			search: async (args) => ({ accepted: args.accept === "1", output: args.intent }),
		},
		tickets: {
			createWorkerSubSession: async ({ scopeId, workerStation, task }) => {
				launched.push(task);
				expect(workerStation.prefixPointer).toBeNull();
				return { ok: true, session: {
					agent: { state: { messages: [{ role: "assistant", content: [{ type: "text", text: "prose " + task }] }] } },
					prompt: async () => {
						const tail = task === "start" ? { accept: "0", intent: "next" } : { accept: "1", intent: "tail source" };
						await call("break", { report: "report " + task, exec: { tool: "rg_select", args: tail } }, { agent: { id: scopeId } });
					},
				} };
			},
		},
	});
	const call = (name, args, context = ctx) => engine.tools.find((t) => t.name === name).execute("test", args, null, null, context);
	expect((await call("rg_select", { accept: "1", intent: "direct" })).content[0].text).toBe("direct");
	expect(launched).toEqual([]);
	const sync = await call("rg_select", { accept: "0", intent: "start" });
	expect(sync.isError).toBeUndefined();
	for (const text of ["report start", "prose start", "report next", "prose next", "tail source"]) expect(sync.content[0].text).toContain(text);
	expect(launched).toEqual(["start", "next"]);
	expect((await call("todo", { role: "steward", mode: "async", task: "old" })).isError).toBe(true);
	const async = await call("rg_select", { accept: "0", intent: "async", mode: "async", name: "search" });
	expect(async.details.result.started).toBe(true);
	for (let i = 0; i < 30 && !engine.station(ctx).workSummary().readyCount; i++) await Bun.sleep(5);
	const report = engine.station(ctx).drainReadyReports();
	expect(report).toContain("report async");
	expect(report).toContain("tail source");
});

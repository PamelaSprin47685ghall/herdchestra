import { Database } from "bun:sqlite";
import { readFile, realpath } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { cwdOf } from "./adapter.mjs";

// A fixed source boundary table, using the host's own grammar and matcher.
const DECLARATIONS = {
	py: ["python", ["@\u0024DECORATOR\ndef \u0024NAME(\u0024\u0024\u0024ARGS): \u0024\u0024\u0024BODY", "def \u0024NAME(\u0024\u0024\u0024ARGS): \u0024\u0024\u0024BODY", "class \u0024NAME: \u0024\u0024\u0024BODY", "class \u0024NAME(\u0024\u0024\u0024BASES): \u0024\u0024\u0024BODY"]],
	ts: ["ts", ["export function \u0024NAME(\u0024\u0024\u0024ARGS) { \u0024\u0024\u0024BODY }", "function \u0024NAME(\u0024\u0024\u0024ARGS) { \u0024\u0024\u0024BODY }", "const \u0024NAME = (\u0024\u0024\u0024ARGS) => \u0024BODY", "class \u0024NAME { \u0024\u0024\u0024BODY }", "class \u0024C { \u0024\u0024\u0024A; \u0024NAME(\u0024\u0024\u0024ARGS) { \u0024\u0024\u0024BODY } \u0024\u0024\u0024B; }"]],
	go: ["go", ["func \u0024NAME(\u0024\u0024\u0024ARGS) \u0024RET { \u0024\u0024\u0024BODY }", "func \u0024NAME(\u0024\u0024\u0024ARGS) { \u0024\u0024\u0024BODY }", "func (\u0024\u0024\u0024RECV) \u0024NAME(\u0024\u0024\u0024ARGS) \u0024RET { \u0024\u0024\u0024BODY }", "func (\u0024\u0024\u0024RECV) \u0024NAME(\u0024\u0024\u0024ARGS) { \u0024\u0024\u0024BODY }"]],
	rs: ["rust", ["fn \u0024NAME(\u0024\u0024\u0024ARGS) { \u0024\u0024\u0024BODY }", "fn \u0024NAME(\u0024\u0024\u0024ARGS) -> \u0024RET { \u0024\u0024\u0024BODY }"]],
};
function grammar(path) {
	const ext = extname(path).slice(1);
	if (["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"].includes(ext)) {
		return [ext === "tsx" || ext === "jsx" ? "tsx" : "ts", DECLARATIONS.ts[1]];
	}
	return DECLARATIONS[ext];
}

function inside(root, target) {
	const rel = relative(root, target);
	return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function sourceLines(source) {
	const lines = source.split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

export function safeSql(input, label) {
	if (typeof input !== "string" || !input.trim()) throw new Error(`${label} is required.`);
	const sql = input.trim().replace(/;$/, "");
	const tokens = sql.replace(/'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*[\s\S]*?\*\//g, " ");
	if (tokens.includes(";") || /\b(?:attach|detach|pragma|load_extension|readfile|writefile|recursive)\b/i.test(tokens)) {
		throw new Error(`${label} must be a single read-only SQLite expression or SELECT.`);
	}
	return sql;
}

export function selectEvidence(rows, complete, { sql, accept }) {
	const query = safeSql(sql, "sql");
	const condition = safeSql(accept, "accept");
	if (!/^\s*(?:SELECT|WITH)\b/i.test(query)) throw new Error("sql must be a SQLite SELECT.");
	const db = new Database(":memory:");
	try {
		db.exec("CREATE TABLE evidence(path TEXT,start_line INTEGER,end_line INTEGER,body TEXT); CREATE TABLE coverage(complete INTEGER);");
		const insert = db.query("INSERT INTO evidence VALUES (?1,?2,?3,?4)");
		db.transaction(() => {
			for (const { path, start_line, end_line, body } of rows) insert.run(path, start_line, end_line, body);
		})();
		db.query("INSERT INTO coverage VALUES (?)").run(complete ? 1 : 0);
		db.exec("PRAGMA query_only=ON");
		const selection = db.query(`SELECT * FROM (${query}\n)`);
		const selected = selection.all();
		const names = selection.columnNames;
		if (names.length !== 4 || !["path", "start_line", "end_line", "body"].every((name) => names.includes(name))) {
			throw new Error("sql must return path, start_line, end_line, and body.");
		}
		const sources = new Set(rows.map(({ path, start_line, end_line, body }) => JSON.stringify([path, start_line, end_line, body])));
		if (selected.some(({ path, start_line, end_line, body }) => !sources.has(JSON.stringify([path, start_line, end_line, body])))) {
			throw new Error("sql must return original evidence rows.");
		}
		db.exec("PRAGMA query_only=OFF");
		db.exec("CREATE TABLE result AS SELECT * FROM evidence WHERE 0;");
		const addResult = db.query("INSERT INTO result VALUES (?1,?2,?3,?4)");
		db.transaction(() => {
			for (const { path, start_line, end_line, body } of selected) addResult.run(path, start_line, end_line, body);
		})();
		db.exec("PRAGMA query_only=ON");
		const accepted = db.query(`SELECT CASE WHEN (${condition}\n) THEN 1 ELSE 0 END AS accepted`).get().accepted === 1;
		return { accepted, selected };
	} finally {
		db.close();
	}
}

export function formatEvidence(rows) {
	return rows.map(({ path, start_line, end_line, body }) =>
		`@ ${JSON.stringify(path)} ${start_line}..${end_line}\n${body}`).join("\n\n");
}

async function grep(root, args, signal) {
	const requested = resolve(root, args.path ?? ".");
	if (!inside(root, requested) || !inside(root, await realpath(requested))) throw new Error("rg.path must stay inside the workspace.");
	const argv = ["rg", "--no-config", "--json", "--color", "never"];
	if (args.ignoreCase) argv.push("--ignore-case");
	if (args.literal) argv.push("--fixed-strings");
	if (args.glob) argv.push("--glob", args.glob);
	argv.push("-e", args.pattern, "--", relative(root, requested) || ".");
	const child = Bun.spawn(argv, { cwd: root, stdout: "pipe", stderr: "pipe", signal });
	const [output, stderr, status] = await Promise.all([
		new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
	]);
	if (status !== 0 && status !== 1) throw new Error(stderr.trim() || `rg exited with status ${status}.`);
	const files = new Map();
	for (const entry of output.split("\n").filter(Boolean).map(JSON.parse)) {
		if (entry.type !== "match") continue;
		const { path, lines, line_number } = entry.data;
		if (!path.text || typeof lines.text !== "string") continue;
		const name = relative(root, resolve(root, path.text));
		const group = files.get(name) ?? [];
		group.push({ line: line_number, text: lines.text.replace(/\n$/, "") });
		files.set(name, group);
	}
	return files;
}

async function blocks(match, path, source) {
	const spec = grammar(path);
	if (!match || !spec) return [];
	const [lang, patterns] = spec;
	const found = await match({ lang, patterns, source, limit: 8192 });
	const lines = sourceLines(source);
	return found.matches.map((item) => {
		let start = item.startLine;
		if (lang === "python") {
			const indent = /^\s*/.exec(lines[start - 1])[0];
			while (start > 1 && lines[start - 2].startsWith(`${indent}@`)) start--;
		}
		return [start, item.endLine];
	}).sort(([a, b], [c, d]) => b - a - (d - c));
}

export function createRgSelect({ match } = {}) {
	return async (args, ctx, signal) => {
		if (!args?.intent?.trim() || !args?.rg?.pattern?.trim()) throw new Error("intent and rg.pattern are required.");
		if (args.mode !== undefined && !["sync", "async"].includes(args.mode)) throw new Error("mode must be sync or async.");
		const body = args.body ?? "block";
		if (!["line", "block", "file"].includes(body)) throw new Error("body must be line, block, or file.");
		const root = await realpath(cwdOf(ctx) ?? process.cwd());
		const files = await grep(root, args.rg, signal);
		const rows = [];
		let complete = true;
		for (const [path, hits] of files) {
			if (signal?.aborted) throw signal.reason;
			const absolute = resolve(root, path);
			if (!inside(root, await realpath(absolute))) {
				complete = false;
				continue;
			}
			const source = body === "line" ? null : await readFile(absolute, "utf8");
			const lines = source === null ? null : sourceLines(source);
			const spans = body === "block" ? await blocks(match, path, source) : [];
			const seen = new Set();
			for (const hit of hits) {
				let span = body === "file" ? [1, lines.length] : [hit.line, hit.line];
				if (body === "block") {
					span = spans.find(([start, end]) => start <= hit.line && end >= hit.line) ?? null;
					if (!span) {
						complete = false;
						continue;
					}
				}
				const key = span.join(":");
				if (seen.has(key)) continue;
				seen.add(key);
				rows.push({ path, start_line: span[0], end_line: span[1], body: lines ? lines.slice(span[0] - 1, span[1]).join("\n") : hit.text });
			}
		}
		const { accepted, selected } = selectEvidence(rows, complete, args);
		const coverage = complete ? "" : "Partial evidence: some matches lacked a complete declaration. Use body: line or file to retrieve them.";
		return {
			accepted,
			output: [formatEvidence(selected), coverage].filter(Boolean).join("\n\n") || "No matching evidence in this search.",
		};
	};
}

import { Database } from "bun:sqlite";
import { safeSql } from "./rg-select.mjs";

const defaultQuery = "SELECT * FROM lines";
const columns = ["stream", "line", "text"];

function prepareSelection(db, { sql, accept }) {
	const query = sql == null ? defaultQuery : safeSql(sql, "sql");
	if (!/^\s*(?:SELECT|WITH)\b/i.test(query)) throw new Error("sql must be a SQLite SELECT.");
	const statement = db.query(`SELECT * FROM (${query}\n)`);
	const names = statement.columnNames;
	if (names.length !== columns.length || !columns.every((name) => names.includes(name))) {
		throw new Error("sql must return stream, line, and text.");
	}
	const predicate = accept == null ? "1" : safeSql(accept, "accept");
	return [statement, db.query(`SELECT CASE WHEN (${predicate}\n) THEN 1 ELSE 0 END AS accepted`)];
}

function database() {
	const db = new Database(":memory:");
	db.exec("CREATE TABLE lines(stream TEXT,line INTEGER,text TEXT); CREATE TABLE result AS SELECT * FROM lines WHERE 0; CREATE TABLE run(status TEXT,exit_code INTEGER,complete INTEGER);");
	return db;
}

export function validateShellSelection(args) {
	const db = database();
	try {
		prepareSelection(db, args);
	} finally {
		db.close();
	}
}

export function selectShell(native, args) {
	const original = (native.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
	const lines = original.split("\n");
	if (lines.at(-1) === "") lines.pop();
	const details = native.details ?? {};
	const complete = !details.truncation && !details.outputIncomplete && !details.spotlight && !details.minimized &&
		!/\[(?:raw output:|output truncated|output incomplete)/i.test(original);
	const exit = Number.isInteger(details.exitCode) ? details.exitCode : native.isError ? null : 0;
	const status = details.timedOut ? "timed_out" : exit == null ? "failed" : "exited";
	const db = database();
	try {
		const add = db.query("INSERT INTO lines VALUES ('combined',?,?)");
		db.transaction(() => lines.forEach((value, i) => add.run(i + 1, value)))();
		db.query("INSERT INTO run VALUES (?,?,?)").run(status, exit, complete ? 1 : 0);
		const [query, predicate] = prepareSelection(db, args);
		db.exec("PRAGMA query_only=ON");
		const rows = query.all();
		if (rows.some(({ stream, line, text }) => stream !== "combined" || !Number.isInteger(line) || lines[line - 1] !== text)) {
			throw new Error("sql must return original log lines.");
		}
		db.exec("PRAGMA query_only=OFF");
		const insert = db.query("INSERT INTO result VALUES (?,?,?)");
		db.transaction(() => rows.forEach(({ stream, line, text }) => insert.run(stream, line, text)))();
		db.exec("PRAGMA query_only=ON");
		const accepted = predicate.get().accepted === 1;
		const notes = [`Shell status: ${status}${exit == null ? "" : ` (exit ${exit})`}.`];
		if (!complete) notes.push("Partial or shaped native output.");
		const artifact = original.match(/\[raw output: [^\]\n]+\]/i)?.[0];
		if (artifact) notes.push(artifact);
		return {
			accepted,
			result: {
				...native,
				content: [{ type: "text", text: [...notes, ...rows.map(({ line, text }) => `${line}: ${text}`)].join("\n") },
					...native.content.filter((item) => item.type !== "text")],
			},
		};
	} finally {
		db.close();
	}
}

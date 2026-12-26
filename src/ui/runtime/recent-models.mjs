// One private store per OMP profile. Keep only the last model per directory,
// never prompts, session IDs or a history of user actions.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { openPrivateDatabase } from "./private-database.mjs";

function projectKey(cwd) {
	return createHash("sha256").update(resolve(cwd)).digest("hex");
}

function store(dir, write) {
	if (!dir || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
	const folder = join(dir, "herdchestra-web");
	if (!write && !lstatSync(folder, { throwIfNoEntry: false })) return null;
	const db = openPrivateDatabase(folder, "recent-models-v1", "models-");
	try {
		db.exec("PRAGMA busy_timeout = 100; CREATE TABLE IF NOT EXISTS recent (scope TEXT PRIMARY KEY, model TEXT NOT NULL)");
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

export function rememberUsedModel(dir, cwd, model) {
	if (!cwd || !model?.provider || !model.id) return;
	const key = model.provider + "/" + model.id;
	if (!/^[^/\s]+\/\S+$/.test(key)) return;
	const db = store(dir, true);
	if (!db) return;
	try {
		db.run("INSERT OR REPLACE INTO recent (scope, model) VALUES ('global', ?), (?, ?)", key, projectKey(cwd), key);
	} finally {
		db.close();
	}
}

export function recentModels(dir, cwd) {
	const db = store(dir, false);
	if (!db) return { global: null, project: null };
	try {
		const result = { global: null, project: null };
		for (const row of db.query("SELECT scope, model FROM recent WHERE scope IN ('global', ?)").all(projectKey(cwd))) {
			result[row.scope === "global" ? "global" : "project"] = row.model;
		}
		return result;
	} finally {
		db.close();
	}
}

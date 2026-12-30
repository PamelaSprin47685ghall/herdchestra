import { isAbsolute, basename } from "node:path";
import { openPrivateDatabase } from "./private-database.mjs";
import { FileError } from "./file-policy.mjs";

// A directory is a discovery key. Names, archive state and conversation links
// belong to the persistent UUID, independent of the browser and display name.
export function openProjectRegistry({ directory, managerUrl }) {
	const db = openPrivateDatabase(directory, managerUrl, "projects-");
	try {
		db.exec(`
			PRAGMA busy_timeout = 1500;
			PRAGMA foreign_keys = ON;
			CREATE TABLE IF NOT EXISTS projects (
				project_id TEXT PRIMARY KEY, cwd TEXT UNIQUE NOT NULL,
				display_name TEXT, archived INTEGER NOT NULL DEFAULT 0
			);
			CREATE TABLE IF NOT EXISTS project_sessions (
				session_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id)
			);
			CREATE INDEX IF NOT EXISTS sessions_by_project ON project_sessions(project_id);
		`);
		const find = db.query("SELECT project_id AS projectId, cwd, display_name AS displayName, archived FROM projects WHERE cwd=?");
		const insert = db.query("INSERT OR IGNORE INTO projects(project_id, cwd) VALUES (?, ?)");
		const link = db.query(`INSERT INTO project_sessions VALUES (?, ?) ON CONFLICT(session_id)
			DO UPDATE SET project_id=excluded.project_id WHERE project_id<>excluded.project_id`);

		function identify(cwd) {
			let row = find.get(cwd);
			if (!row) {
				insert.run(crypto.randomUUID(), cwd);
				row = find.get(cwd);
			}
			return { ...row, archived: Boolean(row.archived) };
		}

		return {
			list: db.transaction(paths => paths.map(identify)),
			attach: db.transaction(sessions => {
				const ids = new Map();
				return sessions.map(session => {
					const { cwd, id } = session;
					if (!cwd || !isAbsolute(cwd) || !id) return session;
					if (!ids.has(cwd)) ids.set(cwd, identify(cwd).projectId);
					const projectId = ids.get(cwd);
					link.run(id, projectId);
					return { ...session, projectId };
				});
			}),
			update: db.transaction((projectId, action, displayName, allowed) => {
				const row = db.query("SELECT cwd FROM projects WHERE project_id=?").get(projectId);
				if (!row || !allowed(row.cwd)) throw new FileError(404, "找不到该项目，请刷新后重试。");
				if (action === "rename") {
					const name = typeof displayName === "string" ? displayName.trim() : "";
					if (!name || name.length > 120 || /[\p{Cc}\u2028\u2029]/u.test(name)) {
						throw new FileError(400, "请输入 1 至 120 个字符的项目名称。");
					}
					db.query("UPDATE projects SET display_name=? WHERE project_id=?").run(name === basename(row.cwd) ? null : name, projectId);
				} else if (action === "archive" || action === "restore") {
					db.query("UPDATE projects SET archived=? WHERE project_id=?").run(action === "archive" ? 1 : 0, projectId);
				} else {
					throw new FileError(400, "不支持的项目操作。");
				}
				return identify(row.cwd);
			}),
			close() { db.close(); },
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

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
			CREATE TABLE IF NOT EXISTS project_bins (
				project_id TEXT PRIMARY KEY REFERENCES projects(project_id), phase TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS retired_sessions (session_id TEXT PRIMARY KEY);
			CREATE INDEX IF NOT EXISTS sessions_by_project ON project_sessions(project_id);
		`);
		const find = db.query("SELECT project_id AS projectId, cwd, display_name AS displayName, archived FROM projects WHERE cwd=?");
		const insert = db.query("INSERT OR IGNORE INTO projects(project_id, cwd) VALUES (?, ?)");
		const link = db.query("INSERT OR IGNORE INTO project_sessions VALUES (?, ?)");
		const owner = db.query("SELECT project_id AS id FROM project_sessions WHERE session_id=?");
		const phase = db.query("SELECT phase FROM project_bins WHERE project_id=?");
		const retired = db.query("SELECT 1 FROM retired_sessions WHERE session_id=?");
		const byId = db.query("SELECT cwd FROM projects WHERE project_id=?");
		function blocked(cwd) {
			const row = find.get(cwd);
			return row && phase.get(row.projectId)?.phase;
		}

		function identify(cwd) {
			let row = find.get(cwd);
			if (!row) {
				insert.run(crypto.randomUUID(), cwd);
				row = find.get(cwd);
			}
			return { ...row, archived: Boolean(row.archived) };
		}

		return {
			blocked,
			retired: cwd => find.get(cwd),
			allowsRestore(item) {
				if (!item?.cwd) return true;
				const row = find.get(item.cwd);
				return !blocked(item.cwd) && !retired.get(item.id) &&
					(!item.projectId || row?.projectId === item.projectId);
			},
			get(id) {
				const row = byId.get(id);
				return row && identify(row.cwd);
			},
			// The recycler's atomic manifest rename is the commit point. Replay
			// the registry projection before serving any discovery requests.
			reconcile: db.transaction(items => {
				const present = new Set(items.map(item => item.id));
				for (const { project_id: id, phase } of db.query("SELECT * FROM project_bins").all()) {
					if (present.has(id) || phase === "retired") continue;
					if (phase === "purging") db.query("UPDATE project_bins SET phase='retired' WHERE project_id=?").run(id);
					else if (phase === "restoring") db.query("DELETE FROM project_bins WHERE project_id=?").run(id);
					else throw new Error("回收站缺少项目清单");
				}
				for (const item of items) {
					if (byId.get(item.id)?.cwd !== item.cwd) throw new Error("回收站项目归属不一致");
					db.query("INSERT OR REPLACE INTO project_bins VALUES (?, 'deleted')").run(item.id);
				}
			}),
			prepare(id, restore) {
				db.query("UPDATE project_bins SET phase=? WHERE project_id=?").run(restore ? "restoring" : "purging", id);
			},
			readd: db.transaction(id => {
				const row = byId.get(id);
				if (!row || phase.get(id)?.phase !== "retired") throw new FileError(409, "项目状态已变化。");
				db.query("INSERT OR IGNORE INTO retired_sessions SELECT session_id FROM project_sessions WHERE project_id=?").run(id);
				db.query("DELETE FROM project_sessions WHERE project_id=?").run(id);
				db.query("DELETE FROM project_bins WHERE project_id=?").run(id);
				db.query("DELETE FROM projects WHERE project_id=?").run(id);
				return identify(row.cwd);
			}),
			list: db.transaction(paths => paths.map(identify).filter(row => !phase.get(row.projectId))),
			attach: db.transaction(sessions => {
				const ids = new Map();
				return sessions.map(session => {
					const { cwd, id } = session;
					if (!cwd || !isAbsolute(cwd) || !id) return session;
					if (!ids.has(cwd)) ids.set(cwd, identify(cwd).projectId);
					const projectId = ids.get(cwd);
					if (phase.get(projectId) || retired.get(id)) return null;
					link.run(id, projectId);
					if (owner.get(id)?.id !== projectId) return null;
					return { ...session, projectId };
				}).filter(Boolean);
			}),
			update: db.transaction((projectId, action, displayName, allowed) => {
				const row = db.query("SELECT cwd FROM projects WHERE project_id=?").get(projectId);
				if (!row || phase.get(projectId) || !allowed(row.cwd)) throw new FileError(404, "找不到该项目，请刷新后重试。");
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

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
			CREATE TABLE IF NOT EXISTS native_projects (
				project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
				identity TEXT NOT NULL, opened_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS project_directories (
				project_id TEXT PRIMARY KEY REFERENCES native_projects(project_id) ON DELETE CASCADE,
				revision TEXT NOT NULL, entries TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS favorite_directories (cwd TEXT PRIMARY KEY);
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

		const registered = db.query("SELECT cwd, identity, opened_at AS lastOpened FROM native_projects JOIN projects USING(project_id) WHERE project_id=?");
		const workspace = db.query("SELECT revision, entries FROM project_directories WHERE project_id=?");
		function directories(id) {
			const row = workspace.get(id);
			return row ? { revision: row.revision, entries: JSON.parse(row.entries) } : { revision: "", entries: [] };
		}
		const nativeList = db.query(`
			SELECT p.project_id AS projectId, p.cwd, p.display_name AS displayName, p.archived, n.opened_at AS lastOpened
			FROM native_projects n JOIN projects p USING(project_id)
			ORDER BY n.opened_at DESC, p.cwd
		`);
		const favorites = db.query("SELECT cwd FROM favorite_directories ORDER BY cwd");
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
			nativeProject: id => registered.get(id),
			nativeWorkspace(cwd) {
				const id = find.get(cwd)?.projectId;
				const registration = id && registered.get(id);
				if (registration) return { ...registration, ...directories(id) };
			},
			directories,
			saveDirectories: db.transaction((id, revision, entries) => {
				if (!registered.get(id) || directories(id).revision !== revision) {
					throw new FileError(409, "项目工作目录已变化，请刷新后重试。");
				}
				db.query("INSERT OR REPLACE INTO project_directories VALUES (?, ?, ?)")
					.run(id, crypto.randomUUID(), JSON.stringify(entries));
				return directories(id);
			}),
			nativeListing() {
				return {
					projects: nativeList.all().map(row => ({ ...row, archived: Boolean(row.archived) })),
					favorites: favorites.all().map(row => row.cwd),
				};
			},
			favorite(cwd, enabled) {
				db.query(enabled ? "INSERT OR IGNORE INTO favorite_directories VALUES (?)" :
					"DELETE FROM favorite_directories WHERE cwd=?").run(cwd);
			},
			registerNative: db.transaction((cwd, identity) => {
				const row = identify(cwd);
				const prior = registered.get(row.projectId);
				if (prior && prior.identity !== identity) {
					db.query("INSERT OR REPLACE INTO project_directories VALUES (?, ?, '[]')").run(row.projectId, crypto.randomUUID());
				}
				db.query(`INSERT INTO native_projects VALUES (?, ?, ?)
					ON CONFLICT(project_id) DO UPDATE SET identity=excluded.identity, opened_at=excluded.opened_at`)
					.run(row.projectId, identity, Date.now());
				return row;
			}),
			close() { db.close(); },
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

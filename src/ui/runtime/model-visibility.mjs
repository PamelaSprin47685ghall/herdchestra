import { openPrivateDatabase } from "./private-database.mjs";

// null follows the whole catalog, including models discovered after saving.
// Explicit lists may contain models available only in another session.
function validKeys(keys) {
	return keys === null || (Array.isArray(keys) && keys.length > 0 && keys.length <= 10000 &&
		keys.every(key => typeof key === "string" && key.length <= 1024 && key === key.trim() &&
			key.indexOf("/") > 0 && !key.endsWith("/") && !/[\u0000-\u001f]/u.test(key)) &&
		new Set(keys).size === keys.length && JSON.stringify(keys).length <= 512 * 1024);
}

export function openModelVisibility({ directory, managerUrl }) {
	const db = openPrivateDatabase(directory, managerUrl, "model-visibility-");
	try {
		db.exec("CREATE TABLE IF NOT EXISTS visibility (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, models TEXT NOT NULL)");
		db.exec("INSERT OR IGNORE INTO visibility VALUES (1, 0, 'null')");
		const select = db.query("SELECT revision, models FROM visibility WHERE id = 1");
		const update = db.query("UPDATE visibility SET models = ?, revision = revision + 1 WHERE id = 1 AND revision = ?");
		function read() {
			const { revision, models } = select.get();
			const keys = JSON.parse(models);
			if (!validKeys(keys)) throw new Error("invalid_model_visibility");
			return { revision, keys };
		}
		return {
			read,
			save({ keys, revision }) {
				if (!Number.isSafeInteger(revision) || revision < 0 || !validKeys(keys)) return null;
				const saved = update.run(JSON.stringify(keys), revision).changes === 1;
				return { saved, visibility: read() };
			},
			close() { db.close(); },
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

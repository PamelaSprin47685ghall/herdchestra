import { PREDICTION_EFFORTS } from "../domain/prediction-effort.mjs";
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
		// Keep the existing visibility table compatible with older releases on rollback.
		db.exec("CREATE TABLE IF NOT EXISTS history_prediction (id INTEGER PRIMARY KEY, model TEXT NOT NULL)");
		db.exec("INSERT OR IGNORE INTO history_prediction VALUES (1, 'session')");
		db.exec("CREATE TABLE IF NOT EXISTS history_effort (id INTEGER PRIMARY KEY, effort TEXT NOT NULL)");
		db.exec("INSERT OR IGNORE INTO history_effort VALUES (1, 'auto')");
		const select = db.query("SELECT revision, models, model, effort FROM visibility JOIN history_prediction USING (id) JOIN history_effort USING (id) WHERE id = 1");
		const setEffort = db.query("UPDATE history_effort SET effort = ? WHERE id = 1");
		const setModel = db.query("UPDATE history_prediction SET model = ? WHERE id = 1");
		const update = db.query("UPDATE visibility SET models = ?, revision = revision + 1 WHERE id = 1 AND revision = ?");
		function read() {
			const { revision, models, model: predictionModel, effort: predictionEffort } = select.get();
			const keys = JSON.parse(models);
			if (!validKeys(keys)) throw new Error("invalid_model_visibility");
			return { revision, keys, predictionModel, predictionEffort };
		}
		return {
			read,
			save: db.transaction(({ keys, revision, predictionModel, predictionEffort }) => {
				if (!Number.isSafeInteger(revision) || revision < 0 || !validKeys(keys)) return null;
				// Older browsers may save only the visibility list.
				if (predictionModel !== undefined && !["off", "session"].includes(predictionModel) && !validKeys([predictionModel])) return null;
				if (predictionEffort !== undefined && predictionEffort !== "auto" &&
					(!predictionModel?.includes("/") || !PREDICTION_EFFORTS.includes(predictionEffort))) return null;
				const changed = predictionModel !== undefined && predictionModel !== read().predictionModel;
				const saved = update.run(JSON.stringify(keys), revision).changes === 1;
				if (saved && predictionModel !== undefined) setModel.run(predictionModel);
				if (saved && (changed || predictionEffort !== undefined)) setEffort.run(predictionEffort ?? "auto");
				return { saved, visibility: read() };
			}),
			close() { db.close(); },
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

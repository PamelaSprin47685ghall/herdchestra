import { openPrivateDatabase } from "./private-database.mjs";

function validId(id) {
	return typeof id === "string" && id.length > 0 && id.length <= 512 && id === id.trim() && !id.includes("\0");
}

function validImport(ids) {
	return Array.isArray(ids) && ids.length <= 10000 && ids.every(validId);
}

// One row per session, including explicit removals. A browser reconnecting with
// old local preferences must never undo a decision already made on the server.
export function openSessionList({ directory, managerUrl }) {
	const db = openPrivateDatabase(directory, managerUrl, "session-list-");
	try {
		db.exec("PRAGMA busy_timeout = 1500");
		db.exec("CREATE TABLE IF NOT EXISTS placements (position INTEGER PRIMARY KEY, session_id TEXT UNIQUE NOT NULL, placement TEXT NOT NULL)");
		// Independent of placement: marking a pin unread must not move it.
		db.exec("CREATE TABLE IF NOT EXISTS unread (session_id TEXT PRIMARY KEY, revision TEXT NOT NULL, manual INTEGER NOT NULL)");
		const mark = db.query(`INSERT INTO unread VALUES (?, ?, ?)
			ON CONFLICT(session_id) DO UPDATE SET revision=excluded.revision, manual=MAX(unread.manual, excluded.manual)`);
		const clear = db.query("DELETE FROM unread WHERE session_id = ? AND revision = ?");
		const unread = db.query("SELECT session_id AS id, revision, manual FROM unread");
		const place = db.query("INSERT OR REPLACE INTO placements (session_id, placement) VALUES (?, ?)");
		// Imported rows go below existing pins, in the original browser's order.
		const append = db.query("INSERT OR IGNORE INTO placements (position, session_id, placement) VALUES ((SELECT COALESCE(MIN(position), 0) - 1 FROM placements), ?, ?)");
		const visible = db.query("SELECT session_id, placement FROM placements WHERE placement IN ('pinned', 'archived') ORDER BY position DESC");

		const commit = db.transaction(command => {
			let changed = false;
			if (command.type === "manager.set_unread") {
				// A delayed acknowledgement from another tab cannot clear a newer reply.
				changed = command.unread
					? Boolean(mark.run(command.sessionId, crypto.randomUUID(), command.manual ? 1 : 0).changes)
					: Boolean(clear.run(command.sessionId, command.revision).changes);
			} else if (command.type === "manager.place_session") {
				place.run(command.sessionId, command.placement);
				changed = true;
			} else {
				for (const placement of ["pinned", "archived"]) {
					for (const id of command[placement]) {
						if (append.run(id, placement).changes) changed = true;
					}
				}
			}
			const list = { pinned: [], archived: [] };
			for (const row of visible.all()) list[row.placement].push(row.session_id);
			const markers = unread.all();
			if (markers.length) list.unread = markers.map(row => ({ ...row, manual: Boolean(row.manual) }));
			return { changed, list };
		});

		return {
			forgetGroup: db.transaction(ids => {
				for (const id of ids) {
					db.query("DELETE FROM unread WHERE session_id=?").run(id);
					place.run(id, "normal");
				}
				return commit({ pinned: [], archived: [] }).list;
			}),
			forget: db.transaction(sessionId => {
				db.query("DELETE FROM unread WHERE session_id=?").run(sessionId);
				return commit({ type: "manager.place_session", sessionId, placement: "normal" }).list;
			}),
			reply(sessionId) {
				if (!validId(sessionId)) return null;
				return commit({ type: "manager.set_unread", sessionId, unread: true, manual: false });
			},
			apply(command) {
				if (command.type === "manager.set_unread") {
					if (!validId(command.sessionId) || typeof command.unread !== "boolean" ||
						(!command.unread && !validId(command.revision))) return null;
					return commit({ ...command, manual: true });
				}
				if (command.type === "manager.place_session") {
					if (!validId(command.sessionId) || !["pinned", "archived", "normal"].includes(command.placement)) return null;
				} else if (command.type !== "manager.sync_session_list" ||
					!validImport(command.pinned) || !validImport(command.archived)) return null;
				return commit(command);
			},
			close() { db.close(); },
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

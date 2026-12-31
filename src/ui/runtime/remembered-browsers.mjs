// Only the standalone manager opens this private store. Local and phone
// sessions stay in memory, as do all live Socket.IO connections.
import { createHash, createHmac } from "node:crypto";
import { openPrivateDatabase } from "./private-database.mjs";
import { createBrowserSessions, MAX_BROWSER_SESSIONS } from "../station/browser-sessions.mjs";

export function openBrowserSessions({ directory, managerUrl, configuredToken, fixedPin, now = Date.now }) {
	const local = createBrowserSessions({ now, fixedPin });
	const digest = (id) => (configuredToken ? createHmac("sha256", configuredToken) : createHash("sha256"))
		.update(id).digest("hex");
	const db = openPrivateDatabase(directory, managerUrl);
	try {
		db.exec(`PRAGMA busy_timeout = 1500;
			CREATE TABLE IF NOT EXISTS browsers (
				digest TEXT NOT NULL UNIQUE, host TEXT NOT NULL, expires INTEGER NOT NULL
			)`);
		const lookup = db.query("SELECT host, expires FROM browsers WHERE digest = ?");
		const remove = db.query("DELETE FROM browsers WHERE digest = ?");
		const purge = db.query("DELETE FROM browsers WHERE expires <= ?");
		const insert = db.query("INSERT INTO browsers (digest, host, expires) VALUES (?, ?, ?)");
		const trim = db.query("DELETE FROM browsers WHERE rowid NOT IN (SELECT rowid FROM browsers ORDER BY rowid DESC LIMIT ?)");
		const save = db.transaction((key, host, until) => {
			purge.run(now());
			insert.run(key, host, until);
			trim.run(MAX_BROWSER_SESSIONS);
		});
		purge.run(now());

		// A previous release may still be running for rollback. Check the shared
		// record even on a local hit so logout cannot be undone by switching back.
		function valid(id, host) {
			if (typeof id !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(id)) return false;
			if (local.metadata(id)?.remember === false) return local.valid(id, host);
			const row = lookup.get(digest(id));
			if (!row || row.expires <= now()) {
				local.revoke(id);
				return false;
			}
			if (row.host !== host) return false;
			local.restore(id, host, row.expires);
			return local.valid(id, host);
		}

		return {
			...local,
			valid,
			open(host, remember) {
				const id = local.open(host, remember);
				if (remember) {
					try {
						save(digest(id), host, local.metadata(id).until);
					} catch (error) {
						local.revoke(id);
						throw error;
					}
				}
				return id;
			},
			revoke(id) {
				if (local.metadata(id)?.remember !== false) remove.run(digest(id));
				local.revoke(id);
			},
			expire() {
				local.expire();
				for (const [id, host] of local.connectedBrowsers()) valid(id, host);
				purge.run(now());
			},
			close() { db.close(); },
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

import { createHash, randomInt } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// A reconnect presents a 256-bit capability, never the nine-digit PIN.
// Keep old allocations reserved: a bookmark must not enter another machine.
export async function openRegistry(directory) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const db = new DatabaseSync(join(directory, "leases.sqlite"));
	try {
		db.exec("CREATE TABLE IF NOT EXISTS leases (owner TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL)");
		const lookup = db.prepare("SELECT code FROM leases WHERE owner = ?");
		const reserve = db.prepare("INSERT INTO leases VALUES (?, ?) ON CONFLICT(code) DO NOTHING");
		return {
			allocate(secret, charge) {
				const owner = createHash("sha256").update(secret).digest("hex");
				const stored = lookup.get(owner);
				if (stored) return stored;
				const retryAfterMs = charge();
				if (retryAfterMs) return { retryAfterMs };
				for (let i = 0; i < 32; i++) {
					const code = String(randomInt(100_000_000, 1_000_000_000));
					if (reserve.run(owner, code).changes) return { code };
				}
				throw new Error("No free PIN");
			},
			close: () => db.close(),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

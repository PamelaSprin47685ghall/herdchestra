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

// Public sockets supply canonical addresses, not proxy headers. Group IPv6 by
// /64, including compressed addresses, and normalize dual-stack IPv4 peers.
function peer(address) {
	if (address.startsWith("::ffff:") && address.includes(".")) return address.slice(7);
	if (!address.includes(":")) return address;
	const [head, tail] = address.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	return [...left, ...Array(8 - left.length - right.length).fill("0"), ...right].slice(0, 4).join(":");
}

// A charge returns 0 if admitted, otherwise the time until both limits clear.
// Check-only calls cannot reset other attempts or spend the remaining budget.
export function createBudget(limit, windowMs) {
	if (![limit, windowMs].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid rate limit");
	const buckets = new Map();
	let global = { until: 0, count: 0 };
	return function charge(address, spend = true) {
		const now = Date.now();
		if (global.until <= now) global = { until: now + windowMs, count: 0 };
		const key = peer(address);
		for (const [source, bucket] of buckets) {
			if (bucket.until > now) break;
			buckets.delete(source);
		}
		const bucket = buckets.get(key) ?? { until: now + windowMs, count: 0 };
		const until = Math.max(global.count >= limit * 100 ? global.until : 0, bucket.count >= limit ? bucket.until : 0);
		if (until) return until - now;
		if (spend) {
			global.count++;
			bucket.count++;
			buckets.set(key, bucket);
		}
		return 0;
	};
}

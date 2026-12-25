import { openPrivateDatabase } from "./private-database.mjs";

const MINUTE = 60_000;
const DAY = 1440;
const WINDOWS = { "24h": DAY, "7d": 7 * DAY, "30d": 30 * DAY, all: 0 };
const ratio = (sum, count) => count ? Math.round(sum / count) : null;

// Route identity comes only from the authenticated socket's Host. No IPs,
// session IDs, device identifiers or message content enter the database.
export function openNetworkHistory({ directory, managerUrl, hosts, now = Date.now }) {
	if (!hosts) return null;
	const routes = hosts.split(",").map(host => host.trim().toLowerCase());
	if (![2, 3].includes(routes.length) || new Set(routes).size !== routes.length || routes.some(host => !/^[a-z0-9.-]+(:[0-9]+)?$/.test(host))) {
		throw new Error("HERD_OMP_NETWORK_HOSTS requires two or three distinct host names in A,B[,C] order");
	}
	const labels = ["A", "B", "C"].slice(0, routes.length);
	const db = openPrivateDatabase(directory, managerUrl, "network-");
	try {
		db.exec(`PRAGMA busy_timeout = 500;
			CREATE TABLE IF NOT EXISTS network (
				minute INTEGER NOT NULL, route TEXT NOT NULL, first INTEGER NOT NULL, last INTEGER NOT NULL,
				samples INTEGER NOT NULL, latency INTEGER NOT NULL, pairs INTEGER NOT NULL, delta INTEGER NOT NULL,
				timeouts INTEGER NOT NULL, drops INTEGER NOT NULL,
				PRIMARY KEY(minute,route)
			) WITHOUT ROWID`);
		// Minute -1 is the permanent counter. Never average averages or roll
		// expired rows into it a second time after a restart.
		const put = db.query(`INSERT INTO network VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(minute,route) DO UPDATE SET
			first=min(first,excluded.first), last=max(last,excluded.last),
			samples=samples+excluded.samples, latency=latency+excluded.latency,
			pairs=pairs+excluded.pairs, delta=delta+excluded.delta,
			timeouts=timeouts+excluded.timeouts, drops=drops+excluded.drops`);
		const prune = db.query("DELETE FROM network WHERE minute >= 0 AND minute <= ?");
		const minuteNow = () => Math.floor(now() / MINUTE);
		let cleaned = minuteNow();
		prune.run(cleaned - WINDOWS["30d"]);
		function trim(minute) {
			if (minute - cleaned >= 60) {
				prune.run(minute - WINDOWS["30d"]);
				cleaned = minute;
			}
		}
		const append = db.transaction((minute, ...fields) => {
			put.run(minute, ...fields);
			put.run(-1, ...fields);
		});
		const groups = db.query(`SELECT route, CAST((minute - ?) / ? AS INTEGER) AS slot,
			min(first) AS first,max(last) AS last,sum(samples) AS samples,sum(latency) AS latency,
			sum(pairs) AS pairs,sum(delta) AS delta,sum(timeouts) AS timeouts,sum(drops) AS drops
			FROM network WHERE minute BETWEEN ? AND ? GROUP BY route,slot`);
		return {
			route(host) {
				return labels[routes.indexOf(host)] ?? null;
			},
			record(route, { latency = null, delta = null, timeout = false, drop = false }) {
				const minute = minuteNow();
				trim(minute);
				append(minute, route, minute, minute, Number(latency !== null), latency ?? 0,
					Number(delta !== null), delta ?? 0, Number(timeout), Number(drop));
			},
			read(period) {
				if (!Object.hasOwn(WINDOWS, period)) return null;
				const end = minuteNow();
				trim(end);
				const width = WINDOWS[period];
				const slots = period === "24h" ? 12 : period === "7d" ? 14 : period === "30d" ? 15 : 0;
				const start = width ? end - width + 1 : -1;
				const rows = groups.all(start, slots ? width / slots : 1, start, width ? end : -1);
				const lines = labels.map((route, index) => {
					const buckets = Array(slots).fill(null);
					let samples = 0, latency = 0, pairs = 0, delta = 0, drops = 0, timeouts = 0;
					let first = Infinity, last = -Infinity;
					for (const row of rows) {
						if (row.route !== route) continue;
						samples += row.samples;
						latency += row.latency;
						pairs += row.pairs;
						delta += row.delta;
						drops += row.drops;
						timeouts += row.timeouts;
						first = Math.min(first, row.first);
						last = Math.max(last, row.last);
						if (slots) buckets[row.slot] = ratio(row.latency, row.samples);
					}
					return {
						route, host: routes[index], samples, latency: ratio(latency, samples), jitter: ratio(delta, pairs),
						drops, timeouts, buckets, first: Number.isFinite(first) ? first * MINUTE : null,
						last: Number.isFinite(last) ? last * MINUTE : null,
					};
				});
				return { period, lines, updated: now() };
			},
			close() { db.close(); },
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

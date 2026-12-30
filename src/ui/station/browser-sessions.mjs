// Only explicitly remembered token logins can outlive this manager.
import { randomBytes, randomInt } from "node:crypto";
import { createBudget } from "../../shared/peer-budget.mjs";

export const MAX_BROWSER_SESSIONS = 128;
export const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
const secret = () => randomBytes(32).toString("base64url");
const newPin = () => String(randomInt(100_000_000, 1_000_000_000));

export function createBrowserSessions({ now = Date.now } = {}) {
	const sessions = new Map();
	const phones = new Set();
	const guesses = createBudget(12, 60_000, now);
	let lanPin = newPin();
	let sharesCloudPin = false;

	function revoke(id) {
		const session = sessions.get(id);
		if (!session) return;
		sessions.delete(id);
		phones.delete(id);
		for (const ws of session.sockets) ws.close(4401, "signed out");
	}

	function register(id, host, until, remember, scope = "token") {
		if (sessions.has(id)) return;
		if (sessions.size >= MAX_BROWSER_SESSIONS) revoke(sessions.keys().next().value);
		sessions.set(id, { host, until, remember, scope, sockets: new Set() });
	}

	function open(host, remember, scope) {
		const id = secret();
		const seconds = remember ? REMEMBER_SECONDS : 12 * 60 * 60;
		register(id, host, now() + seconds * 1000, Boolean(remember), scope);
		return id;
	}

	function valid(id, host) {
		const session = sessions.get(id);
		if (!session || session.host !== host) return false;
		if (session.until > now()) return true;
		revoke(id);
		return false;
	}

	function expire() {
		for (const [id, session] of sessions) if (session.until <= now()) revoke(id);
	}

	// Give each browser its own identity for file tickets, imports and polling.
	function openTemporary(current, host, scope) {
		if (sessions.get(current)?.scope === scope && valid(current, host)) return current;
		// Phone page loads cannot evict all local browsers.
		if (scope === "phone" && phones.size >= 32) revoke(phones.values().next().value);
		const id = open(host, false, scope);
		if (scope === "phone") phones.add(id);
		return id;
	}

	function syncLanPin({ enabled, state, url }) {
		// Reconnecting keeps the previous lease and its signed-in LAN browsers.
		if (state === "online") {
			const pin = new URL(url).hostname.split(".")[0];
			if (sharesCloudPin && pin === lanPin) return;
			lanPin = pin;
			sharesCloudPin = true;
		} else if (!enabled && sharesCloudPin) {
			const previous = lanPin;
			do { lanPin = newPin(); } while (lanPin === previous);
			sharesCloudPin = false;
		} else return;
		for (const [id, session] of sessions) if (session.scope === "lan") revoke(id);
	}

	return {
		syncLanPin,
		lanDetails(urls) { return urls.length ? { urls, pin: lanPin } : { urls }; },
		loginLan(address, pin, host) {
			const match = pin === lanPin;
			const retryAfterMs = guesses(address, !match);
			if (retryAfterMs) return { retryAfterMs };
			return match ? { id: open(host, false, "lan") } : {};
		},
		open(host, remember) { return open(host, remember, "token"); },
		valid, revoke, expire,
		openLocal(current, host) { return openTemporary(current, host, "local"); },
		openPhone(current, host) { return openTemporary(current, host, "phone"); },
		scope(id) { return sessions.get(id)?.scope; },
		closePhones() { for (const id of phones) revoke(id); },
		restore(id, host, until) { register(id, host, until, true); },
		metadata(id) {
			const session = sessions.get(id);
			return session && { remember: session.remember, until: session.until };
		},
		*connectedBrowsers() {
			for (const [id, session] of sessions) {
				if (session.remember && session.sockets.size) yield [id, session.host];
			}
		},
		attach(id, ws) {
			const session = sessions.get(id);
			if (session) session.sockets.add(ws);
			else ws.close(4401, "signed out");
		},
		detach(id, ws) { sessions.get(id)?.sockets.delete(ws); },
	};
}

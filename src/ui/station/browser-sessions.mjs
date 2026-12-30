// One challenge per manager. Redemption and the attempt budget are synchronous,
// including when several devices submit the same code in parallel.
import { randomBytes, randomInt } from "node:crypto";

export const MAX_BROWSER_SESSIONS = 128;
export const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
const secret = () => randomBytes(32).toString("base64url");

export function createBrowserSessions({ now = Date.now } = {}) {
	let challenge = null;
	const sessions = new Map();
	const phones = new Set();

	function issue() {
		const code = String(randomInt(1_000_000)).padStart(6, "0");
		const link = secret();
		challenge = { code, link, until: now() + 120_000, attempts: 5 };
		return { code, link };
	}

	function redeem(value) {
		if (!challenge || challenge.until <= now()) return false;
		if (value !== challenge.code && value !== challenge.link) {
			if (--challenge.attempts === 0) challenge = null;
			return false;
		}
		challenge = null;
		return true;
	}

	function revoke(id) {
		const session = sessions.get(id);
		if (!session) return;
		sessions.delete(id);
		phones.delete(id);
		for (const ws of session.sockets) ws.close(4401, "signed out");
	}

	function register(id, host, until, remember) {
		if (sessions.has(id)) return;
		if (sessions.size >= MAX_BROWSER_SESSIONS) revoke(sessions.keys().next().value);
		sessions.set(id, { host, until, remember, sockets: new Set() });
	}

	function open(host, remember) {
		const id = secret();
		const seconds = remember ? REMEMBER_SECONDS : 12 * 60 * 60;
		register(id, host, now() + seconds * 1000, Boolean(remember));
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

	// PIN logins are temporary and can only be reused at the phone listener.
	// Cap them separately so page loads cannot evict all local browsers.
	function openPhone(current, host) {
		if (phones.has(current) && valid(current, host)) return current;
		if (phones.size >= 32) revoke(phones.values().next().value);
		const id = open(host, false);
		phones.add(id);
		return id;
	}

	return {
		issue, redeem, open, valid, revoke, expire, openPhone,
		isPhone(id) { return phones.has(id); },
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

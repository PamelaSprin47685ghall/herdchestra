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
	let cloudHost;
	let challenge;
	const trayChallenges = new Map();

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
		// Phone logins cannot evict all local browsers.
		if (scope === "phone" && phones.size >= 32) revoke(phones.values().next().value);
		const id = open(host, false, scope);
		if (scope === "phone") phones.add(id);
		return id;
	}

	function closePhones() {
		challenge = undefined;
		for (const id of phones) revoke(id);
	}

	function closeLan() {
		const previous = lanPin;
		const route = cloudHost?.split(".")[0];
		do { lanPin = newPin(); } while (lanPin === previous || lanPin === route || lanPin === challenge?.pin);
		for (const [id, session] of sessions) if (session.scope === "lan") revoke(id);
	}

	function issuePhonePin() {
		if (!cloudHost) return;
		const route = cloudHost.split(".")[0];
		let pin;
		do { pin = newPin(); } while (pin === route || pin === lanPin || pin === challenge?.pin);
		challenge = { pin, until: now() + 120_000, attempts: 5 };
	}

	// The relay's routing label is public. A reconnect to the same lease
	// neither renews an exhausted challenge nor signs out paired browsers.
	function syncCloud({ enabled, state, url }) {
		if (enabled && state !== "online") return;
		const host = enabled ? new URL(url).host : undefined;
		if (host === cloudHost) return;
		const previous = lanPin;
		const route = (host ?? cloudHost).split(".")[0];
		do { lanPin = newPin(); } while (lanPin === previous || lanPin === route || lanPin === challenge?.pin);
		cloudHost = host;
		closePhones();
		issuePhonePin();
		for (const [id, session] of sessions) if (session.scope === "lan") revoke(id);
	}

	function phoneInvitation() {
		if (challenge && now() >= challenge.until) challenge = undefined;
		if (!challenge) return;
		return { phonePin: challenge.pin, phoneLink: `https://${cloudHost}/#pair=${challenge.pin}` };
	}

	function pruneTrayChallenges() {
		const ts = now();
		for (const [pin, entry] of trayChallenges) {
			if (ts >= entry.until) trayChallenges.delete(pin);
		}
	}

	function issueTrayPin() {
		pruneTrayChallenges();
		if (trayChallenges.size >= 32) trayChallenges.delete(trayChallenges.keys().next().value);
		const route = cloudHost?.split(".")[0];
		let pin;
		do { pin = newPin(); } while (pin === route || pin === lanPin || pin === challenge?.pin || trayChallenges.has(pin));
		trayChallenges.set(pin, { until: now() + 120_000, attempts: 5 });
		return pin;
	}

	function consumeTrayPin(pin) {
		pruneTrayChallenges();
		if (typeof pin !== "string") return false;
		const entry = trayChallenges.get(pin);
		if (!entry) return false;
		trayChallenges.delete(pin);
		return true;
	}

	function loginPhone(host, pin) {
		if (!cloudHost || host !== cloudHost || !challenge || now() >= challenge.until) return;
		if (pin !== challenge.pin) {
			if (--challenge.attempts === 0) challenge = undefined;
			return;
		}
		challenge = undefined;
		return openTemporary(null, host, "phone");
	}

	return {
		syncCloud, issuePhonePin, phoneInvitation, loginPhone, closePhones, closeLan, issueTrayPin,
		lanDetails(urls) { return urls.length ? { urls, pin: lanPin } : { urls }; },
		loginLan(address, pin, host) {
			const match = pin === lanPin;
			const retryAfterMs = guesses(address, !match);
			if (retryAfterMs) return { retryAfterMs };
			return match ? { id: open(host, false, "lan") } : {};
		},
		loginPair(address, pin, host) {
			if (consumeTrayPin(pin)) return { id: open(host, false, "pair") };
			const match = pin === lanPin;
			const retryAfterMs = guesses(address, !match);
			if (retryAfterMs) return { retryAfterMs };
			return match ? { id: open(host, false, "pair") } : {};
		},
		open(host, remember) { return open(host, remember, "token"); },
		valid, revoke, expire,
		scope(id) { return sessions.get(id)?.scope; },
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

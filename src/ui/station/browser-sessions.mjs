// Only explicitly remembered token logins can outlive this manager.
import { randomBytes, randomInt } from "node:crypto";
import { createBudget } from "../../shared/peer-budget.mjs";

export const MAX_BROWSER_SESSIONS = 128;
export const REMEMBER_SECONDS = 30 * 24 * 60 * 60;
const secret = () => randomBytes(32).toString("base64url");
const newPin = () => String(randomInt(100_000_000, 1_000_000_000));

// A fixed PIN never rotates. It stays valid for LAN, loopback pairing and the
// cloud route until the manager stops, so every guess at it spends a budget.
export function createBrowserSessions({ now = Date.now, fixedPin } = {}) {
	const sessions = new Map();
	const phones = new Set();
	const guesses = createBudget(12, 60_000, now);
	let lanPin = fixedPin ?? newPin();
	let cloudHost;
	let challenge;
	const trayChallenges = new Map();
	// The relay's routing label is public: a PIN equal to it grants nothing.
	const route = (host = cloudHost) => host?.split(".")[0];
	const lanUsable = () => lanPin !== route();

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

	function rotateLan(host = cloudHost) {
		if (fixedPin) return;
		const previous = lanPin;
		const label = route(host);
		do { lanPin = newPin(); } while (lanPin === previous || lanPin === label || lanPin === challenge?.pin);
	}

	function closeLan() {
		rotateLan();
		for (const [id, session] of sessions) if (session.scope === "lan") revoke(id);
	}

	function issuePhonePin() {
		if (!cloudHost || fixedPin) return;
		const label = route();
		let pin;
		do { pin = newPin(); } while (pin === label || pin === lanPin || pin === challenge?.pin);
		challenge = { pin, until: now() + 120_000, attempts: 5 };
	}

	// A reconnect to the same lease neither renews an exhausted challenge
	// nor signs out paired browsers.
	function syncCloud({ enabled, state, url }) {
		if (enabled && state !== "online") return;
		const host = enabled ? new URL(url).host : undefined;
		if (host === cloudHost) return;
		rotateLan(host ?? cloudHost);
		cloudHost = host;
		closePhones();
		issuePhonePin();
		for (const [id, session] of sessions) if (session.scope === "lan") revoke(id);
	}

	const invitation = pin => ({ phonePin: pin, phoneLink: `https://${cloudHost}/#pair=${pin}` });

	function phoneInvitation() {
		if (fixedPin) return cloudHost && lanUsable() ? invitation(fixedPin) : undefined;
		if (challenge && now() >= challenge.until) challenge = undefined;
		if (!challenge) return;
		return invitation(challenge.pin);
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
		const label = route();
		let pin;
		do { pin = newPin(); } while (pin === label || pin === lanPin || pin === challenge?.pin || trayChallenges.has(pin));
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

	// Returns { id } on success, { retryAfterMs } when the peer must wait, else {}.
	function guessLan(address, pin, openSession) {
		const match = pin === lanPin && lanUsable();
		const retryAfterMs = guesses(address, !match);
		if (retryAfterMs) return { retryAfterMs };
		return match ? { id: openSession() } : {};
	}

	// Relayed phones share one address, so the fixed PIN has one cloud budget.
	function loginPhone(host, pin) {
		if (!cloudHost || host !== cloudHost) return {};
		if (fixedPin) return guessLan("cloud", pin, () => openTemporary(null, host, "phone"));
		if (!challenge || now() >= challenge.until) return {};
		if (pin !== challenge.pin) {
			if (--challenge.attempts === 0) challenge = undefined;
			return {};
		}
		challenge = undefined;
		return { id: openTemporary(null, host, "phone") };
	}

	return {
		fixed: Boolean(fixedPin),
		syncCloud, issuePhonePin, phoneInvitation, loginPhone, closePhones, closeLan, issueTrayPin,
		lanDetails(urls) { return urls.length && lanUsable() ? { urls, pin: lanPin } : { urls }; },
		loginLan(address, pin, host) {
			return guessLan(address, pin, () => open(host, false, "lan"));
		},
		loginPair(address, pin, host) {
			if (consumeTrayPin(pin)) return { id: open(host, false, "pair") };
			return guessLan(address, pin, () => open(host, false, "pair"));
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

import { REMEMBER_SECONDS } from "../station/browser-sessions.mjs";

// HTTPS can terminate at the reverse proxy, which must preserve Host and Origin.
// Only the exact browser authority is accepted. No forwarded host is trusted.
export function matchesOrigin(origin, url) {
	return origin === url.origin.replace(/^ws/, "http") || origin === "https://" + url.host;
}

export const PHONE_COOKIE = "__Host-herd_browser";

export function readCookie(request, name) {
	return request.headers.get("cookie")?.split(/;\s*/)
		.find(part => part.startsWith(name + "="))?.slice(name.length + 1);
}

const proxyHeaders = ["forwarded", "x-real-ip", "via", "cf-connecting-ip", "cf-ray", "true-client-ip"];

export function directRequest(request, url, server) {
	if (Number(url.port || 80) !== server.port) return false;
	const headers = request.headers;
	if (headers.get("host")?.toLowerCase() !== url.host || url.protocol !== "http:") return false;
	if (headers.has("origin") && headers.get("origin") !== url.origin) return false;
	const site = headers.get("sec-fetch-site");
	if (site && site !== "none" && site !== "same-origin") return false;
	if (proxyHeaders.some(name => headers.has(name))) return false;
	for (const name of headers.keys()) if (name.startsWith("x-forwarded-")) return false;
	return true;
}

export function browserAuth(request, url, sessions, bearer, { phone, lanPeer } = {}) {
	const path = url.pathname;
	const origin = request.headers.get("origin");
	const same = matchesOrigin(origin, url);
	const browser = request.headers.get("x-herd-browser") === "1";
	const pairPin = request.headers.get("x-herd-pin");
	const name = phone ? PHONE_COOKIE : (lanPeer ? "herd_lan_" : "herd_browser_") + (url.port || "default");
	const id = readCookie(request, name);
	const valid = () => {
		if (!sessions.valid(id, url.host)) return false;
		const actual = sessions.scope(id);
		if (phone) return actual === "phone";
		if (lanPeer) return actual === "lan";
		return actual === "pair" || actual === "token";
	};
	const headers = { "cache-control": "no-store" };
	const reply = (status, data = {}) => ({ response: Response.json(data, { status, headers }) });
	const cookie = (value, age) => {
		headers["set-cookie"] = name + "=" + value + "; HttpOnly; SameSite=Strict; Path=/" +
			(age == null ? "" : "; Max-Age=" + age) + (phone || origin?.startsWith("https:") ? "; Secure" : "");
	};

	if (path === "/api/browser/login" || path === "/api/browser/logout") {
		if (!same || !browser || request.method !== "POST") return reply(403);
		if (path.endsWith("/logout")) {
			if (valid()) sessions.revoke(id);
			cookie("", 0);
			return reply(200);
		}
		if (phone) {
			if (origin !== "https://" + url.host) return reply(403);
			const next = sessions.loginPhone(url.host, request.headers.get("x-herd-pin"));
			if (!next) return reply(401);
			if (valid()) sessions.revoke(id);
			cookie(next);
			return reply(200);
		}
		if (lanPeer) {
			const login = sessions.loginLan(lanPeer, request.headers.get("x-herd-pin"), url.host);
			if (login.retryAfterMs) {
				headers["retry-after"] = String(Math.ceil(login.retryAfterMs / 1000));
				return reply(429);
			}
			if (!login.id) return reply(401);
			if (valid()) sessions.revoke(id);
			cookie(login.id);
			return reply(200);
		}
		if (pairPin) {
			const login = sessions.loginPair("loopback", pairPin, url.host);
			if (login.retryAfterMs) {
				headers["retry-after"] = String(Math.ceil(login.retryAfterMs / 1000));
				return reply(429);
			}
			if (!login.id) return reply(401);
			if (valid()) sessions.revoke(id);
			cookie(login.id);
			return reply(200);
		}
		if (!bearer) return reply(401);
		const remember = request.headers.get("x-herd-remember") === "1";
		if (valid()) sessions.revoke(id);
		cookie(sessions.open(url.host, remember), remember ? REMEMBER_SECONDS : null);
		return reply(200);
	}

	// Only a one-use download bound to this browser can omit the custom API header.
	const download = request.method === "GET" && /^\/api\/files\/download\/[0-9a-f-]{36}$/.test(path);
	const allowed = (path === "/socket.io/" || path.startsWith("/api/")) && (browser || download) && (!origin || same);
	if (!allowed) return { sessionId: null };
	if (!phone && !lanPeer) {
		const site = request.headers.get("sec-fetch-site");
		if (site && site !== "none" && site !== "same-origin") return { sessionId: null };
		if (sessions.scope(id) === "pair") {
			for (const name of proxyHeaders) if (request.headers.has(name)) return { sessionId: null };
			for (const name of request.headers.keys()) if (name.startsWith("x-forwarded-")) return { sessionId: null };
		}
	}
	return { sessionId: valid() ? id : null };
}

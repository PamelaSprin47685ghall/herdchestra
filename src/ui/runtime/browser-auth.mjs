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

export function browserAuth(request, url, sessions, bearer, phone = false) {
	const path = url.pathname;
	const origin = request.headers.get("origin");
	const same = matchesOrigin(origin, url);
	const browser = request.headers.get("x-herd-browser") === "1";
	const name = phone ? PHONE_COOKIE : "herd_browser_" + (url.port || "default");
	const id = readCookie(request, name);
	const valid = () => sessions.isPhone(id) === phone && sessions.valid(id, url.host);
	const headers = { "cache-control": "no-store" };
	const reply = (status, data = {}) => ({ response: Response.json(data, { status, headers }) });
	const cookie = (value, age) => {
		headers["set-cookie"] = name + "=" + value + "; HttpOnly; SameSite=Strict; Path=/" +
			(age == null ? "" : "; Max-Age=" + age) + (phone || origin?.startsWith("https:") ? "; Secure" : "");
	};

	if (path === "/api/browser/pair") {
		if (request.method !== "POST" || !bearer || origin) return reply(403);
		return reply(200, sessions.issue());
	}
	if (path === "/api/browser/login" || path === "/api/browser/logout") {
		if (!same || !browser || request.method !== "POST") return reply(403);
		if (path.endsWith("/logout")) {
			if (valid()) sessions.revoke(id);
			cookie("", 0);
			return reply(200);
		}
		const code = request.headers.get("x-herd-pair");
		if (!bearer && (!code || !sessions.redeem(code))) return reply(401);
		const remember = request.headers.get("x-herd-remember") === "1";
		if (valid()) sessions.revoke(id);
		cookie(sessions.open(url.host, remember), remember ? REMEMBER_SECONDS : null);
		return reply(200);
	}

	// Cookies never authorize /agent or mint pairing codes. Only a one-use
	// download bound to this browser can omit the custom API header.
	const download = request.method === "GET" && /^\/api\/files\/download\/[0-9a-f-]{36}$/.test(path);
	const allowed = (path === "/socket.io/" || path.startsWith("/api/")) && (browser || download) && (!origin || same);
	return { sessionId: allowed && valid() ? id : null };
}

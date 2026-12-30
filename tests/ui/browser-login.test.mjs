import { describe, expect, test } from "bun:test";
import { createBrowserSessions } from "../../src/ui/station/browser-sessions.mjs";
import { io } from "socket.io-client";
import { browserAuth } from "../../src/ui/runtime/browser-auth.mjs";
import { createCloudAccess } from "../../src/ui/runtime/cloud-access.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { wireCommands } from "../../src/ui/commands.mjs";
import { parseCredential } from "../../web/src/protocol/browser-login.ts";

describe("browser pairing", () => {
	test("one live challenge, five tries, one redemption and bounded lifetime", () => {
		let time = 0;
		const sessions = createBrowserSessions({ now: () => time });
		const old = sessions.issue();
		const current = sessions.issue();
		expect(sessions.redeem(old.link)).toBe(false);
		expect(sessions.redeem(current.code)).toBe(true);
		expect(sessions.redeem(current.link)).toBe(false);
		const expired = sessions.issue();
		time += 120_000;
		expect(sessions.redeem(expired.code)).toBe(false);
		const locked = sessions.issue();
		for (let i = 0; i < 5; i++) expect(sessions.redeem("bad")).toBe(false);
		expect(sessions.redeem(locked.code)).toBe(false);
		const id = sessions.open("host", true);
		expect(sessions.valid(id, "host")).toBe(true);
		expect(sessions.valid(id, "other")).toBe(false);
		time += 30 * 86400_000;
		expect(sessions.valid(id, "host")).toBe(false);
	});

	test("paste a code, an old URL or a one-use link", () => {
		expect(parseCredential("012 003", true)).toEqual({ kind: "pair", value: "012003" });
		expect(() => parseCredential("100", true)).toThrow();
		expect(parseCredential("https://example.test/?token=x%2By", false)).toEqual({ kind: "token", value: "x+y" });
		expect(parseCredential("https://example.test/#pair=abc", false)).toEqual({ kind: "pair", value: "abc" });
	});

	test("PIN browsers stay separate from ordinary logins on the same host", () => {
		const sessions = createBrowserSessions();
		const host = "123456789.cloud.example";
		const local = sessions.open(host, true);
		const phone = sessions.openPhone(null, host);
		expect(sessions.openPhone(phone, host)).toBe(phone);
		const auth = (cookie, pin, hostname = host, logout = false) => {
			const url = new URL(`http://${hostname}${logout ? "/api/browser/logout" : "/api/bootstrap"}`);
			const headers = { origin: `https://${hostname}`, "x-herd-browser": "1", cookie };
			const request = new Request(url, { method: logout ? "POST" : "GET", headers });
			return browserAuth(request, url, sessions, false, pin);
		};
		const cookie = `herd_browser_default=${local}; __Host-herd_browser=${phone}`;
		expect(auth(cookie, false).sessionId).toBe(local);
		expect(auth(cookie, true).sessionId).toBe(phone);
		expect(auth(cookie, true, "987654321.cloud.example").sessionId).toBeNull();
		expect(auth(`herd_browser_default=${phone}`, false).sessionId).toBeNull();
		expect(auth(`__Host-herd_browser=${local}`, true).sessionId).toBeNull();
		const logout = auth(cookie, true, host, true).response;
		expect(logout.headers.get("set-cookie")).toMatch(/^__Host-herd_browser=;.*Path=\/; Max-Age=0; Secure/);
		expect(auth(cookie, true).sessionId).toBeNull();
		const reopened = sessions.openPhone(phone, host);
		expect(reopened).not.toBe(phone);
		sessions.closePhones();
		expect(sessions.valid(reopened, host)).toBe(false);
		expect(auth(cookie, false).sessionId).toBe(local);
	});

	test("incomplete self-hosting configuration does not silently register on the public service", () => {
		for (const env of [{ HERD_CLOUD_TOKEN: "local" }, { HERD_CLOUD_KEY: "key", HERD_CLOUD_CERT: "chain" }]) {
			const cloud = createCloudAccess({ env });
			cloud.bind(null, createBrowserSessions());
			expect(cloud.setEnabled(true)).toMatchObject({ state: "error", enabled: false });
			expect(cloud.snapshot().message).toContain("HERD_CLOUD_TOKEN");
			cloud.close();
		}
	});

	test("/web to browser session, API and polling, then revoke on logout", async () => {
		const token = crypto.randomUUID();
		const server = await createManagerServer({ preferredPort: 0, token });
		const origin = server.url;
		const browser = { origin, "x-herd-browser": "1" };
		const post = (path, headers) => fetch(origin + "/api/browser/" + path, { method: "POST", headers });
		try {
			let web;
			wireCommands({ pi: { registerCommand(_, command) { web = command; } },
				getStatus: () => ({ url: origin + "/?token=" + token }) });
			const message = await web.handler();
			expect(message).not.toContain(token);
			const code = message.match(/配对码\s+(\d{6})/)[1];
			const login = { ...browser, "x-herd-pair": code, "x-herd-remember": "1" };
			expect((await post("login", { ...login, origin: "https://example.test" })).status).toBe(403);
			const response = await post("login", login);
			expect(response.status).toBe(200);
			expect((await post("login", login)).status).toBe(401);
			const set = response.headers.get("set-cookie");
			expect(set).toContain("Max-Age=2592000");
			expect(set).toContain("HttpOnly");
			expect(set).toContain("SameSite=Strict");
			expect(set).not.toContain(token);
			const cookie = set.split(";")[0];
			const headers = { ...browser, cookie };
			const api = (h) => fetch(origin + "/api/bootstrap", { headers: h });
			expect((await api(headers)).status).toBe(200);
			expect((await api({ cookie })).status).toBe(401);
			expect((await api({ ...headers, origin: "null" })).status).toBe(401);
			expect((await post("pair", headers)).status).toBe(403);
			const poll = "/socket.io/?transport=polling&EIO=4";
			expect((await fetch(origin + "/agent/?transport=polling&EIO=4", { headers })).status).toBe(401);
			expect((await fetch(origin + poll, { headers: { cookie, origin } })).status).toBe(401);
			expect((await fetch(origin + poll, { headers: { ...headers, origin: "null" } })).status).toBe(401);
			const opening = await fetch(origin + poll, { headers: { cookie, "x-herd-browser": "1" } });
			const { sid, upgrades } = JSON.parse((await opening.text()).slice(1));
			expect(upgrades).toEqual([]);
			const postSid = (path, h) => fetch(origin + path + "&sid=" + sid, { method: "POST", body: "40", headers: h });
			const bearer = { authorization: "Bearer " + token };
			expect((await postSid(poll, bearer)).status).toBe(400);
			expect((await postSid(poll.replace("socket.io", "agent"), bearer)).status).toBe(400);
			expect((await postSid(poll, headers)).status).toBe(200);
			const ws = io(origin, { transports: ["polling"], upgrade: false, reconnection: false, forceNew: true, extraHeaders: { ...browser, cookie } });
			await new Promise((resolve, reject) => ws.once("connect", resolve).once("connect_error", reject));
			const closed = new Promise(resolve => ws.once("disconnect", resolve));
			expect((await post("logout", headers)).status).toBe(200);
			// An outstanding poll receives CLOSE; a new one is rejected with HTTP 401.
			await closed;
			expect(ws.connected).toBe(false);
			expect((await postSid(poll, headers)).status).toBe(401);
			expect((await api(headers)).status).toBe(401);
			const viaToken = await post("login", { ...browser, authorization: "Bearer " + token });
			expect(viaToken.status).toBe(200);
			expect(viaToken.headers.get("set-cookie")).not.toContain("Max-Age");
		} finally {
			await server.close();
		}
	});
});

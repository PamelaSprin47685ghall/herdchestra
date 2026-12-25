import { describe, expect, test } from "bun:test";
import { createBrowserSessions } from "../../src/ui/station/browser-sessions.mjs";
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

	test("/web to browser session, API and WS, then revoke on logout", async () => {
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
			expect((await fetch(origin + "/agent", { headers })).status).toBe(401);
			const ws = new WebSocket(origin.replace("http", "ws") + "/ws", { headers: { cookie, origin } });
			await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
			const closed = new Promise(resolve => { ws.onclose = e => resolve(e.code); });
			expect((await post("logout", headers)).status).toBe(200);
			expect(await closed).toBe(4401);
			expect((await api(headers)).status).toBe(401);
			const viaToken = await post("login", { ...browser, authorization: "Bearer " + token });
			expect(viaToken.status).toBe(200);
			expect(viaToken.headers.get("set-cookie")).not.toContain("Max-Age");
		} finally {
			await server.close();
		}
	});
});

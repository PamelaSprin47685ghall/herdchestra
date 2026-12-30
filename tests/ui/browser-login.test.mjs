import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowserSessions } from "../../src/ui/station/browser-sessions.mjs";
import { browserAuth } from "../../src/ui/runtime/browser-auth.mjs";
import { createCloudAccess } from "../../src/ui/runtime/cloud-access.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { parseCredential } from "../../web/src/protocol/browser-login.ts";

async function withWorkbench(run, options = {}) {
	const staticDir = await mkdtemp(join(tmpdir(), "herd-local-entry-"));
	let server;
	try {
		await writeFile(join(staticDir, "index.html"), "<title>Workbench</title>");
		server = await createManagerServer({ preferredPort: 0, token: crypto.randomUUID(), staticDir, ...options });
		await run(server);
	} finally {
		await server?.close();
		await rm(staticDir, { recursive: true, force: true });
	}
}

describe("browser access", () => {
	test("remembered access is host-bound with an absolute expiry", () => {
		let time = 0;
		const sessions = createBrowserSessions({ now: () => time });
		const id = sessions.open("host", true);
		expect(sessions.valid(id, "host")).toBe(true);
		expect(sessions.valid(id, "other")).toBe(false);
		time += 30 * 86400_000;
		expect(sessions.valid(id, "host")).toBe(false);
	});

	test("remote access accepts only an explicit token or token URL", () => {
		expect(parseCredential("  x+y  ")).toEqual({ kind: "token", value: "x+y" });
		expect(parseCredential("https://example.test/?token=x%2By")).toEqual({ kind: "token", value: "x+y" });
		expect(() => parseCredential("https://example.test/#pair=abc")).toThrow();
		expect(() => parseCredential("https://123456789.cloud.example/")).toThrow();
	});

	test("cloud link and PIN share one host, redemption, expiry, rotation and failure budget", () => {
		let time = 0;
		const sessions = createBrowserSessions({ now: () => time });
		const host = "123456789.cloud.example";
		const online = { enabled: true, state: "online", url: "https://" + host };
		const issue = () => {
			sessions.issuePhonePin();
			const { phonePin, phoneLink } = sessions.phoneInvitation();
			const link = new URL(phoneLink);
			expect(link.origin).toBe(online.url);
			expect(link.search).toBe("");
			expect(link.hash).toMatch(/^#pair=[A-Za-z0-9_-]{43}$/);
			return { pin: phonePin, token: link.hash.slice(6) };
		};
		const redeem = ({ token }) => sessions.loginPhone(host, null, token);
		sessions.syncCloud(online);
		const first = issue();
		expect(sessions.loginPhone("another.example", null, first.token)).toBeUndefined();
		expect(sessions.loginPhone(host, first.pin, first.token)).toBeUndefined();
		expect(sessions.loginPhone(host, first.token)).toBeUndefined();
		expect(sessions.loginPhone(host, null, first.pin)).toBeUndefined();
		const id = redeem(first);
		expect(sessions.valid(id, host)).toBe(true);
		expect(sessions.loginPhone(host, first.pin)).toBeUndefined();
		expect(redeem(first)).toBeUndefined();
		const second = issue();
		expect(sessions.loginPhone(host, second.pin)).toBeTruthy();
		expect(redeem(second)).toBeUndefined();
		const stale = issue();
		const fresh = issue();
		expect(redeem(stale)).toBeUndefined();
		expect(redeem(fresh)).toBeTruthy();
		const expired = issue();
		time += 120_000;
		expect(redeem(expired)).toBeUndefined();
		expect(sessions.phoneInvitation()).toBeUndefined();
		const locked = issue();
		for (let i = 0; i < 5; i++) sessions.loginPhone(host, i % 2 ? "wrong" : null, i % 2 ? null : "wrong");
		expect(redeem(locked)).toBeUndefined();
		expect(sessions.loginPhone(host, locked.pin)).toBeUndefined();
		const pending = issue();
		sessions.syncCloud({ enabled: false, state: "off" });
		expect(sessions.valid(id, host)).toBe(false);
		expect(redeem(pending)).toBeUndefined();
		sessions.syncCloud(online);
		expect(redeem(pending)).toBeUndefined();
	});

	test("cloud PIN is host-bound, short-lived, attempt-limited and revoked on shutdown", () => {
		let time = 0;
		const sessions = createBrowserSessions({ now: () => time });
		const host = "123456789.cloud.example";
		const online = { enabled: true, state: "online", url: "https://" + host };
		sessions.syncCloud(online);
		const code = sessions.phoneInvitation().phonePin;
		expect(code).toMatch(/^\d{9}$/);
		expect(sessions.loginPhone("other.example", code)).toBeUndefined();
		expect(sessions.phoneInvitation().phonePin).toBe(code);
		time += 120_000;
		expect(sessions.loginPhone(host, code)).toBeUndefined();
		sessions.issuePhonePin();
		const fresh = sessions.phoneInvitation().phonePin;
		for (let i = 0; i < 5; i++) expect(sessions.loginPhone(host, "wrong")).toBeUndefined();
		sessions.syncCloud(online);
		expect(sessions.loginPhone(host, fresh)).toBeUndefined();
		sessions.issuePhonePin();
		const id = sessions.loginPhone(host, sessions.phoneInvitation().phonePin);
		expect(sessions.valid(id, host)).toBe(true);
		sessions.issuePhonePin();
		const pending = sessions.phoneInvitation().phonePin;
		sessions.syncCloud({ enabled: false, state: "off" });
		expect(sessions.loginPhone(host, pending)).toBeUndefined();
		expect(sessions.valid(id, host)).toBe(false);
	});

	test("PIN browsers stay separate from ordinary logins on the same host", () => {
		const sessions = createBrowserSessions();
		const host = "123456789.cloud.example";
		const local = sessions.open(host, true);
		sessions.syncCloud({ enabled: true, state: "online", url: "https://" + host });
		const phone = sessions.loginPhone(host, sessions.phoneInvitation().phonePin);
		const auth = (cookie, pin, hostname = host, logout = false) => {
			const url = new URL(`http://${hostname}${logout ? "/api/browser/logout" : "/api/bootstrap"}`);
			const headers = { origin: `https://${hostname}`, "x-herd-browser": "1", cookie };
			const request = new Request(url, { method: logout ? "POST" : "GET", headers });
			return browserAuth(request, url, sessions, false, { phone: pin });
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
		sessions.issuePhonePin();
		const reopened = sessions.loginPhone(host, sessions.phoneInvitation().phonePin);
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

	test("loopback pages establish one browser identity across refresh, bootstrap and polling", async () => {
		let now = Date.now();
		const sessions = createBrowserSessions({ now: () => now });
		await withWorkbench(async ({ url: origin, token, port }) => {
			const browser = { origin, "x-herd-browser": "1" };
			const page = await fetch(origin + "/?session=demo");
			expect(await page.text()).toContain("Workbench");
			const set = page.headers.get("set-cookie");
			expect(set).toStartWith(`herd_local_${port}=`);
			expect(set).not.toMatch(/Max-Age|Expires|Domain=/i);
			expect(set).toContain("HttpOnly");
			expect(set).toContain("SameSite=Strict");
			expect(set).not.toContain(token);
			const cookie = set.split(";")[0];
			const health = await fetch(origin + "/api/health");
			expect(await health.json()).toMatchObject({ browserLogin: true, localAccess: true });
			const refresh = await fetch(origin + "/index.html", { headers: { cookie } });
			expect(refresh.status).toBe(200);
			expect(refresh.headers.get("set-cookie")?.split(";")[0] ?? cookie).toBe(cookie);
			const other = (await fetch(origin + "/index.html")).headers.get("set-cookie").split(";")[0];
			expect(other).not.toBe(cookie);
			const headers = { ...browser, cookie };
			const api = (h) => fetch(origin + "/api/bootstrap", { headers: h });
			expect(await (await api(headers)).json()).toEqual({ instances: [] });
			expect((await api({ ...browser, cookie: other })).status).toBe(200);
			expect((await api(browser)).status).toBe(401);
			expect((await api({ cookie })).status).toBe(401);
			expect((await api({ ...headers, origin: "null" })).status).toBe(401);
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
			expect((await postSid(poll, { ...browser, cookie: other })).status).toBe(400);
			expect((await postSid(poll, headers)).status).toBe(200);
			expect(await (await fetch(origin + poll + "&sid=" + sid, { headers })).text()).toStartWith("40");
			now += 31 * 86400_000;
			sessions.expire();
			expect((await postSid(poll, headers)).status).toBe(401);
			expect((await api(headers)).status).toBe(401);
			const renewed = (await fetch(origin, { headers: { cookie } })).headers.get("set-cookie").split(";")[0];
			expect(renewed).not.toBe(cookie);
			expect((await api({ ...browser, cookie: renewed })).status).toBe(200);
		}, { sessions });
	});

	test("a non-local authority, forwarding hop or outside site gets no local access", () => withWorkbench(async server => {
		const { url, port } = server;
		const cookie = (await fetch(url)).headers.get("set-cookie").split(";")[0];
		const browser = { "x-herd-browser": "1" };
		for (const headers of [
			{ host: `workbench.example:${port}` }, { host: `127.example.test:${port}` },
			{ host: `127.0.0.1:${port === 8080 ? 8081 : 8080}` }, { host: "127.0.0.1" },
			{ forwarded: "for=192.0.2.1" }, { "x-forwarded-for": "192.0.2.1" },
			{ "x-forwarded-host": "workbench.example" }, { "x-forwarded-proto": "https" },
			{ "cf-connecting-ip": "192.0.2.1" }, { "x-real-ip": "192.0.2.1" },
			{ origin: "https://unrelated.invalid" }, { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors" },
		]) {
			const label = JSON.stringify(headers);
			const page = await fetch(url, { headers });
			expect(page.headers.has("set-cookie"), label).toBe(false);
			const health = await fetch(url + "/api/health", { headers });
			if (health.ok) expect((await health.json()).localAccess, label).not.toBe(true);
			const read = await fetch(url + "/api/bootstrap", { headers: { ...browser, cookie, ...headers } });
			expect([401, 403, 421], label).toContain(read.status);
		}
		const forwarded = { ...browser, "x-forwarded-for": "192.0.2.1", cookie: cookie.replace("herd_local_", "herd_browser_") };
		expect((await fetch(url + "/api/bootstrap", { headers: forwarded })).status).toBe(401);
		const alias = { host: `localhost:${port}` };
		expect((await fetch(url, { headers: alias })).headers.get("set-cookie")).toStartWith(`herd_local_${port}=`);
		expect((await fetch(url + "/api/bootstrap", { headers: { ...alias, ...browser, cookie } })).status).toBe(401);
	}));

	test("remote managers still require explicit login; removed pairing cannot mint access", () => withWorkbench(async server => {
		const { url, token } = server;
		const browser = { origin: url, "x-herd-browser": "1" };
		const bearer = { authorization: "Bearer " + token };
		const post = (path, headers) => fetch(url + "/api/browser/" + path, { method: "POST", headers });
		expect((await fetch(url)).headers.has("set-cookie")).toBe(false);
		expect((await (await fetch(url + "/api/health")).json()).localAccess).not.toBe(true);
		expect((await post("pair", bearer)).status).toBe(404);
		expect((await post("login", { ...browser, "x-herd-pair": "123456" })).status).toBe(401);
		expect((await post("login", { ...browser, ...bearer, origin: "https://example.test" })).status).toBe(403);
		const response = await post("login", { ...browser, ...bearer, "x-herd-remember": "1" });
		expect(response.status).toBe(200);
		const set = response.headers.get("set-cookie");
		expect(set).toContain("Max-Age=2592000");
		expect(set).toContain("HttpOnly");
		expect(set).toContain("SameSite=Strict");
		expect(set).not.toContain(token);
		const headers = { ...browser, cookie: set.split(";")[0] };
		const api = () => fetch(url + "/api/bootstrap", { headers });
		expect((await api()).status).toBe(200);
		expect((await post("logout", headers)).status).toBe(200);
		expect((await api()).status).toBe(401);
		expect((await post("login", { ...browser, ...bearer })).headers.get("set-cookie")).not.toContain("Max-Age");
	}, { remoteOnly: true }));
});

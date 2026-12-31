import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCloudAccess } from "../../src/ui/runtime/cloud-access.mjs";
import { createLanAccess } from "../../src/ui/runtime/lan-access.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";

// Model the LAN on a loopback alias. The OS chooses 127.0.0.1 for fetch;
// binding a client to the listener address models the manager's own browser.
const address = "127.0.0.2";
const poll = "/socket.io/?EIO=4&transport=polling";
const browser = { "X-Herd-Browser": "1" };
const cookieOf = response => response.headers.get("set-cookie")?.split(";")[0];

async function isolated(run) {
	const directory = await mkdtemp(join(tmpdir(), "herd-lan-login-"));
	let manager;
	try {
		await writeFile(join(directory, "index.html"), "<title>LAN login</title>");
		const lan = createLanAccess({ interfaces: () => [{ address, cidr: `${address}/8` }] });
		const cloud = createCloudAccess({ env: { HERD_CLOUD_URL: "https://127.0.0.1:1" } });
		manager = await createManagerServer({ lan, cloud, token: crypto.randomUUID(), preferredPort: 0, staticDir: directory, idleTimeoutMs: null });
		const origin = `http://${address}:${manager.port}`;
		const localLogin = await fetch(manager.url + "/api/browser/login", {
			method: "POST", headers: { ...browser, origin: manager.url, "X-Herd-Pin": manager.issueTrayPin() },
		});
		const local = { ...browser, cookie: cookieOf(localLogin) };
		const status = async () => (await fetch(manager.url + "/api/cloud", { headers: local })).json();
		const state = await status();
		expect(state).toMatchObject({ state: "off", enabled: false, lan: { urls: [origin] } });
		const { pin } = state.lan;
		expect(pin).toMatch(/^\d{9}$/);
		const visit = (path, headers = {}, body) => fetch(origin + path, {
			headers, body, method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(2500),
		});
		const login = (value, extra) => visit("/api/browser/login", { ...browser, origin, "X-Herd-Pin": value, ...extra }, "");
		await run({ origin, pin, login, visit, local, manager });
		expect(await status()).toMatchObject({ state: "off", enabled: false, lan: { pin } });
	} finally {
		await manager?.close();
		await rm(directory, { recursive: true, force: true });
	}
}

// fetch has no localAddress option. Use a real socket rather than passing
// forwarded IP headers to simulate a different peer on the same subnet.
function fromPeer(localAddress, port, path, headers = {}) {
	return new Promise((resolve, reject) => {
		const socket = connect({ host: address, port, localAddress });
		let raw = "";
		socket.setTimeout(2500, () => socket.destroy(new Error("LAN client timed out")));
		socket.on("error", reject);
		socket.on("connect", () => {
			const lines = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
			socket.write([`${path.endsWith("/login") ? "POST" : "GET"} ${path} HTTP/1.1`, `Host: ${address}:${port}`,
				"Connection: close", "Content-Length: 0", ...lines, "", ""].join("\r\n"));
		});
		socket.on("data", bytes => {
			raw += bytes.toString();
			if (!raw.includes("\r\n\r\n")) return;
			socket.destroy();
			const head = raw.split("\r\n\r\n")[0];
			resolve({ status: Number(head.split(" ")[1]), cookie: head.match(/^set-cookie: ([^;]+)/im)?.[1] });
		});
	});
}

test("same interface URL: all peers including the host require a PIN", () => isolated(async ({ manager, visit, local, pin }) => {
	const page = await visit("/");
	expect(await page.text()).toContain("LAN login");
	expect(cookieOf(page)).toBeUndefined();
	const health = await (await visit("/api/health")).json();
	expect(health.lanAccess).toBe(true);
	expect(health.localAccess).not.toBe(true);
	expect(JSON.stringify(health)).not.toContain(pin);
	const own = await fromPeer(address, manager.port, "/");
	expect(own.status).toBe(200);
	expect(own.cookie).toBeUndefined();
	for (const path of ["/api/bootstrap", "/api/cloud"]) {
		expect([401, 403, 404]).toContain((await fromPeer(address, manager.port, path, browser)).status);
		for (const guest of [local, browser]) expect([401, 403, 404]).toContain((await visit(path, guest)).status);
	}
}));

test("LAN PIN creates independent browser sessions with polling but no agent or cloud authority", () => isolated(async ({ manager, login, origin, pin, visit }) => {
	for (const [value, extra] of [[pin.slice(0, 6)], [pin, { origin: "https://other.invalid" }], [pin, { "X-Herd-Browser": "0" }]]) {
		const refused = await login(value, extra);
		expect([400, 401, 403]).toContain(refused.status);
		expect(cookieOf(refused)).toBeUndefined();
	}
	const authorized = await login(pin);
	expect(authorized.status).toBe(200);
	const set = authorized.headers.get("set-cookie");
	expect(set).toStartWith(`herd_lan_${manager.port}=`);
	expect(set).toContain("HttpOnly");
	expect(set).toContain("SameSite=Strict");
	expect(set).not.toMatch(/;\s*(?:Domain=|Secure|Max-Age=)/i);
	const first = { ...browser, cookie: cookieOf(authorized) };
	const second = { ...browser, cookie: cookieOf(await login(pin)) };
	expect(first.cookie).not.toBe(second.cookie);
	for (const headers of [first, second]) expect((await visit("/api/bootstrap", headers)).status).toBe(200);
	expect((await fetch(manager.url + "/api/bootstrap", { headers: first })).status).toBe(401);
	for (const path of ["/api/cloud", poll.replace("socket.io", "agent")]) {
		const response = await visit(path, first);
		expect([401, 403, 404]).toContain(response.status);
		expect(await response.text()).not.toContain(pin);
	}
	const toggle = await visit("/api/cloud", { ...first, origin, "content-type": "application/json" }, '{"enabled":true}');
	expect([401, 403, 404]).toContain(toggle.status);
	const opening = await visit(poll, first);
	expect(opening.status).toBe(200);
	const { sid, upgrades } = JSON.parse((await opening.text()).slice(1));
	expect(upgrades).toEqual([]);
	const active = poll + "&sid=" + sid;
	expect((await visit(active, { ...second, origin }, "40")).status).toBe(400);
	expect((await visit(active, { ...first, origin }, "40")).status).toBe(200);
	expect(await (await visit(active, first)).text()).toMatch(/(?:^|\x1e)40\{/);
	expect((await visit("/api/browser/logout", { ...first, origin }, "")).status).toBe(200);
	expect((await visit(active, first)).status).toBe(401);
	expect((await visit("/api/bootstrap", first)).status).toBe(401);
	expect((await visit("/api/bootstrap", second)).status).toBe(200);
}));

test("LAN PIN failure budget is per source; accepted browsers continue polling", () => isolated(async ({ manager, login, pin, origin, visit }) => {
	const cookie = cookieOf(await login(pin));
	const wrong = pin === "111111111" ? "222222222" : "111111111";
	for (let i = 0; i < 12; i++) {
		const response = await login(wrong);
		expect(response.status).toBe(401);
		expect(cookieOf(response)).toBeUndefined();
	}
	const limited = await login(pin);
	expect(limited.status).toBe(429);
	expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
	expect(cookieOf(limited)).toBeUndefined();
	expect((await visit(poll, { ...browser, cookie })).status).toBe(200);
	const other = await fromPeer("127.0.0.3", manager.port, "/api/browser/login", { ...browser, origin, "X-Herd-Pin": pin });
	expect(other.status).toBe(200);
	expect(other.cookie).toStartWith(`herd_lan_${manager.port}=`);
}));

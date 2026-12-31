import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openBrowserSessions } from "../../src/ui/runtime/remembered-browsers.mjs";
import { io } from "socket.io-client";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { MAX_BROWSER_SESSIONS, REMEMBER_SECONDS } from "../../src/ui/station/browser-sessions.mjs";

const managerUrl = "http://127.0.0.1:37421";
const host = "workbench.test";
const folders = [];
function fixture() {
	const directory = mkdtempSync(join(tmpdir(), "herd-remember-"));
	folders.push(directory);
	return { directory, managerUrl };
}

afterEach(() => {
	for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("remembered browsers", () => {
	test("only remembered sessions survive a new manager, with the original host and absolute expiry", () => {
		let time = Date.now();
		const options = { ...fixture(), now: () => time };
		const first = openBrowserSessions(options);
		const remembered = first.open(host, true);
		const temporary = first.open(host, false);
		expect(first.valid(temporary, "other.test")).toBe(false);
		expect(first.valid(temporary, host)).toBe(true);
		first.syncCloud({ enabled: true, state: "online", url: "https://" + host });
		const phone = first.loginPhone(host, first.phoneInvitation().phonePin).id;
		const local = first.loginPair("loopback", first.issueTrayPin(), host).id;
		expect(first.valid(local, host)).toBe(true);
		first.close();

		const files = readdirSync(options.directory);
		expect(files).toHaveLength(1);
		const path = join(options.directory, files[0]);
		if (process.getuid) expect(statSync(path).mode & 0o777).toBe(0o600);
		const bytes = readFileSync(path);
		for (const value of [remembered, temporary, phone, local]) expect(bytes.includes(value)).toBe(false);

		const second = openBrowserSessions(options);
		try {
			expect(second.valid(local, host)).toBe(false);
			expect(second.valid(phone, host)).toBe(false);
			expect(second.valid(temporary, host)).toBe(false);
			time += REMEMBER_SECONDS * 1000 - 1;
			expect(second.valid(remembered, "other.test")).toBe(false);
			expect(second.valid(remembered, host)).toBe(true);
			time++;
			expect(second.valid(remembered, host)).toBe(false);
			second.expire();
		} finally {
			second.close();
		}
	});

	test("logout across concurrent releases closes a socket and rollback cannot restore the login", () => {
		const options = fixture();
		const old = openBrowserSessions(options);
		const current = openBrowserSessions(options);
		const id = old.open(host, true);
		let closeCode;
		old.attach(id, { close(code) { closeCode = code; } });
		try {
			expect(current.valid(id, host)).toBe(true);
			current.revoke(id);
			old.expire();
			expect(closeCode).toBe(4401);
			expect(old.valid(id, host)).toBe(false);
		} finally {
			old.close();
			current.close();
		}
		const rollback = openBrowserSessions(options);
		try {
			expect(rollback.valid(id, host)).toBe(false);
		} finally {
			rollback.close();
		}
	});

	test("separate endpoints and explicit manager tokens have separate browser access", () => {
		const options = { ...fixture(), configuredToken: crypto.randomUUID() };
		const first = openBrowserSessions(options);
		const id = first.open(host, true);
		first.close();
		for (const override of [{ managerUrl: "http://127.0.0.1:37422" }, { configuredToken: crypto.randomUUID() }]) {
			const other = openBrowserSessions({ ...options, ...override });
			try {
				expect(other.valid(id, host)).toBe(false);
			} finally {
				other.close();
			}
		}
	});

	test("limits remembered devices across restarts and fails closed on unsafe permissions", () => {
		const options = fixture();
		const first = openBrowserSessions(options);
		const oldest = first.open(host, true);
		first.close();
		const second = openBrowserSessions(options);
		try {
			for (let i = 0; i < MAX_BROWSER_SESSIONS; i++) second.open(host, true);
			expect(second.valid(oldest, host)).toBe(false);
		} finally {
			second.close();
		}
		if (process.getuid) {
			chmodSync(options.directory, 0o755);
			expect(() => openBrowserSessions(options)).toThrow(/权限/);
		}
	});

	test("same browser can reconnect after a release with a fresh local agent token, then sign out", async () => {
		const options = fixture();
		async function start(port) {
			const sessions = openBrowserSessions(options);
			return createManagerServer({
				preferredPort: port, sessions, token: crypto.randomUUID(), idleTimeoutMs: null,
				onClose: () => sessions.close(),
			});
		}
		let server = await start(0);
		const origin = server.url;
		const browser = { origin, "x-herd-browser": "1", "x-forwarded-for": "192.0.2.1" };
		const api = (cookie) => fetch(origin + "/api/bootstrap", { headers: { ...browser, cookie } });
		const login = async (remember) => {
			const res = await fetch(origin + "/api/browser/login", {
				method: "POST",
				headers: { ...browser, authorization: "Bearer " + server.token, "x-herd-remember": remember },
			});
			expect(res.status).toBe(200);
			return res.headers.get("set-cookie").split(";")[0];
		};
		try {
			const cookie = await login("1");
			const temporary = await login("0");
			const port = server.port;
			await server.close();
			server = await start(port);
			expect((await api(cookie)).status).toBe(200);
			expect((await api(temporary)).status).toBe(401);
			const ws = io(origin, { transports: ["polling"], upgrade: false, reconnection: false, forceNew: true, extraHeaders: { ...browser, cookie } });
			await new Promise((resolve, reject) => ws.once("connect", resolve).once("connect_error", reject));
			const closed = new Promise(resolve => ws.once("disconnect", resolve));
			const logout = await fetch(origin + "/api/browser/logout", { method: "POST", headers: { ...browser, cookie } });
			expect(logout.status).toBe(200);
			// An outstanding poll receives CLOSE; a new one is rejected with HTTP 401.
			await closed;
			expect(ws.connected).toBe(false);
			expect((await api(cookie)).status).toBe(401);
			await server.close();
			server = await start(port);
			expect((await api(cookie)).status).toBe(401);
		} finally {
			await server.close();
		}
	});
});

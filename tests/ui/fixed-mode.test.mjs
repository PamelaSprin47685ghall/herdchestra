// Fixed mode: one persistent identity keeps the public code and the pairing
// PIN unchanged across restarts, so an unattended manager stays reachable.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFixedIdentity } from "../../src/ui/runtime/fixed-identity.mjs";
import { createBrowserSessions } from "../../src/ui/station/browser-sessions.mjs";
import { browserAuth } from "../../src/ui/runtime/browser-auth.mjs";
import { createCloudAccess } from "../../src/ui/runtime/cloud-access.mjs";
import { openBrowserSessions } from "../../src/ui/runtime/remembered-browsers.mjs";
import { runManagerMain } from "../../src/ui/runtime/manager-main.mjs";

const folders = [];
function folder() {
	const directory = mkdtempSync(join(tmpdir(), "herd-fixed-"));
	folders.push(directory);
	return directory;
}
afterEach(() => {
	for (const dir of folders.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PIN = "246813579";
const hostA = "123456789.herd.kw92.cyou";
const hostB = "987654321.herd.kw92.cyou";
const online = host => ({ enabled: true, state: "online", url: "https://" + host });
const off = { enabled: false, state: "off" };
const lanUrls = ["http://192.168.1.2:37421"];
const validSecret = "A".repeat(43);

describe("loadFixedIdentity", () => {
	test("creates a private identity once and returns it unchanged afterwards", async () => {
		const directory = join(folder(), "nested", "herd-omp-ui");
		const first = await loadFixedIdentity(directory);
		expect(first.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(first.pin).toMatch(/^[1-9]\d{8}$/);
		const path = join(directory, "fixed.json");
		if (process.getuid) {
			expect(statSync(path).mode & 0o777).toBe(0o600);
			expect(statSync(directory).mode & 0o777).toBe(0o700);
		}
		expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject(first);
		const bytes = readFileSync(path);
		const second = await loadFixedIdentity(directory);
		expect(second).toEqual(first);
		expect(readFileSync(path).equals(bytes)).toBe(true);
	});

	test("two racing starts converge on one identity", async () => {
		const directory = folder();
		for (let round = 0; round < 5; round++) {
			const dir = join(directory, String(round));
			const results = await Promise.all([loadFixedIdentity(dir), loadFixedIdentity(dir), loadFixedIdentity(dir)]);
			expect(results[1]).toEqual(results[0]);
			expect(results[2]).toEqual(results[0]);
			expect(await loadFixedIdentity(dir)).toEqual(results[0]);
		}
	});

	test("two separate directories get different identities", async () => {
		const [a, b] = await Promise.all([loadFixedIdentity(folder()), loadFixedIdentity(folder())]);
		expect(a.secret).not.toBe(b.secret);
	});

	// A rewrite would silently change the public code; the manager must stop instead.
	test.each([
		["bad JSON", "{not json"],
		["empty file", ""],
		["short secret", JSON.stringify({ secret: "A".repeat(42), pin: PIN })],
		["secret with illegal character", JSON.stringify({ secret: "A".repeat(42) + "+", pin: PIN })],
		["8-digit pin", JSON.stringify({ secret: validSecret, pin: "12345678" })],
		["leading-zero pin", JSON.stringify({ secret: validSecret, pin: "012345678" })],
		["10-digit pin", JSON.stringify({ secret: validSecret, pin: "1234567890" })],
		["missing pin", JSON.stringify({ secret: validSecret })],
		["missing secret", JSON.stringify({ pin: PIN })],
		["JSON array", "[]"],
	])("malformed file (%s) throws naming the path and is never overwritten", async (_label, content) => {
		const directory = folder();
		const path = join(directory, "fixed.json");
		writeFileSync(path, content, { mode: 0o600 });
		const before = readFileSync(path);
		let error;
		try { await loadFixedIdentity(directory); } catch (e) { error = e; }
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toContain(path);
		expect(readFileSync(path).equals(before)).toBe(true);
	});

	test("a valid file written by hand is accepted verbatim", async () => {
		const directory = folder();
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "fixed.json"), JSON.stringify({ secret: validSecret, pin: PIN }), { mode: 0o600 });
		expect(await loadFixedIdentity(directory)).toEqual({ secret: validSecret, pin: PIN });
	});
});

describe("fixed PIN browser sessions", () => {
	test("exposes whether the PIN is fixed", () => {
		expect(createBrowserSessions({ fixedPin: PIN }).fixed).toBe(true);
		expect(createBrowserSessions().fixed).toBe(false);
	});

	test("the PIN survives LAN toggles, cloud reconnects to other hosts, renew requests and time", () => {
		let time = 0;
		const s = createBrowserSessions({ now: () => time, fixedPin: PIN });
		const steps = [
			["start", () => {}],
			["closeLan", () => s.closeLan()],
			["online A", () => s.syncCloud(online(hostA))],
			["issuePhonePin", () => s.issuePhonePin()],
			["121 s later", () => { time += 121_000; }],
			["online B", () => s.syncCloud(online(hostB))],
			["off", () => s.syncCloud(off)],
			["online A again", () => s.syncCloud(online(hostA))],
			["closeLan while online", () => s.closeLan()],
			["one day later", () => { time += 86_400_000; }],
		];
		for (const [label, act] of steps) {
			act();
			expect(s.lanDetails(lanUrls).pin, label).toBe(PIN);
		}
	});

	test("phone invitation always shows the fixed PIN while online and disappears when offline", () => {
		let time = 0;
		const s = createBrowserSessions({ now: () => time, fixedPin: PIN });
		expect(s.phoneInvitation()).toBeUndefined();
		s.syncCloud(online(hostA));
		const expected = { phonePin: PIN, phoneLink: `https://${hostA}/#pair=${PIN}` };
		expect(s.phoneInvitation()).toEqual(expected);
		time += 121_000;
		expect(s.phoneInvitation()).toEqual(expected);
		s.issuePhonePin();
		expect(s.phoneInvitation()).toEqual(expected);
		s.syncCloud(online(hostB));
		expect(s.phoneInvitation()).toEqual({ phonePin: PIN, phoneLink: `https://${hostB}/#pair=${PIN}` });
		s.syncCloud(off);
		expect(s.phoneInvitation()).toBeUndefined();
	});

	test("the fixed PIN signs in several phones, LAN peers and loopback pairs repeatedly", () => {
		const s = createBrowserSessions({ fixedPin: PIN });
		s.syncCloud(online(hostA));
		const ids = new Set();
		for (let i = 0; i < 3; i++) {
			const phone = s.loginPhone(hostA, PIN);
			expect(phone.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(s.scope(phone.id)).toBe("phone");
			ids.add(phone.id);
			const lan = s.loginLan("192.168.1.9", PIN, "192.168.1.2:37421");
			expect(s.scope(lan.id)).toBe("lan");
			ids.add(lan.id);
			const pair = s.loginPair("loopback", PIN, "127.0.0.1:37421");
			expect(s.scope(pair.id)).toBe("pair");
			ids.add(pair.id);
		}
		expect(ids.size).toBe(9);
		for (const id of ids) expect(s.metadata(id)).toBeTruthy();
		expect(s.phoneInvitation()?.phonePin).toBe(PIN);
	});

	test("wrong host or offline cloud gives no phone login, as an empty object", () => {
		const s = createBrowserSessions({ fixedPin: PIN });
		expect(s.loginPhone(hostA, PIN)).toEqual({});
		s.syncCloud(online(hostA));
		expect(s.loginPhone(hostB, PIN)).toEqual({});
		expect(s.loginPhone(hostA, "111111111")).toEqual({});
		expect(s.loginPhone(hostA, undefined)).toEqual({});
	});

	test("12 wrong phone guesses block even the right PIN for the window, then recover; LAN stays usable", () => {
		let time = 1_000_000;
		const s = createBrowserSessions({ now: () => time, fixedPin: PIN });
		s.syncCloud(online(hostA));
		for (let i = 0; i < 12; i++) expect(s.loginPhone(hostA, "111111111").id, `miss ${i}`).toBeUndefined();
		const blocked = s.loginPhone(hostA, PIN);
		expect(blocked.id).toBeUndefined();
		expect(blocked.retryAfterMs).toBeGreaterThan(0);
		expect(blocked.retryAfterMs).toBeLessThanOrEqual(60_000);
		// The phone budget is keyed "cloud"; a LAN peer has its own bucket.
		expect(s.loginLan("192.168.1.9", PIN, "192.168.1.2:37421").id).toBeTruthy();
		time += 60_000;
		expect(s.loginPhone(hostA, PIN).id).toBeTruthy();
	});

	test("route-label collision disables the fixed PIN everywhere while that host is published", () => {
		const collide = "123456789";
		const host = `${collide}.herd.kw92.cyou`;
		const s = createBrowserSessions({ fixedPin: collide });
		expect(s.lanDetails(lanUrls).pin).toBe(collide);
		expect(s.loginLan("192.168.1.9", collide, "192.168.1.2:37421").id).toBeTruthy();
		s.syncCloud(online(host));
		expect(s.phoneInvitation()).toBeUndefined();
		expect(s.lanDetails(lanUrls).pin).toBeUndefined();
		expect(s.lanDetails(lanUrls).urls).toEqual(lanUrls);
		expect(s.loginPhone(host, collide).id).toBeUndefined();
		expect(s.loginLan("192.168.1.8", collide, "192.168.1.2:37421").id).toBeUndefined();
		expect(s.loginPair("loopback", collide, "127.0.0.1:37421").id).toBeUndefined();
		// The one-time tray PIN is still a way in.
		expect(s.loginPair("loopback", s.issueTrayPin(), "127.0.0.1:37421").id).toBeTruthy();
	});

	test("closeLan and a cloud host change still revoke LAN and phone sessions without changing the PIN", () => {
		const s = createBrowserSessions({ fixedPin: PIN });
		s.syncCloud(online(hostA));
		const lan = s.loginLan("192.168.1.9", PIN, "lan.host").id;
		const phone = s.loginPhone(hostA, PIN).id;
		s.closeLan();
		expect(s.valid(lan, "lan.host")).toBe(false);
		expect(s.valid(phone, hostA)).toBe(true);
		s.syncCloud(online(hostB));
		expect(s.valid(phone, hostA)).toBe(false);
		expect(s.lanDetails(lanUrls).pin).toBe(PIN);
	});
});

describe("one-time phone PIN uses the object contract", () => {
	test("success returns { id }, failure returns {}", () => {
		let time = 0;
		const s = createBrowserSessions({ now: () => time });
		expect(s.fixed).toBe(false);
		s.syncCloud(online(hostA));
		const pin = s.phoneInvitation().phonePin;
		expect(pin).not.toBe(s.lanDetails(lanUrls).pin);
		expect(s.loginPhone(hostB, pin)).toEqual({});
		const first = s.loginPhone(hostA, pin);
		expect(Object.keys(first)).toEqual(["id"]);
		expect(s.valid(first.id, hostA)).toBe(true);
		expect(s.loginPhone(hostA, pin)).toEqual({});
		s.issuePhonePin();
		const next = s.phoneInvitation().phonePin;
		for (let i = 0; i < 5; i++) expect(s.loginPhone(hostA, "wrong").id).toBeUndefined();
		expect(s.loginPhone(hostA, next).id).toBeUndefined();
		s.issuePhonePin();
		const late = s.phoneInvitation().phonePin;
		time += 120_000;
		expect(s.loginPhone(hostA, late).id).toBeUndefined();
	});

	test("the LAN PIN still rotates without a fixed PIN", () => {
		const s = createBrowserSessions();
		const before = s.lanDetails(lanUrls).pin;
		s.closeLan();
		expect(s.lanDetails(lanUrls).pin).not.toBe(before);
	});
});

describe("HTTP surfaces", () => {
	function phoneLogin(sessions, pin, host = hostA) {
		const url = new URL(`http://${host}/api/browser/login`);
		const request = new Request(url, {
			method: "POST",
			headers: { origin: `https://${host}`, "x-herd-browser": "1", "x-herd-pin": pin },
		});
		return browserAuth(request, url, sessions, false, { phone: true }).response;
	}

	test("phone login maps success to 200, miss to 401, exhausted budget to 429 with retry-after", () => {
		let time = 1_000_000;
		const s = createBrowserSessions({ now: () => time, fixedPin: PIN });
		s.syncCloud(online(hostA));
		const ok = phoneLogin(s, PIN);
		expect(ok.status).toBe(200);
		expect(ok.headers.get("set-cookie")).toStartWith("__Host-herd_browser=");
		expect(phoneLogin(s, PIN).status).toBe(200);
		for (let i = 0; i < 12; i++) expect(phoneLogin(s, "111111111").status).toBe(401);
		const blocked = phoneLogin(s, PIN);
		expect(blocked.status).toBe(429);
		const retry = Number(blocked.headers.get("retry-after"));
		expect(retry).toBeGreaterThanOrEqual(1);
		expect(retry).toBeLessThanOrEqual(60);
		expect(blocked.headers.get("set-cookie")).toBeNull();
		time += 60_000;
		expect(phoneLogin(s, PIN).status).toBe(200);
	});

	test("one-time phone PIN over HTTP: 200 once, then 401", () => {
		const s = createBrowserSessions();
		s.syncCloud(online(hostA));
		const pin = s.phoneInvitation().phonePin;
		expect(phoneLogin(s, pin).status).toBe(200);
		expect(phoneLogin(s, pin).status).toBe(401);
	});

	test("cloud access replies carry fixed: true only for a fixed PIN", async () => {
		for (const [label, sessions, expected] of [
			["fixed", createBrowserSessions({ fixedPin: PIN }), true],
			["one-time", createBrowserSessions(), undefined],
		]) {
			const cloud = createCloudAccess({ env: {} });
			try {
				const request = new Request("http://127.0.0.1:37421/api/cloud", { headers: { "x-herd-browser": "1" } });
				const response = await cloud.handle(request, { bearer: "token", phonePairing: sessions, lanDetails: () => sessions.lanDetails([]) });
				expect(response.status, label).toBe(200);
				const body = await response.json();
				if (expected) expect(body.fixed, label).toBe(true);
				else expect(body.fixed, label).not.toBe(true);
			} finally {
				cloud.close();
			}
		}
	});

	test("remembered browser store passes the fixed PIN through", () => {
		const s = openBrowserSessions({ directory: folder(), managerUrl: "http://127.0.0.1:37421", fixedPin: PIN });
		try {
			expect(s.fixed).toBe(true);
			s.syncCloud(online(hostA));
			expect(s.phoneInvitation()).toEqual({ phonePin: PIN, phoneLink: `https://${hostA}/#pair=${PIN}` });
			expect(s.loginPhone(hostA, PIN).id).toBeTruthy();
			expect(s.lanDetails(lanUrls).pin).toBe(PIN);
		} finally {
			s.close();
		}
	});
});

// Preconditions fail before the manager writes a token, an identity or a port.
describe("manager --fixed preconditions", () => {
	const rows = [
		["with --ephemeral", ["--fixed", "--ephemeral"], { HERD_OMP_UI_PORT: "37421" }, /--ephemeral/],
		["without a port", ["--fixed"], {}, /HERD_OMP_UI_PORT/],
		["with port 0", ["--fixed"], { HERD_OMP_UI_PORT: "0" }, /HERD_OMP_UI_PORT/],
		["with URL port 0", ["--fixed"], { HERD_OMP_UI_URL: "http://127.0.0.1:0" }, /HERD_OMP_UI_PORT/],
		["on a remote manager URL", ["--fixed"], { HERD_OMP_UI_URL: "http://10.0.0.1:37421", HERD_OMP_UI_TOKEN: "t" }, /回环/],
	];
	for (const [label, argv, env, message] of rows) {
		test(`rejects ${label}`, async () => {
			await expect(runManagerMain(argv, env)).rejects.toThrow(message);
		});
	}
});

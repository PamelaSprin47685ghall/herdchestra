import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { wireCommands } from "../../src/ui/commands.mjs";
import { createCloudAccess } from "../../src/ui/runtime/cloud-access.mjs";
import { createLanAccess } from "../../src/ui/runtime/lan-access.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";

const relayMain = fileURLToPath(new URL("../../src/cloud/relay.mjs", import.meta.url));
const signerMain = fileURLToPath(new URL("../../src/cloud/signer.mjs", import.meta.url));
const host = "127.0.0.1";
const poll = "/socket.io/?EIO=4&transport=polling";
const browser = { "x-herd-browser": "1" };

function certificate(directory, name, san) {
	const cert = join(directory, name + ".crt");
	const key = join(directory, name + ".key");
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
		"-nodes", "-days", "1", "-subj", `/CN=${name}`, "-addext", `subjectAltName=${san}`,
		"-keyout", key, "-out", cert], { stdio: "pipe" });
	return { cert, key };
}

async function launch(args, env, ready) {
	const child = Bun.spawn([process.execPath, "--no-env-file", ...args], {
		env: { BUN_BE_BUN: "1", ...env },
		stdout: "pipe", stderr: "inherit",
	});
	const reader = child.stdout.getReader();
	try {
		let line = "";
		while (!line.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) throw new Error(`${args[0]} exited with code ${await child.exited}`);
			line += new TextDecoder().decode(value);
		}
		const match = line.match(ready);
		if (!match) throw new Error(`Unexpected startup message: ${line}`);
		return { match, async stop() { child.kill(); await child.exited; } };
	} catch (error) {
		child.kill();
		throw error;
	} finally {
		reader.releaseLock();
	}
}

async function relayProcess(directory, control, auth, controlPort = 0) {
	const { match: [, port, uplink], stop } = await launch([relayMain], {
		HERD_RELAY_HOST: host, HERD_RELAY_DIRECTORY: directory, HERD_RELAY_PORT: "0",
		HERD_RELAY_CONTROL_PORT: String(controlPort), HERD_RELAY_CERT: control.cert, HERD_RELAY_KEY: control.key,
		...auth,
	}, /TCP (\d+), uplink HTTPS (\d+)/);
	return { port, controlPort: uplink, stop };
}

async function checkPolling(visit, remote, origin) {
	const opening = await visit(poll, remote);
	expect(opening.status).toBe(200);
	const { sid, upgrades } = JSON.parse((await opening.text()).slice(1));
	expect(upgrades).toEqual([]);
	const active = poll + "&sid=" + sid;
	expect((await visit(active, { ...remote, origin }, "40")).status).toBe(200);
	expect(await (await visit(active, remote)).text()).toMatch(/(?:^|\x1e)40\{/);
}

async function waitForState(cloud, state) {
	const deadline = Date.now() + 12000;
	while (Date.now() < deadline) {
		const status = cloud.snapshot();
		if (status.state === state) return status;
		if (status.state === "error") throw new Error(status.message);
		await Bun.sleep(25);
	}
	throw new Error(`Expected ${state}, got ${cloud.snapshot().state}`);
}

function webCommand(manager) {
	let command;
	wireCommands({
		pi: { registerCommand(name, value) { if (name === "web") command = value; } },
		getStatus: () => ({ url: `${manager.url}/?token=${manager.token}` }),
	});
	return async (args = "") => {
		const notices = [];
		const message = await command.handler(args, { ui: { notify: text => notices.push(text) } });
		expect(notices).toContain(message);
		for (const text of notices) {
			expect(text).not.toContain(manager.token);
			expect(text).not.toMatch(/\?token=|配对码\s*\d{6}/);
		}
		return message;
	};
}

function linkPin(message, url) {
	const link = message.split("\n").find(line => line.startsWith(new URL(url).origin + "/#pair="));
	expect(link).toBeTruthy();
	return new URLSearchParams(new URL(link).hash.slice(1)).get("pair");
}

function checkPin(message, url) {
	expect(message).toContain(url);
	const pin = /PIN\s+(\d{9})\b/.exec(message)?.[1];
	expect(pin).toMatch(/^\d{9}$/);
	expect(pin).not.toBe(new URL(url).hostname.split(".")[0]);
	expect(linkPin(message, url)).toBe(pin);
	return pin;
}

async function pairPhone(visit, origin, pin) {
	const login = (code, source = origin) => visit("/api/browser/login", { ...browser, origin: source, "X-Herd-Pin": code }, "");
	expect((await visit("/api/bootstrap", browser)).status).toBe(401);
	expect((await login(pin, "https://other.invalid")).status).toBe(403);
	expect((await login(new URL(origin).hostname.split(".")[0])).status).toBe(401);
	const results = await Promise.all([login(pin), login(pin)]);
	expect(results.map(r => r.status).sort()).toEqual([200, 401]);
	expect(results.find(r => r.status === 401).headers.has("set-cookie")).toBe(false);
	return results.find(r => r.ok).headers.get("set-cookie");
}

test("only one-time pairing grants phone access, including polling, across relay restarts", async () => {
	const directory = await mkdtemp(join(tmpdir(), "herd-cloud-access-"));
	let relay, manager;
	try {
		const control = certificate(directory, "control", `IP:${host}`);
		const phone = certificate(directory, "phone", "DNS:*.herd.kw92.cyou");
		const ca = await readFile(phone.cert, "utf8");
		const secret = randomBytes(32).toString("base64url");
		relay = await relayProcess(directory, control, { HERD_CLOUD_TOKEN: secret });
		const cloud = createCloudAccess({ env: {
			PATH: await mkdtemp(join(directory, "bin-")), HERD_CLOUD_URL: `https://${host}:${relay.controlPort}`, HERD_CLOUD_TOKEN: secret,
			HERD_CLOUD_CERT: phone.cert, HERD_CLOUD_KEY: phone.key, NODE_EXTRA_CA_CERTS: control.cert,
		} });
		const token = crypto.randomUUID();
		await writeFile(join(directory, "index.html"), "<title>Workbench</title>");
		const lan = createLanAccess({ interfaces: () => [{ address: "127.0.0.2", cidr: "127.0.0.2/8" }] });
		manager = await createManagerServer({ lan, cloud, token, preferredPort: 0, staticDir: directory, idleTimeoutMs: null });
		const origin = manager.url;
		const web = webCommand(manager);
		const bearer = { authorization: `Bearer ${token}` };
		const set = (enabled, headers = bearer) => fetch(origin + "/api/cloud", {
			method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ enabled }),
		});
		const status = async () => (await fetch(origin + "/api/cloud", { headers: bearer })).json();
		const entry = await fetch(origin + "/api/browser/login", {
			method: "POST", headers: { ...browser, origin, "X-Herd-Pin": manager.issueTrayPin() },
		});
		const local = { ...browser, origin, cookie: entry.headers.get("set-cookie").split(";")[0] };
		expect(local.cookie).toStartWith(`herd_browser_${manager.port}=`);
		for (const headers of [{}, { ...local, origin: "https://unrelated.invalid" }, { ...local, "x-forwarded-for": "192.0.2.1" }]) {
			expect([401, 403]).toContain((await set(true, headers)).status);
		}
		const initial = await status();
		const lanUrl = `http://127.0.0.2:${manager.port}`;
		expect(initial).toMatchObject({ enabled: false, state: "off", lan: { urls: [lanUrl] } });
		const localInfo = await web("lan");
		expect(localInfo).toContain(lanUrl);
		expect(localInfo).toContain(initial.lan.pin);
		expect(cloud.snapshot().state).toBe("off");
		const onLan = (path, headers, body) => fetch(lanUrl + path, {
			headers, body, method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(3000),
		});
		const login = pin => onLan("/api/browser/login", { ...browser, origin: lanUrl, "X-Herd-Pin": pin }, "");
		async function lanSession(pin) {
			const response = await login(pin);
			expect(response.status).toBe(200);
			return { ...browser, cookie: response.headers.get("set-cookie").split(";")[0] };
		}
		const offline = await lanSession(initial.lan.pin);
		expect((await onLan("/api/bootstrap", offline)).status).toBe(200);
		const enabled = await set(true, local);
		expect(enabled.ok).toBe(true);
		expect((await enabled.json()).lan.urls).toEqual([lanUrl]);
		const { url } = await waitForState(cloud, "online");
		expect(url).toMatch(/^https:\/\/\d{9}\.herd\.kw92\.cyou\/?$/);
		const route = new URL(url).hostname.split(".")[0];
		const { lan: { pin }, phonePin } = await status();
		expect(phonePin).toMatch(/^\d{9}$/);
		expect(new Set([route, pin, phonePin]).size).toBe(3);
		const renew = async address => (await fetch(origin + "/api/cloud", {
			method: "POST", headers: { ...local, "content-type": "application/json" }, body: JSON.stringify({ renew: address }),
		})).json();
		expect((await renew("https://old.invalid")).phonePin).toBe(phonePin);
		const renewed = await renew(url);
		expect(renewed.phonePin).toMatch(/^\d{9}$/);
		expect(renewed.phonePin).not.toBe(phonePin);
		expect((await login(route)).status).toBe(401);
		expect((await login(phonePin)).status).toBe(401);
		expect(await status()).toMatchObject({ enabled: true, state: "online", url, lan: { pin } });
		expect((await onLan("/api/bootstrap", offline)).status).toBe(401);
		expect((await login(initial.lan.pin)).status).toBe(401);
		const tablet = await lanSession(pin);
		await checkPolling(onLan, tablet, lanUrl);
		const message = await web("wan");
		const code = checkPin(message, url);
		const fromLink = linkPin(message, url);
		expect((await status()).phoneLink).toBe(new URL(url).origin + "/#pair=" + fromLink);
		expect(code).not.toBe(renewed.phonePin);
		expect(code).not.toBe(pin);
		expect((await status()).phonePin).toBe(code);
		expect((await fetch(origin + "/api/browser/pair", { method: "POST", headers: bearer })).status).toBe(404);
		const { hostname, origin: publicOrigin } = new URL(url);
		const visit = (path, headers = {}, body) => fetch(`https://${host}:${relay.port}${path}`, {
			headers: { host: hostname, ...headers }, tls: { serverName: hostname, ca }, keepalive: false,
			method: body === undefined ? "GET" : "POST", body, signal: AbortSignal.timeout(3000),
		});
		const page = await visit("/");
		expect(await page.text()).toContain("Workbench");
		expect(page.headers.get("referrer-policy")).toBe("no-referrer");
		expect(page.headers.has("set-cookie")).toBe(false);
		expect((await visit("/index.html")).headers.has("set-cookie")).toBe(false);
		for (const invalid of [renewed.phonePin, pin]) {
			const denied = await visit("/api/browser/login", { ...browser, origin: publicOrigin, "X-Herd-Pin": invalid }, "");
			expect(denied.status).toBe(401);
		}
		const issued = await pairPhone(visit, publicOrigin, code);
		expect((await status()).phonePin).toBeUndefined();
		expect((await status()).phoneLink).toBeUndefined();
		expect((await visit("/api/browser/login", { ...browser, origin: publicOrigin, "X-Herd-Pin": fromLink }, "")).status).toBe(401);
		expect(issued).toMatch(/; Secure(?:;|$)/i);
		expect(issued).toContain("HttpOnly");
		expect(issued).not.toContain("Domain=");
		const cookie = issued.split(";")[0];
		const remote = { ...browser, cookie };
		expect((await visit("/api/bootstrap", tablet)).status).toBe(401);
		expect((await onLan("/api/bootstrap", remote)).status).toBe(401);
		expect((await (await visit("/api/health")).json()).localAccess).not.toBe(true);
		expect((await visit("/api/bootstrap", { ...browser, cookie: local.cookie })).status).toBe(401);
		const api = await visit("/api/bootstrap", remote);
		expect(api.status).toBe(200);
		expect(await api.json()).toMatchObject({ instances: [] });
		for (const headers of [browser, remote]) {
			expect((await fetch(origin + "/api/bootstrap", { headers })).status).toBe(401);
		}
		const wrong = await visit("/", { host: "unrelated.invalid" });
		expect(wrong.status).toBeGreaterThanOrEqual(400);
		expect(wrong.headers.has("set-cookie")).toBe(false);
		for (const path of ["/api/cloud", "/agent/?EIO=4&transport=polling"]) {
			expect((await visit(path, remote)).status).toBe(404);
		}
		await checkPolling(visit, remote, publicOrigin);
		await relay.stop();
		const reconnecting = await waitForState(cloud, "reconnecting");
		expect(reconnecting.url).toBeUndefined();
		expect((await status()).lan.pin).toBe(pin);
		expect(await web("lan")).toContain(pin);
		expect((await onLan("/api/bootstrap", tablet)).status).toBe(200);
		const offlineTablet = await lanSession(pin);
		relay = await relayProcess(directory, control, { HERD_CLOUD_TOKEN: secret }, relay.controlPort);
		expect((await waitForState(cloud, "online")).url).toBe(url);
		expect((await onLan("/api/bootstrap", tablet)).status).toBe(200);
		expect((await onLan("/api/bootstrap", offlineTablet)).status).toBe(200);
		expect((await visit("/api/bootstrap", remote)).status).toBe(200);
		expect((await status()).phonePin).toBeUndefined();
		const logout = await visit("/api/browser/logout", { ...remote, origin: publicOrigin }, "");
		expect(logout.status).toBe(200);
		expect((await visit("/")).headers.has("set-cookie")).toBe(false);
		expect((await visit("/api/bootstrap", remote)).status).toBe(401);
		expect(await web("wan off")).not.toContain(hostname);
		const closed = await status();
		expect(closed).toMatchObject({ state: "off", enabled: false });
		expect(closed.lan.pin).not.toBe(pin);
		expect(await renew(url)).toMatchObject({ state: "off", enabled: false });
		expect(await web("lan")).toContain(closed.lan.pin);
		expect((await login(pin)).status).toBe(401);
		for (const headers of [tablet, offlineTablet]) expect((await onLan(poll, headers)).status).toBe(401);
		const fresh = await lanSession(closed.lan.pin);
		expect((await onLan("/api/bootstrap", fresh)).status).toBe(200);
		await expect(visit("/")).rejects.toThrow();
		expect((await fetch(origin + "/api/bootstrap", { headers: local })).status).toBe(200);
		const first = await web("wan");
		const next = await status();
		expect(next.state).toBe("online");
		expect(next.url).not.toBe(url);
		expect(next.lan.pin).not.toBe(new URL(next.url).hostname.split(".")[0]);
		expect((await onLan("/api/bootstrap", fresh)).status).toBe(401);
		checkPin(first, next.url);
		checkPin(await web("wan"), next.url);
		await expect(visit("/")).rejects.toThrow();
		expect((await set(false, local)).ok).toBe(true);
		expect(cloud.snapshot().state).toBe("off");
	} finally {
		await manager?.close();
		await relay?.stop();
		await rm(directory, { recursive: true, force: true });
	}
}, 45000);

test("two empty profiles share only a public chain; new handshakes require the isolated signer", async () => {
	const directory = await mkdtemp(join(tmpdir(), "herd-keyless-"));
	const managers = [];
	let relay, signer;
	try {
		const control = certificate(directory, "control", `IP:${host}`);
		const phone = certificate(directory, "phone", "DNS:*.herd.kw92.cyou");
		const ca = await readFile(phone.cert, "utf8");
		const socket = join(directory, "sign.sock");
		signer = await launch([signerMain, socket, phone.cert, phone.key, "herd.kw92.cyou"], {}, /Herdchestra signer ready/);
		// Only the already-running signer can use this key, not the relay or either manager.
		await rm(phone.key);
		relay = await relayProcess(directory, control, { HERD_RELAY_SIGNER: socket, HERD_RELAY_CHAIN: phone.cert });
		async function account(label) {
			const home = await mkdtemp(join(directory, "home-"));
			const cloud = createCloudAccess({ env: {
				PATH: home, HOME: home, HERD_CLOUD_URL: `https://${host}:${relay.controlPort}`,
				NODE_EXTRA_CA_CERTS: control.cert,
			} });
			const staticDir = await mkdtemp(join(directory, "static-"));
			await writeFile(join(staticDir, "index.html"), `<title>${label}</title>`);
			const manager = await createManagerServer({ cloud, token: crypto.randomUUID(), preferredPort: 0, staticDir, idleTimeoutMs: null });
			managers.push(manager);
			const message = await webCommand(manager)("wan");
			const current = cloud.snapshot();
			expect(current.state).toBe("online");
			const code = checkPin(message, current.url);
			const { hostname, origin } = new URL(current.url);
			expect(hostname).toMatch(/^\d{9}\.herd\.kw92\.cyou$/);
			const visit = (path, headers = {}, body) => fetch(`https://${host}:${relay.port}${path}`, {
				headers: { host: hostname, ...headers }, tls: { serverName: hostname, ca },
				method: body === undefined ? "GET" : "POST", body, keepalive: false, signal: AbortSignal.timeout(8000),
			});
			const page = await visit("/");
			expect(await page.text()).toBe(`<title>${label}</title>`);
			expect(page.headers.has("set-cookie")).toBe(false);
			const fromLink = linkPin(message, current.url);
			const login = headers => visit("/api/browser/login", { ...browser, origin, ...headers }, "");
			expect((await login({ "X-Herd-Pair": fromLink })).status).toBe(401);
			const response = await login({ "X-Herd-Pin": fromLink });
			expect(response.status).toBe(200);
			expect((await login({ "X-Herd-Pin": code })).status).toBe(401);
			const issued = response.headers.get("set-cookie");
			expect(issued).toMatch(/^__Host-/);
			expect(issued).toMatch(/; Secure(?:;|$)/i);
			expect(issued).toMatch(/; Path=\/(?:;|$)/i);
			expect(issued).toContain("HttpOnly");
			expect(issued).not.toContain("Domain=");
			const remote = { ...browser, cookie: issued.split(";")[0] };
			return { cloud, origin, visit, remote, manager, home };
		}
		const [one, two] = await Promise.all([account("first"), account("second")]);
		expect(one.origin).not.toBe(two.origin);
		expect(one.remote.cookie).not.toBe(two.remote.cookie);
		await Promise.all([[one, two], [two, one]].map(async ([owner, other]) => {
			const response = await owner.visit("/api/bootstrap", owner.remote);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ instances: [] });
			expect((await owner.visit("/api/bootstrap", other.remote)).status).toBe(401);
			expect((await owner.visit("/api/bootstrap", browser)).status).toBe(401);
			await checkPolling(owner.visit, owner.remote, owner.origin);
			expect(await readdir(owner.home)).toEqual([]);
		}));
		one.cloud.setEnabled(false);
		await expect(one.visit("/api/health")).rejects.toThrow();
		expect((await two.visit("/api/bootstrap", two.remote)).status).toBe(200);
		await signer.stop();
		signer = null;
		// Distinguish a failed TLS handshake from a timeout or loss of the control channel.
		await expect(two.visit("/")).rejects.not.toMatchObject({ name: "TimeoutError" });
		expect(two.cloud.snapshot().state).toBe("online");
		expect((await fetch(two.manager.url + "/api/health")).status).toBe(200);
	} finally {
		await Promise.all(managers.map(manager => manager.close()));
		await relay?.stop();
		await signer?.stop();
		await rm(directory, { recursive: true, force: true });
	}
}, 35000);

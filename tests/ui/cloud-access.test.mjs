import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createCloudAccess } from "../../src/ui/runtime/cloud-access.mjs";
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

test("only the active PIN grants automatic phone access, including polling, across relay restarts", async () => {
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
		manager = await createManagerServer({ cloud, token, preferredPort: 0, staticDir: directory, idleTimeoutMs: null });
		const origin = manager.url;
		const bearer = { authorization: `Bearer ${token}` };
		const set = (enabled, headers = bearer) => fetch(origin + "/api/cloud", {
			method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ enabled }),
		});
		const status = async () => (await fetch(origin + "/api/cloud", { headers: bearer })).json();
		const login = await fetch(origin + "/api/browser/login", { method: "POST", headers: { ...browser, ...bearer, origin } });
		const local = { ...browser, origin, cookie: login.headers.get("set-cookie").split(";")[0] };
		for (const headers of [{}, { ...local, origin: "https://unrelated.invalid" }]) {
			expect([401, 403]).toContain((await set(true, headers)).status);
		}
		expect(await status()).toMatchObject({ enabled: false, state: "off" });
		expect((await set(true, local)).ok).toBe(true);
		const { url } = await waitForState(cloud, "online");
		expect(url).toMatch(/^https:\/\/\d{9}\.herd\.kw92\.cyou\/?$/);
		expect(await status()).toMatchObject({ enabled: true, state: "online", url });
		const { hostname, origin: publicOrigin } = new URL(url);
		const visit = (path, headers = {}, body) => fetch(`https://${host}:${relay.port}${path}`, {
			headers: { host: hostname, ...headers }, tls: { serverName: hostname, ca }, keepalive: false,
			method: body === undefined ? "GET" : "POST", body, signal: AbortSignal.timeout(3000),
		});
		const page = await visit("/");
		expect(await page.text()).toContain("Workbench");
		expect(page.headers.get("referrer-policy")).toBe("no-referrer");
		const issued = page.headers.get("set-cookie");
		expect(issued).toMatch(/; Secure(?:;|$)/i);
		expect(issued).toContain("HttpOnly");
		expect(issued).not.toContain("Domain=");
		const cookie = issued.split(";")[0];
		const remote = { ...browser, cookie };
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
		relay = await relayProcess(directory, control, { HERD_CLOUD_TOKEN: secret }, relay.controlPort);
		expect((await waitForState(cloud, "online")).url).toBe(url);
		expect((await visit("/")).status).toBe(200);
		expect((await set(false)).ok).toBe(true);
		expect(await status()).toMatchObject({ state: "off", enabled: false });
		await expect(visit("/")).rejects.toThrow();
		expect((await set(true)).ok).toBe(true);
		expect((await waitForState(cloud, "online")).url).not.toBe(url);
		await expect(visit("/")).rejects.toThrow();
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
			cloud.setEnabled(true);
			const { hostname, origin } = new URL((await waitForState(cloud, "online")).url);
			expect(hostname).toMatch(/^\d{9}\.herd\.kw92\.cyou$/);
			const visit = (path, headers = {}, body) => fetch(`https://${host}:${relay.port}${path}`, {
				headers: { host: hostname, ...headers }, tls: { serverName: hostname, ca },
				method: body === undefined ? "GET" : "POST", body, keepalive: false, signal: AbortSignal.timeout(8000),
			});
			const page = await visit("/");
			expect(await page.text()).toBe(`<title>${label}</title>`);
			const issued = page.headers.get("set-cookie");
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

// Same HERD_CLOUD_SECRET -> same nine-digit code across uplink restarts, through
// the real relay and the real uplink process in self-hosted (token) mode.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startRelay } from "../../src/cloud/relay.mjs";
import { createCloudAccess } from "../../src/ui/runtime/cloud-access.mjs";
import { createBrowserSessions } from "../../src/ui/station/browser-sessions.mjs";

const host = "127.0.0.1";
const domain = "herd.kw92.cyou";
const uplink = fileURLToPath(new URL("../../src/cloud/uplink.mjs", import.meta.url));
const secret = () => randomBytes(32).toString("base64url");

function certificate(directory, name, subject, san) {
	const key = join(directory, `${name}.key`);
	const cert = join(directory, `${name}.crt`);
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
		"-nodes", "-days", "1", "-subj", subject, "-addext", `subjectAltName=${san}`,
		"-keyout", key, "-out", cert], { stdio: "pipe" });
	return { key, cert };
}

let directory, relay, baseEnv;
beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "herd-uplink-secret-"));
	const control = certificate(directory, "control", "/CN=control", `IP:${host}`);
	const wildcard = certificate(directory, "wildcard", `/CN=*.${domain}`, `DNS:*.${domain}`);
	const token = secret();
	relay = await startRelay({
		host, port: 0, controlPort: 0, domain, token, directory: join(directory, "relay"),
		tls: { cert: readFileSync(control.cert), key: readFileSync(control.key) },
	});
	baseEnv = {
		PATH: process.env.PATH,
		HERD_CLOUD_URL: `https://${host}:${relay.controlPort}/`,
		HERD_CLOUD_DOMAIN: domain,
		HERD_CLOUD_TOKEN: token,
		HERD_CLOUD_CERT: wildcard.cert,
		HERD_CLOUD_KEY: wildcard.key,
		NODE_EXTRA_CA_CERTS: control.cert,
	};
});
afterAll(async () => {
	await relay?.close();
	rmSync(directory, { recursive: true, force: true });
});

// Run one uplink until its first terminal report, then close stdin.
async function runUplink(env, { timeoutMs = 8000 } = {}) {
	const target = createServer(socket => socket.destroy());
	target.listen(0, host);
	await once(target, "listening");
	const child = Bun.spawn([process.execPath, "--no-env-file", uplink, String(target.address().port)], {
		env: { ...env, BUN_BE_BUN: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
	});
	const reports = [];
	const decoder = new TextDecoder();
	let buffer = "";
	const timer = setTimeout(() => child.kill(), timeoutMs);
	try {
		for await (const chunk of child.stdout) {
			buffer += decoder.decode(chunk, { stream: true });
			let index;
			while ((index = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 1);
				if (line.trim()) reports.push(JSON.parse(line));
			}
			const last = reports.at(-1);
			if (last && (last.state === "online" || last.state === "error")) break;
		}
	} finally {
		clearTimeout(timer);
		child.stdin.end();
		child.kill();
		await child.exited;
		target.close();
	}
	return reports;
}

function codeOf(reports) {
	const online = reports.find(r => r.state === "online");
	expect(online, JSON.stringify(reports)).toBeTruthy();
	const match = /^https:\/\/(\d{9})\.herd\.kw92\.cyou$/.exec(online.url);
	expect(match, online.url).toBeTruthy();
	return match[1];
}

describe("uplink secret", () => {
	test("the same HERD_CLOUD_SECRET gets the same code after a restart; another secret gets another code", async () => {
		const fixed = secret();
		const first = codeOf(await runUplink({ ...baseEnv, HERD_CLOUD_SECRET: fixed }));
		const second = codeOf(await runUplink({ ...baseEnv, HERD_CLOUD_SECRET: fixed }));
		expect(second).toBe(first);
		const other = codeOf(await runUplink({ ...baseEnv, HERD_CLOUD_SECRET: secret() }));
		expect(other).not.toBe(first);
	}, 30_000);

	test("without HERD_CLOUD_SECRET every start gets a new code", async () => {
		const a = codeOf(await runUplink(baseEnv));
		const b = codeOf(await runUplink(baseEnv));
		expect(b).not.toBe(a);
	}, 30_000);

	test.each([
		["too short", "A".repeat(42)],
		["too long", "A".repeat(44)],
		["illegal character", "A".repeat(42) + "+"],
		["nine digits", "123456789"],
		["whitespace", " ".repeat(43)],
	])("an invalid HERD_CLOUD_SECRET (%s) reports an error without contacting the server", async (_label, value) => {
		let connections = 0;
		const server = createServer(socket => { connections++; socket.destroy(); });
		server.listen(0, host);
		await once(server, "listening");
		try {
			const reports = await runUplink({
				...baseEnv, HERD_CLOUD_URL: `https://${host}:${server.address().port}/`, HERD_CLOUD_SECRET: value,
			}, { timeoutMs: 4000 });
			expect(reports[0]?.state, JSON.stringify(reports)).toBe("error");
			expect(typeof reports[0].message).toBe("string");
			expect(reports.some(r => r.state === "online" || r.state === "reconnecting")).toBe(false);
			expect(connections).toBe(0);
		} finally {
			server.close();
		}
	}, 15_000);
});

describe("cloud access forwards its own secret", () => {
	async function cloudCode(env, secretValue) {
		const cloud = createCloudAccess({ env, secret: secretValue });
		cloud.bind(() => new Response(null, { status: 404 }), createBrowserSessions());
		try {
			const settled = new Promise(resolve => {
				const stop = cloud.subscribe(state => {
					if (state.state === "online" || state.state === "error") { stop(); resolve(state); }
				});
			});
			cloud.setEnabled(true);
			const state = await Promise.race([settled, Bun.sleep(8000).then(() => cloud.snapshot())]);
			expect(state.state, JSON.stringify(state)).toBe("online");
			return /^https:\/\/(\d{9})\./.exec(state.url)[1];
		} finally {
			cloud.close();
			await Bun.sleep(100);
		}
	}

	test("createCloudAccess({ secret }) keeps one code across activations and ignores HERD_CLOUD_SECRET in env", async () => {
		const mine = secret();
		const expected = codeOf(await runUplink({ ...baseEnv, HERD_CLOUD_SECRET: mine }));
		const decoy = { ...baseEnv, HERD_CLOUD_SECRET: secret() };
		expect(await cloudCode(decoy, mine)).toBe(expected);
		expect(await cloudCode(baseEnv, mine)).toBe(expected);
	}, 30_000);
});

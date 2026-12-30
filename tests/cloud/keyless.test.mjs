import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { request } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connect } from "node:tls";
import { fileURLToPath } from "node:url";
import { io } from "socket.io-client";
import { keylessEndpoint } from "../../src/cloud/keyless.mjs";
import { startRelay } from "../../src/cloud/relay.mjs";
import { bridge, VIDEO_TYPE } from "../../src/cloud/video.mjs";

const domain = "herd.kw92.cyou";
const host = "127.0.0.1";
const signerMain = fileURLToPath(new URL("../../src/cloud/signer.mjs", import.meta.url));
const secret = () => randomBytes(32).toString("base64url");

function certificate(directory, name, san) {
	const cert = join(directory, `${name}.crt`);
	const key = join(directory, `${name}.key`);
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
		"-nodes", "-days", "1", "-subj", `/CN=${name}`, "-addext", `subjectAltName=${san}`,
		"-keyout", key, "-out", cert], { stdio: "pipe" });
	return { cert, key };
}

test("only a claimed stream's owner can sign once; a live TLS connection survives rejected requests", { timeout: 15000 }, async t => {
	const directory = await mkdtemp(join(tmpdir(), "herd-keyless-"));
	const controls = [];
	let relay, signer;
	const target = createServer(socket => socket.pipe(socket));
	const aborter = new AbortController();
	t.after(async () => {
		aborter.abort();
		for (const socket of controls) socket.disconnect();
		await relay?.close();
		target.close();
		if (signer && signer.exitCode === null && signer.signalCode === null) {
			const closed = once(signer, "exit");
			signer.kill();
			await closed;
		}
		await rm(directory, { recursive: true, force: true });
	});
	const phone = certificate(directory, "phone", `DNS:*.${domain}`);
	const control = certificate(directory, "control", `IP:${host}`);
	const ca = await readFile(control.cert);
	const phoneCA = await readFile(phone.cert);
	const socketPath = join(directory, "sign.sock");
	signer = spawn(process.execPath, [signerMain, socketPath, phone.cert, phone.key, domain], {
		stdio: ["ignore", "pipe", "inherit"], env: { PATH: process.env.PATH, BUN_BE_BUN: "1" },
	});
	const [line] = await Promise.race([once(signer.stdout, "data"), once(signer, "exit")]);
	assert.match(String(line), /Herdchestra signer ready/);
	await rm(phone.key);
	const config = { host, directory, domain, port: 0, controlPort: 0, tls: { cert: ca, key: await readFile(control.key) } };
	for (const invalid of [{}, { signer: socketPath }, { chain: phone.cert }, { signer: socketPath, chain: phone.cert, token: secret() }]) {
		await assert.rejects(startRelay({ ...config, ...invalid }));
	}
	relay = await startRelay({ ...config, signer: socketPath, chain: phone.cert, creationLimit: 2 });
	const base = `https://${host}:${relay.controlPort}`;
	async function register(key) {
		const socket = io(base, { auth: { secret: key }, ca, transports: ["polling"], upgrade: false, forceNew: true, reconnection: false });
		controls.push(socket);
		return new Promise((resolve, reject) => {
			socket.once("connect_error", reject);
			socket.once("lease", lease => resolve({ ...lease, control: socket }));
		});
	}
	const key = secret();
	const first = await register(key);
	const other = await register(secret());
	await assert.rejects(register(secret()), /Rate limited/);
	const replaced = once(first.control, "disconnect");
	const owner = await register(key);
	await replaced;
	assert.equal(owner.code, first.code);
	assert.equal(new X509Certificate(owner.cert).fingerprint256, new X509Certificate(phoneCA).fingerprint256);
	assert.doesNotMatch(owner.cert, /PRIVATE KEY/);
	target.listen(0, host);
	await once(target, "listening");
	const accept = keylessEndpoint({ ...owner, signal: aborter.signal, targetPort: target.address().port });
	const sign = (socket, payload) => socket.timeout(5000).emitWithAck("sign", payload);
	for (const alpn of [["h2", "http/1.1"], undefined]) {
		const waiting = once(owner.control, "stream");
		const client = connect({ host, port: relay.port, servername: owner.hostname, ca: phoneCA, ALPNProtocols: alpn, signal: aborter.signal });
		client.on("error", () => {}); // cleanup may abort a still-open socket
		const secure = once(client, "secureConnect");
		const [{ id }] = await waiting;
		assert.deepEqual(await sign(owner.control, { id }), { signature: "" }, "unclaimed stream");
		const req = request(`${base}/live/${id}.ts`, {
			ca, agent: false, method: "POST", signal: aborter.signal,
			headers: { "content-type": VIDEO_TYPE, "transfer-encoding": "chunked", connection: "keep-alive" },
		});
		req.on("error", () => req.destroy());
		const response = once(req, "response");
		req.flushHeaders();
		const [res] = await response;
		assert.equal(res.statusCode, 200);
		assert.deepEqual(await sign(other.control, { id }), { signature: "" }, "other tenant");
		assert.deepEqual(await sign(owner.control, { id, hostname: other.hostname }), { signature: "" }, "caller-selected name");
		bridge(accept(id), res, req);
		await secure;
		assert.equal(client.getProtocol(), "TLSv1.3");
		assert.equal(client.alpnProtocol, alpn ? "http/1.1" : false);
		assert.equal(client.getPeerCertificate().fingerprint256, new X509Certificate(phoneCA).fingerprint256);
		assert.deepEqual(await sign(owner.control, { id }), { signature: "" }, "duplicate live authorization");
		const echoed = once(client, "data");
		client.write("still live");
		assert.equal(String((await echoed)[0]), "still live");
		client.destroy();
		req.destroy();
	}
});

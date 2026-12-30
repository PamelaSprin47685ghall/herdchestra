import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, copyFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { connect } from "node:tls";
import { openEndpoint } from "../../src/cloud/endpoint.mjs";

const hostname = "123456789.herd.kw92.cyou";
const wildcard = "*.herd.kw92.cyou";

async function certificate(t, name = wildcard, issuer = "original") {
	const directory = await mkdtemp(join(tmpdir(), "herd-endpoint-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const env = { HERD_CLOUD_CERT: join(directory, "chain.pem"), HERD_CLOUD_KEY: join(directory, "key.pem") };
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
		"-days", "1", "-subj", `/O=${issuer}/CN=${name}`, "-addext", "subjectAltName=DNS:" + name,
		"-keyout", env.HERD_CLOUD_KEY, "-out", env.HERD_CLOUD_CERT], { stdio: "ignore" });
	return env;
}

async function start(t, options, serve = socket => socket.pipe(socket)) {
	let connections = 0;
	const target = createServer(socket => {
		connections++;
		serve(socket);
	});
	target.listen(0, "127.0.0.1");
	await once(target, "listening");
	t.after(() => target.close());
	const endpoint = await openEndpoint({ hostname, targetPort: target.address().port, ...options });
	t.after(() => endpoint.close());
	await endpoint.ready;
	return { endpoint, connections: () => connections };
}

async function phone(port, ca, options = {}) {
	const client = connect({ port, host: "127.0.0.1", servername: hostname, ca, ...options });
	await once(client, "secureConnect");
	return client;
}

test("only a matching wildcard keypair enables the endpoint", async t => {
	const valid = await certificate(t);
	const other = await certificate(t, "*.other.invalid");
	const exact = await certificate(t, hostname);
	for (const env of [{}, other, exact, { ...valid, HERD_CLOUD_KEY: other.HERD_CLOUD_KEY }]) {
		const endpoint = await openEndpoint({ hostname, env, targetPort: 1 });
		await assert.rejects(endpoint.ready);
		assert.equal(endpoint.port(), undefined);
	}
});

test("reject missing SNI, wrong PIN with the same wildcard, and TLS 1.2 before connecting to the manager", async t => {
	const env = await certificate(t);
	const ca = await readFile(env.HERD_CLOUD_CERT);
	const { endpoint, connections } = await start(t, { env });
	for (const options of [{ servername: undefined }, { servername: '123456788.herd.kw92.cyou' }, { maxVersion: 'TLSv1.2' }]) {
		await assert.rejects(phone(endpoint.port(), ca, options));
	}
	assert.equal(connections(), 0);
	const client = await phone(endpoint.port(), ca);
	assert.equal(client.getProtocol(), 'TLSv1.3');
	client.write('payload');
	const [reply] = await once(client, 'data');
	assert.equal(reply.toString(), 'payload');
	assert.equal(connections(), 1);
	const ended = once(client, 'close');
	endpoint.close();
	await ended;
	assert.equal(endpoint.port(), undefined);
});

test("the target's final write drains through TLS before closing", { timeout: 5000 }, async t => {
	const env = await certificate(t);
	const payload = Buffer.alloc(2 ** 20, 42);
	const { endpoint } = await start(t, { env }, socket => socket.end(payload));
	const client = await phone(endpoint.port(), await readFile(env.HERD_CLOUD_CERT));
	const chunks = [];
	for await (const chunk of client) chunks.push(chunk);
	assert.ok(payload.equals(Buffer.concat(chunks)));
});

test("reload is atomic, keeps the old context on mismatched writes and closes on abort", { timeout: 5000 }, async t => {
	const env = await certificate(t);
	const replacement = await certificate(t, wildcard, "replacement");
	const ca = await Promise.all([env, replacement].map(e => readFile(e.HERD_CLOUD_CERT)));
	const controller = new AbortController();
	const { endpoint } = await start(t, { env, signal: controller.signal, reloadIntervalMs: 20 });
	const readFingerprint = async () => {
		const client = await phone(endpoint.port(), ca);
		const fingerprint = client.getPeerCertificate().fingerprint256;
		client.end();
		return fingerprint;
	};
	const original = await readFingerprint();
	await copyFile(replacement.HERD_CLOUD_CERT, env.HERD_CLOUD_CERT);
	await delay(35);
	assert.equal(await readFingerprint(), original);
	await copyFile(replacement.HERD_CLOUD_KEY, env.HERD_CLOUD_KEY);
	for (let remaining = 30; await readFingerprint() === original; remaining--) {
		assert.ok(remaining > 0, "new certificate was not published");
		await delay(20);
	}
	controller.abort();
	assert.equal(endpoint.port(), undefined);
});

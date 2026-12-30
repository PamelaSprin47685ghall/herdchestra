import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import tls from "node:tls";
import { io } from "socket.io-client";
import { startRelay } from "../../src/cloud/relay.mjs";
import { bridge, decodeVideo } from "../../src/cloud/video.mjs";

const host = "127.0.0.1";
const domain = "herd.kw92.cyou";
const secret = () => randomBytes(32).toString("base64url");

function certificate(directory, name, san) {
	const key = join(directory, `${name}.key`);
	const cert = join(directory, `${name}.crt`);
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
		"-nodes", "-days", "1", "-subj", `/CN=${name}`, "-addext", `subjectAltName=${san}`,
		"-keyout", key, "-out", cert], { stdio: "pipe" });
	return { key: readFileSync(key), cert: readFileSync(cert) };
}

async function setup(t, options = {}) {
	const directory = mkdtempSync(join(tmpdir(), "herd-relay-"));
	const control = certificate(directory, "control", `IP:${host}`);
	const token = secret();
	const relay = await startRelay({ host, port: 0, controlPort: 0, domain, tls: control, token, directory, ...options });
	const sockets = [];
	t.after(async () => {
		for (const socket of sockets) socket.disconnect();
		await relay.close();
		rmSync(directory, { recursive: true, force: true });
	});
	const url = `https://${host}:${relay.controlPort}`;
	function connect(key = secret(), password = token, options = {}) {
		const socket = io(url, {
			...options,
			transports: ["polling"], upgrade: false, ca: control.cert,
			auth: { secret: key, token: password }, reconnection: false, forceNew: true,
		});
		sockets.push(socket);
		return socket;
	}
	async function register(key, options) {
		const socket = connect(key, token, options);
		const lease = await new Promise((resolve, reject) => {
			socket.once("connect_error", reject);
			socket.once("lease", resolve);
		});
		assert.match(lease.code, /^\d{9}$/);
		assert.equal(lease.hostname, `${lease.code}.${domain}`);
		return { socket, ...lease };
	}
	function claim(id) {
		const req = https.request(`${url}/live/${id}.ts`, {
			agent: false, ca: control.cert, method: "POST",
			headers: { "content-type": "video/mp2t", "transfer-encoding": "chunked" },
		});
		req.on("error", () => {}); // The relay can reset an open upload on revocation.
		const response = once(req, "response").then(([res]) => res);
		req.flushHeaders();
		return { req, response };
	}
	return { relay, register, connect, claim, directory, url, ca: control.cert };
}

const next = (socket, event) => new Promise(resolve => socket.once(event, resolve));
const limit = { timeout: 8000 };

test("control offers only polling; the relay token and per-installation secret are distinct", limit, async t => {
	const { url, ca, connect, register } = await setup(t);
	const [res] = await once(https.get(`${url}/socket.io/?EIO=4&transport=polling`, { ca }), "response");
	assert.equal(res.statusCode, 200);
	const packet = await text(res);
	assert.equal(packet[0], "0");
	assert.deepEqual(JSON.parse(packet.slice(1)).upgrades, []);
	for (const socket of [connect(secret(), secret()), connect("123456789")]) {
		const outcome = await Promise.race([next(socket, "connect_error"), next(socket, "lease")]);
		assert.ok(outcome instanceof Error);
	}
	const first = await register();
	const second = await register();
	assert.notEqual(first.code, second.code);
});

function limited(error) {
	assert.equal(error.message, "Rate limited");
	assert.ok(Number.isFinite(error.data.retryAfterMs) && error.data.retryAfterMs > 0);
	return true;
}

test("only new PINs consume the source quota; denied keys do not become resumable", limit, async t => {
	const creationWindowMs = 600;
	const { register } = await setup(t, { creationLimit: 2, creationWindowMs });
	const key = secret();
	const first = await register(key);
	first.socket.disconnect();
	assert.equal((await register(key)).code, first.code);
	const second = await register();
	assert.notEqual(first.code, second.code);
	const denied = secret();
	for (const extraHeaders of [{}, { "X-Forwarded-For": "192.0.2.1", "X-Real-IP": "192.0.2.2", "CF-Connecting-IP": "192.0.2.3" }]) {
		await assert.rejects(register(denied, { extraHeaders }), limited);
	}
	assert.equal((await register(key)).code, first.code);
	await new Promise(resolve => setTimeout(resolve, creationWindowMs + 50));
	const fresh = await register(denied);
	assert.ok(![first.code, second.code].includes(fresh.code));
});

test("concurrent creation admits exactly the budget per real TCP source", limit, async t => {
	const { register } = await setup(t, { creationLimit: 2, creationWindowMs: 10000 });
	for (const localAddress of [host, "127.0.0.2"]) {
		const agent = new https.Agent({ localAddress });
		t.after(() => agent.destroy());
		const results = await Promise.allSettled(Array.from({ length: 3 }, () => register(secret(), { agent })));
		const codes = new Set(results.filter(r => r.status === "fulfilled").map(r => r.value.code));
		const rejected = results.filter(r => r.status === "rejected");
		assert.equal(codes.size, 2, localAddress);
		assert.equal(rejected.length, 1);
		limited(rejected[0].reason);
	}
});

test("two simultaneous HTTPS requests use two one-shot duplex streams and the daemon certificate", limit, async t => {
	const { relay, register, claim, directory } = await setup(t);
	const { socket, hostname } = await register();
	const local = certificate(directory, "phone", `DNS:*.${domain}`);
	const endpoint = https.createServer(local, async (req, res) => {
		const payload = await text(req);
		res.writeHead(200, { "content-type": "text/plain" });
		res.end(`${req.headers.host}${req.url}:${payload}`);
	});
	endpoint.listen(0, host);
	await once(endpoint, "listening");
	t.after(() => { endpoint.closeAllConnections(); endpoint.close(); });
	const ids = new Set();
	const { promise: failure, reject } = Promise.withResolvers();
	socket.on("stream", ({ id }) => {
		async function accept() {
			assert.ok(!ids.has(id));
			ids.add(id);
			const { req, response } = claim(id);
			const res = await response;
			assert.equal(res.statusCode, 200);
			assert.equal(res.httpVersion, "1.1");
			assert.equal(res.headers["content-type"], "video/mp2t");
			assert.equal(res.headers["transfer-encoding"], "chunked");
			bridge(net.connect(endpoint.address().port, host), res, req);
		}
		accept().catch(reject);
	});
	async function phone(path, payload) {
		const req = https.request({ host, port: relay.port, servername: hostname, ca: local.cert,
			agent: false, headers: { Host: hostname }, method: "POST", path });
		const response = once(req, "response");
		req.end(payload);
		const [res] = await response;
		assert.equal(res.statusCode, 200);
		assert.equal(await text(res), `${hostname}${path}:${payload}`);
	}
	await Promise.race([failure, Promise.all([phone("/one", "a".repeat(131073)), phone("/two", "b".repeat(65539))])]);
	assert.equal(ids.size, 2);
	const replay = claim([...ids][0]);
	replay.req.end();
	const denied = await replay.response;
	assert.equal(Math.floor(denied.statusCode / 100), 4);
	denied.resume();
});

function dial(port, servername) {
	const socket = tls.connect({ host, port, servername });
	socket.on("error", () => {}); // Expected EOF/reset before a TLS response.
	return new Promise(resolve => socket.once("close", resolve));
}

test("only exact pre-existing site names reach the legacy TLS listener, even during PIN cooldown", limit, async t => {
	const name = "ai.kw92.edu.kg";
	const directory = mkdtempSync(join(tmpdir(), "herd-legacy-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const identity = certificate(directory, "legacy", `DNS:${name}`);
	const legacy = https.createServer(identity, (req, res) => res.end(`${req.socket.servername}${req.url}`));
	let connections = 0;
	legacy.on("connection", () => connections++);
	legacy.listen(0, host);
	await once(legacy, "listening");
	t.after(() => { legacy.closeAllConnections(); legacy.close(); });
	const { relay, register } = await setup(t, { fallbackHosts: [name], fallbackPort: legacy.address().port, guessLimit: 1 });
	const { socket } = await register();
	const streams = [];
	socket.on("stream", stream => streams.push(stream));
	for (const servername of ["unlisted." + name, name + ".invalid", `000000000.${domain}`]) await dial(relay.port, servername);
	const [response] = await once(https.get({ host, port: relay.port, servername: name, ca: identity.cert,
		agent: false, headers: { Host: name }, path: "/existing" }), "response");
	assert.equal(await text(response), `${name}/existing`);
	assert.equal(connections, 1);
	assert.deepEqual(streams, []);
});

test("incorrect SNI never signals the daemon; lease replacement retires pending streams", limit, async t => {
	const { relay, register, claim } = await setup(t);
	const key = secret();
	const { socket, hostname, code } = await register(key);
	const seen = [];
	socket.on("stream", stream => seen.push(stream));
	for (const name of [undefined, `${hostname}.invalid`, `0${hostname}`, `${code}x${domain}`]) {
		await dial(relay.port, name);
	}
	assert.deepEqual(seen, []);
	const stream = next(socket, "stream");
	const closed = dial(relay.port, hostname);
	const { id } = await stream;
	const disconnected = next(socket, "disconnect");
	const replacement = await register(key);
	assert.equal(replacement.hostname, hostname);
	await Promise.all([closed, disconnected]);
	const stale = claim(id);
	stale.req.end();
	const res = await stale.response;
	assert.equal(Math.floor(res.statusCode / 100), 4);
	res.resume();
	const fresh = next(replacement.socket, "stream");
	const phoneClosed = dial(relay.port, hostname);
	assert.notEqual((await fresh).id, id);
	replacement.socket.disconnect();
	await phoneClosed;
});

test("ClientHello split across TLS records and TCP writes is forwarded byte for byte", limit, async t => {
	const { relay, register, claim } = await setup(t);
	const { hostname, socket } = await register();
	const capture = net.createServer();
	capture.listen(0, host);
	await once(capture, "listening");
	t.after(() => capture.close());
	const client = tls.connect({ host, port: capture.address().port, servername: hostname, ALPNProtocols: ["http/1.1"] });
	client.on("error", () => {});
	const [raw] = await once(capture, "connection");
	const chunks = [];
	let size = 0;
	for await (const chunk of raw) {
		chunks.push(chunk);
		size += chunk.length;
		if (size >= 5 && size >= 5 + Buffer.concat(chunks).readUInt16BE(3)) break;
	}
	client.destroy();
	const hello = Buffer.concat(chunks);
	const split = hello.indexOf(hostname) + 3;
	assert.ok(split > 5);
	const header = Buffer.from(hello.subarray(0, 5));
	header.writeUInt16BE(hello.length - split, 3);
	hello.writeUInt16BE(split - 5, 3);
	const stream = next(socket, "stream");
	const phone = net.connect(relay.port, host);
	t.after(() => phone.destroy());
	await once(phone, "connect");
	phone.setNoDelay();
	const parts = [hello.subarray(0, 2), hello.subarray(2, split), header, hello.subarray(split)];
	for (const part of parts) await new Promise(resolve => phone.write(part, resolve));
	const { id } = await stream;
	const { req, response } = claim(id);
	const res = await response;
	const expected = Buffer.concat(parts);
	const decoded = res.pipe(decodeVideo());
	const received = [];
	let bytes = 0;
	for await (const chunk of decoded) {
		received.push(chunk);
		bytes += chunk.length;
		if (bytes >= expected.length) break;
	}
	assert.deepEqual(Buffer.concat(received), expected);
	const closed = next(phone, "close");
	phone.on("error", () => {});
	socket.disconnect();
	await closed;
	req.destroy();
});

test("rapid PIN misses block even a real PIN temporarily, but valid connections do not spend the budget", limit, async t => {
	const guessWindowMs = 600;
	const { relay, register } = await setup(t, { guessLimit: 2, guessWindowMs });
	const { socket, hostname, code } = await register();
	const seen = [];
	socket.on("stream", ({ id }) => seen.push(id));
	async function valid() {
		const stream = next(socket, "stream");
		const phone = tls.connect({ host, port: relay.port, servername: hostname });
		phone.on("error", () => {});
		try { await stream; } finally { phone.destroy(); }
	}
	for (let i = 0; i < 3; i++) await valid();
	for (const offset of [1, 2]) {
		const miss = String((Number(code) + offset) % 1_000_000_000).padStart(9, "0");
		await dial(relay.port, `${miss}.${domain}`);
	}
	await dial(relay.port, hostname);
	assert.equal(seen.length, 3);
	await new Promise(resolve => setTimeout(resolve, guessWindowMs + 50));
	await valid();
	assert.equal(new Set(seen).size, 4);
});

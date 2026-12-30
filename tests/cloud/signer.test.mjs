import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes, verify, X509Certificate } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import test from "node:test";
import { build_certificate, build_extensions, build_hello, build_message } from "lemon-tls/wire";
import { build_cert_verify_tbs } from "lemon-tls/crypto";
import { startSigner } from "../../src/cloud/signer.mjs";

const domain = "herd.example.test";
const hostname = "123456789." + domain;
const base64 = bytes => Buffer.from(bytes).toString("base64");

async function pair(t, names = "DNS:*." + domain) {
	const dir = await mkdtemp(join(tmpdir(), "herd-sign-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const cert = join(dir, "cert"), key = join(dir, "key"), socket = join(dir, "sock");
	execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
		"-days", "1", "-subj", "/CN=fixture", "-addext", `subjectAltName=${names}`, "-keyout", key, "-out", cert], { stdio: "pipe" });
	return { cert, key, socket, leaf: new X509Certificate(await readFile(cert)) };
}

function flight({ sni = hostname, alpn, group = 29, clientGroup = group, version = 0x0304, suite = 0x1301,
	otherId = false, algorithm = 0x0403, extra = [], random = randomBytes(32) } = {}) {
	const session = randomBytes(32);
	const keyShare = id => ({ group: id, key_exchange: id === 29 ? randomBytes(32) : Buffer.concat([Buffer.of(4), randomBytes(64)]) });
	const clientHello = build_message(1, build_hello({
		kind: "client", random: randomBytes(32), session_id: session, cipher_suites: [0x1301, 0x1302],
		extensions: [
			{ type: "SERVER_NAME", value: sni }, { type: "SUPPORTED_VERSIONS", value: [0x0304, 0x0303] },
			{ type: "SUPPORTED_GROUPS", value: [29, 23] }, { type: "SIGNATURE_ALGORITHMS", value: [algorithm] },
			{ type: "KEY_SHARE", value: [keyShare(clientGroup)] }, ...(alpn ? [{ type: "ALPN", value: alpn }] : []),
		],
	}));
	const serverHello = build_message(2, build_hello({
		kind: "server", random, session_id: otherId ? randomBytes(32) : session, cipher_suite: suite,
		extensions: [{ type: "SUPPORTED_VERSIONS", value: version }, { type: "KEY_SHARE", value: keyShare(group) }, ...extra],
	}));
	return { hostname, clientHello: base64(clientHello), serverHello: base64(serverHello) };
}

function submit(socketPath, body) {
	const bytes = Buffer.from(JSON.stringify(body));
	return new Promise((resolve, reject) => {
		const req = request({ socketPath, path: "/sign", method: "POST", agent: false,
			headers: { "content-type": "application/json", "content-length": bytes.length } }, res => {
			buffer(res).then(data => resolve({ status: res.statusCode, data }), reject);
		});
		req.once("error", reject);
		req.end(bytes);
	});
}

const unix = { skip: process.platform === "win32", timeout: 5000 };

test("dedicated wildcard and matching key required before creating a signer socket", unix, async t => {
	const { cert, key, socket } = await pair(t);
	const other = await pair(t, `DNS:*.${domain},DNS:elsewhere.example.test`);
	for (const args of [[cert, other.key, domain], [other.cert, other.key, domain], [cert, key, "example.test"]]) {
		await assert.rejects(startSigner(socket, ...args));
	}
	await assert.rejects(stat(socket), { code: "ENOENT" });
});

test("only the exact TLS 1.3 server transcript verifies against a separately encoded client flight", unix, async t => {
	const { cert, key, socket, leaf } = await pair(t);
	const issuer = await startSigner(socket, cert, key, domain);
	try {
		assert.equal((await stat(socket)).mode & 0o777, 0o660);
		const certificate = build_message(11, build_certificate({ version: 0x0304, certs: [leaf.raw] }));
		for (const alpn of [undefined, ["h2", "http/1.1"]]) {
			const hello = flight({ alpn, group: alpn ? 23 : 29 });
			const { status, data } = await submit(socket, hello);
			assert.equal(status, 200);
			const ee = build_message(8, build_extensions([
				...(alpn ? [{ type: "ALPN", value: ["http/1.1"] }] : []),
				{ type: "SERVER_NAME", value: null }, { type: "SUPPORTED_GROUPS", value: [29, 23] },
			]));
			const transcript = Buffer.concat([Buffer.from(hello.clientHello, "base64"), Buffer.from(hello.serverHello, "base64"), ee, certificate]);
			const check = server => verify("sha256", build_cert_verify_tbs("sha256", server, transcript), leaf.publicKey, data);
			assert.equal(check(true), true);
			assert.equal(check(false), false);
			transcript[10] ^= 1;
			assert.equal(check(true), false);
		}
	} finally {
		await issuer.close();
	}
	await assert.rejects(stat(socket), { code: "ENOENT" });
});

test("incorrect routing and unnegotiated variants are not signing requests", unix, async t => {
	const { cert, key, socket } = await pair(t);
	const issuer = await startSigner(socket, cert, key, domain);
	try {
		const valid = flight();
		const hrr = Buffer.from("cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c", "hex");
		for (const [label, body] of [
			["unknown endpoint", { ...flight({ sni: "other." + domain }), hostname: "other." + domain }],
			["another lease", flight({ sni: "987654321." + domain })],
			["wrong session", flight({ otherId: true })], ["unsupported protocol", flight({ alpn: ["h2"] })],
			["wrong version", flight({ version: 0x0303 })], ["different key share", flight({ clientGroup: 23 })],
			["wrong suite", flight({ suite: 0x1302 })], ["no P-256 signature", flight({ algorithm: 0x0804 })],
			["HRR", flight({ random: hrr })], ["extended selection", flight({ extra: [{ type: 41, data: Buffer.of(0, 0) }] })],
			["extra input", { ...valid, digest: "untrusted" }], ["digest only", { digest: base64(randomBytes(32)) }],
			["invalid base64", { ...valid, serverHello: valid.serverHello + "=" }],
			["truncated hello", { ...valid, clientHello: valid.clientHello.slice(0, -4) }],
		]) {
			const response = await submit(socket, body);
			assert.equal(response.status, 400, label);
			assert.equal(response.data.length, 0, label);
		}
		assert.equal((await submit(socket, { payload: "a".repeat(96 * 1024) })).status, 413);
		assert.equal((await submit(socket, valid)).status, 200);
	} finally {
		await issuer.close();
	}
});

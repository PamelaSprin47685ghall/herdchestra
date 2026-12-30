import { createHash } from "node:crypto";
import { serverName } from "./hello.mjs";

// Only the two cleartext handshake messages cross the IPC boundary. The
// encrypted part of the transcript is fixed by the endpoint's TLS profile.
const RETRY_RANDOM = Buffer.from("cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c", "hex");
const HTTP11 = Buffer.from("http/1.1");
const CONTEXT = Buffer.concat([Buffer.alloc(64, 0x20), Buffer.from("TLS 1.3, server CertificateVerify\0")]);

function requireField(ok) {
	if (!ok) throw new Error("Unsupported TLS handshake");
}

// Every nested list is a separate, bounded view. Never consume a byte from
// the following field to satisfy an inconsistent length.
function reader(bytes) {
	let offset = 0;
	function take(length) {
		const start = offset;
		offset += length;
		requireField(offset <= bytes.length);
		return bytes.subarray(start, offset);
	}
	const uint = (width = 2) => take(width).readUIntBE(0, width);
	return {
		take, uint,
		vector: (width = 2) => take(uint(width)),
		done: () => offset === bytes.length,
	};
}

function contents(bytes, width = 2) {
	const input = reader(bytes);
	const value = input.vector(width);
	requireField(input.done());
	return value;
}

function offers(list, code) {
	requireField(list.length % 2 === 0);
	for (let offset = 0; offset < list.length; offset += 2) {
		if (list.readUInt16BE(offset) === code) return true;
	}
	return false;
}

function hello(bytes, client) {
	const input = reader(bytes);
	requireField(input.uint(1) === (client ? 1 : 2) && input.uint(3) === bytes.length - 4);
	requireField(input.uint() === 0x0303);
	const random = input.take(32);
	requireField(client || !random.equals(RETRY_RANDOM));
	const session = input.vector(1);
	requireField(session.length <= 32);
	if (client) {
		requireField(offers(input.vector(), 0x1301));
		requireField(input.vector(1).equals(Buffer.of(0)));
	} else {
		requireField(input.uint() === 0x1301 && input.uint(1) === 0);
	}
	const list = reader(input.vector());
	requireField(input.done());
	const extensions = new Map();
	while (!list.done()) {
		const type = list.uint();
		requireField(!extensions.has(type));
		extensions.set(type, list.vector());
	}
	return { session, extensions };
}

function checkShare(group, key) {
	if (group === 29) requireField(key.length === 32 && key.some(byte => byte !== 0));
	else requireField(group === 23 && key.length === 65 && key[0] === 4);
}

function checkHellos(clientHello, serverHello) {
	const client = hello(clientHello, true);
	const server = hello(serverHello, false);
	const offer = client.extensions;
	const selected = server.extensions;
	requireField(client.session.equals(server.session));
	requireField(offers(contents(offer.get(43), 1), 0x0304)); // supported_versions
	requireField(offers(contents(offer.get(13)), 0x0403)); // ecdsa_secp256r1_sha256
	requireField(!offer.has(42)); // no early data
	requireField(selected.size === 2 && selected.get(43)?.equals(Buffer.of(3, 4)));
	const share = reader(selected.get(51));
	const group = share.uint();
	checkShare(group, share.vector());
	requireField(share.done() && offers(contents(offer.get(10)), group));
	const shares = reader(contents(offer.get(51)));
	const seen = new Set();
	while (!shares.done()) {
		const id = shares.uint();
		const key = shares.vector();
		requireField(key.length && !seen.has(id));
		seen.add(id);
		if (id === group) checkShare(group, key);
	}
	requireField(seen.has(group));
	if (!offer.has(16)) return false;
	const protocols = reader(contents(offer.get(16)));
	let http = false;
	while (!protocols.done()) {
		const protocol = protocols.vector(1);
		requireField(protocol.length);
		if (protocol.equals(HTTP11)) http = true;
	}
	requireField(http);
	return true;
}

function vector(bytes, width = 2) {
	const length = Buffer.alloc(width);
	length.writeUIntBE(bytes.length, 0, width);
	return Buffer.concat([length, bytes]);
}

function handshake(type, bytes) {
	return Buffer.concat([Buffer.of(type), vector(bytes, 3)]);
}

function encryptedExtensions(http) {
	const fields = [
		Buffer.of(0, 0, 0, 0), // server_name acknowledgement
		Buffer.of(0, 10, 0, 6, 0, 4, 0, 29, 0, 23), // supported_groups
	];
	if (http) fields.unshift(Buffer.of(0, 16), vector(vector(vector(HTTP11, 1))));
	return handshake(8, vector(Buffer.concat(fields)));
}

const withAlpn = encryptedExtensions(true);
const withoutAlpn = encryptedExtensions(false);

function decode(value, limit) {
	requireField(typeof value === "string" && value.length <= 4 * Math.ceil(limit / 3));
	const bytes = Buffer.from(value, "base64");
	requireField(bytes.length <= limit && bytes.toString("base64") === value);
	return bytes;
}

// RFC 8446 §§4.4.1–4.4.3. Never accept a digest, certificate, or additional
// transcript bytes from the caller. The relay owns lease and stream lifetimes.
export function certificateVerifyInput(domain, chain) {
	const entries = chain.map(cert => Buffer.concat([vector(cert.raw, 3), Buffer.of(0, 0)]));
	const certificate = handshake(11, Buffer.concat([Buffer.of(0), vector(Buffer.concat(entries), 3)]));
	return request => {
		const { hostname, clientHello, serverHello } = request;
		requireField(Object.keys(request).length === 3 && typeof hostname === "string" &&
			/^\d{9}\./.test(hostname) && hostname.slice(10) === domain);
		const client = decode(clientHello, 65536);
		const server = decode(serverHello, 512);
		requireField(serverName(client) === hostname);
		const http = checkHellos(client, server);
		const hash = createHash("sha256").update(client).update(server)
			.update(http ? withAlpn : withoutAlpn).update(certificate).digest();
		return Buffer.concat([CONTEXT, hash]);
	};
}

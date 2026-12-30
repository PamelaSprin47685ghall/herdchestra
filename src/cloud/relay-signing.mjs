import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { Transform } from "node:stream";

// Only publish certificates. In particular a misconfigured bundle that also
// contains a private key must never be copied into an anonymous lease.
export async function publicChain(path, domain) {
	const pem = await readFile(path, "utf8");
	const certificates = pem.match(/-----BEGIN CERTIFICATE-----[a-zA-Z0-9+/=\s]+-----END CERTIFICATE-----/g);
	if (!certificates || certificates.join("").replace(/\s/g, "") !== pem.replace(/\s/g, "")) {
		throw new Error("HERD_RELAY_CHAIN must contain only public certificates");
	}
	const chain = certificates.map(block => new X509Certificate(block));
	if (chain[0].checkHost(`100000000.${domain}`, { subject: "never" }) !== `*.${domain}`) {
		throw new Error("HERD_RELAY_CHAIN does not cover the cloud wildcard");
	}
	return chain.map(cert => cert.toString()).join("\n");
}

// The fixed profile sends its ServerHello as the first, unencrypted record.
// HTTP, TS, and TCP writes may each divide that record at arbitrary offsets.
// Retain only that record, not later traffic packed into the same chunk.
function observeServerHello(resolve) {
	let first = Buffer.allocUnsafe(517);
	let used = 0;
	return new Transform({
		transform(chunk, _, done) {
			if (first) {
				used += chunk.copy(first, used);
				if (used >= 5) {
					const end = 5 + first.readUInt16BE(3);
					if (first[0] !== 22 || first.readUInt16BE(1) !== 0x0303 || end < 9 || end > first.length) {
						return done(new Error("Expected a TLS ServerHello record"));
					}
					if (used >= end) {
						if (first[5] !== 2 || first.readUIntBE(6, 3) !== end - 9) return done(new Error("Invalid ServerHello"));
						resolve(first.subarray(5, end));
						first = null;
					}
				}
			}
			done(null, chunk);
		},
	});
}

async function signTicket(socketPath, hostname, clientHello, serverHello, signal) {
	const body = JSON.stringify({ hostname, clientHello: clientHello.toString("base64"), serverHello: serverHello.toString("base64") });
	const req = request({
		socketPath, method: "POST", path: "/sign", signal, agent: false,
		headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
	});
	// The request can still be aborted after the response headers arrived.
	req.on("error", () => req.destroy());
	const response = once(req, "response", { signal });
	req.end(body);
	const [res] = await response;
	if (res.statusCode !== 200) {
		res.destroy();
		return "";
	}
	const signature = [];
	let size = 0;
	for await (const chunk of res) {
		size += chunk.length;
		if (size > 72) return "";
		signature.push(chunk);
	}
	return Buffer.concat(signature).toString("base64");
}

// A claimed carrier owns exactly one signature. Control and POST are on
// distinct sockets, so the control request may arrive before the first record.
export function bindSigning(socketPath, hostname, stream) {
	const { phone, carrier } = stream;
	const { promise, resolve } = Promise.withResolvers();
	const aborter = new AbortController();
	const { signal } = aborter;
	const expire = () => {
		aborter.abort();
		resolve(null);
	};
	const deadline = setTimeout(expire, 10000).unref();
	stream.cancelSigning = expire;
	phone.once("end", expire);
	carrier.once("close", expire);
	function cleanup() {
		clearTimeout(deadline);
		stream.cancelSigning = undefined;
		phone.off("end", expire);
		carrier.off("close", expire);
		stream.authorize = undefined;
		stream.clientHello = undefined;
	}
	signal.addEventListener("abort", cleanup, { once: true });
	stream.authorize = async () => {
		stream.authorize = undefined;
		const timeout = setTimeout(expire, 4000).unref();
		try {
			const hello = await promise;
			if (!hello || phone.destroyed || carrier.destroyed || signal.aborted) return "";
			const signature = await signTicket(socketPath, hostname, stream.clientHello, hello, signal);
			return !signal.aborted && !phone.destroyed && !carrier.destroyed ? signature : "";
		} catch {
			// No signer, refused handshake, and timeout all fail closed.
			return "";
		} finally {
			clearTimeout(timeout);
			expire();
		}
	};
	return observeServerHello(resolve);
}

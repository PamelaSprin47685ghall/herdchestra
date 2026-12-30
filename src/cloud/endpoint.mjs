import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { connect } from "node:net";
import { createSecureContext, createServer } from "node:tls";

const loopback = "127.0.0.1";

async function readIdentity(hostname, env, previous) {
	const { HERD_CLOUD_CERT: chainPath, HERD_CLOUD_KEY: keyPath } = env;
	if (!chainPath || !keyPath) throw new Error("请在本机设置 HERD_CLOUD_CERT 和 HERD_CLOUD_KEY（通配证书及私钥文件）。");
	const [cert, key] = await Promise.all([readFile(chainPath), readFile(keyPath)]);
	const leaf = new X509Certificate(cert);
	// Public CAs log certificates. Never put a PIN in the subject or SAN.
	const wildcard = hostname.replace(/^\d{9}\./, "*.");
	if (!wildcard.startsWith("*.") || leaf.checkHost(hostname, { subject: "never" }) !== wildcard ||
		/\b\d{9}\./.test(`${leaf.subject}\n${leaf.subjectAltName}`)) {
		throw new Error("云入口需要不含访问码的通配证书。");
	}
	const expires = Date.parse(leaf.validTo);
	if (!(Date.parse(leaf.validFrom) <= Date.now() && Date.now() < expires)) throw new Error("云入口证书尚未生效或已过期。");
	if (previous?.cert.equals(cert)) return previous;
	// OpenSSL verifies the private key against the leaf before publication.
	return { cert, expires, context: createSecureContext({ cert, key, minVersion: "TLSv1.3" }) };
}

// Only the dedicated browser listener is a valid destination. Neither the
// incoming SNI nor the remote control channel can choose the target port.
export async function openEndpoint({ hostname, env = process.env, targetPort, signal, reloadIntervalMs = 60_000, onExpired }) {
	let identity;
	let timer;
	let closed = false;
	const sockets = new Set();
	const allowed = name => !closed && name === hostname && Date.now() < identity.expires;
	const server = createServer({
		minVersion: "TLSv1.3",
		ALPNProtocols: ["http/1.1"],
		handshakeTimeout: 10_000,
		// No default certificate: a ClientHello without SNI cannot be served.
		SNICallback(name, callback) {
			if (allowed(name)) callback(null, identity.context);
			else callback(new Error("Unknown or inactive cloud host"));
		},
	}, phone => {
		// Resumed sessions may bypass SNICallback.
		if (!allowed(phone.servername)) return phone.destroy();
		const target = connect({ host: loopback, port: targetPort });
		// A clean EOF propagates through pipe(). Do not destroy a socket
		// with a final response still queued behind TLS backpressure.
		phone.once("error", () => target.destroy()).once("close", () => {
			if (!phone.readableEnded) target.destroy();
		});
		target.once("error", () => phone.destroy()).once("close", () => {
			if (!target.readableEnded) phone.destroy();
		});
		phone.pipe(target).pipe(phone);
	});
	server.on("connection", socket => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});

	function close() {
		if (closed) return;
		closed = true;
		clearTimeout(timer);
		signal?.removeEventListener("abort", close);
		server.close();
		for (const socket of sockets) socket.destroy();
	}

	async function reload() {
		try {
			const next = await readIdentity(hostname, env, identity);
			if (!closed) identity = next;
		} catch {
			// A two-file rotation can briefly mismatch. Keep the last valid
			// context; allowed() enforces its original expiry on every connection.
			if (closed) return;
			if (Date.now() >= identity.expires) {
				close();
				onExpired?.();
				return;
			}
			console.warn("云入口证书更新失败，请检查本机证书与私钥。");
		}
		if (!closed) timer = setTimeout(reload, reloadIntervalMs).unref();
	}

	async function start() {
		signal?.throwIfAborted();
		identity = await readIdentity(hostname, env);
		signal?.throwIfAborted();
		if (closed) throw new Error("云入口已关闭。");
		server.listen(0, loopback);
		await once(server, "listening", { signal });
		if (closed) throw new Error("云入口已关闭。");
		timer = setTimeout(reload, reloadIntervalMs).unref();
	}
	signal?.addEventListener("abort", close, { once: true });
	return { ready: start().catch(error => { close(); throw error; }), port: () => server.address()?.port, close };
}

// Run under a separate UID with a private runtime directory. The relay can
// connect to this socket, but it does not need read access to the private key.
import { createPrivateKey, sign, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { chmod, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { certificateVerifyInput } from "./signing-profile.mjs";

const MAX_REQUEST = 96 * 1024;

async function openIdentity(certPath, keyPath, domain) {
	const pem = await readFile(certPath, "utf8");
	const chain = [...pem.matchAll(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)]
		.map(([block]) => new X509Certificate(block));
	const leaf = chain[0];
	if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) || domain.length > 243 ||
		leaf?.subjectAltName !== `DNS:*.${domain}` || leaf.checkHost(`100000000.${domain}`) !== `*.${domain}`) {
		throw new Error("Expected a dedicated wildcard certificate for the configured domain");
	}
	const key = createPrivateKey(await readFile(keyPath));
	if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails.namedCurve !== "prime256v1" || !leaf.checkPrivateKey(key)) {
		throw new Error("Expected the matching ECDSA P-256 key");
	}
	const valid = () => chain.every((cert, i) => Date.now() >= cert.validFromDate.getTime() &&
		Date.now() < cert.validToDate.getTime() && (!i || chain[i - 1].verify(cert.publicKey)));
	if (!valid()) throw new Error("Invalid or expired certificate chain");
	const expires = Math.min(...chain.map(cert => cert.validToDate.getTime()));
	const input = certificateVerifyInput(domain, chain);
	return request => {
		if (Date.now() >= expires) throw new Error("Certificate expired");
		return sign("sha256", input(request), key);
	};
}

async function handle(req, res, signHandshake) {
	res.setHeader("connection", "close");
	res.setHeader("cache-control", "no-store");
	if (req.method !== "POST" || req.url !== "/sign" || req.headers["content-type"] !== "application/json") {
		return res.writeHead(404).end();
	}
	if (Number(req.headers["content-length"]) > MAX_REQUEST) return res.writeHead(413).end();
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > MAX_REQUEST) return res.writeHead(413).end();
		chunks.push(chunk);
	}
	const signature = signHandshake(JSON.parse(Buffer.concat(chunks).toString("utf8")));
	res.writeHead(200, { "content-type": "application/octet-stream", "content-length": signature.length }).end(signature);
}

export async function startSigner(socketPath, certPath, keyPath, domain) {
	if (!isAbsolute(socketPath) || Buffer.byteLength(socketPath) > 103) throw new Error("Expected a short absolute Unix socket path");
	const signHandshake = await openIdentity(certPath, keyPath, domain);
	const server = createServer({ headersTimeout: 2000, requestTimeout: 3000, connectionsCheckingInterval: 1000, maxHeaderSize: 4096 },
		(req, res) => {
			void handle(req, res, signHandshake).catch(() => {
				if (res.headersSent || res.destroyed) res.destroy();
				else res.writeHead(400).end();
			});
		});
	server.maxConnections = 128;
	server.maxRequestsPerSocket = 1;
	server.setTimeout(3000, socket => socket.destroy());
	const close = () => {
		const closed = new Promise(resolve => server.close(resolve));
		server.closeAllConnections();
		return closed;
	};
	// Never unlink an existing socket: another instance may own it. Node
	// removes the socket it bound on close; systemd owns the runtime directory.
	server.listen(socketPath);
	await once(server, "listening");
	try {
		await chmod(socketPath, 0o660);
	} catch (error) {
		await close();
		throw error;
	}
	return { close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	process.umask(0o077);
	const signer = await startSigner(...process.argv.slice(2));
	for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => void signer.close());
	console.log("Herdchestra signer ready");
}

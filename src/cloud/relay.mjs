import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer as httpsServer } from "node:https";
import { connect, createServer as tcpServer } from "node:net";
import { pathToFileURL } from "node:url";
import { Server } from "socket.io";
import { inspectHello } from "./hello.mjs";
import { bindSigning, publicChain } from "./relay-signing.mjs";
import { createBudget } from "../shared/peer-budget.mjs";
import { openRegistry } from "./registry.mjs";
import { bridge, VIDEO_TYPE } from "./video.mjs";

const MAX_CONNECTIONS = 4096;
const MAX_PER_LEASE = 64;
const STREAM_PATH = /^\/live\/([a-zA-Z0-9_-]{43})\.ts$/;

function forwardLocal(phone, port) {
	const backend = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
	backend.once("error", () => phone.destroy());
	// Let pipe flush a queued final write on a clean half-close.
	backend.once("close", () => { if (!backend.readableEnded) phone.destroy(); });
	phone.once("close", () => { if (!phone.readableEnded) backend.destroy(); });
	phone.setTimeout(300000);
	phone.pipe(backend).pipe(phone);
}

// A lease owns every phone socket, including connections waiting for a carrier.
// A carrier capability is consumed on the first POST and never reused.
function createRoutes({ domain, guess, fallback, fallbackPort, signer, cert }) {
	const leases = new Map();
	const waiting = new Map();
	const signatures = createBudget(120, 60000);
	return {
		register(control, code) {
			const hostname = `${code}.${domain}`;
			const previous = leases.get(hostname);
			const lease = { control, phones: new Map() };
			leases.set(hostname, lease);
			control.once("disconnect", () => {
				if (leases.get(hostname) === lease) leases.delete(hostname);
				for (const [id, { phone }] of lease.phones) {
					waiting.delete(id);
					phone.destroy();
				}
			});
			previous?.control.disconnect(true);
			if (signer) control.on("sign", (payload, ack) => {
				if (typeof ack !== "function") return;
				const stream = lease.phones.get(payload?.id);
				if (!stream?.authorize || Object.keys(payload).length !== 1 || leases.get(hostname) !== lease ||
					signatures(control.handshake.address)) return ack({ signature: "" });
				void stream.authorize().then(signature => {
					if (leases.get(hostname) === lease && control.connected) ack({ signature });
				});
			});
			control.emit("lease", { code, hostname, cert });
		},
		accept(phone, hostname, clientHello) {
			if (fallback.has(hostname)) return forwardLocal(phone, fallbackPort);
			const lease = leases.get(hostname);
			if (guess(phone.remoteAddress, !lease) || !lease || lease.phones.size >= MAX_PER_LEASE) return phone.destroy();
			const id = randomBytes(32).toString("base64url");
			const stream = { phone, hostname, clientHello: signer ? clientHello : undefined };
			lease.phones.set(id, stream);
			waiting.set(id, stream);
			phone.once("close", () => {
				stream.cancelSigning?.();
				waiting.delete(id);
				lease.phones.delete(id);
			});
			phone.setTimeout(15000);
			lease.control.emit("stream", { id });
		},
		claim(req, res) {
			const id = STREAM_PATH.exec(req.url)?.[1];
			const stream = waiting.get(id);
			const phone = stream?.phone;
			if (!phone || phone.destroyed || req.method !== "POST" || req.httpVersion !== "1.1" ||
				req.headers["content-type"] !== VIDEO_TYPE || req.headers["transfer-encoding"] !== "chunked") {
				res.writeHead(404, { connection: "close" }).end();
				return;
			}
			waiting.delete(id);
			phone.setTimeout(180000);
			res.writeHead(200, {
				"content-type": VIDEO_TYPE, "transfer-encoding": "chunked", "cache-control": "no-store",
			});
			res.flushHeaders();
			stream.carrier = req;
			bridge(phone, req, res, signer && bindSigning(signer, stream.hostname, stream));
		},
	};
}

export async function startRelay({
	host = "::", port = 443, controlPort = 9443, domain = "herd.kw92.cyou", tls, directory, token,
	guessLimit = 12, guessWindowMs = 60000, creationLimit = 6, creationWindowMs = 600000,
	fallbackHosts = [], fallbackPort, signer, chain,
}) {
	const keyless = signer !== undefined || chain !== undefined;
	if (keyless) {
		if (token || typeof signer !== "string" || !signer || typeof chain !== "string" || !chain) {
			throw new Error("Keyless mode requires HERD_RELAY_SIGNER and HERD_RELAY_CHAIN without HERD_CLOUD_TOKEN");
		}
	} else if (typeof token !== "string" || !token) throw new Error("HERD_CLOUD_TOKEN is required");
	if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) throw new Error("Invalid cloud domain");
	const fallback = new Set(fallbackHosts.map(name => name.trim().toLowerCase()));
	if (fallback.size && (!Number.isInteger(fallbackPort) || fallbackPort < 1 || fallbackPort > 65535 ||
		fallbackPort === port || [...fallback].some(name => !name || name === domain || name.endsWith(`.${domain}`)))) {
		throw new Error("Invalid local fallback");
	}
	const expected = keyless ? null : Buffer.from(token);
	const cert = keyless ? await publicChain(chain, domain) : undefined;
	const guess = createBudget(guessLimit, guessWindowMs);
	const routes = createRoutes({ domain, guess, fallback, fallbackPort, signer, cert });
	const handshakes = createBudget(60, 60000);
	const admission = createBudget(10, 60000);
	const create = createBudget(creationLimit, creationWindowMs);
	// The control certificate belongs to the uplink, never the phone domain.
	const control = httpsServer({ ...tls, requestTimeout: 0, headersTimeout: 10000, handshakeTimeout: 10000 }, routes.claim);
	control.maxConnections = MAX_CONNECTIONS;
	control.setTimeout(180000, socket => socket.destroy());
	const registry = await openRegistry(directory);
	const io = new Server(control, {
		transports: ["polling"], allowUpgrades: false, serveClient: false, maxHttpBufferSize: 4096,
		connectTimeout: 10000, pingInterval: 10000, pingTimeout: 10000,
		// Engine.IO only calls this for a new handshake, not each long poll.
		allowRequest: (req, done) => done(null, !req.headers.origin && !!req.socket.remoteAddress && !handshakes(req.socket.remoteAddress)),
	});
	io.use((socket, next) => {
		const { token: supplied, secret } = socket.handshake.auth ?? {};
		const address = socket.handshake.address;
		const bytes = Buffer.from(typeof supplied === "string" ? supplied : "");
		const authorized = keyless ? supplied === undefined : bytes.length === expected.length && timingSafeEqual(bytes, expected);
		const ok = authorized && typeof secret === "string" && /^[a-zA-Z0-9_-]{43}$/.test(secret);
		if (!address || admission(address, !ok) || !ok) return next(new Error("Access denied"));
		let allocation;
		try {
			allocation = registry.allocate(secret, () => create(address));
		} catch {
			return next(new Error("Registration unavailable"));
		}
		if (allocation.retryAfterMs) {
			const error = new Error("Rate limited");
			error.data = allocation;
			return next(error);
		}
		socket.data.code = allocation.code;
		next();
	});
	io.on("connection", socket => routes.register(socket, socket.data.code));
	const phones = new Set();
	const publicServer = tcpServer({ allowHalfOpen: true }, phone => {
		phones.add(phone);
		phone.once("close", () => phones.delete(phone));
		phone.once("error", () => phone.destroy());
		phone.setTimeout(5000, () => phone.destroy());
		inspectHello(phone, (hostname, hello) => routes.accept(phone, hostname, hello));
	});
	publicServer.maxConnections = MAX_CONNECTIONS;
	async function close() {
		const stopped = new Promise(resolve => publicServer.close(resolve));
		for (const socket of phones) socket.destroy();
		const drained = io.close();
		control.closeAllConnections();
		await Promise.all([stopped, drained]);
		registry.close();
	}
	try {
		control.listen(controlPort, host);
		await once(control, "listening");
		publicServer.listen(port, host);
		await once(publicServer, "listening");
	} catch (error) {
		await close();
		throw error;
	}
	return { port: publicServer.address().port, controlPort: control.address().port, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const env = process.env;
	if (!env.HERD_RELAY_CERT || !env.HERD_RELAY_KEY || !env.HERD_RELAY_DIRECTORY) {
		throw new Error("Set HERD_RELAY_CERT, HERD_RELAY_KEY and HERD_RELAY_DIRECTORY");
	}
	const relay = await startRelay({
		host: env.HERD_RELAY_HOST, domain: env.HERD_CLOUD_DOMAIN, directory: env.HERD_RELAY_DIRECTORY,
		port: Number(env.HERD_RELAY_PORT ?? 443), controlPort: Number(env.HERD_RELAY_CONTROL_PORT ?? 9443),
		fallbackHosts: env.HERD_RELAY_FALLBACK_HOSTS?.split(","), fallbackPort: Number(env.HERD_RELAY_FALLBACK_PORT),
		token: env.HERD_CLOUD_TOKEN, signer: env.HERD_RELAY_SIGNER, chain: env.HERD_RELAY_CHAIN,
		tls: { cert: await readFile(env.HERD_RELAY_CERT), key: await readFile(env.HERD_RELAY_KEY) },
	});
	console.log(`Herdchestra relay: TCP ${relay.port}, uplink HTTPS ${relay.controlPort}`);
	for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => void relay.close().catch(error => {
		console.error(error.message);
		process.exitCode = 1;
	}));
}

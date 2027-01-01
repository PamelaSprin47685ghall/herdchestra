import { Server as Engine } from "@socket.io/bun-engine";
import { Server } from "socket.io";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { encodingQuality } from "./static-assets.mjs";

const compress = promisify(gzip);

async function browserPoll(request, response) {
	response.headers.append("vary", "Accept-Encoding");
	const quality = encodingQuality(request.headers.get("accept-encoding") ?? "");
	if (!(quality.get("gzip") ?? quality.get("*"))) return response;
	const headers = new Headers(response.headers);
	const body = await response.bytes();
	headers.delete("content-length");
	if (body.length >= 1024) {
		// Keep compression off the manager event loop. A failed compression
		// must not lose the already drained Engine.IO packets.
		const packed = await compress(body, { level: 3 }).catch(() => null);
		if (packed && packed.length < body.length) {
			headers.set("content-encoding", "gzip");
			return new Response(packed, { headers });
		}
	}
	return new Response(body, { headers });
}

// Bun Engine accepts upgrades and advertises them by default. Reject them before
// dispatch and constrain the Engine.IO OPEN packet, not just the JS client.
export function createManagerPolling(handlers) {
	const engine = new Engine({ maxHttpBufferSize: 64 * 1024 * 1024 });
	const handshakes = new WeakMap();
	const identities = new Map();
	engine.on("connection", (connection, request) => {
		identities.set(connection.id, { connection, identity: handshakes.get(request) });
		connection.once("close", () => identities.delete(connection.id));
	});
	const io = new Server({ serveClient: false, connectTimeout: 10_000 }).bind(engine);
	io.on("connection", socket => {
		let closeCode;
		const peer = {
			data: { ...identities.get(socket.conn.id).identity, id: socket.id },
			send: data => socket.send(data),
			close(code = 1000) {
				closeCode = code;
				// A revoked browser cannot fetch buffered packets to drain the engine.
				socket.conn.transport.close();
			},
		};
		socket.on("disconnect", reason => {
			const normal = reason === "client namespace disconnect" || reason === "server shutting down";
			handlers.close(peer, closeCode ?? (normal ? 1000 : 1006));
		});
		socket.on("message", (data, acknowledge) => {
			if (typeof data !== "string") return;
			handlers.message(peer, data);
			if (typeof acknowledge === "function") acknowledge();
		});
		handlers.open(peer);
	});

	async function handle(request, host, url, kind, sessionId = null) {
		const query = url.searchParams;
		if (request.headers.has("upgrade") || query.get("transport") !== "polling" || query.get("EIO") !== "4") {
			return new Response(null, { status: 400 });
		}
		const sid = query.get("sid");
		if (sid) {
			const identity = identities.get(sid)?.identity;
			if (!identity || identity.kind !== kind || identity.sessionHost !== url.host || identity.sessionId !== sessionId) {
				return new Response(null, { status: 400 });
			}
		} else {
			handshakes.set(request, { kind, sessionId, sessionHost: url.host });
		}
		host.timeout(request, 60);
		const response = await engine.handleRequest(request, host);
		response.headers.set("cache-control", "private, no-store");
		if (sid && kind === "browser" && request.method === "GET" && response.status === 200) {
			return browserPoll(request, response);
		}
		if (sid || !response.ok) return response;
		const handshake = JSON.parse((await response.text()).slice(1));
		handshake.upgrades = [];
		return new Response("0" + JSON.stringify(handshake), { headers: response.headers });
	}

	function close() {
		for (const { connection } of identities.values()) connection.transport.close();
		return io.close();
	}
	return { handle, close };
}

// Machine-local manager server (transport only).
//
// Owns HTTP/static serving, token & origin authentication, and WebSocket framing.
// Every mutable state decision lives in ManagerStation; every async workflow lives
// in tickets/manager-tickets.mjs.

import { resolve, sep, extname, join } from "node:path";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { createManagerStation } from "../station/manager-station.mjs";
import {
	openSessionTicket,
	newSessionTicket,
	closeInstanceTicket,
} from "../tickets/manager-tickets.mjs";
import { readSubagentTranscript } from "./subagent-reader.mjs";
import { listDirectories } from "./fs-dirs.mjs";

const MIME = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".woff": "font/woff",
	".png": "image/png",
	".ico": "image/x-icon",
};

export async function createManagerServer({
	preferredPort = 37421,
	token,
	staticDir,
	idleTimeoutMs = 3000,
	keepaliveCwd = join(homedir(), "Desktop"),
	onListSessions,
	ensureSession,
	attachLiveLookup,
	newSession,
	onListDirs,
	onReadSubagentTranscript,
	subagentAllowedDirs = [],
	diagnostics,
	onClose,
} = {}) {
	if (typeof token !== "string" || !token) throw new Error("manager token required");

	const report = (where, error) => {
		try {
			diagnostics?.record?.(where, error);
		} catch {
			// Diagnostics must never throw.
		}
	};
	const send = (ws, value) => {
		try {
			ws.send(JSON.stringify(value));
			return true;
		} catch {
			return false;
		}
	};
	const station = createManagerStation({ send, schedule: setTimeout, clearTimer: clearTimeout });

	// The routing station lives here, not in the instance that started the
	// server: it is the only object that knows about every registered agent.
	// Opening a conversation that is already running must find it here, or each
	// click launches a second omp and omp answers by forking a full file copy.
	if (typeof attachLiveLookup === "function") {
		try {
			attachLiveLookup((sessionId) => station.agentBySessionId(sessionId));
		} catch {
			// Diagnostics must never throw.
		}
	}

	let nextClient = 0;
	let idleTimer = null;
	let closed = false;

	const disarmIdle = () => {
		if (idleTimer === null) return;
		clearTimeout(idleTimer);
		idleTimer = null;
	};

	const armIdle = () => {
		disarmIdle();
		idleTimer = setTimeout(() => {
			close().catch((error) => report("manager-close", error));
		}, idleTimeoutMs);
	};

	async function close() {
		if (closed) return;
		closed = true;
		disarmIdle();
		station.closeAll();
		try {
			await onClose?.();
		} catch (error) {
			report("manager-on-close", error);
		}
		await server.stop(true);
	}

	function handleAgentFrame(ws, frame) {
		if (frame.type === "agent.register") {
			if (station.registerAgent(ws, frame)) disarmIdle();
			return;
		}
		const agent = station.agentById(ws.data.instanceId);
		if (!agent || agent.ws !== ws) return;
		if (frame.type === "agent.frame" && frame.frame && typeof frame.frame === "object") {
			station.agentFrame(agent, frame);
		} else if (frame.type === "agent.client_frame") {
			station.clientFrame(agent, frame);
		} else if (frame.type === "agent.update") {
			station.agentUpdate(agent, frame);
		}
	}

	function handleBrowserFrame(ws, frame) {
		const client = station.clientById(ws.data.id);
		if (!client) return;
		const command =
			frame.payload && typeof frame.payload === "object"
				? { ...frame.payload, ...frame, payload: frame.payload }
				: frame;
		const requestId = command.requestId;

		if (command.type === "manager.select") {
			station.select(client, command.instanceId, requestId);
			return;
		}
		if (command.type === "manager.open_session") {
			openSessionTicket({ station, client, command, ensureSession }).catch((error) => {
				report("manager-open-session", error);
				station.result(client, requestId, false, "failed", String(error));
			});
			return;
		}
		if (command.type === "manager.new_session") {
			newSessionTicket({ station, client, command, newSession }).catch((error) => {
				report("manager-new-session", error);
				station.result(client, requestId, false, "failed");
			});
			return;
		}
		if (command.type === "manager.close_instance") {
			closeInstanceTicket({ station, client, command, newSession, keepaliveCwd }).catch((error) => {
				report("manager-close-instance", error);
				station.result(client, requestId, false, "failed");
			});
			return;
		}

		const agent = station.agentById(client.selected);
		if (!agent) {
			station.result(client, requestId, false, "instance_gone");
			return;
		}
		if (command.type === "manager.history" && typeof requestId === "string" && requestId) {
			station.noteHistoryRequest(client, requestId, agent);
		}
		station.sendCommand(agent, client, command);
	}

	async function handleSubagentTranscript(file) {
		const access = station.subagentAccessOptions();
		const allowedDirs = [
			join(homedir(), ".omp", "agent", "sessions"),
			...subagentAllowedDirs,
			...access.allowedDirs,
		];
		const allowedFiles = access.allowedFiles;
		const reader =
			typeof onReadSubagentTranscript === "function"
				? onReadSubagentTranscript
				: readSubagentTranscript;
		const outcome = await reader(file, { allowedDirs, allowedFiles });
		if (!outcome?.ok) {
			return Response.json(
				{ ok: false, code: outcome?.code ?? "forbidden_path", message: outcome?.message ?? "forbidden" },
				{ status: outcome?.status ?? 403 },
			);
		}
		return Response.json(outcome);
	}

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: preferredPort,
		async fetch(request, host) {
			try {
				const url = new URL(request.url);
				const path = url.pathname;
				if (path === "/api/manager/identity") {
					return Response.json({ name: "herd-omp-ui-manager", product: "herdchestra" });
				}
				if (path === "/api/health") {
					return Response.json({ ok: true, service: "herd-omp-ui-manager", version: 2 });
				}
				if (path === "/favicon.ico") {
					if (staticDir) {
						const ico = resolve(staticDir, "favicon.ico");
						try {
							if (statSync(ico).isFile()) {
								return new Response(Bun.file(ico), {
									headers: { "content-type": MIME[".ico"], "cache-control": "public, max-age=3600" },
								});
							}
						} catch {
							// Fall back to 204.
						}
					}
					return new Response(null, { status: 204 });
				}

				const auth =
					url.searchParams.get("token") === token ||
					request.headers.get("authorization") === `Bearer ${token}`;

				if (path === "/ws" || path === "/agent") {
					if (!auth) return new Response("unauthorized", { status: 401 });
					const origin = request.headers.get("origin");
					if (origin && origin !== url.origin.replace(/^ws/, "http")) {
						return new Response("forbidden origin", { status: 403 });
					}
					if (
						host.upgrade(request, {
							data: { kind: path === "/agent" ? "agent" : "browser", id: `c${++nextClient}` },
						})
					) {
						return;
					}
					return new Response("upgrade failed", { status: 400 });
				}

				if (path.startsWith("/api/")) {
					if (!auth) return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
					if (path === "/api/sessions") {
						return Response.json((await onListSessions?.(station.catalogOptions())) ?? []);
					}
					if (path === "/api/instances") return Response.json(station.list());
					if (path === "/api/fs/dirs") {
						const target = url.searchParams.get("path") ?? "~";
						const resolved = await (typeof onListDirs === "function" ? onListDirs : listDirectories)(
							target,
						);
						return Response.json(resolved ?? { ok: false, code: "unavailable" });
					}
					if (path === "/api/bootstrap") return Response.json({ instances: station.list() });
					if (path === "/api/subagent-transcript") {
						const file = url.searchParams.get("file") ?? "";
						return await handleSubagentTranscript(file);
					}
					return new Response("not found", { status: 404 });
				}

				if (!staticDir) return new Response("not found", { status: 404 });
				let decoded;
				try {
					decoded = decodeURIComponent(path);
				} catch {
					return new Response("forbidden", { status: 403 });
				}
				if (decoded.includes("\0") || decoded.split("/").includes("..")) {
					return new Response("forbidden", { status: 403 });
				}
				const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
				if (rel !== "index.html" && !rel.startsWith("dist/") && !rel.startsWith("assets/")) {
					return new Response("forbidden", { status: 403 });
				}
				const root = resolve(staticDir);
				let file = resolve(root, rel);
				if (!file.startsWith(root + sep)) return new Response("forbidden", { status: 403 });
				try {
					if (!statSync(file).isFile()) throw new Error();
				} catch {
					if (!rel.startsWith("dist/")) {
						if (rel === "index.html") {
							return new Response(
								"<!doctype html><html><body style='font-family:system-ui;padding:2rem'><h2>Herdchestra Web UI 未构建</h2><p>请先运行 <code>bun run web:install && bun run web:build</code>。</p></body></html>",
								{ status: 503, headers: { "content-type": "text/html; charset=utf-8" } },
							);
						}
						return new Response("not found", { status: 404 });
					}
					file = resolve(root, rel.slice(5));
					try {
						if (!file.startsWith(root + sep) || !statSync(file).isFile()) throw new Error();
					} catch {
						return new Response("not found", { status: 404 });
					}
				}
				const ext = extname(file).toLowerCase();
				const headers = { "content-type": MIME[ext] ?? "application/octet-stream" };
				if (ext === ".html") headers["cache-control"] = "no-store";
				else if (ext === ".woff2" || ext === ".woff") headers["cache-control"] = "public, max-age=31536000, immutable";
				else headers["cache-control"] = "no-cache, must-revalidate";
				return new Response(Bun.file(file), { headers });
			} catch (error) {
				report("manager-fetch", error);
				return new Response("server error", { status: 500 });
			}
		},
		websocket: {
			open(ws) {
				try {
					if (ws.data.kind === "browser") station.openBrowser(ws);
				} catch (error) {
					report("manager-open", error);
				}
			},
			message(ws, raw) {
				try {
					const frame = JSON.parse(String(raw));
					if (!frame || typeof frame !== "object") return;
					if (ws.data.kind === "agent") handleAgentFrame(ws, frame);
					else handleBrowserFrame(ws, frame);
				} catch (error) {
					report("manager-message", error);
					send(ws, { type: "client.error", code: "invalid_message" });
				}
			},
			close(ws) {
				try {
					if (ws.data.kind === "browser") {
						const client = station.clientById(ws.data.id);
						if (client) station.disconnectBrowser(client);
						return;
					}
					if (station.disconnectAgent(ws).idle) armIdle();
				} catch (error) {
					report("manager-disconnect", error);
				}
			},
		},
	});

	return { port: server.port, url: `http://127.0.0.1:${server.port}`, token, close };
}

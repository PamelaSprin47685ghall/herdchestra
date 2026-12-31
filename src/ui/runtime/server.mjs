import { projectTrashTickets } from "../tickets/project-trash.mjs";
// Machine-local manager server: HTTP/static serving, token & origin authentication,
// Socket.IO long polling, and thin frame dispatch to ManagerStation and manager tickets
// (plus subagent transcript reads guarded by the allowed-directory policy).
// Mutable state lives in ManagerStation; async workflows live in tickets/manager-tickets.mjs.

import { sessionTrashTicket } from "../tickets/session-trash.mjs";
import { staticAsset } from "./static-assets.mjs";
import { createManagerPolling } from "./manager-polling.mjs";
import { createNetworkProbes } from "./network-probes.mjs";
import { createGlobalSearch } from "./global-search.mjs";
import { createDownloadTickets } from "../station/download-tickets.mjs";
import { nativeProjectsEnabled } from "../domain/native-directories.mjs";
import { createNativeProjects } from "./native-projects.mjs";
import { createProjectImports as createFolderImports } from "./project-imports.mjs";
import { createWorkspaceFiles } from "./workspace-files.mjs";
import { browserAuth, matchesOrigin } from "./browser-auth.mjs";
import { createBrowserSessions } from "../station/browser-sessions.mjs";
import { resolve, sep, join } from "node:path";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { createManagerStation } from "../station/manager-station.mjs";
import {
	previewSessionTicket,
	savedPageTicket,
	openSessionTicket,
	newSessionTicket,
	closeInstanceTicket,
	quitManagerTicket,
} from "../tickets/manager-tickets.mjs";
import { readSubagentTranscript } from "./subagent-reader.mjs";
import { formatHostForUrl, isLoopbackHost } from "../domain/manager-config.mjs";

function privateJson(data) {
	return Response.json(data, { headers: { "cache-control": "private, no-store" } });
}

function isRegularFile(target) {
	try {
		return statSync(target).isFile();
	} catch {
		return false;
	}
}

export async function createManagerServer({
	hostname = "127.0.0.1",
	preferredPort = 0,
	sessions = createBrowserSessions(),
	sessionList,
	modelVisibility,
	networkHistory,
	token,
	staticDir,
	idleTimeoutMs = 3000,
	startupIdleTimeoutMs = null,
	remoteOnly = false,
	fileEnv,
	agentSocket,
	cloud,
	lan,
	importRoot,
	projects,
	recycler,
	onListSessions,
	ensureSession,
	newSession,
	onReadSubagentTranscript,
	subagentAllowedDirs = [],
	diagnostics,
	onClose,
} = {}) {
	const isLoopback = isLoopbackHost(hostname);
	const localNetwork = isLoopback && !remoteOnly ? lan : null;
	const lanDetails = localNetwork ? () => ({ ...sessions.lanDetails(localNetwork.snapshot()), enabled: localNetwork.isEnabled?.() ?? true }) : undefined;
	if (typeof token !== "string" || !token) {
		throw new Error(
			isLoopback
				? "createManagerServer 需要非空的 options.token（本机 Web 管理器鉴权用的共享令牌）。"
				: `createManagerServer 绑定非回环地址（${hostname}）时必须显式提供 options.token。`,
		);
	}

	const report = (where, error) => {
		try {
			diagnostics?.record?.(where, error);
		} catch {
			// Diagnostics must never throw.
		}
	};
	const native = Boolean(isLoopback && !remoteOnly && !agentSocket && importRoot == null && projects && nativeProjectsEnabled(fileEnv));
	function createProjectImports(root, env, registry, notify, trash) {
		return native ? createNativeProjects(registry, notify, undefined, trash)
			: createFolderImports(root, env, registry, notify, trash);
	}
	const send = (ws, value) => {
		try {
			ws.send(JSON.stringify(value));
			return true;
		} catch {
			return false;
		}
	};
	const recycle = !remoteOnly && recycler;
	const items = recycle ? (await recycle({ action: "list" })).items : undefined;
	if (recycle && !Array.isArray(items)) throw new Error("回收站初始化失败");
	const projectItems = items?.filter(row => row.kind === "project") ?? [];
	const trashItems = items?.filter(row => row.kind !== "project");
	if (recycle) projects?.reconcile(projectItems);
	const station = createManagerStation({ send, trashItems, projectItems, schedule: setTimeout, clearTimer: clearTimeout });

	const probes = createNetworkProbes(networkHistory, send, report);
	const globalSearch = createGlobalSearch(station, onListSessions);
	const runTrash = plan => sessionTrashTicket({ station, recycle, projects, list: onListSessions, sessionList, search: globalSearch, report }, plan)
		.catch(error => report("manager-trash", error));
	const projectTrash = recycle && projects && sessionList && onListSessions
		? projectTrashTickets({ station, recycle, projects, list: onListSessions, sessionList, search: globalSearch, report }) : undefined;
	const imports = createProjectImports(importRoot ?? fileEnv?.HERD_IMPORT_ROOT, fileEnv, projects, station.projectsChanged, projectTrash);
	const downloads = createDownloadTickets();
	const workspaceFiles = createWorkspaceFiles(station, downloads, native, projects, imports.sessionDirectory);
	let idleTimer = null;
	let closed = false;
	let quitPromise = null;

	const disarmIdle = () => {
		if (idleTimer === null) return;
		clearTimeout(idleTimer);
		idleTimer = null;
	};

	const armIdle = (timeoutMs = idleTimeoutMs) => {
		disarmIdle();
		if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			return;
		}
		idleTimer = setTimeout(() => {
			close().catch((error) => report("manager-close", error));
		}, timeoutMs);
	};

	async function close() {
		if (closed) return;
		closed = true;
		disarmIdle();
		clearInterval(expiryTimer);
		unsubscribeCloud?.();
		const stopLan = localNetwork?.close();
		probes.dispose();
		globalSearch.close();
		workspaceFiles.stop();
		station.closeAll();
		await polling.close();
		await stopLan;
		await cloud?.close();
		try {
			await onClose?.();
		} catch (error) {
			report("manager-on-close", error);
		}
		await agentServer?.stop(true);
		await server.stop(true);
	}

	function requestQuit(requestId, client = null) {
		if (quitPromise) {
			if (client && requestId) station.result(client, requestId, true);
			return quitPromise;
		}
		quitPromise = quitManagerTicket({
			station,
			client,
			command: { requestId },
			shutdownManager: close,
		}).catch((error) => {
			report("manager-quit", error);
			if (client && requestId) station.result(client, requestId, false, "failed");
			throw error;
		});
		return quitPromise;
	}

	function handleAgentFrame(ws, frame) {
		if (frame.type === "agent.register") {
			if (station.registerAgent(ws, frame)) disarmIdle();
			return;
		}
		const agent = station.agentById(ws.data.instanceId);
		if (!agent || agent.ws !== ws) return;
		if (frame.type === "agent.idle_exit") return station.confirmIdleExit(agent, frame);
		if (frame.type === "agent.frame" && frame.frame && typeof frame.frame === "object") {
			station.agentFrame(agent, frame);
			if (frame.frame.type === "snapshot" && frame.frame.replyCompleted === true) {
				try {
					const update = sessionList?.reply(agent.session?.id);
					if (update) station.publishSessionList(update.list);
				} catch (error) {
					report("manager-unread", error);
				}
			}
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

		if (command.type === "manager.recycle") {
			if (typeof requestId !== "string" || !requestId) return;
			return station.onTrash(client, command, runTrash);
		}
		if (["manager.preview_session", "manager.open_session", "manager.rename_session", "manager.place_session",
			"manager.set_unread", "manager.close_instance"].includes(command.type) &&
			station.unavailable(command.type === "manager.close_instance" ? station.agentById(command.instanceId)?.session?.id : command.sessionId)) {
			return station.result(client, requestId, false, "unknown_session");
		}
		if (command.type === "manager.select") {
			station.select(client, command.instanceId, requestId);
			return;
		}
		if (command.type === "manager.set_model_visibility") {
			if (typeof requestId !== "string" || !requestId) return;
			try {
				const result = modelVisibility?.save(command);
				if (!result) return station.result(client, requestId, false, "invalid_model_visibility");
				station.publishModelVisibility(result.visibility, result.saved ? null : client);
				station.result(client, requestId, result.saved, result.saved ? undefined : "settings_changed");
			} catch (error) {
				report("manager-model-visibility", error);
				station.result(client, requestId, false, "model_visibility_failed");
			}
			return;
		}
		if (command.type === "manager.sync_session_list" || command.type === "manager.place_session" || command.type === "manager.set_unread") {
			if (typeof requestId !== "string" || !requestId) return;
			try {
				const update = sessionList?.apply(command);
				if (!update) {
					station.result(client, requestId, false, "invalid_session_list", "无法同步侧栏，请检查会话信息或工作台版本。");
					return;
				}
				station.publishSessionList(update.list, update.changed ? null : client);
				station.result(client, requestId, true);
			} catch (error) {
				report("manager-session-list", error);
				station.result(client, requestId, false, "session_list_failed", "侧栏同步失败，请稍后重试。");
			}
			return;
		}
		if (command.type === "manager.rename_session") {
			if (typeof requestId !== "string" || !requestId) return;
			if (remoteOnly && !station.agentBySessionId(command.sessionId)) {
				station.result(client, requestId, false, "unsupported_remote");
				return;
			}
			station.renameSession(client, command);
			return;
		}
		if (command.type === "manager.preview_session" || command.type === "manager.open_session") {
			if (remoteOnly) {
				station.result(
					client,
					requestId,
					false,
					"unsupported_remote",
					"远端 Web 管理器暂不支持直接启动本地会话。",
				);
				return;
			}
			if (command.fromPreview && client.preview?.id !== command.sessionId) {
				return station.result(client, requestId, false, "selection_superseded");
			}
			const task = command.type === "manager.preview_session"
				? previewSessionTicket({ station, client, command, readSaved: globalSearch.readSaved })
				: openSessionTicket({ station, client, command, ensureSession });
			task.catch((error) => {
				report("manager-open-session", error);
					station.result(
						client,
						requestId,
						false,
						"launch_failed",
						"打开会话失败，请确认该会话仍存在后重试；若问题持续，请查看诊断信息。",
					);
			});
			return;
		}
		if (command.type === "manager.new_session") {
			if (!remoteOnly && (station.projectBusy(command.cwd) || (typeof command.cwd === "string" && projects?.blocked(command.cwd)))) {
				return station.result(client, requestId, false, "invalid_cwd");
			}
			if (remoteOnly) {
				station.result(
					client,
					requestId,
					false,
					"unsupported_remote",
					"远端 Web 管理器暂不支持直接新建本地会话。",
				);
				return;
			}
			let additionalDirectories;
			if (command.additionalSelections !== undefined) {
				additionalDirectories = native && imports.permits(command.cwd, ws.data.sessionId) &&
					imports.launchDirectories(ws.data.sessionId, command.cwd, command.additionalSelections);
				if (!additionalDirectories) return station.result(client, requestId, false, "directory_changed");
			}
			newSessionTicket({ station, client, command, newSession, additionalDirectories, native }).catch((error) => {
				report("manager-new-session", error);
				station.result(client, requestId, false, "failed");
			});
			return;
		}
		if (command.type === "manager.close_instance") {
			closeInstanceTicket({ station, client, command }).catch((error) => {
				report("manager-close-instance", error);
				station.result(client, requestId, false, "failed");
			});
			return;
		}
		if (command.type === "manager.quit") {
			void requestQuit(requestId, client).catch(() => {});
			return;
		}

		if (client.preview && command.type === "manager.history" && typeof requestId === "string") {
			void savedPageTicket({ station, client, command, readSaved: globalSearch.readSaved })
				.catch(error => report("saved-history", error));
			return;
		}
		const agent = station.agentById(client.selected);
		if (station.unavailable(agent?.session?.id)) return station.result(client, requestId, false, "selection_superseded");
		if (command.targetSessionId && (agent?.session?.id !== command.targetSessionId || client.barrier || client.operation)) {
			return station.result(client, requestId, false, "selection_superseded");
		}
		if (!agent) {
			station.result(client, requestId, false, "instance_gone");
			return;
		}
		if (command.type === "manager.history" && typeof requestId === "string" && requestId) {
			station.noteHistoryRequest(client, requestId, agent);
		}
		if (command.type === "session.directories") {
			const { action, targetSessionId, index, expected, selection } = command;
			if (!ws.data.sessionId || !imports.sessionDirectory || client.preview || !targetSessionId ||
				typeof requestId !== "string" || !requestId || !["list", "add", "remove"].includes(action)) {
				return station.result(client, requestId, false, "directories_unavailable");
			}
			// Rebuild the payload. Only the current browser's verified choice may supply a path.
			const directory = action === "add" ? imports.sessionDirectory(ws.data.sessionId, selection) : undefined;
			if (action === "add" && !directory) return station.result(client, requestId, false, "directory_changed");
			return station.sendCommand(agent, client, {
				type: "session.directories", payload: { requestId, action, targetSessionId, expected, index, directory },
			});
		}
		if (command.type === "composer.predict") {
			// Only the manager's saved selection can route history to a model.
			const { predictionModel = "session", predictionEffort = "auto" } = modelVisibility?.read() ?? {};
			const { targetSessionId, replyId } = command;
			if (!targetSessionId || client.preview) return;
			return station.sendCommand(agent, client, { type: command.type, targetSessionId, replyId, predictionModel, predictionEffort });
		}
		station.sendCommand(agent, client, command);
	}

	async function handleSubagentTranscript(file) {
		if (remoteOnly) {
			return Response.json(
				{
					ok: false,
					code: "unsupported_remote",
					message: "远端 Web 管理器不支持读取本地子代理转录文件。",
				},
				{ status: 501 },
			);
		}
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
				{
					ok: false,
					code: outcome?.code ?? "forbidden_path",
					message: outcome?.message ?? "无权读取该子代理报告，请确认该会话仍在允许目录中。",
				},
				{ status: outcome?.status ?? 403 },
			);
		}
		return privateJson(outcome);
	}

	const handlers = {
		async fetch(request, host, { phone = false, network } = {}) {
			let apiRequest = false;
			try {
				const url = new URL(request.url);
				const path = url.pathname;
				apiRequest = path.startsWith("/api/");
				// These extra listeners serve the browser only. The existing loopback
				// listener remains the sole endpoint for OMP and its shared token.
				const lanPeer = network ? network.address : undefined;
				if (network) {
					if (path.startsWith("/agent") || path.startsWith("/api/manager/") || (lanPeer && path === "/api/cloud")) {
						return new Response(null, { status: 404 });
					}
					if (request.headers.has("authorization") || url.searchParams.has("token")) return new Response(null, { status: 403 });
				}
				if (path === "/api/manager/identity") {
					return Response.json({ name: "herd-omp-ui-manager", product: "herdchestra" });
				}
				if (path === "/api/health") {
					return privateJson({ ok: true, service: "herd-omp-ui-manager", version: 2, browserLogin: true,
						localAccess: false, lanAccess: Boolean(lanPeer), cloudAccess: phone });
				}
				if (path === "/favicon.ico") {
					if (staticDir) {
						const ico = resolve(staticDir, "favicon.ico");
						if (isRegularFile(ico)) {
							return new Response(Bun.file(ico), {
								headers: { "content-type": "image/x-icon", "cache-control": "public, max-age=3600" },
							});
						}
					}
					return new Response(null, { status: 204 });
				}

				const bearer = request.headers.get("authorization") === `Bearer ${token}`;
				const { response, sessionId } = browserAuth(request, url, sessions, bearer, { phone, lanPeer });
				if (response) return response;
				const auth = bearer || url.searchParams.get("token") === token || sessionId;

				if (path === "/agent/" || path === "/socket.io/") {
					const agent = path === "/agent/";
					if (agent && agentSocket) return new Response("not found", { status: 404 });
					if (!bearer && (agent || !sessionId)) return new Response("unauthorized", { status: 401 });
					const origin = request.headers.get("origin");
					if (origin && (agent || !matchesOrigin(origin, url))) {
						return new Response("forbidden origin", { status: 403 });
					}
					return await polling.handle(request, host, url, agent ? "agent" : "browser", sessionId);
				}

				if (path.startsWith("/api/")) {
					if (!auth) {
						return Response.json(
							{
								ok: false,
								code: "unauthorized",
								message: "未授权：缺少或无效的访问令牌（token），请通过 ?token= 或 Authorization: Bearer 提供。",
							},
							{ status: 401 },
						);
					}
					if (path.startsWith("/api/projects/")) {
						if (!bearer && !sessionId) return Response.json({}, { status: 401 });
						if (remoteOnly) return Response.json({ message: "此管理器不支持项目导入" }, { status: 403 });
						host.timeout(request, 0);
						return await imports.handle(request, sessionId);
					}
					if (path === "/api/files" || path.startsWith("/api/files/download/")) {
						if (!bearer && !sessionId) return Response.json({ message: "请先登录工作台。" }, { status: 401 });
						if (remoteOnly) return Response.json({ message: "远端管理器不支持浏览本机目录。" }, { status: 403 });
						host.timeout(request, 120);
						return await workspaceFiles(request, path, sessionId);
					}
					if (path === "/api/cloud") {
						if (!cloud || remoteOnly) return new Response(null, { status: 404 });
						if (!bearer && !sessionId) return new Response(null, { status: 401 });
						const localPair = !phone && !lanPeer && Boolean(sessionId);
						return await cloud.handle(request, {
							sessionId, bearer, lanDetails: localPair || bearer ? lanDetails : undefined,
							lanToggle: localPair || bearer ? localNetwork : undefined,
							phonePairing: localPair || bearer ? sessions : undefined,
						});
					}
					if (path === "/api/network-history") {
						const headers = { "Cache-Control": "private, no-store" };
						if (!bearer && !sessionId) return Response.json({}, { status: 401, headers });
						if (request.method !== "GET") return new Response(null, { status: 405, headers });
						if (!networkHistory) return Response.json({ disabled: true }, { headers });
						const data = networkHistory.read(url.searchParams.get("period") ?? "24h");
						return Response.json(data, { status: data ? 200 : 400, headers });
					}
					if (path === "/api/search") {
						if (!bearer && !sessionId) return Response.json({}, { status: 401 });
						if (remoteOnly) return Response.json({}, { status: 403 });
						host.timeout(request, 120); // Cold indexes can outlive the default HTTP idle timeout.
						return await globalSearch.handle(request);
					}
					if (path === "/api/sessions") {
						if (remoteOnly) return privateJson([]);
						const catalog = (await onListSessions?.(station.catalogOptions())) ?? [];
						return privateJson(catalog.filter(item => !station.unavailable(item.id)));
					}
					if (path === "/api/instances") return privateJson(station.list());
					if (path === "/api/bootstrap") return privateJson({ instances: station.list() });
					if (path === "/api/subagent-transcript") {
						const file = url.searchParams.get("file") ?? "";
						return await handleSubagentTranscript(file);
					}
					return Response.json(
						{ ok: false, code: "not_found", message: "未找到该 API 接口。" },
						{ status: 404 },
					);
				}

				if (!staticDir) return new Response("not found", { status: 404 });
				// Relative Location keeps the public host and lets browsers inherit the bookmark fragment.
				if ((request.method === "GET" || request.method === "HEAD") && /^\/de[ea]rflow\/?$/.test(path)) {
					return new Response(null, {
						status: 308,
						headers: { location: "/" + url.search, "cache-control": "no-store", "referrer-policy": "no-referrer" },
					});
				}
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
				if (!isRegularFile(file)) {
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
					if (!file.startsWith(root + sep) || !isRegularFile(file)) {
						return new Response("not found", { status: 404 });
					}
				}
				const asset = staticAsset(request, file);
				return asset;
			} catch (error) {
				report("manager-fetch", error);
				if (apiRequest) {
					return Response.json(
						{
							ok: false,
							code: "server_error",
							message: "本地 Web 管理器内部错误，请稍后重试或查看诊断信息。",
						},
						{ status: 500 },
					);
				}
				return new Response("server error", { status: 500 });
			}
		},
		peers: {
			open(ws) {
				try {
					if (ws.data.sessionId) {
						if (!sessions.valid(ws.data.sessionId, ws.data.sessionHost)) return ws.close(4401);
						sessions.attach(ws.data.sessionId, ws);
					}
					if (ws.data.kind === "browser") {
						const client = station.openBrowser(ws);
						probes.open(ws);
						if (modelVisibility) station.publishModelVisibility(modelVisibility.read(), client);
					}
				} catch (error) {
					report("manager-open", error);
				}
			},
			message(ws, raw) {
				try {
					if (ws.data.sessionId && !sessions.valid(ws.data.sessionId, ws.data.sessionHost)) return;
					const frame = JSON.parse(String(raw));
					if (!frame || typeof frame !== "object") return;
					if (ws.data.kind === "agent") handleAgentFrame(ws, frame);
					else if (!probes.handle(ws, frame)) handleBrowserFrame(ws, frame);
				} catch (error) {
					report("manager-message", error);
					send(ws, { type: "client.error", code: "invalid_message" });
				}
			},
			close(ws, code) {
				try {
					if (ws.data.kind === "browser") {
						probes.close(ws, code);
						sessions.detach(ws.data.sessionId, ws);
						const client = station.clientById(ws.data.id);
						if (client) station.disconnectBrowser(client);
						return;
					}
					if (station.disconnectAgent(ws).idle && !closed) armIdle();
				} catch (error) {
					report("manager-disconnect", error);
				}
			},
		},
	};
	const polling = createManagerPolling(handlers.peers);
	const server = Bun.serve({ hostname, port: preferredPort, fetch: handlers.fetch });
	// This socket is mounted only in the isolated OMP runtime. The agent
	// transport has no browser, management or file endpoints.
	let agentServer;
	if (agentSocket) {
		try {
			agentServer = Bun.serve({
				unix: agentSocket,
				fetch(request, host) {
					const url = new URL(request.url);
					if (request.headers.has("origin")) return new Response(null, { status: 403 });
					if (url.pathname === "/api/manager/identity" && request.method === "GET") {
						return Response.json({ name: "herd-omp-ui-manager", product: "herdchestra" });
					}
					if (url.pathname !== "/agent/") return new Response(null, { status: 404 });
					return polling.handle(request, host, url, "agent");
				},
			});
		} catch (error) {
			workspaceFiles.stop();
			await server.stop(true);
			throw error;
		}
	}

	// Listener identity is out-of-band. Host and proxy headers cannot select
	// the PIN cookie on the ordinary manager port.
	cloud?.bind((request, host) => handlers.fetch(request, host, { phone: true }), sessions);
	const unsubscribeCloud = cloud?.subscribe(sessions.syncCloud);
	if (cloud) sessions.syncCloud(cloud.snapshot());
	if (localNetwork) {
		localNetwork.bind(server.port, (request, host, network) => handlers.fetch(request, host, { network }));
	}
	projectTrash?.expire();
	station.onTrashExpiry(runTrash);
	const expiryTimer = setInterval(() => {
		try {
			projectTrash?.expire();
			station.onTrashExpiry(runTrash);
			sessions.expire();
			downloads.expire();
		} catch (error) {
			report("browser-session-expiry", error);
		}
	}, 15_000);
	if (typeof startupIdleTimeoutMs === "number" && startupIdleTimeoutMs > 0) {
		armIdle(startupIdleTimeoutMs);
	}

	const displayHost = formatHostForUrl(hostname);
	return {
		port: server.port,
		hostname,
		url: `http://${displayHost}:${server.port}`,
		token,
		issueTrayPin: () => sessions.issueTrayPin(),
		close,
		quit: (requestId) => requestQuit(requestId),
	};
}

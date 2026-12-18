// Per-OMP agent client that elects or connects to the fixed-port machine manager.

import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, open, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createManagerServer } from "./server.mjs";
import { createManagerTray } from "./manager-tray.mjs";
import { systemTray } from "./system-tray.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const portBusyMessage = (port) =>
	`固定端口 ${port} 已被其他服务占用；请退出占用端口的旧实例，或通过 OMP_UI_PORT 指定其他端口后重启。`;

const modeText = (mode) => `0${(mode & 0o777).toString(8)}`;

export async function sharedManagerToken() {
	const dir = join(process.env.XDG_RUNTIME_DIR || join(homedir(), ".omp", "run"), "herd-omp-ui");
	await mkdir(dir, { recursive: true, mode: 0o700 });
	const dirStat = await lstat(dir);
	const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
	const ownerHint = currentUid === null ? "当前用户" : `当前用户（uid=${currentUid}）`;
	if (
		!dirStat.isDirectory() ||
		(currentUid !== null && dirStat.uid !== currentUid) ||
		dirStat.mode & 0o077
	) {
		throw new Error(
			`共享管理器 token 目录 ${dir} 不安全：期望是仅属于${ownerHint}且 mode=700 的目录，` +
				`实际 uid=${dirStat.uid}、mode=${modeText(dirStat.mode)}。请运行 chmod 700 或删除该目录后重试。`,
		);
	}
	const path = join(dir, "token");
	try {
		const file = await open(path, "wx", 0o600);
		try {
			const token = randomBytes(24).toString("hex");
			await file.writeFile(token, "utf8");
			return token;
		} finally {
			await file.close();
		}
	} catch (error) {
		if (error?.code !== "EEXIST") throw error;
	}
	for (let i = 0; i < 20; i++) {
		const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		let token;
		try {
			const stat = await file.stat();
			if (
				!stat.isFile() ||
				(currentUid !== null && stat.uid !== currentUid) ||
				stat.mode & 0o077
			) {
				throw new Error(
					`共享管理器 token 文件 ${path} 不安全：期望是仅属于${ownerHint}且 mode=600 的普通文件，` +
						`实际 uid=${stat.uid}、mode=${modeText(stat.mode)}。请运行 chmod 600 或删除该文件后重试。`,
				);
			}
			token = (await file.readFile("utf8")).trim();
		} finally {
			await file.close();
		}
		if (token) return token;
		await sleep(25);
	}
	throw new Error(`共享管理器 token 文件 ${path} 在等待后仍为空；请检查该文件内容或删除后重试。`);
}

export async function createManagerClient(options = {}) {
	const { preferredPort = 37421, token, staticDir, diagnostics } = options;
	const instanceId = randomUUID();
	const url = `http://127.0.0.1:${preferredPort}`;
	let leader = null;
	let socket = null;
	let closed = false;
	let reconnectTimer = null;
	let revision = 0;
	const clients = new Set();
	const send = (frame) => {
		if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
	};
	const report = (label, error) => diagnostics?.record?.(label, error);
	const status = (state, reason) => options.onStatus?.(state, reason);
	const disconnectAll = () => {
		for (const clientId of clients) options.onClientDisconnect?.(clientId);
		clients.clear();
	};
	const facade = {
		port: preferredPort,
		url,
		token,
		get clientCount() {
			return clients.size;
		},
		broadcast(frame) {
			send({ type: "agent.frame", revision: ++revision, frame });
		},
		update(session, snapshot) {
			send({ type: "agent.update", session, snapshot: { ...snapshot, type: "snapshot" } });
		},
		sendToClient(clientId, frame) {
			send({ type: "agent.client_frame", clientId, frame });
		},
		async close() {
			closed = true;
			clearTimeout(reconnectTimer);
			disconnectAll();
			socket?.close();
			if (leader) await leader.close();
		},
	};
	async function connect() {
		if (closed) return;
		try {
			let identity;
			try {
				const response = await fetch(`${url}/api/manager/identity`, {
					signal: AbortSignal.timeout(750),
				});
				identity = response.ok ? await response.json() : null;
			} catch {
				// Port may be free.
			}
			if (!identity) {
				try {
					const tray = createManagerTray({ url, token, adapter: systemTray, diagnostics });
					let owner;
					owner = await createManagerServer({
						preferredPort,
						token,
						staticDir,
						onListSessions: options.onListSessions,
						ensureSession: options.ensureSession,
						newSession: options.newSession,
						diagnostics,
						onClose: async () => {
							await tray.stop();
							if (leader === owner) leader = null;
						},
					});
					leader = owner;
					void tray.start();
				} catch (error) {
					await sleep(100);
					let listenerResponded = false;
					try {
						const response = await fetch(`${url}/api/manager/identity`, {
							signal: AbortSignal.timeout(750),
						});
						listenerResponded = true;
						identity = response.ok ? await response.json() : null;
					} catch {
						// Preserve the original bind error.
					}
					if (!identity) {
						if (
							listenerResponded ||
							error?.code === "EADDRINUSE" ||
							String(error).includes("EADDRINUSE")
						) {
							throw new Error(portBusyMessage(preferredPort));
						}
						throw error;
					}
				}
			}
			if (identity && identity.name !== "herd-omp-ui-manager") {
				throw new Error(portBusyMessage(preferredPort));
			}
			if (closed) {
				await leader?.close();
				return;
			}
			const ws = new WebSocket(`${url.replace(/^http/, "ws")}/agent?token=${encodeURIComponent(token)}`);
			socket = ws;
			ws.onopen = async () => {
				try {
					const snapshot = (await options.onBootstrap?.()) ?? {};
					send({
						type: "agent.register",
						instanceId,
						pid: process.pid,
						launchId: process.env.OMP_UI_LAUNCH_ID ?? process.env.HERD_OMP_UI_LAUNCH_ID,
						mode: options.mode,
						capabilities: options.instanceCapabilities,
						session: snapshot.session ?? {},
						snapshot: { ...snapshot, type: "snapshot" },
					});
				} catch (error) {
					report("manager-register", error);
					status("error", "本地 Web 管理器注册失败，正在重试；请稍后再次输入 /web。");
					ws.close();
				}
			};
			ws.onmessage = (event) => {
				try {
					const frame = JSON.parse(String(event.data));
					if (frame.type === "manager.registered" && frame.instanceId === instanceId) {
						status("connected");
					} else if (frame.type === "manager.command") {
						const command = frame.command;
						const clientId = frame.clientId;
						const normalized =
							command?.payload && typeof command.payload === "object"
								? { ...command.payload, ...command, payload: command.payload }
								: command;
						const requestId = normalized?.requestId ?? normalized?.payload?.requestId;
						Promise.resolve()
							.then(() => options.onClientCommand?.(normalized, clientId))
							.catch((error) => {
								report("manager-command", error);
								if (clientId && requestId) {
									send({
										type: "agent.client_frame",
										clientId,
										frame: { type: "command.result", requestId, ok: false, code: "failed" },
									});
								}
							});
					} else if (frame.type === "manager.client_connected") {
						clients.add(frame.clientId);
						options.onClientConnect?.(frame.clientId);
					} else if (frame.type === "manager.client_disconnected") {
						clients.delete(frame.clientId);
						options.onClientDisconnect?.(frame.clientId);
					} else if (frame.type === "manager.snapshot_request") {
						const snapshotRevision = revision;
						Promise.resolve(options.onBootstrap?.())
							.then((snapshot) =>
								send({
									type: "agent.client_frame",
									clientId: frame.clientId,
									generation: frame.generation,
									revision: snapshotRevision,
									frame: { ...snapshot, type: "snapshot" },
								}),
							)
							.catch((error) => report("manager-snapshot", error));
					} else if (frame.type === "manager.shutdown") {
						Promise.resolve()
							.then(() => options.onShutdown?.(frame))
							.catch((error) => report("manager-shutdown", error));
					}
				} catch (error) {
					report("manager-message", error);
				}
			};
			ws.onerror = (error) => {
				report("manager-socket", error);
				status("error", "无法连接本地 Web 管理器（可能是认证失败或端口被占用），正在重试；请稍后再次输入 /web。");
			};
			ws.onclose = () => {
				disconnectAll();
				if (!closed) {
					status("disconnected", "本地 Web 管理器连接已断开，正在重试；请稍后再次输入 /web。");
					reconnectTimer = setTimeout(() => void connect(), 500);
				}
			};
		} catch (error) {
			report("manager-connect", error);
			const detail = error instanceof Error ? error.message : String(error ?? "");
			status(
				"error",
				/[\u4e00-\u9fff]/.test(detail)
					? detail
					: "无法启动本地 Web 管理器，正在重试；请检查端口是否被占用（可用 OMP_UI_PORT 指定其他端口），或稍后再次输入 /web。",
			);
			if (!closed) reconnectTimer = setTimeout(() => void connect(), 1000);
		}
	}
	await connect();
	return facade;
}

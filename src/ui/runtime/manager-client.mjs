// Per-OMP agent client that probes, optionally auto-spawns, and connects to the
// standalone Herdchestra Web UI manager process.

import { Fetch, io } from "socket.io-client";
import { randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLaunchContext, removeLaunchContext } from "./launch-context.mjs";
import { ensureDisplayEnv } from "./display-env.mjs";

const MANAGER_MAIN_PATH = fileURLToPath(new URL("./manager-main.mjs", import.meta.url));
const LOCK_STALE_MS = 15_000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const portBusyMessage = (port) =>
	`固定端口 ${port} 已被其他服务占用；请退出占用端口的旧实例，或通过 HERD_OMP_UI_URL 指定其他地址后重启。`;

const modeText = (mode) => `0${(mode & 0o777).toString(8)}`;

function runtimeDirPath() {
	return join(process.env.XDG_RUNTIME_DIR || join(homedir(), ".omp", "run"), "herd-omp-ui");
}

function launchContextDirectory() {
	return join(runtimeDirPath(), "launch");
}

export function managerEndpointPath() {
	return join(runtimeDirPath(), "manager.json");
}

export async function writeManagerEndpoint({ url, port, pid = process.pid }) {
	const dir = await ensurePrivateRuntimeDir();
	const target = join(dir, "manager.json");
	const tmp = `${target}.tmp-${pid}`;
	await writeFile(tmp, JSON.stringify({ url, port, pid }), { mode: 0o600 });
	await rename(tmp, target);
	return target;
}

export async function removeManagerEndpoint(pid = process.pid) {
	const target = managerEndpointPath();
	try {
		const raw = await readFile(target, "utf8");
		const data = JSON.parse(raw);
		if (data?.pid && data.pid !== pid) return;
	} catch {
		return;
	}
	await unlink(target).catch(() => {});
}

export async function readManagerEndpoint() {
	try {
		const raw = await readFile(managerEndpointPath(), "utf8");
		const data = JSON.parse(raw);
		if (typeof data?.url === "string" && data.url.startsWith("http")) {
			return { url: data.url.replace(/\/+$/, ""), port: Number(data.port) || 0, pid: data.pid };
		}
	} catch {
		// No live endpoint record yet.
	}
	return null;
}

async function ensurePrivateRuntimeDir() {
	const dir = runtimeDirPath();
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
			`共享管理器 runtime 目录 ${dir} 不安全：期望是仅属于${ownerHint}且 mode=700 的目录，` +
				`实际 uid=${dirStat.uid}、mode=${modeText(dirStat.mode)}。请运行 chmod 700 或删除该目录后重试。`,
		);
	}
	return dir;
}

export async function sharedManagerToken() {
	const dir = await ensurePrivateRuntimeDir();
	const currentUid = typeof process.getuid === "function" ? process.getuid() : null;
	const ownerHint = currentUid === null ? "当前用户" : `当前用户（uid=${currentUid}）`;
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
			const info = await file.stat();
			if (
				!info.isFile() ||
				(currentUid !== null && info.uid !== currentUid) ||
				info.mode & 0o077
			) {
				throw new Error(
					`共享管理器 token 文件 ${path} 不安全：期望是仅属于${ownerHint}且 mode=600 的普通文件，` +
						`实际 uid=${info.uid}、mode=${modeText(info.mode)}。请运行 chmod 600 或删除该文件后重试。`,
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

async function probeIdentity(url, timeoutMs = 750) {
	try {
		const response = await fetch(`${url}/api/manager/identity`, {
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!response.ok) return null;
		return await response.json();
	} catch {
		return null;
	}
}

async function acquireManagerLock({ timeoutMs = 5_000 } = {}) {
	const dir = await ensurePrivateRuntimeDir();
	const lockPath = join(dir, "manager.lock");
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const handle = await open(lockPath, "wx", 0o600);
			try {
				await handle.writeFile(String(process.pid), "utf8");
			} finally {
				await handle.close();
			}
			return async () => {
				await unlink(lockPath).catch(() => {});
			};
		} catch (error) {
			if (error?.code !== "EEXIST") throw error;
			try {
				const info = await stat(lockPath);
				if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
					await unlink(lockPath).catch(() => {});
					continue;
				}
			} catch {
				continue;
			}
			await sleep(50);
		}
	}
	return null;
}

export async function spawnStandaloneManager({ ompPath, url, port, token, diagnostics } = {}) {
	const binary = ompPath ?? Bun.which("omp") ?? process.execPath;
	const contextPath = await createLaunchContext({
		directory: launchContextDirectory(),
		url,
		port,
		token,
	});
	const env = {
		...process.env,
		BUN_BE_BUN: "1",
		OMP_UI_LAUNCH_CONTEXT: contextPath,
	};
	ensureDisplayEnv(env);
	try {
		const child = Bun.spawn([binary, MANAGER_MAIN_PATH, "--ephemeral"], {
			env,
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
			detached: true,
		});
		child.unref?.();
		const timer = setTimeout(() => {
			void removeLaunchContext(contextPath).catch((error) =>
				diagnostics?.record?.("launch-context-cleanup", error),
			);
		}, 60_000);
		timer.unref?.();
		return child;
	} catch (error) {
		await removeLaunchContext(contextPath).catch((cleanupError) =>
			diagnostics?.record?.("launch-context-cleanup", cleanupError),
		);
		throw error;
	}
}

export async function createManagerClient(options = {}) {
	const {
		preferredPort = 37421,
		token,
		autoSpawn = false,
		spawnManager = spawnStandaloneManager,
		ompPath,
		diagnostics,
	} = options;
	const rawUrl = options.managerUrl ?? options.url ?? options.baseUrl ?? `http://127.0.0.1:${preferredPort}`;
	const configuredUrl = String(rawUrl).replace(/\/+$/, "");
	const configuredPort = Number(options.port ?? preferredPort);
	const useDiscovery = configuredPort === 0;
	let activeUrl = configuredUrl;
	let activePort = configuredPort;
	const instanceId = randomUUID();
	let socket = null;
	let closed = false;
	let reconnectTimer = null;
	let revision = 0;
	const clients = new Set();
	const send = (frame) => {
		if (socket?.connected) socket.send(JSON.stringify(frame));
	};
	const report = (label, error) => diagnostics?.record?.(label, error);
	const status = (state, reason) => options.onStatus?.(state, reason);
	const disconnectAll = () => {
		for (const clientId of clients) options.onClientDisconnect?.(clientId);
		clients.clear();
	};
	const facade = {
		get port() {
			return activePort;
		},
		get url() {
			return activeUrl;
		},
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
		},
	};

	async function ensureManagerReady() {
		const probeTarget = async (timeoutMs = 750) => {
			if (useDiscovery) {
				const found = await readManagerEndpoint();
				if (found?.url) {
					const id = await probeIdentity(found.url, timeoutMs);
					if (id) {
						activeUrl = found.url;
						activePort = found.port || Number(new URL(found.url).port) || 0;
						return id;
					}
				}
				return null;
			}
			return await probeIdentity(configuredUrl, timeoutMs);
		};
		let identity = await probeTarget();
		if (identity) return identity;
		if (!autoSpawn) return null;

		const release = await acquireManagerLock();
		try {
			identity = await probeTarget();
			if (identity) return identity;
			await spawnManager({ ompPath, url: configuredUrl, port: configuredPort, token, diagnostics });
			const deadline = Date.now() + 8_000;
			while (!closed && Date.now() < deadline) {
				identity = await probeTarget(500);
				if (identity) return identity;
				await sleep(80);
			}
			return null;
		} finally {
			if (release) await release();
		}
	}

	async function connect() {
		if (closed) return;
		try {
			const identity = await ensureManagerReady();
			if (identity && identity.name !== "herd-omp-ui-manager") {
				throw new Error(portBusyMessage(activePort));
			}
			if (closed) return;
			if (!identity) {
				status(
					"disconnected",
					autoSpawn
						? "本地 Web 管理器尚未就绪，正在重试；请稍后再次输入 /web。"
						: `无法连接到远端 Web 管理器（${activeUrl}），正在重试。`,
				);
				reconnectTimer = setTimeout(() => void connect(), 500);
				return;
			}

			const ws = io(activeUrl, {
				path: "/agent/", transports: [Fetch], upgrade: false, forceNew: true, reconnection: false,
				extraHeaders: options.agentOnly ? {} : { Authorization: "Bearer " + token },
			});
			socket = ws;
			ws.on("connect", async () => {
				try {
					const snapshot = (await options.onBootstrap?.()) ?? {};
					if (socket !== ws || !ws.connected || closed) return;
					send({
						type: "agent.register",
						instanceId,
						pid: process.pid,
						launchDirectories: options.launchDirectories?.(),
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
			});
			ws.on("message", raw => {
				try {
					const frame = JSON.parse(raw);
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
					} else if (frame.type === "manager.idle_exit") {
						const ready = options.canExitSession?.(frame.sessionId) === true;
						send({ type: "agent.idle_exit", sessionId: frame.sessionId, ready });
						if (ready) void Promise.resolve().then(() => options.onShutdown?.(frame))
							.catch(error => report("manager-idle-exit", error));
					} else if (frame.type === "manager.shutdown") {
						Promise.resolve()
							.then(() => options.onShutdown?.(frame))
							.catch((error) => report("manager-shutdown", error));
					}
				} catch (error) {
					report("manager-message", error);
				}
			});
			function retry(error) {
				if (socket !== ws || closed) return;
				socket = null;
				ws.close();
				disconnectAll();
				if (error) {
					report("manager-socket", error);
					status("error", "无法连接本地 Web 管理器（可能是认证失败或端口被占用），正在重试；请稍后再次输入 /web。");
				} else {
					status("disconnected", "本地 Web 管理器连接已断开，正在重试；请稍后再次输入 /web。");
				}
				if (!closed) reconnectTimer = setTimeout(() => void connect(), 500);
			}
			ws.on("connect_error", retry);
			ws.on("disconnect", () => retry());
		} catch (error) {
			report("manager-connect", error);
			const detail = error instanceof Error ? error.message : String(error ?? "");
			status(
				"error",
				/[\u4e00-\u9fff]/.test(detail)
					? detail
					: "无法连接本地 Web 管理器，正在重试；请检查 HERD_OMP_UI_URL 或端口占用后稍后重试。",
			);
			if (!closed) reconnectTimer = setTimeout(() => void connect(), 1000);
		}
	}
	await connect();
	return facade;
}

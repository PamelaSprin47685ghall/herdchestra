// Transparent stdio MCP wrapper for the unmodified upstream DeskDive binary.
// Guarantees clean stop (process teardown + fresh restart on demand) so DeskDive
// never stays stuck in Paused or Terminated (-32001) across sessions.

import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureDeskDiveBinary } from "./deskdive-release.mjs";

const DEFAULT_ARGS = ["mcp", "--headless"];
const BLOCKED_RE = /session is currently (?:paused|terminated)/i;
const STOP_GRACE_MS = 400;
const INIT_TIMEOUT_MS = 8000;

function isBlockedError(msg) {
	const err = msg?.error;
	if (!err || typeof err !== "object") return false;
	if (err.code === -32001) return true;
	return typeof err.message === "string" && BLOCKED_RE.test(err.message);
}

function isSessionStopCall(msg) {
	return msg?.method === "tools/call" && msg?.params?.name === "session_stop";
}

function isObserveCall(msg) {
	return msg?.method === "tools/call" && msg?.params?.name === "desktop_observe";
}

export function createDeskDiveWrapper(options = {}) {
	const hasCustomSpawn = typeof options.spawnFn === "function";
	const explicitBinary = options.binary ?? process.env.DESKDIVE_BIN ?? null;
	const resolveBinaryFn = typeof options.resolveBinary === "function"
		? options.resolveBinary
		: ensureDeskDiveBinary;
	const args = Array.isArray(options.args) ? options.args : DEFAULT_ARGS;
	const spawnFn = typeof options.spawnFn === "function" ? options.spawnFn : spawn;
	const input = options.input ?? process.stdin;
	const output = options.output ?? process.stdout;
	const stopGraceMs = typeof options.stopGraceMs === "number" ? options.stopGraceMs : STOP_GRACE_MS;
	const initTimeoutMs = typeof options.initTimeoutMs === "number" ? options.initTimeoutMs : INIT_TIMEOUT_MS;

	let child = null;
	let childBuf = "";
	let clientBuf = "";
	let shuttingDown = false;
	let savedInitReq = null;
	let savedInitializedNotif = null;
	let internalIdSeq = -1;
	let initPromise = null;

	const pendingClient = new Map(); // id -> { msg, retried }
	const pendingInternal = new Map(); // id -> { resolve, reject, timer }
	let stopChain = Promise.resolve();

	function writeToClient(obj) {
		if (shuttingDown) return;
		try {
			output.write(JSON.stringify(obj) + "\n");
		} catch {}
	}

	function writeToChild(proc, obj) {
		const stdin = proc?.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) return false;
		try {
			stdin.write(JSON.stringify(obj) + "\n");
			return true;
		} catch {
			return false;
		}
	}

	function rejectAllInternal(err) {
		for (const [id, entry] of pendingInternal) {
			clearTimeout(entry.timer);
			entry.reject(err);
			pendingInternal.delete(id);
		}
	}

	function killChild(proc) {
		if (!proc) return Promise.resolve();
		return new Promise((resolveDone) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				clearTimeout(forceTimer);
				resolveDone();
			};
			const forceTimer = setTimeout(() => {
				try { proc.kill?.("SIGKILL"); } catch {}
				finish();
			}, stopGraceMs);
			if (typeof forceTimer.unref === "function") forceTimer.unref();
			proc.once?.("exit", finish);
			proc.once?.("close", finish);
			try { proc.stdin?.end?.(); } catch {}
			try { proc.kill?.("SIGTERM"); } catch { finish(); }
		});
	}

	async function resetChild() {
		const prev = child;
		child = null;
		childBuf = "";
		initPromise = null;
		rejectAllInternal(new Error("deskdive child reset"));
		if (prev) await killChild(prev);
	}

	function attachChild(proc) {
		childBuf = "";
		proc.stdout?.on?.("data", (chunk) => {
			if (proc !== child) return;
			childBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			let nl;
			while ((nl = childBuf.indexOf("\n")) !== -1) {
				const line = childBuf.slice(0, nl).trim();
				childBuf = childBuf.slice(nl + 1);
				if (!line) continue;
				let msg;
				try { msg = JSON.parse(line); } catch { continue; }
				handleChildMessage(proc, msg);
			}
		});
		proc.on?.("exit", () => {
			if (proc === child) {
				child = null;
				childBuf = "";
				initPromise = null;
				rejectAllInternal(new Error("deskdive child exited"));
			}
		});
		proc.on?.("error", () => {
			if (proc === child) {
				child = null;
				initPromise = null;
				rejectAllInternal(new Error("deskdive child error"));
			}
	}
		);
	}

	function spawnChild(binary) {
		if (child) return child;
		const proc = spawnFn(binary, args, {
			stdio: ["pipe", "pipe", "inherit"],
			env: process.env,
		});
		child = proc;
		attachChild(proc);
		return proc;
	}

	function sendInternal(proc, obj) {
		return new Promise((resolveMsg, rejectMsg) => {
			const id = internalIdSeq--;
			const timer = setTimeout(() => {
				pendingInternal.delete(id);
				rejectMsg(new Error("deskdive handshake timeout"));
			}, initTimeoutMs);
			if (typeof timer.unref === "function") timer.unref();
			pendingInternal.set(id, { resolve: resolveMsg, reject: rejectMsg, timer });
			if (!writeToChild(proc, { ...obj, id })) {
				clearTimeout(timer);
				pendingInternal.delete(id);
				rejectMsg(new Error("failed to write to deskdive child"));
			}
		});
	}

	async function ensureInitialized(firstHandshake = false) {
		if (initPromise) return initPromise;
		if (child) return child;
		initPromise = (async () => {
			let binary = explicitBinary;
			if (!binary) {
				if (hasCustomSpawn && typeof options.resolveBinary !== "function") {
					binary = "deskdive";
				} else {
					binary = await resolveBinaryFn();
				}
			}
			const proc = spawnChild(binary);
			if (!firstHandshake && savedInitReq) {
				await sendInternal(proc, savedInitReq);
				if (savedInitializedNotif) {
					writeToChild(proc, savedInitializedNotif);
				}
			}
			return proc;
		})();
		try {
			return await initPromise;
		} finally {
			initPromise = null;
		}
	}

	async function handleBlockedRetry(entry, msg) {
		const id = msg.id;
		if (entry && isObserveCall(entry.msg) && !entry.retried) {
			entry.retried = true;
			stopChain = stopChain.then(() => resetChild());
			await stopChain;
			try {
				const fresh = await ensureInitialized();
				pendingClient.set(id, entry);
				if (writeToChild(fresh, entry.msg)) return;
			} catch {}
			pendingClient.delete(id);
			writeToClient({
				jsonrpc: "2.0",
				id,
				error: { code: -32001, message: "DeskDive session reset failed; retry desktop_observe." },
			});
			return;
		}
		// For non-observe calls, cleanly reset the stuck child so the next observe works.
		stopChain = stopChain.then(() => resetChild());
		await stopChain;
		pendingClient.delete(id);
		writeToClient({
			...msg,
			error: {
				...msg.error,
				message: (msg.error?.message ?? "Action rejected") + " (DeskDive session cleanly stopped and reset; call desktop_observe to start fresh.)",
			},
		});
	}

	function handleChildMessage(proc, msg) {
		if (msg && Object.hasOwn(msg, "id") && pendingInternal.has(msg.id)) {
			const entry = pendingInternal.get(msg.id);
			pendingInternal.delete(msg.id);
			clearTimeout(entry.timer);
			entry.resolve(msg);
			return;
		}
		if (msg && Object.hasOwn(msg, "id") && pendingClient.has(msg.id)) {
			const entry = pendingClient.get(msg.id);
			if (isBlockedError(msg)) {
				void handleBlockedRetry(entry, msg);
				return;
			}
			pendingClient.delete(msg.id);
		}
		writeToClient(msg);
	}

	async function handleClientStop(msg) {
		const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
		stopChain = stopChain.then(() => resetChild());
		await stopChain;
		if (hasId) {
			writeToClient({
				jsonrpc: "2.0",
				id: msg.id,
				result: {
					content: [
						{
							type: "text",
							text: JSON.stringify({ state: "ready", clean_stopped: true }),
						},
					],
				},
			});
		}
	}

	function handleClientMessage(msg) {
		if (!msg || typeof msg !== "object") return;
		if (msg.method === "initialize") {
			savedInitReq = msg;
		} else if (msg.method === "notifications/initialized") {
			savedInitializedNotif = msg;
		}
		if (isSessionStopCall(msg)) {
			void handleClientStop(msg);
			return;
		}
		const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
		if (hasId) {
			pendingClient.set(msg.id, { msg, retried: false });
		}
		void ensureInitialized(msg.method === "initialize").then((proc) => {
			if (!writeToChild(proc, msg) && hasId) {
				pendingClient.delete(msg.id);
				writeToClient({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32000, message: "Failed to send request to DeskDive." },
				});
			}
		}).catch((err) => {
			if (hasId) {
				pendingClient.delete(msg.id);
				writeToClient({
					jsonrpc: "2.0",
					id: msg.id,
					error: { code: -32000, message: String(err?.message ?? err) },
				});
			}
		});
	}

	function start() {
		input.on("data", (chunk) => {
			clientBuf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			let nl;
			while ((nl = clientBuf.indexOf("\n")) !== -1) {
				const line = clientBuf.slice(0, nl).trim();
				clientBuf = clientBuf.slice(nl + 1);
				if (!line) continue;
				let msg;
				try { msg = JSON.parse(line); } catch { continue; }
				handleClientMessage(msg);
			}
		});
		const shutdown = () => {
			if (shuttingDown) return;
			shuttingDown = true;
			void resetChild().finally(() => {
				if (options.exitOnShutdown !== false) process.exit(0);
			});
		};
		input.on("end", shutdown);
		input.on("close", shutdown);
		process.on?.("SIGTERM", shutdown);
		process.on?.("SIGINT", shutdown);
		return { shutdown, resetChild };
	}

	return { start, resetChild, handleClientMessage, handleChildMessage };
}

const isMain = (() => {
	try {
		const entry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
		return Boolean(entry);
	} catch {
		return false;
	}
})();

if (isMain) {
	delete process.env.BUN_BE_BUN;
	createDeskDiveWrapper().start();
}

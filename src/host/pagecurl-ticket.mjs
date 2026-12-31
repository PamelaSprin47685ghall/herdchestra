// Thin async Ticket module managing the DeskDive page-curl overlay subprocess.
// Owns all subprocess I/O, line-delimited JSON protocol parsing, and catch-all
// error boundaries so overlay failures never crash host sessions.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOST_DIR = dirname(fileURLToPath(import.meta.url));
const MAX_LINE_BYTES = 16384;

export function resolveOverlayBinary(options = {}) {
	if (typeof options.binaryPath === "string" && options.binaryPath) {
		return options.binaryPath;
	}
	const platform = options.platform ?? process.platform;
	const arch = options.arch ?? process.arch;
	const ext = platform === "win32" ? ".exe" : "";
	const archCandidate = join(HOST_DIR, "overlay", `deskdive-pagecurl-${platform}-${arch}${ext}`);
	if (existsSync(archCandidate)) return archCandidate;
	return join(HOST_DIR, "overlay", `deskdive-pagecurl${ext}`);
}

export function hasOverlayDisplay(options = {}) {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	if (platform === "linux") {
		return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
	}
	return true;
}

function safeWriteLine(proc, line) {
	try {
		const stdin = proc?.stdin;
		if (!stdin || stdin.destroyed || !stdin.writable) return false;
		stdin.write(line + "\n");
		return true;
	} catch {
		return false;
	}
}

function safeTerminate(proc) {
	try {
		const stdin = proc?.stdin;
		if (stdin && !stdin.destroyed) {
			try { stdin.write("quit\n"); } catch {}
			try { stdin.end(); } catch {}
		}
	} catch {}
	try {
		if (proc && !proc.killed) {
			proc.kill?.();
		}
	} catch {}
}

function buildArgs(options) {
	const args = ["--hidden"];
	if (options.noGrab) args.push("--no-grab");
	if (typeof options.timeoutSecs === "number" && Number.isFinite(options.timeoutSecs) && options.timeoutSecs > 0) {
		args.push("--timeout", String(options.timeoutSecs));
	}
	return args;
}

function attachStdoutProtocol(handle, onReclaim, onError) {
	let buffer = "";
	let droppingOverflow = false;
	const stdout = handle.proc?.stdout;
	if (!stdout || typeof stdout.on !== "function") return;

	stdout.on("data", (chunk) => {
		if (handle.closed) return;
		try {
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			let offset = 0;
			while (offset < text.length) {
				if (handle.closed) return;
				const nl = text.indexOf("\n", offset);
				if (nl === -1) {
					if (!droppingOverflow) {
						const rest = text.slice(offset);
						if (buffer.length + rest.length > MAX_LINE_BYTES) {
							buffer = "";
							droppingOverflow = true;
						} else {
							buffer += rest;
						}
					}
					break;
				}
				const segment = text.slice(offset, nl);
				offset = nl + 1;
				if (droppingOverflow) {
					droppingOverflow = false;
					buffer = "";
					continue;
				}
				const fullLine = buffer + segment;
				buffer = "";
				if (fullLine.length > MAX_LINE_BYTES) continue;
				const line = fullLine.trim();
				if (!line) continue;
				let msg;
				try {
					msg = JSON.parse(line);
				} catch {
					continue;
				}
				if (handle.closed) return;
				if (msg?.event === "reclaim") {
					const reason = typeof msg.reason === "string" && msg.reason ? msg.reason : "click";
					const cb = handle.onReclaim ?? onReclaim;
					if (typeof cb === "function") {
						cb(handle.epoch, reason);
					}
				}
			}
		} catch (err) {
			onError?.(err);
		}
	});
}

export function createPageCurlController(options = {}) {
	const spawnFn = typeof options.spawnFn === "function" ? options.spawnFn : spawn;
	const existsFn = typeof options.existsFn === "function" ? options.existsFn : existsSync;
	const defaultOnReclaim = typeof options.onReclaim === "function" ? options.onReclaim : null;
	const onError = typeof options.onError === "function" ? options.onError : null;
	const handles = new WeakMap();

	async function runShowTicket(mgr, epoch, onReclaim) {
		try {
			const existing = handles.get(mgr);
			if (existing && !existing.closed) {
				if (safeWriteLine(existing.proc, "show")) {
					existing.epoch = epoch;
					if (typeof onReclaim === "function") existing.onReclaim = onReclaim;
					return { ok: true, reused: true };
				}
				existing.closed = true;
				handles.delete(mgr);
				safeTerminate(existing.proc);
			}
			const binary = resolveOverlayBinary(options);
			const usingMockSpawn = typeof options.spawnFn === "function";
			if (!usingMockSpawn && (!hasOverlayDisplay(options) || !existsFn(binary))) {
				return { ok: false, reason: "unavailable" };
			}
			const proc = spawnFn(binary, buildArgs(options), { stdio: ["pipe", "pipe", "ignore"], env: options.env ?? process.env });
			if (!proc) return { ok: false, reason: "spawn-failed" };
			const handle = { proc, epoch, onReclaim: typeof onReclaim === "function" ? onReclaim : defaultOnReclaim, closed: false };
			handles.set(mgr, handle);
			const cleanup = () => { handle.closed = true; if (handles.get(mgr) === handle) handles.delete(mgr); };
			if (typeof proc.on === "function") {
				proc.on("exit", cleanup);
				proc.on("close", cleanup);
				proc.on("error", (err) => { cleanup(); onError?.(err); });
			}
			if (typeof proc.stdin?.on === "function") proc.stdin.on("error", () => {});
			if (typeof proc.stdout?.on === "function") proc.stdout.on("error", () => {});
			attachStdoutProtocol(handle, defaultOnReclaim, onError);
			if (!safeWriteLine(proc, "show")) {
				cleanup();
				safeTerminate(proc);
				return { ok: false, reason: "write-failed" };
			}
			return { ok: true, reused: false };
		} catch (err) {
			onError?.(err);
			return { ok: false, reason: "error" };
		}
	}

	async function runHideTicket(mgr) {
		try {
			const handle = handles.get(mgr);
			if (!handle || handle.closed) return { ok: false, reason: "not-running" };
			return { ok: safeWriteLine(handle.proc, "hide") };
		} catch (err) {
			onError?.(err);
			return { ok: false, reason: "error" };
		}
	}

	async function runDisposeTicket(mgr) {
		try {
			const handle = handles.get(mgr);
			if (!handle) return { ok: true, alreadyClosed: true };
			handle.closed = true;
			handles.delete(mgr);
			safeTerminate(handle.proc);
			return { ok: true };
		} catch (err) {
			onError?.(err);
			return { ok: false, reason: "error" };
		}
	}

	return {
		show: (mgr, epoch, onReclaim) => (!mgr || typeof mgr !== "object") ? Promise.resolve({ ok: false, reason: "invalid-mgr" }) : runShowTicket(mgr, epoch, onReclaim).catch((err) => { onError?.(err); return { ok: false, reason: "error" }; }),
		hide: (mgr) => (!mgr || typeof mgr !== "object") ? Promise.resolve({ ok: false, reason: "invalid-mgr" }) : runHideTicket(mgr).catch((err) => { onError?.(err); return { ok: false, reason: "error" }; }),
		dispose: (mgr) => (!mgr || typeof mgr !== "object") ? Promise.resolve({ ok: false, reason: "invalid-mgr" }) : runDisposeTicket(mgr).catch((err) => { onError?.(err); return { ok: false, reason: "error" }; }),
	};
}

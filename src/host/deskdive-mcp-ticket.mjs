// Thin async Ticket resolving DeskDive binary and mounting via o2ctl.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DESKDIVE_MCP_SERVER_NAME } from "./deskdive-mcp-station.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TIMEOUT_MS = 15_000;

const defaultExec = (cmd, args, opts = {}) => new Promise((ok, fail) => {
	execFile(cmd, args, { timeout: opts.timeout ?? TIMEOUT_MS, env: opts.env ?? process.env }, (err, out, errOut) => {
		if (err) { err.stdout = out; err.stderr = errOut; fail(err); return; }
		ok({ stdout: String(out ?? ""), stderr: String(errOut ?? "") });
	});
});

export function resolveDeskDiveBinary(opts = {}) {
	const exists = typeof opts.existsFn === "function" ? opts.existsFn : existsSync;
	const platform = opts.platform ?? process.platform;
	const env = opts.env ?? process.env;
	const root = typeof opts.repoRoot === "string" && opts.repoRoot ? opts.repoRoot : REPO_ROOT;
	const home = typeof opts.homeDir === "string" && opts.homeDir ? opts.homeDir : homedir();
	const bin = platform === "win32" ? "deskdive.exe" : "deskdive";
	const list = [];
	if (typeof opts.binaryPath === "string" && opts.binaryPath) list.push(opts.binaryPath);
	if (typeof env.DESKDIVE_BIN === "string" && env.DESKDIVE_BIN) list.push(env.DESKDIVE_BIN);
	list.push(join(root, "vendor", "DeskDive", "target", "release", bin));
	if (typeof env.PATH === "string" && env.PATH) {
		for (const d of env.PATH.split(platform === "win32" ? ";" : ":")) if (d) list.push(join(d, bin));
	}
	list.push(join(home, ".local", "bin", bin), join(home, ".cargo", "bin", bin));
	for (const p of list) { try { if (exists(p)) return p; } catch {} }
	return null;
}

export function isDeskDiveMountedOutput(stdout) {
	if (typeof stdout !== "string") return false;
	const s = stdout.trim();
	if (!s || /^no mcp servers\b/i.test(s)) return false;
	const re = new RegExp("^\\s*(?:[-*]\\s+)?" + DESKDIVE_MCP_SERVER_NAME + "(?:\\s|:|$)", "i");
	return s.split(/\r?\n/).some((line) => re.test(line));
}

export function createDeskDiveMcpController(opts = {}) {
	const execFn = typeof opts.execFn === "function" ? opts.execFn : defaultExec;
	const onError = typeof opts.onError === "function" ? opts.onError : null;
	const disposed = new WeakSet();

	async function run(mgr, epoch, spec, onDone) {
		const done = (r) => { if (typeof onDone === "function") try { onDone(epoch, r); } catch {} return r; };
		try {
			const binaryPath = resolveDeskDiveBinary({ ...opts, binaryPath: spec?.binaryPath ?? opts.binaryPath });
			if (!binaryPath) return done({ ok: false, reason: "no-binary" });
			const name = spec?.serverName || DESKDIVE_MCP_SERVER_NAME;
			const eo = { env: opts.env ?? process.env, timeout: opts.timeoutMs ?? TIMEOUT_MS };
			let listRes;
			try { listRes = await execFn("o2ctl", ["mcp", "list"], eo); }
			catch (e) { return done(e?.code === "ENOENT" ? { ok: false, reason: "no-o2ctl" } : { ok: false, reason: e?.message || "list-failed", binaryPath }); }
			if (disposed.has(mgr)) return done({ ok: false, reason: "disposed", binaryPath });
			if (isDeskDiveMountedOutput(listRes?.stdout)) return done({ ok: true, alreadyMounted: true, binaryPath });
			try {
				await execFn("o2ctl", ["mcp", "mount", name, "--", binaryPath, "mcp"], eo);
				return done({ ok: true, alreadyMounted: false, binaryPath });
			} catch (e) {
				return done(e?.code === "ENOENT" ? { ok: false, reason: "no-o2ctl" } : { ok: false, reason: e?.message || "mount-failed", binaryPath });
			}
		} catch (e) {
			onError?.(e);
			return done({ ok: false, reason: e?.message || "mount-failed" });
		}
	}

	return {
		mount: (mgr, epoch, spec, onDone) => {
			if (!mgr || typeof mgr !== "object") { const r = { ok: false, reason: "invalid-mgr" }; if (typeof onDone === "function") try { onDone(epoch, r); } catch {} return Promise.resolve(r); }
			disposed.delete(mgr);
			return run(mgr, epoch, spec, onDone).catch((e) => { onError?.(e); const r = { ok: false, reason: "mount-failed" }; if (typeof onDone === "function") try { onDone(epoch, r); } catch {} return r; });
		},
		dispose: (mgr) => { if (mgr && typeof mgr === "object") disposed.add(mgr); },
	};
}

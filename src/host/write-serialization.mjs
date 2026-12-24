// Clean-room FIFO write serialization queue for file-mutating tools.
// Disjoint paths run concurrently; overlapping paths run in arrival order;
// unparseable targets take an exclusive lock; nested writes never self-deadlock.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

const WRITE_TOOLS = new Set(["edit", "write", "ast_edit", "apply_patch", "manage_skill"]);
const PATCH_FILE_RE = /^\*\*\*[ \t]+(?:Add|Update|Delete) File:[ \t]*(.+)$/;
const PATCH_MOVE_RE = /^\*\*\*[ \t]+Move to:[ \t]*(.+)$/;
const GLOB_RE = /[*?[\]{}]/;

export function isWriteTool(name) {
	return WRITE_TOOLS.has(name);
}

export function abortedError(signal) {
	if (signal?.reason instanceof Error) return signal.reason;
	const err = new Error("Tool call aborted before execution.");
	err.name = "AbortError";
	err.code = "TOOL_ABORTED";
	return err;
}

function isExistingFile(target) {
	try {
		return fs.statSync(target).isFile();
	} catch {
		return false;
	}
}

function realpathOrNearestParent(target) {
	try {
		return fs.realpathSync.native(target);
	} catch {
		const tail = [];
		let cursor = target;
		for (;;) {
			const parent = path.dirname(cursor);
			if (parent === cursor) return target;
			tail.unshift(path.basename(cursor));
			try {
				return path.join(fs.realpathSync.native(parent), ...tail);
			} catch {
				cursor = parent;
			}
		}
	}
}

export function normalizeTargetPath(raw, cwd) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return `url:${trimmed}`;

	let candidate = trimmed;
	if (candidate === "~" || candidate.startsWith("~/") || candidate.startsWith("~\\")) {
		candidate = os.homedir() + candidate.slice(1);
	} else if (/^~[^/\\]/.test(candidate)) {
		return null;
	}

	const base = typeof cwd === "string" && cwd.trim() ? cwd : null;
	const isDrive = /^[A-Za-z]:[\\/]/.test(candidate);
	let resolved;
	if (isDrive && process.platform !== "win32") {
		resolved = candidate;
	} else if (isDrive || candidate.startsWith("/")) {
		resolved = path.resolve(candidate);
	} else if (base) {
		resolved = path.resolve(base, candidate);
	} else {
		return null;
	}

	if (!isDrive) {
		const colon = resolved.indexOf(":");
		if (colon > 0) {
			const container = resolved.slice(0, colon);
			const member = resolved.slice(colon + 1);
			if (member && !isExistingFile(resolved) && isExistingFile(container)) {
				return realpathOrNearestParent(container);
			}
		}
	}
	return realpathOrNearestParent(resolved);
}

function parsePatchPaths(input) {
	if (typeof input !== "string") return null;
	const found = [];
	for (const line of input.split(/\r?\n/)) {
		const match = PATCH_FILE_RE.exec(line) ?? PATCH_MOVE_RE.exec(line);
		if (match) {
			const p = match[1].trim();
			if (!p) return null;
			found.push(p);
		}
	}
	return found.length > 0 ? found : null;
}

export function targetKeys(name, args, cwd) {
	if (name === "manage_skill") return { exclusive: true, keys: [] };
	if (name === "write") {
		const key = normalizeTargetPath(args?.path, cwd);
		return key ? { exclusive: false, keys: [key] } : { exclusive: true, keys: [] };
	}
	if (name === "ast_edit") {
		const list = args?.paths;
		if (!Array.isArray(list) || list.length === 0) return { exclusive: true, keys: [] };
		const keys = new Set();
		for (const raw of list) {
			if (typeof raw !== "string" || GLOB_RE.test(raw)) return { exclusive: true, keys: [] };
			const key = normalizeTargetPath(raw, cwd);
			if (!key || key.startsWith("url:") || !isExistingFile(key)) return { exclusive: true, keys: [] };
			keys.add(key);
		}
		return { exclusive: false, keys: [...keys].sort() };
	}
	if (name === "edit" || name === "apply_patch") {
		let raws = null;
		if (typeof args?.path === "string" && args.path.trim()) {
			raws = [args.path];
			if (Array.isArray(args.edits)) {
				for (const e of args.edits) {
					if (!e || typeof e !== "object") continue;
					for (const field of ["rename", "move", "to", "path"]) {
						if (typeof e[field] === "string" && e[field].trim()) raws.push(e[field]);
					}
				}
			}
		} else if (typeof args?.input === "string" && args.input.trim()) {
			raws = parsePatchPaths(args.input);
		}
		if (!raws || raws.length === 0) return { exclusive: true, keys: [] };
		const keys = new Set();
		for (const raw of raws) {
			const key = normalizeTargetPath(raw, cwd);
			if (!key) return { exclusive: true, keys: [] };
			keys.add(key);
		}
		return { exclusive: false, keys: [...keys].sort() };
	}
	return { exclusive: true, keys: [] };
}

export function createWriteQueue() {
	const activeScope = new AsyncLocalStorage();
	const pending = [];
	const running = new Set();
	const emptySet = new Set();

	function overlaps(a, b) {
		if (a.exclusive || b.exclusive) return true;
		for (const key of a.keys) if (b.keySet.has(key)) return true;
		return false;
	}

	function covers(outer, inner) {
		if (outer.exclusive) return true;
		if (inner.exclusive) return false;
		for (const key of inner.keys) if (!outer.keySet.has(key)) return false;
		return true;
	}

	function runEntry(entry) {
		entry.detach?.();
		running.add(entry);
		let work;
		try {
			work = Promise.resolve(activeScope.run(entry, entry.run));
		} catch (err) {
			work = Promise.reject(err);
		}
		const done = () => {
			running.delete(entry);
			drain();
		};
		work.then(entry.resolve, entry.reject).then(done, done);
	}

	function drain() {
		const blockers = [...running];
		let i = 0;
		while (i < pending.length) {
			const entry = pending[i];
			let blocked = false;
			for (const other of blockers) {
				if (entry.ancestors.has(other)) continue;
				if (overlaps(entry, other)) {
					blocked = true;
					break;
				}
			}
			if (blocked) {
				blockers.push(entry);
				i += 1;
				continue;
			}
			pending.splice(i, 1);
			runEntry(entry);
			blockers.push(entry);
		}
	}

	function serializeWrite(name, args, cwd, run, signal) {
		if (signal?.aborted) return Promise.reject(abortedError(signal));
		const { exclusive, keys } = targetKeys(name, args, cwd);
		const keySet = new Set(keys);
		const held = activeScope.getStore();
		if (held && covers(held, { exclusive, keys, keySet })) {
			try {
				return Promise.resolve(run());
			} catch (err) {
				return Promise.reject(err);
			}
		}
		const ancestors = held ? new Set([...held.ancestors, held]) : emptySet;
		return new Promise((resolve, reject) => {
			const entry = { exclusive, keys, keySet, ancestors, run, resolve, reject, detach: null };
			if (signal && typeof signal.addEventListener === "function") {
				const onAbort = () => {
					const idx = pending.indexOf(entry);
					if (idx === -1) return;
					pending.splice(idx, 1);
					entry.detach?.();
					reject(abortedError(signal));
					drain();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				entry.detach = () => signal.removeEventListener("abort", onAbort);
			}
			pending.push(entry);
			drain();
		});
	}

	return { serializeWrite };
}

const defaultQueue = createWriteQueue();
export const serializeWrite = defaultQueue.serializeWrite;

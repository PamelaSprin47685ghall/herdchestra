// Process-wide FIFO write serialization queue over file-mutating tools.
//
// Guarantees:
// - Disjoint target paths execute concurrently.
// - Overlapping target paths execute strictly in FIFO arrival order.
// - Unknown/unparseable targets take the exclusive lock (`*`) without starving.
// - Nested writes inside a running write never deadlock on their own ancestors.
// - Aborted queued writes exit immediately and wake waiters behind them.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

const WRITE_TOOLS = new Set(["edit", "write", "ast_edit", "apply_patch", "manage_skill"]);
export const EXCLUSIVE = "*";

export function isWriteTool(name) {
	return WRITE_TOOLS.has(name);
}

export function abortedError(signal) {
	if (signal?.reason instanceof Error) return signal.reason;
	const error = new Error("Tool call aborted before it ran.");
	error.name = "AbortError";
	error.code = "TOOL_ABORTED";
	return error;
}

function isFile(target) {
	try {
		return fs.statSync(target).isFile();
	} catch {
		return false;
	}
}

function canonicalize(target) {
	try {
		return fs.realpathSync.native(target);
	} catch {
		let current = target;
		const segments = [];
		for (;;) {
			const parent = path.dirname(current);
			if (parent === current) return target;
			segments.unshift(path.basename(current));
			try {
				return path.join(fs.realpathSync.native(parent), ...segments);
			} catch {
				current = parent;
			}
		}
	}
}

export function normalizeTargetPath(raw, cwd) {
	if (typeof raw !== "string") return null;
	const trimmed = raw.trim();
	if (trimmed === "") return null;
	if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return `url:${trimmed}`;
	const base = typeof cwd === "string" && cwd.trim() !== "" ? cwd : null;
	let expanded = trimmed;
	if (expanded === "~" || expanded.startsWith("~/") || expanded.startsWith("~\\")) {
		expanded = os.homedir() + expanded.slice(1);
	} else if (/^~[^/\\]/.test(expanded)) {
		return null;
	}
	if (expanded === "/" || expanded === "//") return base ? canonicalize(path.resolve(base)) : null;
	const isDrive = /^[A-Za-z]:[\\/]/.test(expanded);
	const isAbsolute = isDrive || expanded.startsWith("/");
	let resolved;
	if (isDrive && process.platform !== "win32") {
		resolved = expanded;
	} else if (isAbsolute) {
		resolved = path.resolve(expanded);
	} else {
		if (!base) return null;
		resolved = path.resolve(base, expanded);
	}
	if (!isDrive) {
		const at = resolved.indexOf(":");
		if (at > 0) {
			const container = resolved.slice(0, at);
			const member = resolved.slice(at + 1);
			if (member !== "" && !isFile(resolved) && isFile(container)) {
				return canonicalize(container);
			}
		}
	}
	return canonicalize(resolved);
}

const PATCH_FILE_HEADER = /^\*\*\*[ \t]+(?:Add|Update|Delete) File:[ \t]*(.*)$/;
const PATCH_MOVE_HEADER = /^\*\*\*[ \t]+Move to:[ \t]*(.*)$/;
const PATCH_KNOWN_HEADER = /^\*\*\*[ \t]+(?:Begin Patch|End Patch|End of File)[ \t]*$/;
const HASHLINE_HEADER = /^\[([^\]#\r\n]+)#[0-9a-fA-F]{4,}\][ \t]*$/;
const HASHLINE_MOVE = /^[ \t]*MV[ \t]+(.+)$/;
const GLOB_METACHARS = /[*?[\]{}]/;

export function extractInputPaths(input) {
	if (typeof input !== "string") return null;
	if (/\*\*\*[ \t]*Replace Block:/.test(input) || /\*\*\*[ \t]*Find/.test(input)) return null;
	const paths = [];
	let sawHeader = false;
	let hashline = false;
	for (const line of input.split(/\r?\n/)) {
		const file = PATCH_FILE_HEADER.exec(line);
		if (file) {
			sawHeader = true;
			const target = file[1].trim();
			if (target === "") return null;
			paths.push(target);
			continue;
		}
		const move = PATCH_MOVE_HEADER.exec(line);
		if (move) {
			sawHeader = true;
			const target = move[1].trim();
			if (target === "") return null;
			paths.push(target);
			continue;
		}
		const header = HASHLINE_HEADER.exec(line);
		if (header) {
			sawHeader = true;
			hashline = true;
			paths.push(header[1].trim());
			continue;
		}
		if (hashline) {
			const mv = HASHLINE_MOVE.exec(line);
			if (mv) {
				const target = mv[1].trim();
				if (target === "") return null;
				paths.push(target);
				continue;
			}
		}
		if (line.startsWith("***") && !PATCH_KNOWN_HEADER.test(line)) return null;
	}
	if (!sawHeader || paths.length === 0) return null;
	return paths;
}

function astFootprint(args, cwd) {
	const paths = args?.paths;
	if (!Array.isArray(paths) || paths.length === 0) return null;
	const keys = new Set();
	for (const raw of paths) {
		if (typeof raw !== "string") return null;
		const trimmed = raw.trim();
		if (GLOB_METACHARS.test(trimmed)) return null;
		if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) return null;
		const key = normalizeTargetPath(trimmed, cwd);
		if (!key || key.startsWith("url:") || !isFile(key)) return null;
		keys.add(key);
	}
	return [...keys].sort();
}

function editFootprint(args, cwd) {
	const rawPath = typeof args?.path === "string" && args.path.trim() !== "" ? args.path : null;
	let raws = null;
	if (rawPath !== null) {
		raws = [rawPath];
		if (Array.isArray(args?.edits)) {
			for (const edit of args.edits) {
				if (!edit || typeof edit !== "object") continue;
				for (const field of ["rename", "move", "to", "path"]) {
					const value = edit[field];
					if (typeof value === "string" && value.trim() !== "") raws.push(value);
				}
			}
		}
	} else if (typeof args?.input === "string" && args.input.trim() !== "") {
		raws = extractInputPaths(args.input);
	}
	if (raws === null || raws.length === 0) return null;
	const keys = new Set();
	for (const raw of raws) {
		const key = normalizeTargetPath(raw, cwd);
		if (!key) return null;
		keys.add(key);
	}
	return [...keys].sort();
}

export function targetKeys(name, args, cwd) {
	if (name === "manage_skill") return { exclusive: true, keys: [] };
	if (name === "ast_edit") {
		const keys = astFootprint(args, cwd);
		return keys ? { exclusive: false, keys } : { exclusive: true, keys: [] };
	}
	if (name === "write") {
		const key = normalizeTargetPath(args?.path, cwd);
		return key ? { exclusive: false, keys: [key] } : { exclusive: true, keys: [] };
	}
	if (name === "edit" || name === "apply_patch") {
		const keys = editFootprint(args, cwd);
		return keys ? { exclusive: false, keys } : { exclusive: true, keys: [] };
	}
	return { exclusive: true, keys: [] };
}

export function createWriteQueue() {
	const heldStorage = new AsyncLocalStorage();
	const noAncestors = new Set();
	const queue = [];
	const activeEntries = new Set();

	function conflicts(left, right) {
		if (left.exclusive || right.exclusive) return true;
		for (const key of left.keys) if (right.keySet.has(key)) return true;
		return false;
	}

	function covers(outer, inner) {
		if (outer.exclusive) return true;
		if (inner.exclusive) return false;
		for (const key of inner.keys) if (!outer.keySet.has(key)) return false;
		return true;
	}

	function launch(entry) {
		entry.detach?.();
		activeEntries.add(entry);
		let pending;
		try {
			pending = Promise.resolve(heldStorage.run(entry, entry.run));
		} catch (error) {
			pending = Promise.reject(error);
		}
		const release = () => {
			activeEntries.delete(entry);
			drain();
		};
		pending.then(entry.resolve, entry.reject).then(release, release);
	}

	function drain() {
		const blocked = [...activeEntries];
		let index = 0;
		while (index < queue.length) {
			const entry = queue[index];
			let hit = false;
			for (const other of blocked) {
				if (entry.ancestors.has(other)) continue;
				if (conflicts(entry, other)) {
					hit = true;
					break;
				}
			}
			if (hit) {
				blocked.push(entry);
				index += 1;
				continue;
			}
			queue.splice(index, 1);
			launch(entry);
			blocked.push(entry);
		}
	}

	function serializeWrite(name, args, cwd, run, signal) {
		if (signal?.aborted) return Promise.reject(abortedError(signal));
		const footprint = targetKeys(name, args, cwd);
		const keySet = new Set(footprint.keys);
		const held = heldStorage.getStore();
		if (held && covers(held, { exclusive: footprint.exclusive, keys: footprint.keys, keySet })) {
			try {
				return Promise.resolve(run());
			} catch (error) {
				return Promise.reject(error);
			}
		}
		const ancestors = held ? new Set([...held.ancestors, held]) : noAncestors;
		return new Promise((resolve, reject) => {
			const entry = {
				exclusive: footprint.exclusive,
				keys: footprint.keys,
				keySet,
				ancestors,
				run,
				resolve,
				reject,
				detach: null,
			};
			if (signal && typeof signal.addEventListener === "function") {
				const onAbort = () => {
					const at = queue.indexOf(entry);
					if (at === -1) return;
					queue.splice(at, 1);
					entry.detach?.();
					reject(abortedError(signal));
					drain();
				};
				signal.addEventListener("abort", onAbort, { once: true });
				entry.detach = () => signal.removeEventListener("abort", onAbort);
			}
			queue.push(entry);
			drain();
		});
	}

	return { serializeWrite };
}

const defaultQueue = createWriteQueue();
export const serializeWrite = defaultQueue.serializeWrite;

// Directory listing for the Web UI's project picker.
//
// The browser can only name a directory; it cannot spawn a session there on its
// own. Both the "new project" browse panel and the "new session in <cwd>"
// command therefore share these two guards: an absolute path with no traversal
// segments, resolved to a real existing directory.

import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

const MAX_ENTRIES = 400;
const MAX_PATH_LENGTH = 4096;

/** `~` and `~/x` are what a human types; the shell form is expanded in the server. */
export function expandHome(value) {
	if (typeof value !== "string") return "";
	const raw = value.trim();
	if (!raw) return "";
	if (raw === "~") return homedir();
	if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
	return raw;
}

/**
 * Absolute, non-traversing path or null. Resolving before the check keeps
 * `/Users/me/../..` out even when the literal string looks harmless.
 */
export function normalizeDirectoryPath(rawPath) {
	const expanded = expandHome(rawPath);
	if (!expanded || expanded.length > MAX_PATH_LENGTH) return null;
	if (!isAbsolute(expanded)) return null;
	if (expanded.split(/[\\/]/).includes("..")) return null;
	if (expanded.includes("\0")) return null;
	return resolve(expanded);
}

/**
 * One level of directories under `rawPath`, hidden entries skipped. Every
 * failure is reported as a code instead of a throw: the picker shows the
 * reason inline and stays open.
 */
export async function listDirectories(rawPath) {
	const target = normalizeDirectoryPath(rawPath || "~");
	if (!target) return { ok: false, code: "invalid_path" };

	const info = await stat(target).catch(() => null);
	if (!info) return { ok: false, code: "missing_path", path: target };
	if (!info.isDirectory()) return { ok: false, code: "not_a_directory", path: target };

	const dirents = await readdir(target, { withFileTypes: true }).catch(() => null);
	if (!dirents) return { ok: false, code: "unreadable", path: target };

	const entries = dirents
		.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
		.map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
		.sort((a, b) => a.name.localeCompare(b.name))
		.slice(0, MAX_ENTRIES);

	const parent = dirname(target);
	return {
		ok: true,
		path: target,
		name: basename(target) || target,
		parent: parent === target ? null : parent,
		home: homedir(),
		entries,
	};
}

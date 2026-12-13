import { createReadStream } from "node:fs";
import { lstat, readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { chainIdsOf, linkSessionChains } from "./session-chains.mjs";

const FILE_CONCURRENCY = 8;
const JSONL_SUFFIX = ".jsonl";

/**
 * Index every session file under the given roots without opening a session.
 *
 * A root may contain session files directly or one level of bucket
 * directories. Reading stops at the first session header, so a large
 * transcript is never loaded. Corrupt files and missing roots become
 * diagnostics; they never reject the scan.
 *
 * @param {{ roots?: string[], extraDirs?: string[] }} options
 * @returns {Promise<{ sessions: Array<object>, diagnostics: Array<{path: string, code: string, message: string}> }>}
 */
export async function scanMachineSessions({ roots = [], extraDirs = [] } = {}) {
	const diagnostics = [];
	const files = new Set();

	for (const root of dedupePaths([...roots, ...extraDirs])) {
		await collectRoot(root, files, diagnostics);
	}

	const records = await mapLimit([...files].sort(), FILE_CONCURRENCY, readRecord);
	const candidates = [];
	const subagentCounts = new Map();

	for (const record of records) {
		if (record.diagnostic) {
			diagnostics.push(record.diagnostic);
			continue;
		}
		const parentSession = nonEmptyString(record.session.header?.parentSession);
		// Subagent transcripts point at their parent's *file*; a continued
		// session (`continuationOf` handoff) names the parent's *id* instead.
		// Treating the id form as a child hid every continued session from the
		// catalog — the sidebar then had no row, and no date, for the session
		// the user was actually working in.
		if (parentSession && isSessionFilePath(parentSession)) {
			const parentKey = resolve(parentSession);
			subagentCounts.set(parentKey, (subagentCounts.get(parentKey) ?? 0) + 1);
			continue;
		}
		candidates.push(record.session);
	}

	// One row per conversation, not per file: resuming a conversation whose
	// latest file is already owned by an instance forks a full copy with a new
	// id, so the same conversation would otherwise gain a row on every click.
	const sessions = [];
	for (const chain of linkSessionChains(candidates)) {
		const built = buildSession(chain);
		let subagentCount = subagentCounts.get(resolve(built.path)) ?? 0;
		for (const prevPath of built.previousPaths) {
			subagentCount += subagentCounts.get(resolve(prevPath)) ?? 0;
		}
		sessions.push({ ...built, subagentCount });
	}
	sessions.sort((a, b) => b.modified - a.modified || a.path.localeCompare(b.path));
	diagnostics.sort((a, b) => a.path.localeCompare(b.path) || a.code.localeCompare(b.code));

	return { sessions, diagnostics };
}

function dedupePaths(paths) {
	const seen = new Set();
	const result = [];
	for (const path of paths) {
		if (typeof path !== "string" || path.length === 0) continue;
		const absolute = resolve(path);
		if (seen.has(absolute)) continue;
		seen.add(absolute);
		result.push(absolute);
	}
	return result;
}

async function collectRoot(root, files, diagnostics) {
	const info = await stat(root).catch(() => null);
	if (!info) {
		diagnostics.push(diagnostic(root, "missing_root", "session root does not exist"));
		return;
	}
	if (!info.isDirectory()) {
		diagnostics.push(diagnostic(root, "missing_root", "session root is not a directory"));
		return;
	}

	await scanDirectory(root, files, diagnostics, true);
}

async function collectBucket(path, files, diagnostics) {
	await scanDirectory(path, files, diagnostics, false);
}

async function scanDirectory(dir, files, diagnostics, descend) {
	const entries = await readEntries(dir, diagnostics);
	if (!entries) return;

	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		if (isJsonl(entry.name)) {
			files.add(resolve(dir, entry.name));
			continue;
		}
		if (descend && entry.isDirectory()) await collectBucket(resolve(dir, entry.name), files, diagnostics);
	}
}

async function readEntries(dir, diagnostics) {
	try {
		return await readdir(dir, { withFileTypes: true });
	} catch (error) {
		diagnostics.push(diagnostic(dir, "unreadable", describe(error)));
		return null;
	}
}

async function readRecord(path) {
	const info = await lstat(path).catch((error) => ({ error }));
	if (info.error) return { diagnostic: diagnostic(path, "unreadable", describe(info.error)) };
	if (!info.isFile()) return { diagnostic: diagnostic(path, "unreadable", "entry is not a regular file") };

	let header;
	try {
		header = await readSessionHeader(path, info);
	} catch (error) {
		return { diagnostic: diagnostic(path, "unreadable", describe(error)) };
	}
	if (!header) return { diagnostic: diagnostic(path, "invalid_header", "no session header found") };

	return { session: { id: header.id, path, header, modified: Math.round(info.mtimeMs) } };
}

const HEADER_LOOKAHEAD_LINES = 16;
const FALLBACK_TITLE_LENGTH = 60;
// A session can reach gigabytes, and the header lives in its first few lines.
// The scan therefore stops after a fixed byte budget: without it a file that
// lost its header walks the whole transcript line by line.
const HEADER_BYTE_BUDGET = 1024 * 1024;
// One persisted state blob can be megabytes. It cannot be a header or a title,
// so it is skipped without a parse; the byte budget counts it and bounds the scan.
const MAX_HEADER_LINE_CHARS = 256 * 1024;
// `listSessions` re-scans every root on each call. A file whose mtime and size
// are unchanged has the same header, so the read is skipped; an in-place edit
// changes mtime, and an append changes size.
const headerCache = new Map();
const HEADER_CACHE_LIMIT = 4096;

async function readSessionHeader(path, info) {
	const cached = info ? headerCache.get(path) : undefined;
	if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.header;
	const header = await scanSessionHeader(path);
	rememberHeader(path, info, header);
	return header;
}

function rememberHeader(path, info, header) {
	if (!info) return;
	if (headerCache.size >= HEADER_CACHE_LIMIT) {
		const oldest = headerCache.keys().next();
		if (!oldest.done) headerCache.delete(oldest.value);
	}
	headerCache.set(path, { mtimeMs: info.mtimeMs, size: info.size, header });
}

async function scanSessionHeader(path) {
	const stream = createReadStream(path, { encoding: "utf8" });
	const lines = createInterface({ input: stream, crlfDelay: Infinity });

	let pendingTitle;
	let header;
	let linesAfterHeader = 0;
	let bytesRead = 0;

	try {
		for await (const line of lines) {
			// `+ 1` accounts for the newline the reader dropped.
			bytesRead += Buffer.byteLength(line, "utf8") + 1;
			if (bytesRead > HEADER_BYTE_BUDGET) break;
			const text = line.trim();
			if (text.length === 0) continue;

			if (text.length > MAX_HEADER_LINE_CHARS) {
				if (header) {
					linesAfterHeader += 1;
					if (linesAfterHeader > HEADER_LOOKAHEAD_LINES) break;
				}
				continue;
			}

			let entry;
			try {
				entry = JSON.parse(text);
			} catch {
				continue;
			}

			// Some sessions carry the title in a standalone top-level entry
			// instead of the session header. Keep the first non-empty one.
			if (pendingTitle === undefined && entry?.type === "title") {
				const title = cleanTitle(entry.title);
				if (title) pendingTitle = title;
			}
			if (pendingTitle === undefined && entry?.type === "session_info") {
				const title = cleanTitle(entry.name ?? entry.title);
				if (title) pendingTitle = title;
			}

			if (isSessionHeader(entry)) {
				header = entry;
				if (cleanTitle(header.title)) return header;
				if (pendingTitle) return { ...header, title: pendingTitle };
				continue;
			}

			if (!header) continue;

			// A title entry can also follow the header in older files.
			if (entry?.type === "title") {
				const title = cleanTitle(entry.title);
				if (title) return { ...header, title };
			}

			linesAfterHeader += 1;
			if (linesAfterHeader > HEADER_LOOKAHEAD_LINES) break;

			// Last resort: a real user message, never an agent-injected one.
			if (entry?.type === "message" && entry.message?.role === "user" && entry.message?.attribution === "user" && entry.message?.synthetic !== true) {
				const title = cleanTitle(messageText(entry.message.content));
				if (title) return { ...header, title };
			}
		}

		if (!header) return null;
		return pendingTitle && !cleanTitle(header.title) ? { ...header, title: pendingTitle } : header;
	} finally {
		lines.close();
		stream.destroy();
	}
}

function cleanTitle(value) {
	if (typeof value !== "string") return "";
	return value.replace(/\s+/g, " ").trim().slice(0, FALLBACK_TITLE_LENGTH);
}

function messageText(content) {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part !== null && typeof part === "object" && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join(" ");
}

function isSessionHeader(entry) {
	return (
		entry !== null &&
		typeof entry === "object" &&
		entry.type === "session" &&
		typeof entry.id === "string" &&
		entry.id.length > 0
	);
}

/**
 * One chain in, one row out. The newest file is canonical: resuming anything
 * older would fork, so its path is the only safe launch target.
 */
function buildSession(chain) {
	const ordered = Array.isArray(chain) ? chain.filter(Boolean) : [];
	const canonical = ordered[0];
	const header = canonical.header ?? {};
	const fallback = (pick) => {
		for (const file of ordered) {
			const value = pick(file.header ?? {});
			if (value) return value;
		}
		return undefined;
	};

	return {
		id: canonical.id,
		path: canonical.path,
		cwd: nonEmptyString(header.cwd) ?? nonEmptyString(fallback((item) => item.cwd)) ?? "",
		title: stringOrUndefined(header.title) ?? fallback((item) => stringOrUndefined(item.title)),
		modified: canonical.modified,
		origin: stringOrUndefined(header.origin),
		continuationOf: stringOrUndefined(header.continuationOf),
		// Older ids of the same conversation: a stale browser tab addresses the
		// row it saw, and the manager must still find the running instance.
		alternateIds: chainIdsOf(ordered).slice(1),
		previousPaths: ordered.slice(1).map((file) => file.path).sort(),
	};
}

function isJsonl(name) {
	return name.endsWith(JSONL_SUFFIX);
}

/** A subagent header names a transcript file; a continuation names an id. */
function isSessionFilePath(value) {
	return value.includes("/") || value.toLowerCase().endsWith(JSONL_SUFFIX);
}

function nonEmptyString(value) {
	return typeof value === "string" && value.length > 0 ? value : null;
}

function stringOrUndefined(value) {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function diagnostic(path, code, message) {
	return { path, code, message };
}

function describe(error) {
	return error instanceof Error ? error.message : String(error);
}

async function mapLimit(items, limit, mapper) {
	const results = new Array(items.length);
	let cursor = 0;

	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (true) {
			const index = cursor++;
			if (index >= items.length) return;
			results[index] = await mapper(items[index], index);
		}
	});

	await Promise.all(workers);
	return results;
}

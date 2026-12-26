import { createReadStream } from "node:fs";
import { lstat, open, readdir, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";
import { messageTime, timestampMs } from "../domain/session-activity.mjs";
import { cleanSessionTitle as cleanTitle, suggestedTitle } from "../domain/session-title.mjs";

const FILE_CONCURRENCY = 8;
const JSONL_SUFFIX = ".jsonl";

/**
 * Index every session file under the given roots without opening a session.
 *
 * A root may contain session files directly or one level of bucket
 * directories. Only a bounded header and tail are read, even for large
 * transcripts. Corrupt files and missing roots become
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
	const groups = new Map();
	const subagentCounts = new Map();

	for (const record of records) {
		if (record.diagnostic) {
			diagnostics.push(record.diagnostic);
			continue;
		}
		const parentSession = nonEmptyString(record.session.header?.parentSession);
		if (parentSession) {
			const parentKey = resolve(parentSession);
			subagentCounts.set(parentKey, (subagentCounts.get(parentKey) ?? 0) + 1);
			continue;
		}
		const group = groups.get(record.session.id);
		if (group) group.push(record.session);
		else groups.set(record.session.id, [record.session]);
	}

	const sessions = [];
	for (const [id, group] of groups) {
		const built = buildSession(id, group);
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

	// Keep file modification time for resolving the canonical continuation only.
	return { session: {
		id: header.id, path, header,
		mtime: info.mtimeMs,
		created: timestampMs(header.timestamp) ?? Math.round(info.birthtimeMs),
	} };
}

const HEADER_LOOKAHEAD_LINES = 16;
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
	if (header && !header.parentSession) {
		const recent = await readRecentDetails(path, info.size).catch(() => null);
		header.sidebarModel = recent?.model;
		header.lastMessage = recent?.lastMessage;
		if (!header.lastMessage && cached?.header?.id === header.id && cached.size <= info.size) {
			header.lastMessage = cached.header.lastMessage;
		}
	}
	rememberHeader(path, info, header);
	return header;
}

// Recent OMP versions save the default selection as "provider/model".
// Older sessions may only have assistant messages. Never read back through
// an unbounded transcript just to populate a menu.
const MODEL_TAIL = 64 * 1024;
const ACTIVITY_TAIL = 1024 * 1024;

async function readRecentDetails(path, size) {
	const start = Math.max(0, size - MODEL_TAIL);
	const file = await open(path, "r");
	try {
		const buffer = Buffer.alloc(size - start);
		const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
		const lines = buffer.toString("utf8", 0, bytesRead).split("\n");
		let lastAssistant, model, lastMessage;
		for (let i = lines.length - 1; i >= (start ? 1 : 0); i--) {
			if (model && lastMessage) break;
			if (!lines[i].includes("model") && !lines[i].includes('"message"')) continue;
			let entry;
			try { entry = JSON.parse(lines[i]); } catch { continue; }
			lastMessage ??= messageTime(entry);
			if (model) continue;
			if (entry?.type === "model_change" && (entry.role ?? "default") === "default") {
				const key = nonEmptyString(entry.model);
				const split = key?.indexOf("/") ?? -1;
				if (split > 0 && split < key.length - 1) {
					model = { provider: key.slice(0, split), id: key.slice(split + 1) };
				} else if (nonEmptyString(entry.provider) && nonEmptyString(entry.modelId)) {
					model = { provider: entry.provider, id: entry.modelId };
				}
			}
			if (!lastAssistant && entry?.type === "message" && entry.message?.role === "assistant") {
				const { provider, model } = entry.message;
				if (nonEmptyString(provider) && nonEmptyString(model) && model !== "<synthetic>") {
					lastAssistant = { provider, id: model };
				}
			}
		}
		// Large replies and extension state may straddle the normal tail. Read
		// at most one extra bounded prefix, keeping the model lookup at 64 KiB.
		if (!lastMessage && start > 0) {
			const offset = Math.max(0, size - ACTIVITY_TAIL);
			const prefix = Buffer.alloc(start - offset);
			const read = await file.read(prefix, 0, prefix.length, offset);
			const earlier = (prefix.toString("utf8", 0, read.bytesRead) + lines[0]).split("\n");
			for (let i = earlier.length - 1; i >= (offset ? 1 : 0); i--) {
				if (!earlier[i].includes('"message"')) continue;
				try { lastMessage = messageTime(JSON.parse(earlier[i])); } catch { continue; }
				if (lastMessage) break;
			}
		}
		return { model: model ?? lastAssistant, lastMessage };
	} finally {
		await file.close();
	}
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
				// OMP updates its fixed title slot ahead of the original header.
				if (pendingTitle) return { ...header, title: pendingTitle };
				if (cleanTitle(header.title)) return header;
				continue;
			}

			if (!header) continue;

			// A title entry can also follow the header in older files.
			if (entry?.type === "title" || entry?.type === "session_info" || entry?.type === "title_change") {
				const title = cleanTitle(entry.name ?? entry.title);
				if (title) return { ...header, title };
			}

			linesAfterHeader += 1;
			if (linesAfterHeader > HEADER_LOOKAHEAD_LINES) break;

			// Last resort: a real user message, never an agent-injected one.
			if (entry?.type === "message") {
				const title = suggestedTitle(entry.message);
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

function isSessionHeader(entry) {
	return (
		entry !== null &&
		typeof entry === "object" &&
		entry.type === "session" &&
		typeof entry.id === "string" &&
		entry.id.length > 0
	);
}

function buildSession(id, group) {
	const referenced = new Set();
	for (const file of group) {
		const ref = stringOrUndefined(file.header.continuationOf)?.trim();
		if (!ref) continue;
		for (const candidate of group) {
			if (candidate.path !== file.path && references(candidate, ref)) referenced.add(candidate.path);
		}
	}

	const unreferenced = group.filter((file) => !referenced.has(file.path));
	const canonical = [...(unreferenced.length > 0 ? unreferenced : group)].sort(compareRecency)[0];
	const header = canonical.header;

	return {
		id,
		path: canonical.path,
		cwd: nonEmptyString(header.cwd),
		title: stringOrUndefined(header.title),
		// Resuming into an empty continuation does not create a new turn.
		modified: group.reduce((time, file) => Math.max(time, file.header.lastMessage ?? 0), 0)
			|| group.reduce((time, file) => Math.min(time, file.created), canonical.created),
		...(header.sidebarModel && { model: header.sidebarModel }),
		origin: stringOrUndefined(header.origin),
		continuationOf: stringOrUndefined(header.continuationOf),
		previousPaths: group
			.filter((file) => file.path !== canonical.path)
			.map((file) => file.path)
			.sort(),
	};
}

function references(candidate, ref) {
	const name = basename(candidate.path);
	const stem = name.endsWith(JSONL_SUFFIX) ? name.slice(0, -JSONL_SUFFIX.length) : name;

	if (ref === name || ref === stem || ref === candidate.header.id) return true;
	return ref.length >= 8 && (name.startsWith(ref) || stem.startsWith(ref));
}

function compareRecency(a, b) {
	return b.mtime - a.mtime || a.path.localeCompare(b.path);
}

function isJsonl(name) {
	return name.endsWith(JSONL_SUFFIX);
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

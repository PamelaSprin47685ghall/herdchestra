// Read-only sub-session JSONL transcript reader for independent QA / task workers.
//
// Security boundary:
// - Rejects relative paths, NUL bytes, path traversal (`..`), non-.jsonl files,
//   symlinks escaping allowed directories, and any file outside known sessionDirs
//   or explicitly registered subagent sessionFiles.
// - Enforces a byte budget (`maxBytes`) so a runaway log cannot OOM the manager.

import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { reconstructTranscriptFromEntries } from "../domain/transcript.mjs";
import { capMessage } from "../domain/snapshot.mjs";

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_MESSAGES = 200;
const DEFAULT_DISCOVER_MAX_COUNT = 32;
const DEFAULT_DISCOVER_MAX_BYTES = 2 * 1024 * 1024;

function hasTraversalSegment(filePath) {
	return filePath.split(/[\\/]/).includes("..");
}

function isWithinDir(targetPath, dirPath) {
	const normalizedDir = dirPath.endsWith(sep) ? dirPath : `${dirPath}${sep}`;
	return targetPath === dirPath || targetPath.startsWith(normalizedDir);
}

async function resolveRealDir(dirPath) {
	if (typeof dirPath !== "string" || !dirPath || !isAbsolute(dirPath)) return null;
	try {
		return await realpath(dirPath);
	} catch {
		return resolve(dirPath);
	}
}

export async function isAllowedSubagentFile(
	filePath,
	{ allowedDirs = [], allowedFiles = [] } = {},
) {
	if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) {
		return { ok: false, status: 403, code: "forbidden_path", message: "Invalid subagent file path." };
	}
	if (!isAbsolute(filePath) || hasTraversalSegment(filePath)) {
		return { ok: false, status: 403, code: "forbidden_path", message: "Path must be absolute without traversal." };
	}
	if (!filePath.toLowerCase().endsWith(".jsonl")) {
		return { ok: false, status: 403, code: "forbidden_extension", message: "Only .jsonl transcripts are readable." };
	}

	const normalizedTarget = resolve(filePath);
	const explicitSet = new Set(
		(Array.isArray(allowedFiles) ? allowedFiles : [])
			.filter((item) => typeof item === "string" && isAbsolute(item))
			.map((item) => resolve(item)),
	);

	let realTarget = null;
	let info = null;
	try {
		info = await lstat(normalizedTarget);
	} catch (error) {
		if (error?.code === "ENOENT") {
			// Check directory allowance first so probes outside allowed roots get 403, not 404.
			const dirs = (await Promise.all((Array.isArray(allowedDirs) ? allowedDirs : []).map(resolveRealDir))).filter(Boolean);
			const allowedByDir = dirs.some((dir) => isWithinDir(normalizedTarget, dir));
			if (!explicitSet.has(normalizedTarget) && !allowedByDir) {
				return { ok: false, status: 403, code: "forbidden_path", message: "Path is outside allowed session directories." };
			}
			return { ok: false, status: 404, code: "not_found", message: "Subagent transcript file does not exist." };
		}
		return { ok: false, status: 403, code: "unreadable", message: String(error?.message ?? error) };
	}

	if (info.isSymbolicLink()) {
		try {
			realTarget = await realpath(normalizedTarget);
		} catch {
			return { ok: false, status: 403, code: "forbidden_symlink", message: "Unresolvable symlink." };
		}
		const realInfo = await lstat(realTarget).catch(() => null);
		if (!realInfo?.isFile()) {
			return { ok: false, status: 403, code: "forbidden_path", message: "Target is not a regular file." };
		}
	} else if (!info.isFile()) {
		return { ok: false, status: 403, code: "forbidden_path", message: "Target is not a regular file." };
	} else {
		realTarget = await realpath(normalizedTarget).catch(() => normalizedTarget);
	}

	if (!realTarget.toLowerCase().endsWith(".jsonl")) {
		return { ok: false, status: 403, code: "forbidden_extension", message: "Resolved target is not a .jsonl file." };
	}

	const realDirs = (
		await Promise.all((Array.isArray(allowedDirs) ? allowedDirs : []).map(resolveRealDir))
	).filter(Boolean);
	const inAllowedDir = realDirs.some((dir) => isWithinDir(realTarget, dir));
	const inExplicit = explicitSet.has(normalizedTarget) && realTarget === normalizedTarget;

	if (!inAllowedDir && !inExplicit) {
		return {
			ok: false,
			status: 403,
			code: "forbidden_path",
			message: "Subagent transcript path is outside allowed session directories.",
		};
	}

	return { ok: true, path: realTarget, size: info.size };
}

export async function readSubagentTranscript(
	filePath,
	{
		allowedDirs = [],
		allowedFiles = [],
		maxBytes = DEFAULT_MAX_BYTES,
		maxMessages = DEFAULT_MAX_MESSAGES,
	} = {},
) {
	const check = await isAllowedSubagentFile(filePath, { allowedDirs, allowedFiles });
	if (!check.ok) return check;

	const budget =
		typeof maxBytes === "number" && Number.isFinite(maxBytes) && maxBytes > 0
			? Math.floor(maxBytes)
			: DEFAULT_MAX_BYTES;

	let raw = "";
	let truncated = false;
	let handle = null;
	try {
		handle = await open(check.path, "r");
		const statInfo = await handle.stat();
		const toRead = Math.min(statInfo.size, budget);
		truncated = statInfo.size > budget;
		if (toRead > 0) {
			const buf = Buffer.allocUnsafe(toRead);
			const { bytesRead } = await handle.read(buf, 0, toRead, 0);
			raw = buf.subarray(0, bytesRead).toString("utf8");
			if (truncated) {
				// Drop partial trailing line if the byte cut landed mid-line.
				const lastNewline = raw.lastIndexOf("\n");
				if (lastNewline >= 0) raw = raw.slice(0, lastNewline);
			}
		}
	} catch (error) {
		return {
			ok: false,
			status: 500,
			code: "read_failed",
			message: error instanceof Error ? error.message : String(error),
		};
	} finally {
		try {
			await handle?.close?.();
		} catch {
			// Ignore close errors.
		}
	}

	const entries = [];
	let header = null;
	let hasDateCwdReminder = false;
	let malformedLines = 0;

	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		let parsed;
		try {
			parsed = JSON.parse(trimmed);
		} catch {
			malformedLines += 1;
			continue;
		}
		if (!parsed || typeof parsed !== "object") continue;
		if (parsed.type === "session" && !header) {
			header = parsed;
			continue;
		}
		if (parsed.type === "custom" && parsed.customType === "date-cwd-reminder") {
			hasDateCwdReminder = true;
		}
		entries.push(parsed);
	}

	const projected = reconstructTranscriptFromEntries(entries);
	const bounded = projected.length > maxMessages ? projected.slice(-maxMessages) : projected;
	if (projected.length > maxMessages) truncated = true;

	const stem = basename(check.path).replace(/\.jsonl$/i, "");
	const parentSession =
		typeof header?.parentSession === "string" && header.parentSession
			? header.parentSession
			: null;
	const lazyPrefixInherited = Boolean(parentSession || hasDateCwdReminder);

	return {
		ok: true,
		file: check.path,
		scopeId: stem,
		sessionId: typeof header?.id === "string" ? header.id : stem,
		cwd: typeof header?.cwd === "string" ? header.cwd : null,
		parentSession,
		lazyPrefixInherited,
		entryCount: entries.length,
		malformedLines,
		truncated,
		messages: bounded.map(capMessage),
	};
}

function usageTokensOf(usage) {
	if (!usage || typeof usage !== "object") return 0;
	const pos = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
	const total = pos(usage.totalTokens);
	if (total > 0) return total;
	return pos(usage.input) + pos(usage.output) + pos(usage.cacheRead) + pos(usage.cacheWrite);
}

function extractMessageText(content) {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content
		.filter((part) => part && typeof part === "object" && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
}

function parseTimestamp(value, fallback) {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.floor(value);
	if (typeof value === "string" && value.trim()) {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return fallback;
}

async function readBoundedUtf8(filePath, maxBytes) {
	let handle = null;
	try {
		handle = await open(filePath, "r");
		const statInfo = await handle.stat();
		const toRead = Math.min(statInfo.size, maxBytes);
		let raw = "";
		if (toRead > 0) {
			const buf = Buffer.allocUnsafe(toRead);
			const { bytesRead } = await handle.read(buf, 0, toRead, 0);
			raw = buf.subarray(0, bytesRead).toString("utf8");
			if (statInfo.size > maxBytes) {
				const lastNewline = raw.lastIndexOf("\n");
				if (lastNewline >= 0) raw = raw.slice(0, lastNewline);
			}
		}
		return { ok: true, raw, mtimeMs: Math.round(statInfo.mtimeMs) };
	} catch {
		return { ok: false, raw: "", mtimeMs: 0 };
	} finally {
		try {
			await handle?.close?.();
		} catch {
			// Ignore close error.
		}
	}
}

/**
 * Discover historical QA / sub-session JSONL files belonging to a parent session.
 * Scans only `<parentSessionWithoutExt>/*.jsonl` (1 level deep), skips symlinks,
 * malformed files, non-.jsonl files, and any file explicitly linked to a different parent.
 */
export async function discoverSessionSubagents(
	parentSessionFile,
	{
		maxCount = DEFAULT_DISCOVER_MAX_COUNT,
		maxReadBytes = DEFAULT_DISCOVER_MAX_BYTES,
	} = {},
) {
	if (
		typeof parentSessionFile !== "string" ||
		!parentSessionFile ||
		parentSessionFile.includes("\0") ||
		!isAbsolute(parentSessionFile) ||
		!parentSessionFile.toLowerCase().endsWith(".jsonl")
	) {
		return [];
	}

	const normalizedParent = resolve(parentSessionFile);
	const subDir = normalizedParent.slice(0, -".jsonl".length);
	let realSubDir;
	try {
		const dirInfo = await lstat(subDir);
		if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) return [];
		realSubDir = await realpath(subDir);
	} catch {
		return [];
	}

	let entries;
	try {
		entries = await readdir(realSubDir, { withFileTypes: true });
	} catch {
		return [];
	}

	const limit =
		typeof maxCount === "number" && Number.isFinite(maxCount) && maxCount > 0
			? Math.floor(maxCount)
			: DEFAULT_DISCOVER_MAX_COUNT;
	const budget =
		typeof maxReadBytes === "number" && Number.isFinite(maxReadBytes) && maxReadBytes > 0
			? Math.floor(maxReadBytes)
			: DEFAULT_DISCOVER_MAX_BYTES;

	const realParent = await realpath(normalizedParent).catch(() => normalizedParent);
	const discovered = [];

	for (const entry of entries) {
		if (entry.isSymbolicLink()) continue;
		if (!entry.name.toLowerCase().endsWith(".jsonl")) continue;
		const candidatePath = resolve(realSubDir, entry.name);
		let fileInfo;
		try {
			fileInfo = await lstat(candidatePath);
		} catch {
			continue;
		}
		if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) continue;
		const realCandidate = await realpath(candidatePath).catch(() => null);
		if (!realCandidate || !isWithinDir(realCandidate, realSubDir)) continue;

		const read = await readBoundedUtf8(realCandidate, budget);
		if (!read.ok || !read.raw) continue;

		const lines = read.raw.split(/\r?\n/);
		let header = null;
		let firstNonEmptySeen = false;
		let toolCount = 0;
		let tokens = 0;
		let task = "";
		let summary = "";
		let hasDateCwdReminder = false;
		let lastTimestamp = 0;

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let parsed;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				if (!firstNonEmptySeen) {
					header = null;
					break;
				}
				continue;
			}
			firstNonEmptySeen = true;
			if (!parsed || typeof parsed !== "object") continue;

			if (!header) {
				if (parsed.type === "session" && typeof parsed.id === "string" && parsed.id.trim()) {
					header = parsed;
					lastTimestamp = parseTimestamp(parsed.timestamp, read.mtimeMs);
					continue;
				}
				// First valid JSON line must be a session header.
				break;
			}

			const entryTs = parseTimestamp(parsed.timestamp, 0);
			if (entryTs > lastTimestamp) lastTimestamp = entryTs;

			if (parsed.type === "custom" && parsed.customType === "date-cwd-reminder") {
				hasDateCwdReminder = true;
				continue;
			}

			if (parsed.type === "message" && parsed.message && typeof parsed.message === "object") {
				const msg = parsed.message;
				if (msg.role === "user" && !task) {
					task = extractMessageText(msg.content).slice(0, 240);
				} else if (msg.role === "assistant") {
					tokens += usageTokensOf(msg.usage);
					if (Array.isArray(msg.content)) {
						for (const block of msg.content) {
							if (block && typeof block === "object" && block.type === "toolCall") {
								toolCount += 1;
							}
						}
					}
					const text = extractMessageText(msg.content);
					if (text) summary = text.slice(0, 400);
				}
			}
		}

		if (!header) continue;
		const declaredParent =
			typeof header.parentSession === "string" && header.parentSession.trim()
				? resolve(header.parentSession.trim())
				: null;
		if (declaredParent) {
			const realDeclared = await realpath(declaredParent).catch(() => declaredParent);
			if (
				declaredParent !== normalizedParent &&
				realDeclared !== realParent
			) {
				continue;
			}
		}

		const stem = basename(realCandidate).replace(/\.jsonl$/i, "");
		const ROLE_PATTERNS = [
			{ role: "devops", prefix: "devops-", banner: /^You are DevOps\b/m },
			{ role: "scout", prefix: "scout-", banner: /^You are Scout\b/m },
			{ role: "steward", prefix: "steward-", banner: /^You are Steward\b/m },
			{ role: "qa", prefix: "qa-", banner: /^You are QA\b/m },
			{ role: "side", prefix: "side-", banner: /^You are Side\b/m },
		];
		const inferredRole =
			ROLE_PATTERNS.find((entry) => stem.startsWith(entry.prefix) || entry.banner.test(task))?.role ??
			"qa";
		const startedAt = parseTimestamp(header.timestamp, read.mtimeMs);
		const completedAt = Math.max(startedAt, lastTimestamp || read.mtimeMs);
		discovered.push({
			id: header.id || stem,
			agent: inferredRole,
			role: inferredRole,
			description: (task || stem).slice(0, 120),
			task: task || stem,
			summary,
			status: "completed",
			sessionFile: realCandidate,
			file: realCandidate,
			toolCount,
			tokens,
			recentTools: [],
			startedAt,
			completedAt,
			durationMs: Math.max(0, completedAt - startedAt),
			lazyPrefixInherited: Boolean(declaredParent || hasDateCwdReminder),
			detached: true,
		});
	}

	discovered.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
	return discovered.slice(-limit);
}

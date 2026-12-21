// Disk adapter for `.agents/blog/<id>.jsonl`.
//
// Appends whole lines and drops entries by overwriting exactly one byte
// ('0' -> '1', or '1' -> '0' on revive) at a known offset. The file is never rewritten.

import fs from "node:fs";
import path from "node:path";
import { activeEntries, blogFileName, isBlogId, isBlogSessionId, parseBlogJsonl } from "../core/domain/blog.mjs";

export function blogDirPath(cwd) {
	return path.join(cwd, ".agents", "blog");
}

export function blogFilePath(cwd, blogId) {
	return path.join(blogDirPath(cwd), blogFileName(blogId));
}

export function loadBlogFile(file) {
	try {
		return parseBlogJsonl(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return parseBlogJsonl("");
		throw error;
	}
}

// Question-only index of the other sessions' blogs, newest session first.
export function listOtherBlogQuestions(cwd, currentBlogId) {
	let dirents;
	try {
		dirents = fs.readdirSync(blogDirPath(cwd), { withFileTypes: true });
	} catch (error) {
		if (error?.code === "ENOENT") return Object.freeze([]);
		throw error;
	}
	const sessions = [];
	for (const dirent of dirents) {
		if (!dirent.isFile() || !dirent.name.endsWith(".jsonl")) continue;
		const blogId = dirent.name.slice(0, -6);
		if (!isBlogSessionId(blogId) || blogId === currentBlogId) continue;
		const file = path.join(blogDirPath(cwd), dirent.name);
		try {
			const stat = fs.statSync(file);
			const parsed = loadBlogFile(file);
			const entries = activeEntries(parsed.entries)
				.filter((entry) => typeof entry.q === "string" && entry.q.trim() !== "")
				.map((entry) => Object.freeze({ blogId, id: entry.id, q: entry.q }));
			if (entries.length > 0) sessions.push({ blogId, mtimeMs: stat.mtimeMs, entries });
		} catch {
			// Skip an unreadable blog file; the other sessions stay listed.
		}
	}
	sessions.sort(
		(left, right) =>
			right.mtimeMs - left.mtimeMs || (left.blogId < right.blogId ? -1 : left.blogId > right.blogId ? 1 : 0),
	);
	return Object.freeze(sessions.flatMap((session) => session.entries));
}

export function readBlogEntry(cwd, blogId, id) {
	if (!isBlogSessionId(blogId) || !isBlogId(id)) return null;
	let parsed;
	try {
		parsed = loadBlogFile(blogFilePath(cwd, blogId));
	} catch {
		return null;
	}
	const entry = activeEntries(parsed.entries).find((item) => item.id === id);
	return entry ? Object.freeze({ id: entry.id, q: entry.q, a: entry.a }) : null;
}

export function createBlogPorts(file, report = null) {
	return {
		appendText(text) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.appendFileSync(file, text, "utf8");
		},
		patchRemoved(offset, removed = true) {
			const fd = fs.openSync(file, "r+");
			try {
				const current = Buffer.alloc(1);
				fs.readSync(fd, current, 0, 1, offset);
				const digit = current.toString("latin1");
				const target = removed ? "1" : "0";
				const expected = removed ? "0" : "1";
				if (digit === target) return;
				if (digit !== expected) {
					throw new Error(`Blog file ${file} has no removed digit at byte ${offset} (found ${JSON.stringify(digit)}).`);
				}
				fs.writeSync(fd, Buffer.from(target, "latin1"), 0, 1, offset);
			} finally {
				fs.closeSync(fd);
			}
		},
		report,
	};
}

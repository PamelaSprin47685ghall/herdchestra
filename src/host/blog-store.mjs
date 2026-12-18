// Disk adapter for `.agents/blog/<id>.jsonl`.
//
// Appends whole lines and drops entries by overwriting exactly one byte
// ('0' -> '1') at a known offset. The file is never rewritten.

import fs from "node:fs";
import path from "node:path";
import { blogFileName, parseBlogJsonl } from "../core/domain/blog.mjs";

export function blogFilePath(cwd, blogId) {
	return path.join(cwd, ".agents", "blog", blogFileName(blogId));
}

export function loadBlogFile(file) {
	try {
		return parseBlogJsonl(fs.readFileSync(file, "utf8"));
	} catch (error) {
		if (error?.code === "ENOENT") return parseBlogJsonl("");
		throw error;
	}
}

export function createBlogPorts(file, report = null) {
	return {
		appendText(text) {
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.appendFileSync(file, text, "utf8");
		},
		patchRemoved(offset) {
			const fd = fs.openSync(file, "r+");
			try {
				const current = Buffer.alloc(1);
				fs.readSync(fd, current, 0, 1, offset);
				const digit = current.toString("latin1");
				if (digit === "1") return;
				if (digit !== "0") {
					throw new Error(`Blog file ${file} has no removed digit at byte ${offset}.`);
				}
				fs.writeSync(fd, Buffer.from("1", "latin1"), 0, 1, offset);
			} finally {
				fs.closeSync(fd);
			}
		},
		report,
	};
}

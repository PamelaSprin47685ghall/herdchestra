import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

function checkPrivate(stat, isDirectory) {
	if (!(isDirectory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) ||
		(process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
		throw new Error("工作台数据目录或数据库权限不安全，请使用当前用户专属的目录 (0700) 和文件 (0600)。");
	}
}

export function openPrivateDatabase(directory, managerUrl, prefix = "") {
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	checkPrivate(lstatSync(directory), true);
	const file = join(directory, prefix + createHash("sha256").update(managerUrl).digest("hex") + ".sqlite");
	const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
	try {
		checkPrivate(fstatSync(fd), false);
	} finally {
		closeSync(fd);
	}
	return new Database(file, { readwrite: true });
}

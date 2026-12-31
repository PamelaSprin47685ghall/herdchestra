// Reads workspace files directly under the running OS user's permissions.
import { browsable } from "./native-file-locations.mjs";
import { createDownloadTickets } from "../station/download-tickets.mjs";
import { visible, fileHeaders as headers, json, denied, changed,
	tooMany, failure, FileError } from "./file-policy.mjs";
import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable } from "node:stream";
import { randomUUID } from "node:crypto";
import { ZipFile } from "yazl";

const imageTypes = new Map([
	[".png", "image/png"], [".jpg", "image/jpeg"], [".jpeg", "image/jpeg"],
	[".gif", "image/gif"], [".webp", "image/webp"], [".svg", "image/svg+xml"], [".avif", "image/avif"],
]);
function partsOf(path) {
	if (typeof path !== "string" || path.length > 4096) throw denied();
	const parts = path === "" ? [] : path.split("/");
	if (parts.length > 64 || !parts.every(visible)) throw denied();
	return parts;
}

async function project(cwd, identity, browsing) {
	if (typeof cwd !== "string" || !cwd || await realpath(cwd) !== cwd) throw denied();
	const initial = await lstat(cwd, { bigint: true });
	if (identity && initial.dev + "/" + initial.ino !== identity) throw changed();
	if (!initial.isDirectory()) throw denied();
	const check = async () => {
		const current = await lstat(cwd, { bigint: true });
		if (!current.isDirectory() || initial.dev !== current.dev || initial.ino !== current.ino ||
			await realpath(cwd) !== cwd) throw changed();
	};
	return { root: cwd, check, browsing };
}

function allowed(info) {
	return info.isDirectory() || (info.isFile() && info.nlink === 1);
}

async function inspect(scope, path) {
	await scope.check();
	let target = scope.root;
	for (const part of partsOf(path)) {
		target = join(target, part);
		if (scope.browsing && !browsable(target)) throw denied();
		if ((await lstat(target)).isSymbolicLink()) throw denied();
	}
	const info = await lstat(target);
	if (!allowed(info) || await realpath(target) !== target) throw denied();
	return { path, target, info };
}

// Hold the opened file, not its mutable path, for the whole response.
async function readStream(scope, entry) {
	const { target, info } = await inspect(scope, entry.path);
	if (!info.isFile() || !sameFile(info, entry.info)) throw changed();
	const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		if (!sameFile(await handle.stat(), info) || await realpath(target) !== target) throw changed();
		await scope.check();
		return handle.createReadStream({ autoClose: true, ...(info.size ? { end: info.size - 1 } : {}) });
	} catch (error) {
		await handle.close();
		throw error;
	}
}

function sameFile(a, b) {
	return a.isFile() && a.nlink === 1 && a.dev === b.dev && a.ino === b.ino &&
		a.size === b.size && a.mtimeMs === b.mtimeMs;
}

// Traverse only for a filename search or an explicit folder archive.
async function* children(scope, parent, recursive, budget) {
	const { target, info } = await inspect(scope, parent);
	if (!info.isDirectory()) throw changed();
	const pending = [];
	const dir = await opendir(target);
	if (await realpath(target).catch(() => null) !== target) {
		await dir.close();
		throw denied();
	}
	for await (const child of dir) {
		if (++budget.visits > 30000) throw tooMany();
		if (budget.visits % 64 === 0) {
			budget.signal.throwIfAborted();
			await scope.check();
		}
		if (!visible(child.name) || child.isSymbolicLink()) continue;
		const path = parent ? parent + "/" + child.name : child.name;
		const file = join(target, child.name);
		if (scope.browsing && !browsable(file)) continue;
		const stat = await lstat(file).catch(error => {
			if (error.code !== "ENOENT") throw error;
		});
		if (!stat || !allowed(stat)) continue;
		yield { path, info: stat };
		if (recursive && stat.isDirectory()) pending.push(path);
	}
	for (const path of pending) yield* children(scope, path, true, budget);
}

async function list(scope, path, search, signal) {
	const { target } = await inspect(scope, path);
	const folder = await lstat(target, { bigint: true });
	const query = typeof search === "string" ? search.trim().toLowerCase() : "";
	const items = [];
	let truncated = false;
	for await (const item of children(scope, path, Boolean(query), { visits: 0, signal })) {
		const name = basename(item.path);
		if (query && !name.toLowerCase().includes(query)) continue;
		if (items.length === 2000) { truncated = true; break; }
		items.push({ path: item.path, name, directory: item.info.isDirectory(), size: item.info.size,
			modified: item.info.mtimeMs, image: item.info.isFile() && imageTypes.has(extname(name).toLowerCase()) });
	}
	await scope.check();
	items.sort((a, b) => Number(b.directory) - Number(a.directory) ||
		(a.directory ? 0 : b.modified - a.modified) || a.name.localeCompare(b.name, "zh", { numeric: true }));
	const current = await lstat(target, { bigint: true });
	if (current.dev !== folder.dev || current.ino !== folder.ino) throw changed();
	return json({ items, truncated, identity: folder.dev + "/" + folder.ino });
}

async function prepare(scope, paths, signal) {
	if (!Array.isArray(paths) || !paths.length || paths.length > 500) throw tooMany();
	const entries = new Map();
	const budget = { visits: 0, signal };
	let bytes = 0;
	const add = item => {
		if (entries.has(item.path)) return;
		if (item.info.isFile()) bytes += item.info.size;
		if (entries.size >= 5000 || bytes > 2 * 1024 ** 3) throw tooMany();
		entries.set(item.path, item);
	};
	for (const path of paths) {
		if (!path) throw denied();
		if (entries.has(path)) continue;
		const entry = await inspect(scope, path);
		if (entry.info.isFile() && paths.length === 1) return { scope, file: entry, name: basename(path) };
		add(entry);
		if (entry.info.isDirectory()) {
			for await (const child of children(scope, path, true, budget)) add(child);
		}
	}
	const name = paths.length === 1 ? basename(paths[0]) : basename(scope.root);
	return { scope, entries, name: name + ".zip" };
}

function zipStream(scope, entries) {
	const zip = new ZipFile();
	const output = zip.outputStream;
	let active;
	zip.on("error", error => output.destroy(error));
	output.on("close", () => active?.destroy());
	for (const { path, info } of entries.values()) {
		const options = { mtime: info.mtime };
		if (info.isDirectory()) zip.addEmptyDirectory(path + "/", options);
		else zip.addReadStreamLazy(path, { ...options, size: info.size }, callback => {
			readStream(scope, { path, info }).then(stream => {
				if (output.destroyed) return stream.destroy();
				active = stream;
				stream.on("error", error => output.destroy(error));
				callback(null, stream);
			}, callback);
		});
	}
	zip.end();
	return output;
}

function binary(stream, name, size, imageType) {
	const filename = encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16));
	return new Response(Readable.toWeb(stream), { headers: {
		...headers, "content-type": "application/octet-stream",
		"content-disposition": "attachment; filename*=UTF-8''" + filename,
		...(size != null && { "content-length": String(size) }),
		...(imageType && { "x-herd-image-type": imageType }),
	} });
}

async function deliver({ scope, file, entries, name }) {
	await scope.check();
	if (file) return binary(await readStream(scope, file), name, file.info.size);
	return binary(zipStream(scope, entries), name);
}

export function createFileReader() {
	const pending = createDownloadTickets();
	const timer = setInterval(() => pending.expire(), 30_000);
	timer.unref();
	return {
		async handle(body, signal) {
			try {
				const scope = await project(body.cwd, body.identity, body.browsing);
				if (body.action === "deliver") {
					const plan = pending.take(body.id, scope.root);
					if (!plan) throw denied();
					return await deliver(plan);
				}
				if (body.action === "list") return await list(scope, body.path, body.search, signal);
				if (body.action === "preview") {
					const entry = await inspect(scope, body.path);
					const type = imageTypes.get(extname(entry.path).toLowerCase());
					if (!type || !entry.info.isFile()) throw denied();
					if (entry.info.size > 16 * 1024 ** 2) throw new FileError(413, "图片超过 16 MB，请直接下载。");
					return binary(await readStream(scope, entry), basename(entry.path), entry.info.size, type);
				}
				if (body.action !== "download") throw denied();
				const plan = await prepare(scope, body.paths, signal);
				await scope.check();
				if (!body.reserve) return await deliver(plan);
				const id = randomUUID();
				if (!pending.issue(id, scope.root, plan)) throw new FileError(429, "下载请求过多，请稍后重试。");
				return json({ id, name: plan.name });
			} catch (error) {
				if (["ENOENT", "ENOTDIR"].includes(error.code)) return json({ message: "找不到文件，请确认它仍在当前工作目录中。" }, 404);
				return failure(error instanceof FileError ? error : denied());
			}
		},
		stop() { clearInterval(timer); },
	};
}

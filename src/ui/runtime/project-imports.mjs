import { createHash } from "node:crypto";
import { lstatSync, renameSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesOrigin } from "./browser-auth.mjs";
import { FileError, failure, json } from "./file-policy.mjs";

const CHUNK = 4 * 1024 ** 2;
const LIMIT = 16 * 1024 ** 3;
const DAY = 86400000;
const sha = data => createHash("sha256").update(data).digest("hex");
const worker = fileURLToPath(new URL("./unpack-project.py", import.meta.url));
function requireInput(ok, message = "无效的上传参数", status = 400) {
	if (!ok) throw new FileError(status, message);
}
async function body(request, limit) {
	const length = Number(request.headers.get("content-length"));
	requireInput(length > 0 && length <= limit, "上传块大小不正确", 413);
	const bytes = new Uint8Array(await request.arrayBuffer());
	requireInput(bytes.length === length);
	return bytes;
}
function vacant(path) {
	try { lstatSync(path); return false; } catch (error) { return error.code === "ENOENT"; }
}
function identity(path) {
	try {
		const info = lstatSync(path);
		if (info.isDirectory()) return [info.dev, info.ino, info.birthtimeMs].join("/");
	} catch { /* Not present or inaccessible. */ }
}

async function unpack(dir, kind) {
	const tree = join(dir, "tree");
	await rm(tree, { recursive: true, force: true });
	await mkdir(tree, { mode: 0o700 });
	const child = Bun.spawn(["python3", "-I", "-B", worker, join(dir, "payload"), kind, tree], {
		stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH },
	});
	const timeout = setTimeout(() => child.kill(), 15 * 60_000);
	try {
		const output = await new Response(child.stdout).text();
		requireInput(await child.exited === 0 && output, "无法解包，请检查格式、空间和大小限制", 422);
		const result = JSON.parse(output);
		requireInput(!result.message, result.message, 422);
		return { cwd: join(tree, result.base), files: result.files, bytes: result.bytes };
	} finally {
		clearTimeout(timeout);
	}
}

// Only the configured root accepts imports. Every client gets an opaque
// namespace, never a filesystem path supplied by the browser.
export function createProjectImports(root = process.env.HERD_IMPORT_ROOT ?? join(homedir(), "Projects", "Herdchestra")) {
	const staging = join(root, ".incoming");
	const busy = new Set();
	let extracting = 0;
	const completed = new Map();
	let cleaning = false;
	let lastSweep = 0;
	async function sweep() {
		if (cleaning || Date.now() - lastSweep < 3600000) return;
		cleaning = true;
		try {
			for (const key of await readdir(staging)) {
				if (!/^[a-f0-9]{64}$/.test(key) || busy.has(key)) continue;
				const dir = join(staging, key);
				if ((await stat(dir)).mtimeMs < Date.now() - DAY && !busy.has(key)) {
					busy.add(key);
					try { await rm(dir, { recursive: true, force: true }); } finally { busy.delete(key); }
				}
			}
			lastSweep = Date.now();
		} finally { cleaning = false; }
	}

	async function handle(request, owner) {
		const url = new URL(request.url);
		const action = url.pathname.slice("/api/projects/".length);
		const origin = request.headers.get("origin");
		requireInput(request.method === "POST" && (!origin || matchesOrigin(origin, url)), "请从工作台发起上传", 403);
		requireInput(isAbsolute(root) && Bun.which("python3"), "服务器未配置项目目录或 Python 3", 503);
		if (action === "info") return json({ root, chunk: CHUNK, limit: LIMIT });
		const id = url.searchParams.get("id");
		requireInput(/^[a-f0-9]{32}$/.test(id));
		const key = sha([owner || "local", id].join(":"));
		const dir = join(staging, key);
		const metadata = join(dir, "state.json");
		const payload = join(dir, "payload");
		const done = completed.get(key);
		if (done) return json(done.result);
		requireInput(!busy.has(key), "同一项目正在处理，请稍后重试", 409);
		requireInput(busy.size < 8, "同时上传的任务过多，请稍后重试", 429);
		busy.add(key);
		try {
			if (action === "start") {
				await mkdir(staging, { recursive: true, mode: 0o700 });
				requireInput(identity(root) && identity(staging) && !(lstatSync(staging).mode & 0o077), "临时目录权限不正确");
				await sweep();
			}
			requireInput(identity(root) && identity(staging), "上传目录不可用", 409);
			if (!vacant(dir)) requireInput(identity(dir), "上传目录不可用", 409);
			if (action === "cancel") {
				await rm(dir, { recursive: true, force: true });
				return json({ cancelled: true });
			}
			let state;
			try { state = JSON.parse(await readFile(metadata, "utf8")); }
			catch (error) { if (error.code !== "ENOENT") throw error; }
			const save = async () => {
				await writeFile(metadata + ".tmp", JSON.stringify(state), { mode: 0o600 });
				await rename(metadata + ".tmp", metadata);
			};
			if (action === "start") {
				const incoming = await body(request, 2048);
				let input;
				try { input = JSON.parse(new TextDecoder().decode(incoming)); } catch { throw new FileError(400, "无效的项目清单"); }
				const { name, size, kind } = input ?? {};
				requireInput(typeof name === "string" && /^[\p{L}\p{N}_][\p{L}\p{M}\p{N} _.()+-]{0,119}$/u.test(name)
					&& !/[. ]$/.test(name) && Buffer.byteLength(name) <= 240, "请输入有效的项目名，不含路径分隔符");
				requireInput(["folder", "zip", "tar"].includes(kind) && Number.isSafeInteger(size) && size > 0 && size <= LIMIT);
				requireInput(vacant(join(root, name)), "同名项目已存在，请修改名称", 409);
				if (state) {
					requireInput(name === state.name && size === state.size && kind === state.kind, "文件已变化，请重新选择", 409);
				} else {
					const space = await statfs(root);
					requireInput(space.bavail * space.bsize > size * 2 + 128 * 1024**2, "服务器磁盘空间不足", 507);
					requireInput((await readdir(staging)).length < 24, "未完成的上传过多，请先取消旧任务", 429);
					await mkdir(dir, { mode: 0o700 });
					state = { name, kind, size, hashes: [] };
					await save();
				}
				return json({ hashes: state.hashes });
			}
			requireInput(state, "上传已过期，请重新选择", 404);
			const offset = state.hashes.length * CHUNK;
			if (action === "chunk") {
				const index = Number(url.searchParams.get("index") ?? -1);
				const hash = request.headers.get("x-content-sha256");
				requireInput(Number.isInteger(index) && index >= 0 && index <= state.hashes.length && /^[a-f0-9]{64}$/.test(hash));
				const bytes = await body(request, CHUNK);
				requireInput(sha(bytes) === hash, "上传校验失败，请重试", 422);
				if (index === state.hashes.length) {
					requireInput(bytes.length === Math.min(CHUNK, state.size - offset));
					const file = await open(payload, offset ? "r+" : "w", 0o600);
					try {
						let written = 0;
						while (written < bytes.length) {
							const { bytesWritten } = await file.write(bytes, written, bytes.length - written, offset + written);
							if (!bytesWritten) throw new Error("short write");
							written += bytesWritten;
						}
					} finally { await file.close(); }
					state.hashes.push(hash);
					await save();
				} else requireInput(state.hashes[index] === hash, "文件已变化，请重新上传", 409);
				return json({ index });
			}
			requireInput(action === "finish" && offset >= state.size && (await stat(payload)).size === state.size, "上传尚未完成");
			requireInput(!extracting, "服务器正在导入其他项目，请稍后继续", 429);
			let result;
			extracting++;
			try { result = await unpack(dir, state.kind); } finally { extracting--; }
			const target = join(root, state.name);
			// No await between checking the destination and reserving the name.
			requireInput(vacant(target), "同名项目已存在，请修改名称", 409);
			renameSync(result.cwd, target);
			result.cwd = target;
			if (completed.size >= 512) completed.delete(completed.keys().next().value);
			completed.set(key, { owner, identity: identity(target), result });
			await rm(dir, { recursive: true, force: true }).catch(() => {});
			return json(result);
		} finally { busy.delete(key); }
	}
	return {
		async handle(request, owner) {
			try { return await handle(request, owner); } catch (error) { return failure(error); }
		},
		permits(cwd, owner) {
			for (const entry of completed.values()) {
				if (entry.owner === owner && entry.result.cwd === cwd && entry.identity && identity(cwd) === entry.identity) return true;
			}
			return false;
		},
	};
}

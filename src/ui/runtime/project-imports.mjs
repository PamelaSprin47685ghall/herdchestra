import { createHash } from "node:crypto";
import { lstatSync, realpathSync, renameSync } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { matchesOrigin } from "./browser-auth.mjs";
import { FileError, failure, json, visible } from "./file-policy.mjs";

const CHUNK = 4 * 1024 ** 2;
const LIMIT = 16 * 1024 ** 3;
const DAY = 86400000;
const sha = data => createHash("sha256").update(data).digest("hex");
const worker = fileURLToPath(new URL("./unpack-project.py", import.meta.url));
function requireInput(ok, message = "无效的上传参数", status = 400) {
	if (!ok) throw new FileError(status, message);
}
async function body(request, limit, message = "上传块大小不正确") {
	const length = Number(request.headers.get("content-length"));
	requireInput(length > 0 && length <= limit, message, 413);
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

function validName(name) {
	return typeof name === "string" && /^[\p{L}\p{N}_][\p{L}\p{M}\p{N} _.()+-]{0,119}$/u.test(name)
		&& !/[. ]$/.test(name) && Buffer.byteLength(name) <= 240;
}

const folderWorker = fileURLToPath(new URL("./project-folders.py", import.meta.url));
async function projectFolder(root, action, name) {
	const child = Bun.spawn(["python3", "-I", "-B", folderWorker, root, action, name], {
		stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { PATH: process.env.PATH },
	});
	const timer = setTimeout(() => child.kill(), 10000);
	let output;
	try { output = await new Response(child.stdout).json(); }
	finally { clearTimeout(timer); }
	requireInput(await child.exited === 0, "无法访问项目目录", 503);
	requireInput(output.error !== "exists", "同名项目已存在，请直接打开或更换名称。", 409);
	requireInput(output.error !== "denied", "没有此项目目录的访问或创建权限。", 403);
	requireInput(output.error !== "limit", "项目目录中的条目过多。", 413);
	requireInput(!output.error, "项目文件夹不可用，请刷新后重试。", 409);
	return output;
}

// Only the configured root accepts imports. Every client gets an opaque
// namespace, never a filesystem path supplied by the browser.
export function createProjectImports(configuredRoot = process.env.HERD_IMPORT_ROOT, _env = {}, projects, changed, trash) {
	const root = configuredRoot ?? "";
	const available = cwd => requireInput(!projects?.blocked(cwd) && !trash?.busy(cwd), "请先恢复或重新添加该项目。", 409);
	const staging = join(root, ".incoming");
	const busy = new Set();
	let folderRequests = 0;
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

	function grant(key, owner, result) {
		completed.delete(key);
		if (completed.size >= 512) completed.delete(completed.keys().next().value);
		completed.set(key, { owner, identity: identity(result.cwd), result });
	}

	async function handle(request, owner) {
		const url = new URL(request.url);
		const action = url.pathname.slice("/api/projects/".length);
		const origin = request.headers.get("origin");
		requireInput(request.method === "POST" && (!origin || matchesOrigin(origin, url)), "请从工作台发起请求", 403);
		const opening = action === "folders" || action === "open";
		requireInput(configuredRoot && isAbsolute(root), "服务器未配置项目目录", 503);
		if (["rename", "archive", "restore", "readd", "trash_preview", "trash_delete", "trash_restore", "trash_purge"].includes(action)) {
			requireInput(projects, "项目管理不可用。", 403);
			let input;
			try { input = JSON.parse(new TextDecoder().decode(await body(request, 2048))); }
			catch { throw new FileError(400, "项目操作参数无效。"); }
			requireInput(typeof input?.projectId === "string" && input.projectId.length === 36, "无效的项目标识。");
			const row = projects.get(input.projectId);
			requireInput(row && dirname(row.cwd) === root && validName(basename(row.cwd)) && visible(basename(row.cwd)),
				"找不到该项目，请刷新后重试。", 404);
			requireInput(!trash?.busy(row.cwd), "项目正在处理。", 409);
			if (action === "readd" || action.startsWith("trash_")) {
				requireInput(owner && trash, "请先登录并启用回收站。", 403);
				if (action === "readd") {
					await projectFolder(root, "open", basename(row.cwd));
					requireInput(identity(row.cwd) && realpathSync(row.cwd) === row.cwd, "目录已变化。", 409);
					const added = projects.readd(row.projectId);
					changed?.();
					return json(added);
				}
				return json(await trash.change(action.slice(6), input));
			}
			const project = projects.update(input.projectId, action, input.displayName, cwd =>
				dirname(cwd) === root && validName(basename(cwd)) && visible(basename(cwd)));
			changed?.();
			return json(project);
		}
		requireInput(isAbsolute(root) && Bun.which("python3"), "服务器未配置项目目录或 Python 3", 503);
		if (opening || action === "create") {
			const name = action === "folders" ? "" : new TextDecoder("utf-8", { ignoreBOM: true }).decode(await body(request, 240, "请输入有效的项目名称"));
			requireInput(action === "folders" || (validName(name) && visible(name)), "请输入有效的项目名，不含路径分隔符");
			if (name) available(join(root, name));
			requireInput(folderRequests < 4, "项目目录忙，请稍后重试。", 429);
			let result;
			folderRequests++;
			try { result = await projectFolder(root, action, name); }
			finally { folderRequests--; }
			if (action === "folders") {
				const names = result.names.filter(item => validName(item) && visible(item)).sort();
				if (!projects) return json({ root, names });
				const paths = names.map(name => join(root, name));
				const active = projects.list(paths);
				const canRecycle = Boolean(trash && owner);
				const retired = canRecycle ? paths.filter(cwd => projects.blocked(cwd) === "retired")
					.map(cwd => projects.retired(cwd)) : [];
				return json({ root, names: active.map(row => basename(row.cwd)), projects: active, canManage: true, ...(canRecycle && { canRecycle, retired }) });
			}
			const cwd = join(root, name);
			available(cwd);
			const info = lstatSync(cwd);
			requireInput(info.isDirectory() && realpathSync(cwd) === cwd && result.directory === info.dev + "/" + info.ino,
				"目录已变化，请刷新后重试。", 409);
			grant("folder:" + sha(JSON.stringify([owner, cwd])), owner, { cwd });
			if (action === "create") changed?.();
			return json(projects ? projects.list([cwd])[0] : { cwd });
		}
		if (action === "info") return json({ root, chunk: CHUNK, limit: LIMIT });
		const id = url.searchParams.get("id");
		requireInput(/^[a-f0-9]{32}$/.test(id));
		const key = sha([owner || "local", id].join(":"));
		const dir = join(staging, key);
		const metadata = join(dir, "state.json");
		const payload = join(dir, "payload");
		const done = completed.get(key);
		if (done) { available(done.result.cwd); return json(done.result); }
		requireInput(!busy.has(key), "同一项目正在处理，请稍后重试", 409);
		requireInput(busy.size < 8, "同时上传的任务过多，请稍后重试", 429);
		busy.add(key);
		try {
			if (action === "start") {
				await projectFolder(root, "prepare", "");
				if (vacant(staging)) await mkdir(staging, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
				requireInput(realpathSync(root) === root && identity(root) && identity(staging) && !(lstatSync(staging).mode & 0o077), "临时目录权限不正确");
				await sweep();
			}
			requireInput(realpathSync(root) === root && identity(root) && identity(staging), "上传目录不可用", 409);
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
				requireInput(validName(name) && visible(name), "请输入有效的项目名，不含路径分隔符");
				requireInput(["folder", "zip", "tar"].includes(kind) && Number.isSafeInteger(size) && size > 0 && size <= LIMIT);
				available(join(root, name));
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
			requireInput(visible(state.name) && validName(state.name) && realpathSync(root) === root &&
				realpathSync(dir) === dir, "项目路径已变化", 409);
			const target = join(root, state.name);
			// No await between checking the destination and reserving the name.
			available(target);
			requireInput(vacant(target), "同名项目已存在，请修改名称", 409);
			renameSync(result.cwd, target);
			result.cwd = target;
			if (projects) result.projectId = projects.list([target])[0].projectId;
			grant(key, owner, result);
			changed?.();
			await rm(dir, { recursive: true, force: true }).catch(() => {});
			return json(result);
		} finally { busy.delete(key); }
	}
	return {
		async handle(request, owner) {
			try { return await handle(request, owner); } catch (error) { return failure(error); }
		},
		permits(cwd, owner) {
			if (typeof cwd !== "string" || projects?.blocked(cwd) || trash?.busy(cwd)) return false;
			for (const entry of completed.values()) {
				if (entry.owner !== owner || entry.result.cwd !== cwd || !entry.identity) continue;
				try { if (realpathSync(cwd) === cwd && identity(cwd) === entry.identity) return true; }
				catch { return false; }
			}
			return false;
		},
	};
}

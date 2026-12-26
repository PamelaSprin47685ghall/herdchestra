import ignore from "ignore";

export type Entry = { path: string; file?: File };
export type Source = { name: string; entries: Entry[]; kind: "zip" | "tar" | "folder" };
export type Options = { gitignore: boolean; generated: boolean; git: boolean; private: boolean };
export type Progress = { sent: number; resumed: number; finishing: boolean };
export const defaults: Options = { gitignore: true, generated: true, git: false, private: false };
const suffix = /\.(zip|tar(?:\.gz|\.bz2|\.xz)?|tgz)$/i;
export const archiveName = (name: string) => suffix.test(name);
export function archive(file: File): Source {
	if (!archiveName(file.name)) throw new Error("请选择 ZIP、TAR 或压缩的 TAR 文件。");
	return { name: file.name.replace(suffix, ""), entries: [{ path: file.name, file }], kind: /\.zip$/i.test(file.name) ? "zip" : "tar" };
}

export function folder(files: File[]): Source {
	const first = files[0]?.webkitRelativePath;
	if (!first?.includes("/")) throw new Error("没有可上传的文件，请重新选择文件夹。");
	const name = first.split("/")[0];
	return { name, kind: "folder", entries: files.map(file => ({ file, path: file.webkitRelativePath.slice(name.length + 1) })) };
}

export async function walkFolder(root: FileSystemEntry): Promise<Source> {
	const entries: Entry[] = [];
	async function visit(node: FileSystemEntry, path: string) {
		if (entries.length >= 200000) throw new Error("项目超过 20 万项。");
		if (node.isFile) {
			const file = await new Promise<File>((resolve, reject) => (node as FileSystemFileEntry).file(resolve, reject));
			entries.push({ path, file });
			return;
		}
		if (path) entries.push({ path });
		const reader = (node as FileSystemDirectoryEntry).createReader();
		for (;;) {
			const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
			if (!batch.length) break;
			const prefix = path ? path + "/" : "";
			for (const child of batch.filter(e => e.isDirectory)) await visit(child, prefix + child.name);
			const files = batch.filter(e => e.isFile);
			for (let i = 0; i < files.length; i += 32) {
				await Promise.all(files.slice(i, i + 32).map(child => visit(child, prefix + child.name)));
			}
		}
	}
	await visit(root, "");
	return { kind: "folder", name: root.name, entries };
}

const generated = /(^|\/)(node_modules|dist|build|target|coverage|\.venv|venv|__pycache__|\.next|\.cache|\.gradle|\.DS_Store)(\/|$)/i;
const sensitive = /(^|\/)(\.env(?:\..*)?|\.ssh|\.aws|\.npmrc|\.netrc|\.pypirc|id_(rsa|ed25519|dsa|ecdsa)|credentials(?:\.json)?|secrets?(?:\..*)?|[^/]+\.(pem|key|p12|pfx|jks|kdbx))(\/|$)/i;

type Scan = { signal: AbortSignal; progress: (processed: number, total: number) => void };

function yieldToBrowser() {
	const { scheduler } = globalThis as typeof globalThis & { scheduler?: { yield?: () => Promise<void> } };
	return scheduler?.yield?.() ?? new Promise<void>(resolve => setTimeout(resolve, 0));
}

export async function prepare(source: Source, options: Options, scan?: Scan) {
	scan?.signal.throwIfAborted();
	if (source.kind !== "folder") {
		const blob = source.entries[0].file!;
		return { blob, included: 1, count: 1, stamp: String(blob.lastModified) };
	}
	const rules = new Map<string, ReturnType<typeof ignore>>();
	const entries: Entry[] = [];
	let deadline = performance.now() + 8;
	async function pause() {
		await yieldToBrowser();
		scan?.signal.throwIfAborted();
		deadline = performance.now() + 8;
	}
	for (const entry of source.entries) {
		if (performance.now() >= deadline) await pause();
		const { path, file } = entry;
		if ((!options.git && /(^|\/)\.git(\/|$)/.test(path)) ||
			(options.generated && generated.test(path)) || (!options.private && sensitive.test(path))) continue;
		entries.push(entry);
		if (options.gitignore && file && /(^|\/)\.gitignore$/.test(path)) {
			if (file.size > 1024 ** 2) throw new Error(".gitignore 过大，请检查文件后重试。");
			const text = await file.text();
			scan?.signal.throwIfAborted();
			rules.set(path.slice(0, -10), ignore().add(text));
		}
	}
	function allowed({ path, file }: Entry) {
		const candidate = file ? path : path + "/";
		let skip = false;
		for (let i = 0; i < path.length;) {
			const match = rules.get(path.slice(0, i))?.test(candidate.slice(i));
			if (match?.ignored) skip = true;
			if (match?.unignored) skip = false;
			const slash = path.indexOf("/", i);
			if (slash < 0) break;
			if (skip && rules.get(path.slice(0, i))?.ignores(path.slice(i, slash + 1))) return false;
			i = slash + 1;
		}
		return !skip;
	}

	// Read sizes only after filtering. Chromium can do synchronous disk IPC on
	// the first File.size access, so bound each slice by time, not file count.
	entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
	const manifest: [string, number | null][] = [];
	const parts: Blob[] = [];
	let batch: File[] = [];
	let count = 0;
	let nextReport = 0;
	for (let i = 0; i < entries.length; i++) {
		const now = performance.now();
		if (now >= deadline) {
			if (scan && now >= nextReport) {
				scan.progress(i, entries.length);
				nextReport = now + 100;
			}
			await pause();
		}
		const entry = entries[i];
		if (rules.size && !allowed(entry)) continue;
		if (manifest.length >= 200000) throw new Error("项目超过 20 万项，请调整过滤条件。");
		manifest.push([entry.path, entry.file?.size ?? null]);
		if (entry.file) {
			count++;
			batch.push(entry.file);
			// Register file references incrementally, without copying their contents.
			if (batch.length === 256) {
				parts.push(new Blob(batch));
				batch = [];
			}
		}
	}
	if (batch.length) parts.push(new Blob(batch));
	if (!manifest.length) throw new Error("请选择包含文件的项目或调整过滤条件。");
	const index = new Blob([JSON.stringify(manifest)]);
	if (index.size > 32 * 1024 ** 2) throw new Error("文件清单超过 32 MiB。");
	// File-backed Blob parts batch tiny files without reading the tree into JS.
	const blob = new Blob([index.size.toString(16).padStart(8, "0"), index, ...parts]);
	return { blob, included: manifest.length, count, stamp: await digest(index) };
}

async function digest(blob: Blob) {
	if (!crypto.subtle) throw new Error("请使用 HTTPS 或本机地址上传项目。");
	const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer()));
	return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

type Info = { root: string; chunk: number; limit: number };
type Result = { cwd: string; files: number; bytes: number };
export function projectClient(token: string | null, request = fetch) {
	async function post<T>(path: string, signal: AbortSignal, body?: Blob, hash?: string): Promise<T> {
		const headers: Record<string, string> = token ? { Authorization: "Bearer " + token } : { "X-Herd-Browser": "1" };
		if (hash) headers["X-Content-SHA256"] = hash;
		const response = await request("/api/projects/" + path, { method: "POST", signal, body, headers, cache: "no-store" });
		const value = await response.json().catch(() => null);
		if (!response.ok || !value) {
			const error = new Error(value?.message || "上传失败，请检查网络或重新登录。");
			if (path.startsWith("start?") && [400, 409, 413, 507].includes(response.status)) error.name = "ImportRejected";
			throw error;
		}
		return value;
	}
	return {
		info: (signal: AbortSignal) => post<Info>("info", signal),
		async start(name: string, kind: Source["kind"], data: Awaited<ReturnType<typeof prepare>>, info: Info) {
			const { blob, stamp } = data;
			const key = "herd.import." + await digest(new Blob([JSON.stringify([info.root, name, kind, blob.size, stamp])]));
			let id = crypto.randomUUID().replaceAll("-", "");
			try {
				const saved = localStorage.getItem(key);
				if (saved && /^[a-f0-9]{32}$/.test(saved)) id = saved;
				localStorage.setItem(key, id);
			} catch { /* In-tab resume still works. */ }
			const query = "?id=" + id;
			const forget = () => { try { localStorage.removeItem(key); } catch { /* Storage unavailable. */ } };
			return {
				async cancel() {
					await post("cancel" + query, new AbortController().signal);
					forget();
				},
				async run(signal: AbortSignal, progress: (p: Progress) => void): Promise<Result> {
					const state = await post<{ hashes: string[] } | Result>("start" + query, signal,
						new Blob([JSON.stringify({ name, kind, size: blob.size })]));
					if ("cwd" in state) { forget(); return state; }
					const resumed = Math.min(blob.size, state.hashes.length * info.chunk);
					for (let offset = 0, i = 0; offset < blob.size; offset += info.chunk, i++) {
						signal.throwIfAborted();
						const part = blob.slice(offset, offset + info.chunk);
						const hash = await digest(part);
						if (i < state.hashes.length) {
							if (hash !== state.hashes[i]) throw new Error("本地内容已变更，请取消残留上传，再重新导入。");
						} else {
							await post("chunk" + query + "&index=" + i, signal, part, hash);
						}
						progress({ sent: offset + part.size, resumed, finishing: offset + part.size === blob.size });
					}
					const result = await post<Result>("finish" + query, signal);
					forget();
					return result;
				},
			};
		},
	};
}

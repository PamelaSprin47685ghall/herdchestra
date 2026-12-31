export type FileItem = {
	path: string;
	name: string;
	directory: boolean;
	size: number;
	modified: number;
	image: boolean;
};
export type FileList = { items: FileItem[]; truncated: boolean; identity?: string };

export function fileSize(size: number) {
	if (size < 1024) return size + " B";
	const i = Math.min(3, Math.floor(Math.log(size) / Math.log(1024)));
	return (size / 1024 ** i).toFixed(1) + " " + ["B", "KB", "MB", "GB"][i];
}

// Return null for external URLs and page navigation. Never reinterpret an
// absolute path outside the session as a matching basename in the workspace.
export function relativeFileLink(href: string, cwd: string): string | null {
	if (!href || href.startsWith("//") || /^[?#]/.test(href)) return null;
	let target = href;
	if (/^file:\/\/\//i.test(target)) target = target.slice(7);
	else if (/^sandbox:\//i.test(target)) target = target.slice(8);
	else if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
	try { target = decodeURIComponent(target.split(/[?#]/, 1)[0]); }
	catch { return ""; }
	if (target.startsWith("/")) {
		const prefix = cwd.replace(/\/+$/, "") + "/";
		if (!target.startsWith(prefix)) return "";
		target = target.slice(prefix.length);
	}
	const parts = target.split("/").filter(part => part !== ".");
	if (parts.some(part => !part || part === ".." || part.includes("\\"))) return "";
	return parts.join("/");
}

// Only link common deliverable names in prose. Explicit Markdown links work
// for any file type. Do not reparse code blocks, URLs or arbitrary commands.
const suffix = /\.(?:svg|png|jpe?g|gif|webp|avif|pdf|csv|tsv|xlsx?|docx?|pptx?|zip|gz|tar|7z|mp[34]|wav|webm|json|ya?ml|txt|md|html?|py|tsx?|jsx?|css)$/i;

export function fileMention(text: string) {
	return text.length <= 1024 && suffix.test(text) && !/[:*?"<>|\\\r\n]/.test(text) &&
		!text.startsWith("//") && !text.split("/").includes("..");
}

export function createFileAccess(sessionId: string, cwd: string, token: string | null, workspace?: string, selection?: string) {
	const lifetime = new AbortController();
	async function request(options: object, signal = lifetime.signal) {
		const headers: Record<string, string> = { "Content-Type": "application/json" };
		if (token) headers.Authorization = "Bearer " + token;
		else headers["X-Herd-Browser"] = "1";
		const response = await fetch("/api/files", {
			method: "POST", headers, cache: "no-store", signal,
			body: JSON.stringify({ workspace, selection, ...options, sessionId, cwd }),
		});
		if (!response.ok) {
			const error = await response.json().catch(() => null);
			throw new Error(error?.message || "无法读取工作目录，请检查连接或重新登录。");
		}
		return response;
	}

	return {
		cwd: workspace ?? cwd,
		dispose: () => lifetime.abort(),
		async list(path: string, search: string, signal: AbortSignal): Promise<FileList> {
			const response = await request({ action: "list", path, search }, signal);
			return response.json();
		},
		async preview(path: string, signal: AbortSignal) {
			const response = await request({ action: "preview", path }, signal);
			const type = response.headers.get("x-herd-image-type");
			if (!type?.startsWith("image/")) throw new Error("不支持预览此文件。");
			return new Blob([await response.blob()], { type });
		},
		async download(paths: string[], selectedRoot = workspace) {
			lifetime.signal.throwIfAborted();
			const response = await request({ action: "download", paths, workspace: selectedRoot });
			const link = document.createElement("a");
			if (response.headers.get("content-type")?.startsWith("application/json")) {
				const ticket = await response.json();
				if (!/^\/api\/files\/download\/[a-f0-9-]{36}$/.test(ticket.url)) throw new Error("下载地址无效。");
				link.href = ticket.url;
				link.download = ticket.name;
			} else {
				// Legacy bearer-only clients cannot send a header on a native navigation.
				const blob = await response.blob();
				const name = response.headers.get("content-disposition")?.split("UTF-8''")[1];
				link.download = name ? decodeURIComponent(name) : "download";
				const url = URL.createObjectURL(blob);
				link.href = url;
				setTimeout(() => URL.revokeObjectURL(url), 60_000);
			}
			lifetime.signal.throwIfAborted();
			document.body.append(link);
			link.click();
			link.remove();
		},
	};
}
export type FileAccess = ReturnType<typeof createFileAccess>;

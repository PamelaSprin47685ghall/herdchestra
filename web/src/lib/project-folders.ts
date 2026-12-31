export type Project = { projectId: string; cwd: string; displayName: string | null; archived: boolean; canRecycle?: boolean };
export type ProjectListing = { native?: boolean; favorites?: string[]; root: string; names: string[]; projects?: Project[]; canManage?: boolean; canRecycle?: boolean; retired?: Project[] };
export type ProjectChange = { action: "rename"; projectId: string; displayName: string }
	| { action: "archive" | "restore"; projectId: string };

export function projectFolders(token: string | null, request = fetch) {
	async function post<T>(path: string, signal: AbortSignal, body?: Blob, hash?: string): Promise<T> {
		const headers: Record<string, string> = token ? { Authorization: "Bearer " + token } : { "X-Herd-Browser": "1" };
		if (hash) headers["X-Content-SHA256"] = hash;
		const response = await request("/api/projects/" + path, { method: "POST", signal, body, headers, cache: "no-store" });
		const value = await response.json().catch(() => null);
		if (!response.ok || !value) {
			const error = new Error(value?.message || "请求失败，请检查网络或重新登录。");
			if (path.startsWith("start?") && [400, 409, 413, 507].includes(response.status)) error.name = "ImportRejected";
			throw error;
		}
		return value;
	}
	return {
		post,
		folders: (signal: AbortSignal) => post<ProjectListing>("folders", signal),
		change: ({ action, ...input }: ProjectChange) =>
			post<Project>(action, new AbortController().signal, new Blob([JSON.stringify(input)])),
		select: (action: "create" | "open", name: string, signal: AbortSignal) =>
			post<{ cwd: string }>(action, signal, new Blob([name])),
	};
}

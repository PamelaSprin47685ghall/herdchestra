export type Project = { projectId: string; cwd: string; displayName: string | null; archived: boolean; canRecycle?: boolean };
export type ProjectListing = { native?: boolean; favorites?: string[]; root: string; names: string[]; projects?: Project[]; canManage?: boolean; canRecycle?: boolean; retired?: Project[] };
export type ProjectChange = { action: "rename"; projectId: string; displayName: string }
	| { action: "archive" | "restore"; projectId: string };

export function lastOpened(project: Project) {
	return "lastOpened" in project && typeof project.lastOpened === "number" ? project.lastOpened : 0;
}

export type NativeDirectory = { cwd: string; parent: string; writable: boolean; truncated: boolean; names: string[]; selection: string };
export type ProjectWorkspace = { revision: string; directories: { cwd: string; available: boolean }[] };
export type WorkspaceEdit = { op: "list" } | { op: "add"; selection: string; revision: string } |
	{ op: "remove"; index: number; revision: string };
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
		folders: (signal: AbortSignal) => post<ProjectListing & { scanError?: string }>("folders", signal),
		locations: (signal: AbortSignal) =>
			post<{ home: string; mounts: string[] }>("locations", signal, new Blob(["{}"])),
		browse: (path: string, hidden: boolean, signal: AbortSignal, expectedIdentity?: string) =>
			post<NativeDirectory>("browse", signal, new Blob([JSON.stringify({ path, hidden, expectedIdentity })])),
		mkdir: (selection: string, name: string, signal: AbortSignal) =>
			post<Pick<NativeDirectory, "cwd" | "selection">>("mkdir", signal, new Blob([JSON.stringify({ selection, name })])),
		favorite: (selection: string | undefined, path: string, enabled: boolean, signal: AbortSignal) =>
			post("favorite", signal, new Blob([JSON.stringify({ selection, path, enabled })])),
		native: (input: { projectId: string } | { selection: string; name?: string; additionalSelections?: string[] }, signal: AbortSignal) =>
			post<Project>("name" in input ? "create" : "open", signal, new Blob([JSON.stringify(input)])),
		workspace: (projectId: string, edit: WorkspaceEdit, signal: AbortSignal) =>
			post<ProjectWorkspace>("workspace", signal, new Blob([JSON.stringify({ projectId, ...edit })])),
		change: ({ action, ...input }: ProjectChange) =>
			post<Project>(action, new AbortController().signal, new Blob([JSON.stringify(input)])),
		select: (action: "create" | "open", name: string, signal: AbortSignal) =>
			post<{ cwd: string }>(action, signal, new Blob([name])),
	};
}

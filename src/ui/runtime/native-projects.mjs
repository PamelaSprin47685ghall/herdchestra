import { lstatSync, realpathSync } from "node:fs";
import { fileLocations } from "./native-file-locations.mjs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { nativePath, validFolderName } from "../domain/native-directories.mjs";
import { createDirectoryStation } from "../station/directory-station.mjs";
import { matchesOrigin } from "./browser-auth.mjs";
import { FileError, changed, failure, json } from "./file-policy.mjs";
import { createProjectImports } from "./project-imports.mjs";
import { projectFolder } from "./project-folder-worker.mjs";

function requireValid(ok) {
	if (!ok) throw new FileError(400, "请选择有效的目录或文件夹名称。");
}

function sameDirectory(cwd, identity) {
	try {
		const info = lstatSync(cwd, { bigint: true });
		return info.isDirectory() && info.dev + "/" + info.ino === identity && realpathSync(cwd) === cwd;
	} catch { return false; }
}

// Only the exact registered working directory inherits these preferences.
// OMP merges its own config and persisted session header with --add-dir.
export function projectLaunchDirectories(projects, cwd, extras = []) {
	const workspace = projects?.nativeWorkspace(cwd);
	if (!workspace) return extras;
	if (!sameDirectory(cwd, workspace.identity)) throw Object.assign(new Error("项目已移动或替换，请重新选择项目目录。"), { code: "invalid_cwd" });
	const defaults = workspace.entries.map(entry => {
		if (projects.blocked?.(entry.cwd) || !sameDirectory(entry.cwd, entry.identity)) {
			throw Object.assign(new Error("默认附加目录已移动或不可用，请通过「管理工作目录」移除后重新选择。"), { code: "workspace_unavailable" });
		}
		return entry.cwd;
	});
	return [...new Set([...defaults, ...extras])];
}

async function payload(request) {
	const length = Number(request.headers.get("content-length"));
	if (!(length > 0 && length <= 16384)) throw new FileError(413, "目录参数过长或为空。");
	const input = await request.json().catch(() => null);
	requireValid(input && typeof input === "object" && !Array.isArray(input));
	return input;
}

// Additional launch directories are bound to the browser that opened the project.
// Ordinary single-directory launches retain the manager's existing behavior.
export function createNativeProjects(projects, notify, home = homedir(), trash) {
	const station = createDirectoryStation();
	const root = join(home, "Projects");
	const imports = createProjectImports(root, {}, projects, notify, trash);
	// Keep the original names/projects pairing for older clients. A scan must
	// neither authorize a path nor promote every discovered folder to "recent".
	async function folders(request, owner) {
		const response = await imports.handle(request, owner);
		const result = await response.json();
		const defaults = response.ok ? result : { root, names: [], projects: [], scanError: result.message };
		const listing = projects.nativeListing();
		const registered = new Map(listing.projects.filter(row => !projects.blocked?.(row.cwd))
			.map(row => [row.projectId, row]));
		const rows = defaults.projects.map(row => {
			const opened = registered.get(row.projectId);
			registered.delete(row.projectId);
			return opened ?? row;
		});
		return json({ ...defaults, native: true, canManage: true, ...(trash && { canRecycle: true }),
			favorites: listing.favorites, projects: [...rows, ...registered.values()] });
	}

	const unavailable = cwd => projects.blocked?.(cwd) || trash?.busy(cwd);

	// Resolve only choices made by this browser. Recheck before creating a folder
	// and again on launch, since the two requests can be separated by a reconnect.
	function launchDirectories(owner, cwd, selections) {
		if (!owner || !Array.isArray(selections) || selections.length > 32) return;
		const paths = new Set();
		for (const selection of selections) {
			const entry = station.selection(owner, selection);
			if (!entry || entry.cwd === cwd || paths.has(entry.cwd) || unavailable(entry.cwd) ||
				!sameDirectory(entry.cwd, entry.identity)) return;
			paths.add(entry.cwd);
		}
		return [...paths];
	}

	function workspace(input, owner) {
		const { projectId, op, revision, index, selection } = input;
		requireValid(typeof projectId === "string");
		const project = projects.nativeProject(projectId);
		if (!project || unavailable(project.cwd) || !sameDirectory(project.cwd, project.identity)) throw changed();
		const current = projects.directories(projectId);
		function view(state) {
			return json({ revision: state.revision, directories: state.entries.map(({ cwd, identity }) =>
				({ cwd, available: !unavailable(cwd) && sameDirectory(cwd, identity) })) });
		}
		if (op === "list") return view(current);
		if (revision !== current.revision) throw new FileError(409, "目录已在其他设备更改，请刷新后重试。");
		const entries = current.entries;
		if (op === "add") {
			const entry = station.selection(owner, selection);
			if (!entry || unavailable(entry.cwd) || !sameDirectory(entry.cwd, entry.identity)) throw changed();
			if (entry.cwd === project.cwd || entries.some(item => item.cwd === entry.cwd)) {
				throw new FileError(409, "此目录已经是主目录或默认附加目录。");
			}
			if (entries.length >= 32) throw new FileError(400, "每个项目最多保存 32 个默认附加目录。");
			entries.push({ cwd: entry.cwd, identity: entry.identity });
		} else {
			requireValid(op === "remove" && Number.isInteger(index) && index >= 0 && index < entries.length);
			entries.splice(index, 1);
		}
		const saved = projects.saveDirectories(projectId, revision, entries);
		notify();
		return view(saved);
	}

	async function directoryTicket(action, input, owner, signal) {
		if (action === "locations") return json(await fileLocations(home));
		if (action === "workspace") return workspace(input, owner);
		if (action.startsWith("trash_")) {
			requireValid(typeof input.projectId === "string");
			const item = projects.nativeProject(input.projectId);
			if (!trash || !item) throw new FileError(403, "未启用该项目的回收站。");
			if (action !== "trash_purge" && !sameDirectory(item.cwd, item.identity)) throw changed();
			return json(await trash.change(action.slice(6), input));
		}
		if (action === "browse") {
			const target = nativePath(input.path, home);
			requireValid(target);
			const result = await projectFolder(target, "browse", input.hidden === true ? "hidden" : "", "");
			if (signal.aborted || (input.expectedIdentity !== undefined && input.expectedIdentity !== result.directory) ||
				!sameDirectory(result.cwd, result.directory)) throw changed();
			const selection = crypto.randomUUID();
			station.offer(owner, selection, result.cwd, result.directory);
			return json({ selection, cwd: result.cwd, parent: dirname(result.cwd), names: result.names, truncated: result.truncated, writable: result.writable });
		}
		if (action === "favorite" && input.enabled === false) {
			requireValid(nativePath(input.path, home) === input.path && input.path);
			projects.favorite(input.path, false);
			return json({ ok: true });
		}
		if (["rename", "archive", "restore"].includes(action)) {
			requireValid(typeof input.projectId === "string");
			const entry = projects.nativeProject(input.projectId);
			if (!entry) throw new FileError(404, "未登记此项目。");
			if (unavailable(entry.cwd) || !sameDirectory(entry.cwd, entry.identity)) throw changed();
			const updated = projects.update(input.projectId, action, input.displayName, cwd => cwd === entry.cwd);
			notify();
			return json({ ...updated, lastOpened: entry.lastOpened });
		}
		requireValid(["open", "create", "mkdir", "favorite"].includes(action));
		const reopen = action === "open" && typeof input.projectId === "string";
		const entry = reopen ? projects.nativeProject(input.projectId) : station.selection(owner, input.selection);
		if (!entry) throw changed();
		const creating = action === "create" || action === "mkdir";
		if (action === "mkdir" && unavailable(entry.cwd)) throw changed();
		if (creating) requireValid(validFolderName(input.name));
		if (input.additionalSelections !== undefined &&
			!launchDirectories(owner, creating ? undefined : entry.cwd, input.additionalSelections)) {
			throw new FileError(409, "附加目录重复、已变化或选择已过期，请重新选择。");
		}
		const { cwd, directory } = await projectFolder(entry.cwd, creating ? "mkdir" : "verify",
			creating ? input.name : "", entry.identity);
		if (signal.aborted || !sameDirectory(cwd, directory) ||
			(reopen ? projects.nativeProject(input.projectId)?.identity !== entry.identity :
				station.selection(owner, input.selection) !== entry)) throw changed();
		if (action === "mkdir") {
			// An attachment is a choice for this browser, never a new project or a launch grant.
			if (unavailable(entry.cwd) || unavailable(cwd) || !sameDirectory(entry.cwd, entry.identity)) throw changed();
			const selection = crypto.randomUUID();
			station.offer(owner, selection, cwd, directory);
			return json({ cwd, selection });
		}
		if (action === "favorite") {
			requireValid(input.enabled === true);
			projects.favorite(cwd, true);
			return json({ ok: true });
		}
		if (trash?.busy(cwd)) throw changed();
		const phase = projects.blocked?.(cwd);
		if (phase === "retired" && !reopen) projects.readd(projects.retired(cwd).projectId);
		else if (phase) throw changed();
		const project = projects.registerNative(cwd, directory);
		station.authorize(owner, cwd, directory);
		notify();
		return json(project);
	}

	return {
		async handle(request, owner) {
			try {
				const url = new URL(request.url);
				const origin = request.headers.get("origin");
				if (!owner || request.method !== "POST" || (origin && !matchesOrigin(origin, url))) {
					throw new FileError(403, "请从已登录的工作台选择目录。");
				}
				const action = url.pathname.slice("/api/projects/".length);
				if (action === "folders") return await folders(request, owner);
				if (["info", "start", "chunk", "finish", "cancel", "readd"].includes(action)) {
					return imports.handle(request, owner);
				}
				// Legacy open/create send a bare folder name. Native choices are
				// JSON objects, never paths to be interpreted as folder names.
				const length = Number(request.headers.get("content-length"));
				if ((action === "open" || action === "create") && length > 0 && length <= 240 &&
					!(await request.clone().text()).trimStart().startsWith("{")) {
					return imports.handle(request, owner);
				}
				if (!["locations", "browse", "open", "create", "mkdir", "favorite", "workspace", "rename", "archive", "restore",
					"trash_preview", "trash_delete", "trash_restore", "trash_purge"].includes(action)) {
					throw new FileError(403, "本机目录模式未启用此操作。");
				}
				const managing = ["rename", "archive", "restore"].includes(action) || action.startsWith("trash_");
				const input = await payload(managing ? request.clone() : request);
				if (managing && typeof input.projectId === "string" && !projects.nativeProject(input.projectId)) {
					return imports.handle(request, owner);
				}
				if (request.signal.aborted) throw changed();
				if (!station.admit()) throw new FileError(429, "目录忙，请稍后重试。");
				try { return await directoryTicket(action, input, owner, request.signal); }
				finally { station.finish(); }
			} catch (error) { return failure(error); }
		},
		launchDirectories,
		// An attachment never registers a project or grants a new-session launch.
		sessionDirectory(owner, selection) {
			const entry = owner && station.selection(owner, selection);
			if (entry && !unavailable(entry.cwd) && sameDirectory(entry.cwd, entry.identity)) {
				return { path: entry.cwd, identity: entry.identity };
			}
		},
		permits(cwd, owner) {
			if (!owner || typeof cwd !== "string") return false;
			const identity = station.authorizedIdentity(owner, cwd);
			return Boolean(identity && !unavailable(cwd) && sameDirectory(cwd, identity));
		},
	};
}

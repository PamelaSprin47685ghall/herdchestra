import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { lastOpened, projectFolders, type Project, type ProjectChange } from "../lib/project-folders";
import { dirLabel } from "../lib/session-list";

export function useSidebarProjects(token: string | null, connected: boolean) {
	const client = useMemo(() => projectFolders(token), [token]);
	const [paths, setPaths] = useState<ReadonlySet<string>>(() => new Set());
	const [byPath, setByPath] = useState<ReadonlyMap<string, Project>>(() => new Map());
	const [native, setNative] = useState(false);
	const [canManage, setCanManage] = useState(false);
	const [revision, setRevision] = useState(0);
	const refresh = useCallback(() => setRevision(value => value + 1), []);
	const selection = useRef<AbortController | null>(null);
	const cancelSelection = useCallback(() => selection.current?.abort(), []);

	useEffect(() => cancelSelection, [client, connected, cancelSelection]);
	useEffect(() => {
		if (!connected) return;
		const controller = new AbortController();
		const { signal } = controller;
		client.folders(signal).then(listing => {
			const { root, names, projects, canManage, canRecycle } = listing;
			if (signal.aborted) return;
			const prefix = root.replace(/\/+$/, "") + "/";
			setByPath(new Map(projects?.map(project => [project.cwd, { ...project, canRecycle }])));
			setCanManage(canManage === true);
			setNative(listing.native === true);
			setPaths(new Set(listing.native ? projects?.map(project => project.cwd) : names.map(name => prefix + name)));
		}).catch(() => {
			// Project browsing is optional. Session history remains independently available.
			if (signal.aborted) return;
			setPaths(new Set());
			setByPath(new Map());
			setCanManage(false);
		});
		return () => controller.abort();
	}, [client, connected, revision]);

	// Local OMP history may predate project registration. Explicitly register
	// the exact displayed path, without launching a throwaway conversation.
	async function register(cwd: string, show: (project: Project) => void) {
		if (!connected || !native || !cwd.startsWith("/")) return;
		cancelSelection();
		const controller = new AbortController();
		selection.current = controller;
		try {
			const choice = await client.browse(cwd, false, controller.signal);
			if (choice.cwd !== cwd) throw new Error("项目目录已变化，请重新选择。");
			const project = await client.native({ selection: choice.selection }, controller.signal);
			if (!controller.signal.aborted) {
				refresh();
				show(project);
			}
		} catch (error) {
			if (!controller.signal.aborted) toast.error((error as Error).message);
		} finally {
			if (selection.current === controller) selection.current = null;
		}
	}

	// Listing a project doesn't grant permission to launch a session in it.
	async function open(cwd: string, launch: (cwd: string) => void) {
		if (connected && native && !paths.has(cwd)) return register(cwd, project => launch(project.cwd));
		if (!connected || !paths.has(cwd)) return;
		cancelSelection();
		const controller = new AbortController();
		selection.current = controller;
		try {
			const project = byPath.get(cwd);
			if (native && !project) return;
			const result = native && project && lastOpened(project) ? await client.native({ projectId: project.projectId }, controller.signal)
				: await client.select("open", dirLabel(cwd), controller.signal);
			if (controller.signal.aborted) return;
			if (result.cwd !== cwd) throw new Error("项目目录已变化，请重新选择。");
			launch(result.cwd);
		} catch (error) {
			if (controller.signal.aborted) return;
			toast.error((error as Error).message);
			refresh();
		} finally {
			if (selection.current === controller) selection.current = null;
		}
	}

	async function apply(change: ProjectChange) {
		const updated = await client.change(change);
		setByPath(current => new Map(current).set(updated.cwd, { ...updated, canRecycle: current.get(updated.cwd)?.canRecycle }));
	}
	return { native, paths, refresh, open, cancelSelection, management: { byPath, canManage, apply, folders: native ? client : undefined, register: native ? register : undefined } };
}

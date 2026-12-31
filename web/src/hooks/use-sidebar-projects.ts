import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { projectFolders, type Project, type ProjectChange } from "../lib/project-folders";
import { dirLabel } from "../lib/session-list";

export function useSidebarProjects(token: string | null, connected: boolean) {
	const client = useMemo(() => projectFolders(token), [token]);
	const [paths, setPaths] = useState<ReadonlySet<string>>(() => new Set());
	const [byPath, setByPath] = useState<ReadonlyMap<string, Project>>(() => new Map());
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
			setPaths(new Set(names.map(name => prefix + name)));
		}).catch(() => {
			// Project browsing is optional. Session history remains independently available.
			if (signal.aborted) return;
			setPaths(new Set());
			setByPath(new Map());
			setCanManage(false);
		});
		return () => controller.abort();
	}, [client, connected, revision]);

	// Listing a project doesn't grant permission to launch a session in it.
	async function open(cwd: string, launch: (cwd: string) => void) {
		if (!connected || !paths.has(cwd)) return;
		cancelSelection();
		const controller = new AbortController();
		selection.current = controller;
		try {
			const result = await client.select("open", dirLabel(cwd), controller.signal);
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
	return { paths, refresh, open, cancelSelection, management: { byPath, canManage, apply } };
}

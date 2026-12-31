import { lazy, useCallback, useEffect, useState } from "react";
import { archiveName } from "../lib/archive-name";
import { Deferred } from "./Deferred";

const ProjectImport = lazy(() => import("./ProjectImport"));
export type ImportRequest = { entry?: FileSystemEntry; file?: File };

export function useProjectImport(token: string | null, closeSidebar: () => void, openSession: (cwd: string) => void, activeCwd?: string | null, enabled = true) {
	const [request, setRequest] = useState<ImportRequest>();
	// Keep the panel mounted after first use so closing it doesn't interrupt uploads.
	const [mounted, setMounted] = useState(false);
	const onHandled = useCallback(() => { setMounted(true); setRequest(undefined); }, []);
	useEffect(() => {
		const drag = (event: DragEvent) => {
			if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
		};
		const drop = (event: DragEvent) => {
			const transfer = event.dataTransfer;
			if (!enabled || !transfer || transfer.items.length !== 1) return;
			// Drag data is only readable during this event. Capture it before importing.
			const entry = transfer.items[0].webkitGetAsEntry?.();
			const file = transfer.files[0];
			if (!entry?.isDirectory && (!file || !archiveName(file.name))) return;
			event.preventDefault();
			closeSidebar();
			setRequest(entry?.isDirectory ? { entry } : { file });
		};
		window.addEventListener("dragover", drag, true);
		window.addEventListener("drop", drop, true);
		return () => {
			window.removeEventListener("dragover", drag, true);
			window.removeEventListener("drop", drop, true);
		};
	}, [closeSidebar, enabled]);

	const show = () => { closeSidebar(); setRequest({}); };
	const dialog = (request || mounted) && (
		<Deferred label="项目导入" onClose={() => { setRequest(undefined); setMounted(false); }}>
			<ProjectImport token={token} closeSidebar={closeSidebar} openSession={openSession}
				activeCwd={activeCwd} request={request} onHandled={onHandled} />
		</Deferred>
	);
	return { show, dialog };
}

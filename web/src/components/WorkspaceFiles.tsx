import { createContext, lazy, useContext, useEffect, useMemo, useState } from "react";
import type { BridgeClient } from "../protocol/client";
import type { ReactNode } from "react";
import { createFileAccess, relativeFileLink, type FileAccess } from "../lib/workspace-files";
import { Deferred } from "./Deferred";

const FilePanel = lazy(() => import("./FilePanel"));
const WorkspaceContext = createContext<{ files: FileAccess; downloadLink: (href: string, path: string) => Promise<void>; browse: () => void; reveal: (path: string) => void } | null>(null);
export const useWorkspaceFiles = () => useContext(WorkspaceContext);

export function WorkspaceFiles({ sessionId, cwd, token, children, nativeClient }: {
	nativeClient?: BridgeClient;
	sessionId?: string; cwd: string | null; token: string | null; children: ReactNode;
}) {
	const [opened, setOpened] = useState<{ files: FileAccess; path?: string } | null>(null);
	const context = useMemo(() => {
		if (!sessionId || !cwd) return null;
		const files = createFileAccess(sessionId, cwd, token);
		const downloadLink = async (href: string, path: string) => {
			if (nativeClient) {
				const live = await nativeClient.sessionDirectories(sessionId, { action: "list" });
				if (live.cwd !== cwd) throw new Error("会话已切换，请重新选择文件。");
				if (!path) {
					for (const root of live.paths) {
						const relative = relativeFileLink(href, root);
						if (relative) return files.download([relative], root);
					}
				}
			}
			if (!path) throw new Error("文件不在当前工作目录内，无法下载。");
			return files.download([path]);
		};
		return { files, downloadLink, browse: () => setOpened({ files }), reveal: (path: string) => setOpened({ files, path }) };
	}, [sessionId, cwd, token, nativeClient]);
	useEffect(() => () => context?.files.dispose(), [context]);

	return (
		<WorkspaceContext.Provider value={context}>
			{children}
			{context && opened?.files === context.files && (
				<Deferred label="文件浏览器" onClose={() => setOpened(null)}>
					<FilePanel files={opened.files} native={nativeClient && sessionId ? { client: nativeClient, sessionId, token } : undefined} initialPath={opened.path} close={() => setOpened(null)} />
				</Deferred>
			)}
		</WorkspaceContext.Provider>
	);
}

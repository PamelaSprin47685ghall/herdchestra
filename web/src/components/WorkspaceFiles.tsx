import { createContext, lazy, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { createFileAccess, type FileAccess } from "../lib/workspace-files";
import { Deferred } from "./Deferred";

const DefaultPanel = lazy(() => import("./FilePanel"));
const WorkspaceContext = createContext<{ files: FileAccess; browse: () => void; reveal: (path: string) => void } | null>(null);
export const useWorkspaceFiles = () => useContext(WorkspaceContext);

export function WorkspaceFiles({ sessionId, cwd, token, children, panel: FilePanel = DefaultPanel }: {
	panel?: typeof DefaultPanel;
	sessionId?: string; cwd: string | null; token: string | null; children: ReactNode;
}) {
	const [opened, setOpened] = useState<{ files: FileAccess; path?: string } | null>(null);
	const context = useMemo(() => {
		if (!sessionId || !cwd) return null;
		const files = createFileAccess(sessionId, cwd, token);
		return { files, browse: () => setOpened({ files }), reveal: (path: string) => setOpened({ files, path }) };
	}, [sessionId, cwd, token]);
	useEffect(() => () => context?.files.dispose(), [context]);

	return (
		<WorkspaceContext.Provider value={context}>
			{children}
			{context && opened?.files === context.files && (
				<Deferred label="文件浏览器" onClose={() => setOpened(null)}>
					<FilePanel files={opened.files} initialPath={opened.path} close={() => setOpened(null)} />
				</Deferred>
			)}
		</WorkspaceContext.Provider>
	);
}

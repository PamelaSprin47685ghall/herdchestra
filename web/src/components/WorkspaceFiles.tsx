import { createContext, lazy, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { createFileAccess, type FileAccess } from "../lib/workspace-files";
import { Deferred } from "./Deferred";

const FilePanel = lazy(() => import("./FilePanel"));
const WorkspaceContext = createContext<{ files: FileAccess; browse: () => void } | null>(null);
export const useWorkspaceFiles = () => useContext(WorkspaceContext);

export function WorkspaceFiles({ sessionId, cwd, token, children }: {
	sessionId?: string; cwd: string | null; token: string | null; children: ReactNode;
}) {
	const [opened, setOpened] = useState<FileAccess | null>(null);
	const context = useMemo(() => {
		if (!sessionId || !cwd) return null;
		const files = createFileAccess(sessionId, cwd, token);
		return { files, browse: () => setOpened(files) };
	}, [sessionId, cwd, token]);
	useEffect(() => () => context?.files.dispose(), [context]);

	return (
		<WorkspaceContext.Provider value={context}>
			{children}
			{context && opened === context.files && (
				<Deferred label="文件浏览器" onClose={() => setOpened(null)}>
					<FilePanel files={opened} close={() => setOpened(null)} />
				</Deferred>
			)}
		</WorkspaceContext.Provider>
	);
}

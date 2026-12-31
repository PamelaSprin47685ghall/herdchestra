import { useContext, useEffect, useMemo, useState, type ContextType, type ComponentProps } from "react";
import { createFileAccess } from "../lib/workspace-files";
import FilePanel, { RootSelector } from "./FilePanel";
import { NativeSource } from "./NativeSource";

type PanelProps = ComponentProps<typeof FilePanel>;

export default function WorkspacePanel(props: PanelProps) {
	const source = useContext(NativeSource);
	return source ? <NativePanel {...props} {...source} /> : <FilePanel {...props} />;
}

function NativePanel({ files, client, sessionId, token, initialPath, close }: PanelProps & NonNullable<ContextType<typeof NativeSource>>) {
	const [paths, setPaths] = useState([files.cwd]);
	const [root, choose] = useState(files.cwd);
	const [revision, setRevision] = useState(0);
	const [state, setState] = useState<"loading" | "ready" | "error">("loading");
	const current = useMemo(() => createFileAccess(sessionId, files.cwd, token, root), [sessionId, files, token, root]);
	useEffect(() => () => current.dispose(), [current]);
	useEffect(() => {
		let active = true;
		client.sessionDirectories(sessionId, { action: "list" }).then(data => {
			if (!active) return;
			if (data.cwd !== files.cwd) throw new Error("workspace changed");
			const next = [files.cwd, ...data.paths];
			setPaths(next);
			choose(value => next.includes(value) ? value : files.cwd);
			setState("ready");
		}).catch(() => { if (active) setState("error"); });
		return () => { active = false; };
	}, [client, sessionId, files, revision]);
	const refresh = () => { setState("loading"); setRevision(n => n + 1); };
	// Switching roots remounts the panel so pending work cannot follow the previous directory.
	return <RootSelector.Provider value={{ paths, choose, refresh, state: root === files.cwd ? "ready" : state }}>
		<FilePanel key={root} files={current} initialPath={root === files.cwd ? initialPath : undefined} close={close} />
	</RootSelector.Provider>;
}

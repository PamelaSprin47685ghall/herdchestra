import { useContext, useEffect, useMemo, useRef, useState, type ContextType, type ComponentProps } from "react";
import { ArrowUp, ChevronRight } from "lucide-react";
import { createFileAccess } from "../lib/workspace-files";
import { projectFolders } from "../lib/project-folders";
import FilePanel, { RootSelector } from "./FilePanel";
import { NativeSource } from "./NativeSource";
import { messages } from "./SessionDirectoryDialog";

type PanelProps = ComponentProps<typeof FilePanel>;
type Source = NonNullable<ContextType<typeof NativeSource>>;
type Location = { cwd: string; selection?: string };

export default function WorkspacePanel(props: PanelProps) {
	const source = useContext(NativeSource);
	return source ? <NativePanel {...props} source={source} /> : <FilePanel {...props} />;
}

function NativePanel({ files, source, initialPath, close }: PanelProps & { source: Source }) {
	const { client, sessionId, token, refresh } = source;
	const folders = useMemo(() => projectFolders(token), [token]);
	const [root, setRoot] = useState<Location>({ cwd: files.cwd });
	const [locations, setLocations] = useState<{ home: string; mounts: string[] }>();
	const [error, setError] = useState("");
	const [pending, setPending] = useState(false);
	const operation = useRef<AbortController | null>(null);
	const current = useMemo(() => createFileAccess(sessionId, files.cwd, token, root.cwd, root.selection),
		[sessionId, files, token, root]);
	useEffect(() => () => current.dispose(), [current]);
	useEffect(() => {
		const controller = new AbortController();
		refresh();
		folders.locations(controller.signal).then(value => {
			if (!controller.signal.aborted) setLocations(value);
		}).catch(() => { /* Direct paths and ~ remain available. */ });
		return () => { controller.abort(); operation.current?.abort(); };
	}, [folders, refresh]);

	async function run(path: string, edit?: { identity: string; paths: string[] }) {
		if (operation.current) return;
		const controller = new AbortController();
		const { signal } = controller;
		operation.current = controller;
		setPending(true);
		setError("");
		try {
			const index = edit?.paths.indexOf(path) ?? -1;
			if (edit && index >= 0) {
				await client.sessionDirectories(sessionId, { action: "remove", expected: edit.paths, index });
			} else if (!edit && path === files.cwd) {
				setRoot({ cwd: path });
			} else {
				const choice = await folders.browse(path, false, signal, edit?.identity);
				if (signal.aborted) return;
				if (!edit) setRoot({ cwd: choice.cwd, selection: choice.selection });
				else {
					if (choice.cwd !== path) throw new Error("directory_changed");
					await client.sessionDirectories(sessionId, { action: "add", expected: edit.paths, selection: choice.selection });
				}
			}
		} catch (reason) {
			const message = (reason as Error).message;
			if (!signal.aborted) setError(messages[message] ?? (edit ? "未能确认修改结果，请刷新会话目录。" : message));
		} finally {
			if (edit) refresh();
			if (!signal.aborted) {
				operation.current = null;
				setPending(false);
			}
		}
	}

	return <RootSelector.Provider value={{
		refresh: () => { refresh(); setError(""); if (root.selection) void run(root.cwd); },
		render: (folder, identity, navigate) => {
			const path = folder ? root.cwd.replace(/\/$/, "") + "/" + folder : root.cwd;
			const parts = path.split("/").filter(Boolean);
			const shortcuts = new Map<string, string>([[files.cwd, "主目录"]]);
			for (const extra of source.paths ?? []) shortcuts.set(extra, "附加目录");
			const home = locations?.home ?? "~";
			if (!shortcuts.has(home)) shortcuts.set(home, "个人主目录");
			if (!shortcuts.has("/")) shortcuts.set("/", "此电脑");
			for (const mount of locations?.mounts ?? []) if (!shortcuts.has(mount)) shortcuts.set(mount, "挂载目录");
			const choose = (target: string) => {
				setError("");
				if (target === root.cwd) navigate("");
				else void run(target);
			};
			const included = source.paths?.includes(path);
			return <div className="mx-4 mb-2 flex flex-col gap-2 text-sm">
				<div className="flex items-center gap-2">
					<button type="button" className="clearlooks-btn size-11 shrink-0" aria-label="上级目录"
						disabled={pending || path === "/"} onClick={() => folder ? navigate(folder.split("/").slice(0, -1).join("/"))
							: choose("/" + parts.slice(0, -1).join("/"))}><ArrowUp className="mx-auto size-4" /></button>
					<select className="bg-background min-h-11 min-w-0 flex-1 truncate rounded-lg border px-2 text-base"
						aria-label="切换文件目录" value={path} disabled={pending} onChange={event => choose(event.target.value)}>
						{!shortcuts.has(path) && <option value={path}>当前 · {path}</option>}
						{[...shortcuts].map(([dir, label]) => <option key={dir} value={dir}>{label} · {dir}</option>)}
					</select>
				</div>
				<form key={path} className="flex min-w-0 gap-2" onSubmit={event => {
					event.preventDefault();
					const target = new FormData(event.currentTarget).get("path");
					if (typeof target === "string" && target) choose(target);
				}}>
					<input className="min-h-10 min-w-0 flex-1 rounded-lg border px-3 text-base sm:text-sm" aria-label="目录路径"
						name="path" autoComplete="off" autoCapitalize="off" spellCheck={false} defaultValue={path} />
					<button type="submit" className="clearlooks-btn px-3" disabled={pending}>前往</button>
				</form>
				<nav aria-label="文件路径" className="flex items-center overflow-x-auto whitespace-nowrap">
					{["/", ...parts].map((name, i) => <span key={i} className="flex shrink-0 items-center">
						{i > 0 && <ChevronRight className="text-muted-foreground size-3.5" />}
						<button type="button" className="max-w-48 truncate px-1 py-1" disabled={pending}
							aria-current={i === parts.length ? "page" : undefined}
							onClick={() => choose("/" + parts.slice(0, i).join("/"))}>{name}</button>
					</span>)}
				</nav>
				{source.history || source.failed || (source.paths && !source.editable) ?
					<button type="button" className="clearlooks-btn min-h-10" onClick={() => { close(); source.manage(); }}>
						{source.history ? "恢复并管理会话目录" : source.failed ? "读取失败，重试管理会话目录" : "查看会话目录"}
					</button> : path !== files.cwd && source.paths && source.editable ?
						<button type="button" className="clearlooks-btn min-h-10" disabled={pending || !identity} title={included ? "只解除引用，不删除文件" : "OMP 可能读取目录中的指令，请只添加可信目录"}
							onClick={() => identity && source.paths && void run(path, { identity, paths: source.paths })}>
							{included ? "从当前会话移除" : "添加到当前会话"}
						</button> : null}
				{error && <p role="alert" className="text-destructive break-words text-xs">{error}</p>}
			</div>;
		},
	}}>
		<FilePanel key={root.cwd} files={current} initialPath={root.cwd === files.cwd ? initialPath : undefined} close={close} />
	</RootSelector.Provider>;
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import {
	ArrowLeftIcon,
	CheckIcon,
	ChevronRightIcon,
	FolderIcon,
	FolderPlusIcon,
	Loader2Icon,
	SearchIcon,
	XIcon,
} from "lucide-react";
import type { DirectoryListing } from "../protocol/client";
import type { ProjectOption } from "../lib/projects";

/**
 * New-session entry point: pick the project first, then create the session in
 * it. A project is any directory — the history list covers what was used
 * before, and "新建项目" walks the filesystem for one that has no sessions yet.
 */
export type ProjectPickerProps = {
	projects: ProjectOption[];
	currentCwd?: string | null;
	onPick: (cwd: string) => void;
	onClose: () => void;
	fetchDirs: (path?: string) => Promise<DirectoryListing>;
};

type BrowseState = {
	path: string;
	parent: string | null;
	home: string | null;
	entries: { name: string; path: string }[];
	error: string | null;
	loading: boolean;
};

const EMPTY_BROWSE: BrowseState = {
	path: "",
	parent: null,
	home: null,
	entries: [],
	error: null,
	loading: false,
};

function shorten(path: string, max = 44): string {
	const home = /^\/Users\/[^/]+/.exec(path);
	if (home && path.length > max) return `~${path.slice(home[0].length)}`;
	return path;
}

export function ProjectPicker({
	projects,
	currentCwd,
	onPick,
	onClose,
	fetchDirs,
}: ProjectPickerProps) {
	const [query, setQuery] = useState("");
	const [index, setIndex] = useState(0);
	const [browsing, setBrowsing] = useState(false);
	const [browse, setBrowse] = useState<BrowseState>(EMPTY_BROWSE);
	const inputRef = useRef<HTMLInputElement | null>(null);

	const filtered = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return projects;
		return projects.filter((project) =>
			`${project.name} ${project.cwd}`.toLowerCase().includes(q),
		);
	}, [projects, query]);

	useEffect(() => {
		inputRef.current?.focus();
	}, []);

	useEffect(() => {
		setIndex((current) => (current >= filtered.length ? 0 : current));
	}, [filtered.length]);

	const load = useCallback(
		async (path: string) => {
			setBrowse((current) => ({ ...current, loading: true, error: null }));
			try {
				const listing = await fetchDirs(path);
				if (!listing?.ok) {
					setBrowse((current) => ({
						...current,
						loading: false,
						error:
							listing?.code === "missing_path"
								? "目录不存在"
								: listing?.code === "not_a_directory"
									? "这不是一个目录"
									: listing?.code === "unreadable"
										? "目录不可读"
										: "路径无效，请输入绝对路径",
					}));
					return;
				}
				setBrowse({
					path: listing.path ?? path,
					parent: listing.parent ?? null,
					home: listing.home ?? null,
					entries: listing.entries ?? [],
					error: null,
					loading: false,
				});
			} catch {
				setBrowse((current) => ({ ...current, loading: false, error: "目录读取失败" }));
			}
		},
		[fetchDirs],
	);

	const openBrowse = useCallback(() => {
		setBrowsing(true);
		void load(currentCwd || "~");
	}, [currentCwd, load]);

	const choose = (cwd: string) => {
		onPick(cwd);
		onClose();
	};

	const onKeyDown = (event: ReactKeyboardEvent) => {
		if (event.key === "Escape") {
			event.stopPropagation();
			if (browsing) {
				setBrowsing(false);
				return;
			}
			onClose();
			return;
		}
		if (browsing) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			if (!filtered.length) return;
			const step = event.key === "ArrowDown" ? 1 : -1;
			setIndex((current) => (current + step + filtered.length) % filtered.length);
			return;
		}
		if (event.key === "Enter") {
			event.preventDefault();
			const target = filtered[index];
			if (target) choose(target.cwd);
		}
	};

	return createPortal(
		<div
			role="dialog"
			aria-label="选择项目"
			data-slot="project-picker"
			onKeyDown={onKeyDown}
			/* Centered and portalled, not anchored to the 288px sidebar: the panel
			   is wider than the rail, and the mobile sheet animates with a
			   transform that would otherwise re-root `fixed`. */
			className="clearlooks-frame fixed top-[14vh] left-1/2 z-50 w-[22rem] max-w-[92vw] -translate-x-1/2 overflow-hidden text-left shadow-2xl"
		>
			<div className="clearlooks-bar flex items-center gap-1.5 border-b px-2 py-1.5">
				{browsing ? (
					<button
						type="button"
						className="clearlooks-btn inline-flex size-6 items-center justify-center"
						onClick={() => setBrowsing(false)}
						aria-label="返回项目列表"
						title="返回项目列表"
					>
						<ArrowLeftIcon className="size-3.5" />
					</button>
				) : (
					<SearchIcon className="text-muted-foreground size-3.5 shrink-0" />
				)}
				<input
					ref={inputRef}
					value={browsing ? browse.path : query}
					onChange={(event) => {
						if (browsing) {
							setBrowse((current) => ({ ...current, path: event.target.value }));
						} else {
							setQuery(event.target.value);
							setIndex(0);
						}
					}}
					onKeyDown={(event) => {
						if (browsing && event.key === "Enter") {
							event.preventDefault();
							void load(browse.path);
						}
					}}
					placeholder={browsing ? "输入目录路径后回车" : "搜索项目"}
					className="text-foreground min-w-0 flex-1 bg-transparent text-xs outline-none"
					aria-label={browsing ? "目录路径" : "搜索项目"}
				/>
				<button
					type="button"
					className="clearlooks-btn inline-flex size-6 items-center justify-center"
					onClick={onClose}
					aria-label="关闭"
				>
					<XIcon className="size-3" />
				</button>
			</div>

			{!browsing && (
				<>
					<div className="max-h-[17rem] overflow-y-auto p-1">
						{filtered.length === 0 ? (
							<p className="text-muted-foreground px-2 py-6 text-center text-[11px]">
								{projects.length === 0 ? "还没有项目，先新建一个" : "没有匹配的项目"}
							</p>
						) : (
							filtered.map((project, position) => {
								const active = position === index;
								const current = currentCwd === project.cwd;
								return (
									<button
										key={project.cwd}
										type="button"
										role="option"
										aria-selected={current}
										title={project.cwd}
										onMouseEnter={() => setIndex(position)}
										onClick={() => choose(project.cwd)}
										className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left ${
											active ? "bg-accent text-accent-foreground" : ""
										}`}
									>
										<FolderIcon className="size-3.5 shrink-0 opacity-80" />
										<span className="min-w-0 flex-1">
											<span className="text-foreground block truncate text-xs font-medium">
												{project.name}
											</span>
											<span className="text-muted-foreground block truncate font-mono text-[10px]">
												{shorten(project.cwd)}
											</span>
										</span>
										{current ? (
											<CheckIcon className="text-brand size-3.5 shrink-0" />
										) : (
											<span className="text-muted-foreground/70 shrink-0 text-[10px] tabular-nums">
												{project.count || ""}
											</span>
										)}
									</button>
								);
							})
						)}
					</div>
					<div className="border-border/70 border-t p-1">
						<button
							type="button"
							onClick={openBrowse}
							className="hover:bg-accent flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs"
						>
							<FolderPlusIcon className="size-3.5" />
							<span>新建项目…</span>
							<ChevronRightIcon className="ml-auto size-3.5 opacity-60" />
						</button>
						<button
							type="button"
							onClick={() => choose(browse.home ?? "~")}
							className="hover:bg-accent flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs"
							title="在主目录创建会话，不绑定任何项目"
						>
							<XIcon className="size-3.5" />
							<span>不在项目中工作</span>
						</button>
					</div>
				</>
			)}

			{browsing && (
				<>
					<div className="max-h-[17rem] overflow-y-auto p-1">
						{browse.loading && (
							<p className="text-muted-foreground flex items-center gap-1.5 px-2 py-3 text-[11px]">
								<Loader2Icon className="size-3 animate-spin" /> 读取目录…
							</p>
						)}
						{!browse.loading && browse.error && (
							<p data-tone="red" className="mx-1 my-1 rounded px-2 py-1.5 text-[11px]">
								{browse.error}
							</p>
						)}
						{!browse.loading && !browse.error && (
							<>
								{browse.parent && (
									<button
										type="button"
										onClick={() => void load(browse.parent as string)}
										className="hover:bg-accent flex w-full items-center gap-2 rounded px-2 py-1 text-left text-xs"
									>
										<span className="w-3.5 text-center opacity-70">..</span>
										<span className="text-muted-foreground">上一级</span>
									</button>
								)}
								{browse.entries.map((entry) => (
									<button
										key={entry.path}
										type="button"
										title={entry.path}
										onClick={() => void load(entry.path)}
										className="hover:bg-accent flex w-full items-center gap-2 rounded px-2 py-1 text-left"
									>
										<FolderIcon className="size-3.5 shrink-0 opacity-80" />
										<span className="text-foreground min-w-0 flex-1 truncate text-xs">
											{entry.name}
										</span>
										<ChevronRightIcon className="size-3 opacity-50" />
									</button>
								))}
								{browse.entries.length === 0 && (
									<p className="text-muted-foreground px-2 py-3 text-center text-[11px]">
										该目录下没有子目录
									</p>
								)}
							</>
						)}
					</div>
					<div className="border-border/70 border-t p-1">
						<button
							type="button"
							data-primary="true"
							disabled={browse.loading || Boolean(browse.error) || !browse.path}
							onClick={() => choose(browse.path)}
							className="clearlooks-btn h-7 w-full text-xs font-medium disabled:opacity-50"
							title={browse.path}
						>
							在「{browse.path.split("/").filter(Boolean).pop() || "/"}」中新建会话
						</button>
					</div>
				</>
			)}
		</div>,
		document.body,
	);
}

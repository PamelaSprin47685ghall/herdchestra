import {
	FileCode2Icon,
	GitBranchIcon,
	GitForkIcon,
	Maximize2Icon,
	Minimize2Icon,
	MoonIcon,
	PanelLeftIcon,
	PlusIcon,
	RefreshCwIcon,
	SparklesIcon,
	SunIcon,
	TerminalSquareIcon,
	ZapIcon,
} from "lucide-react";
import {
	CommandDialog,
	CommandEmpty,
	CommandGroup,
	CommandInput,
	CommandItem,
	CommandList,
	CommandSeparator,
	CommandShortcut,
} from "@herd/deer-flow-ui/ui/command";
import { modelNickname } from "../lib/model-display";
import { selectModeStatus, selectModelKey } from "../protocol/store";
import type { ModelRef, SessionSummary, WebState } from "../protocol/types";
import type { WorkbenchTab } from "../lib/workbench";

export function CommandPalette({
	open,
	onOpenChange,
	state,
	sessions,
	liveIds,
	theme,
	wideMode,
	sidebarOpen,
	onOpenSession,
	onNewSession,
	onRefreshSessions,
	onToggleTheme,
	onToggleWide,
	onToggleSidebar,
	onOpenWorkbench,
	onModel,
	onMode,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	state: WebState;
	sessions: SessionSummary[];
	liveIds: string[];
	theme: "dark" | "light";
	wideMode: boolean;
	sidebarOpen: boolean;
	onOpenSession: (id: string) => void;
	onNewSession: () => void;
	onRefreshSessions: () => void;
	onToggleTheme: () => void;
	onToggleWide: () => void;
	onToggleSidebar: () => void;
	onOpenWorkbench: (tab: WorkbenchTab) => void;
	onModel: (provider: string, modelId: string) => void;
	onMode: (mode: "plan" | "vibe", action: "enter" | "exit") => void;
}) {
	const run = (fn: () => void) => {
		onOpenChange(false);
		fn();
	};
	const planActive = selectModeStatus(state.modes, "plan") === "active";
	const vibeActive = selectModeStatus(state.modes, "vibe") === "active";
	const activeModelKey = selectModelKey(state.model);
	const recentSessions = sessions.slice(0, 16);
	const models: ModelRef[] = state.models.slice(0, 24);

	return (
		<CommandDialog
			open={open}
			onOpenChange={onOpenChange}
			title="Herdchestra 命令面板"
			description="搜索会话、切换模型或控制工作台"
		>
			<CommandInput placeholder="搜索会话、模型或命令…" />
			<CommandList>
				<CommandEmpty>没有找到匹配项</CommandEmpty>
				<CommandGroup heading="工作台与视图">
					<CommandItem onSelect={() => run(onNewSession)}>
						<PlusIcon className="size-4" />
						<span>新建会话</span>
					</CommandItem>
					<CommandItem onSelect={() => run(() => onOpenWorkbench("artifacts"))}>
						<FileCode2Icon className="size-4" />
						<span>打开文件产物抽屉（Artifacts）</span>
						<CommandShortcut>{state.artifacts.length}</CommandShortcut>
					</CommandItem>
					<CommandItem onSelect={() => run(() => onOpenWorkbench("workers"))}>
						<GitForkIcon className="size-4" />
						<span>打开并发子会话监控（Workers）</span>
						<CommandShortcut>{state.subagents.length}</CommandShortcut>
					</CommandItem>
					<CommandItem onSelect={() => run(() => onOpenWorkbench("surface"))}>
						<TerminalSquareIcon className="size-4" />
						<span>打开 TUI 终端镜面（Surface）</span>
						<CommandShortcut>⌘.</CommandShortcut>
					</CommandItem>
					<CommandItem onSelect={() => run(onToggleSidebar)}>
						<PanelLeftIcon className="size-4" />
						<span>{sidebarOpen ? "收起左侧会话栏" : "展开左侧会话栏"}</span>
						<CommandShortcut>⌘B</CommandShortcut>
					</CommandItem>
					<CommandItem onSelect={() => run(onToggleWide)}>
						{wideMode ? <Minimize2Icon className="size-4" /> : <Maximize2Icon className="size-4" />}
						<span>{wideMode ? "切换到专注阅读宽度" : "切换到宽屏工作台"}</span>
					</CommandItem>
					<CommandItem onSelect={() => run(onToggleTheme)}>
						{theme === "dark" ? <SunIcon className="size-4" /> : <MoonIcon className="size-4" />}
						<span>{theme === "dark" ? "切换到 Kami 宣纸浅色" : "切换到暗石深色"}</span>
					</CommandItem>
					<CommandItem onSelect={() => run(() => onMode("plan", planActive ? "exit" : "enter"))}>
						<GitBranchIcon className="size-4" />
						<span>{planActive ? "退出 Plan 模式" : "进入 Plan 模式"}</span>
					</CommandItem>
					<CommandItem onSelect={() => run(() => onMode("vibe", vibeActive ? "exit" : "enter"))}>
						<ZapIcon className="size-4" />
						<span>{vibeActive ? "退出 Vibe 模式" : "进入 Vibe 模式"}</span>
					</CommandItem>
					<CommandItem onSelect={() => run(onRefreshSessions)}>
						<RefreshCwIcon className="size-4" />
						<span>刷新全机会话目录</span>
					</CommandItem>
				</CommandGroup>

				{recentSessions.length > 0 && (
					<>
						<CommandSeparator />
						<CommandGroup heading="切换会话">
							{recentSessions.map((session) => {
								const isLive = liveIds.includes(session.id);
								const dir = session.cwd?.split("/").filter(Boolean).pop() ?? "";
								return (
									<CommandItem
										key={session.id}
										value={`session ${session.title ?? ""} ${session.cwd ?? ""} ${session.id}`}
										onSelect={() => run(() => onOpenSession(session.id))}
									>
										<span
											className={`size-2 rounded-full ${isLive ? "bg-emerald-500" : "bg-muted-foreground/30"}`}
										/>
										<span className="min-w-0 flex-1 truncate">
											{session.title || "未命名会话"}
										</span>
										{dir && (
											<span className="text-muted-foreground font-mono text-[11px]">{dir}</span>
										)}
									</CommandItem>
								);
							})}
						</CommandGroup>
					</>
				)}

				{models.length > 0 && (
					<>
						<CommandSeparator />
						<CommandGroup heading="切换模型">
							{models.map((model) => {
								const key = selectModelKey(model);
								const nickname = modelNickname(model, state.models);
								return (
									<CommandItem
										key={key}
										value={`model ${nickname} ${key}`}
										onSelect={() => run(() => onModel(model.provider, model.id))}
									>
										<SparklesIcon className="size-3.5" />
										<span className="min-w-0 flex-1 truncate">{nickname}</span>
										<span className="text-muted-foreground font-mono text-[10px]">
											{key === activeModelKey ? "当前" : model.provider}
										</span>
									</CommandItem>
								);
							})}
						</CommandGroup>
					</>
				)}
			</CommandList>
		</CommandDialog>
	);
}

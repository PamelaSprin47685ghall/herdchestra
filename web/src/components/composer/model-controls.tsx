import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ChevronUpIcon, GaugeIcon, FolderIcon, GitBranchIcon, Loader2Icon, ServerIcon, ZapIcon } from "lucide-react";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@herd/deer-flow-ui/ui/sheet";
import { selectModeStatus, selectModelKey } from "../../protocol/store";
import type { ConnectionState } from "../../protocol/client";
import { formatThinkingLabel, modelNickname, resolveThinkingOptions } from "../../lib/model-display";
import { describeClientError, splitAbsolutePath } from "../../lib/shell-view";
import { useIsMobile } from "../../hooks/use-mobile";
import type { ModelRef, WebState } from "../../protocol/types";

const CONNECTION_LABEL: Record<ConnectionState, string> = {
	connecting: "连接中",
	connected: "已连接",
	reconnecting: "重连中",
	unauthorized: "未解锁",
	offline: "离线",
};

type ModelControlsProps = {
	modelKey: string;
	models: ModelRef[];
	thinkingLevel: string | null;
	thinkingLevels: string[];
	modes: WebState["modes"];
	disabled: boolean;
	connection?: ConnectionState;
	busy?: boolean;
	cwd?: string | null;
	candidateCwds?: string[];
	onModel: (provider: string, modelId: string) => void;
	onThinking: (level: string) => void;
	onMode: (mode: "plan" | "vibe", action: "enter" | "exit") => void;
	onMoveDirectory?: (targetCwd: string) => Promise<void>;
};

type MenuId = "model" | "thinking" | "cwd" | null;

function synthesizeModel(key: string): ModelRef {
	const parts = key.split("/");
	return {
		provider: parts[0] ?? "",
		id: parts.slice(1).join("/") || key,
		name: parts[parts.length - 1] ?? key,
	} as ModelRef;
}

function ResponsiveMenu({
	open,
	isMobile,
	title,
	description,
	ariaLabel,
	popoverClassName,
	onClose,
	children,
}: {
	open: boolean;
	isMobile: boolean;
	title: string;
	description: string;
	ariaLabel: string;
	popoverClassName: string;
	onClose: () => void;
	children: ReactNode;
}) {
	if (!open) return null;
	if (isMobile) {
		return (
			<Sheet open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
				<SheetContent side="bottom" className="clearlooks-frame max-h-[75dvh] overflow-hidden rounded-t-xl p-0">
					<div className="clearlooks-chrome border-b px-4 py-3">
						<SheetTitle className="text-sm font-medium">{title}</SheetTitle>
						<SheetDescription className="sr-only">{description}</SheetDescription>
					</div>
					<div className="max-h-[calc(75dvh-3.5rem)] overflow-y-auto p-3">{children}</div>
				</SheetContent>
			</Sheet>
		);
	}
	return (
		<div role="listbox" aria-label={ariaLabel} className={popoverClassName}>
			{children}
		</div>
	);
}

export function ModelControlsBar({
	modelKey,
	models,
	thinkingLevel,
	thinkingLevels,
	modes,
	disabled,
	connection = "connected",
	busy = false,
	cwd = "",
	candidateCwds = [],
	onModel,
	onThinking,
	onMode,
	onMoveDirectory,
}: ModelControlsProps) {
	const [openMenu, setOpenMenu] = useState<MenuId>(null);
	const [pathDraft, setPathDraft] = useState("");
	const [pathError, setPathError] = useState<string | null>(null);
	const [moving, setMoving] = useState(false);
	const menusRef = useRef<HTMLDivElement | null>(null);
	const pathInputRef = useRef<HTMLInputElement | null>(null);
	const isMobile = useIsMobile();
	const selectedKey = modelKey || "";
	const knownModel = models.find((model) => selectModelKey(model) === selectedKey);
	const selectedModel = knownModel ?? (selectedKey ? synthesizeModel(selectedKey) : null);
	const modelOptions = selectedModel && !knownModel ? [...models, selectedModel] : models;
	const levels = resolveThinkingOptions(thinkingLevel, thinkingLevels);
	const currentThinking = levels.length === 0 ? null : thinkingLevel && levels.includes(thinkingLevel) ? thinkingLevel : (levels[0] ?? null);
	const plan = selectModeStatus(modes, "plan");
	const vibe = selectModeStatus(modes, "vibe");
	const pathParts = splitAbsolutePath(cwd || "");
	const connected = connection === "connected";
	const linking = connection === "connecting" || connection === "reconnecting";
	const dotTone = connected ? "green" : linking ? "orange" : "red";
	const canMove = Boolean(onMoveDirectory);

	useEffect(() => {
		if (!openMenu || isMobile) return;
		const onPointerDown = (event: MouseEvent) => {
			if (menusRef.current && !menusRef.current.contains(event.target as Node)) setOpenMenu(null);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpenMenu(null);
		};
		window.addEventListener("mousedown", onPointerDown);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("mousedown", onPointerDown);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [openMenu, isMobile]);

	useEffect(() => {
		if (openMenu !== "cwd") return;
		setPathDraft(pathParts.full);
		setPathError(null);
		const frame = window.requestAnimationFrame(() => {
			pathInputRef.current?.focus();
			pathInputRef.current?.select();
		});
		return () => window.cancelAnimationFrame(frame);
	}, [openMenu, pathParts.full]);

	const submitMove = async (rawTarget: string) => {
		if (!onMoveDirectory || moving) return;
		const target = rawTarget.trim();
		if (!target) { setPathError("请输入要切换的目录路径。"); return; }
		if (!connected) { setPathError("当前未连接，暂无法切换目录。"); return; }
		if (target === pathParts.full) { setOpenMenu(null); return; }
		setMoving(true);
		setPathError(null);
		try {
			await onMoveDirectory(target);
			setOpenMenu(null);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error ?? "");
			setPathError(describeClientError(null, message));
		} finally {
			setMoving(false);
		}
	};

	const handleMoveForm = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		void submitMove(pathDraft);
	};

	return (
		<>
			<button type="button" data-active={plan === "active" ? "true" : undefined} data-tone={plan === "active" ? "green" : undefined} className={`clearlooks-btn inline-flex h-7 shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50 ${plan === "active" ? "bot-surface" : "text-foreground"}`} onClick={() => onMode("plan", plan === "active" ? "exit" : "enter")} disabled={disabled} aria-label="Plan 模式">
				<GitBranchIcon className="size-3.5" />
				<span className="hidden sm:inline">Plan</span>
			</button>
			<button type="button" data-active={vibe === "active" ? "true" : undefined} data-tone={vibe === "active" ? "orange" : undefined} className={`clearlooks-btn inline-flex h-7 shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50 ${vibe === "active" ? "bot-surface" : "text-foreground"}`} onClick={() => onMode("vibe", vibe === "active" ? "exit" : "enter")} disabled={disabled} aria-label="Vibe 模式">
				<ZapIcon className="size-3.5" />
				<span className="hidden sm:inline">Vibe</span>
			</button>
			<div ref={menusRef} className="flex min-w-0 w-full items-center gap-1 sm:w-auto sm:flex-1">
				<div className="relative shrink-0">
					<button type="button" data-active={openMenu === "model" ? "true" : undefined} aria-expanded={openMenu === "model"} aria-haspopup="listbox" className="clearlooks-btn text-foreground inline-flex h-7 max-w-[12rem] shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50" disabled={disabled || modelOptions.length === 0} onClick={() => setOpenMenu((cur) => (cur === "model" ? null : "model"))} aria-label="切换模型" title={selectedModel ? modelNickname(selectedModel, models) : "切换模型"}>
						<ServerIcon className="size-3.5 shrink-0 opacity-80" />
						<span className="truncate">{selectedModel ? modelNickname(selectedModel, models) : "模型"}</span>
						<ChevronUpIcon className={`size-3.5 shrink-0 transition-transform ${openMenu === "model" ? "rotate-180" : "rotate-0"}`} />
					</button>
					<ResponsiveMenu open={openMenu === "model"} isMobile={isMobile} title="切换模型" description="选择当前会话使用的模型" ariaLabel="模型列表" popoverClassName="clearlooks-frame bg-popover absolute bottom-9 left-0 z-40 max-h-72 w-64 overflow-y-auto p-1 shadow-md" onClose={() => setOpenMenu(null)}>
						{modelOptions.map((model) => {
							const key = selectModelKey(model);
							const active = key === selectedKey;
							return (
								<button key={key} type="button" role="option" aria-selected={active} disabled={disabled} onClick={() => { onModel(model.provider, model.id); setOpenMenu(null); }} data-tone={active ? "green" : undefined} className={`flex w-full items-center gap-2 rounded-[5px] px-3 py-2.5 text-left text-sm transition-colors md:px-2 md:py-1.5 md:text-xs ${active ? "bot-surface font-medium" : "hover:bg-muted"}`}>
									<span className="min-w-0 flex-1 truncate">{modelNickname(model, models)}</span>
									<span className="text-muted-foreground shrink-0 text-[10px]">{active ? "当前" : model.provider}</span>
								</button>
							);
						})}
					</ResponsiveMenu>
				</div>
				{levels.length > 0 && currentThinking && (
					<div className="relative shrink-0">
						<button type="button" data-active={openMenu === "thinking" ? "true" : undefined} aria-expanded={openMenu === "thinking"} aria-haspopup="listbox" className="clearlooks-btn text-foreground inline-flex h-7 max-w-[8rem] shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50" disabled={disabled || levels.length <= 1} onClick={() => setOpenMenu((cur) => (cur === "thinking" ? null : "thinking"))} aria-label="思考强度" title={`思考强度：${formatThinkingLabel(currentThinking)}`}>
							<GaugeIcon className="size-3.5 shrink-0 opacity-80" />
							<span className="truncate">{formatThinkingLabel(currentThinking)}</span>
							<ChevronUpIcon className={`size-3.5 shrink-0 transition-transform ${openMenu === "thinking" ? "rotate-180" : "rotate-0"}`} />
						</button>
						<ResponsiveMenu open={openMenu === "thinking"} isMobile={isMobile} title="思考强度" description="选择当前会话的思考强度" ariaLabel="思考强度列表" popoverClassName="clearlooks-frame bg-popover absolute bottom-9 left-0 z-40 max-h-64 w-40 overflow-y-auto p-1 shadow-md" onClose={() => setOpenMenu(null)}>
							{levels.map((level) => {
								const active = level === currentThinking;
								return (
									<button key={level} type="button" role="option" aria-selected={active} disabled={disabled} onClick={() => { onThinking(level); setOpenMenu(null); }} data-tone={active ? "green" : undefined} className={`flex w-full items-center gap-2 rounded-[5px] px-3 py-2.5 text-left text-sm transition-colors md:px-2 md:py-1.5 md:text-xs ${active ? "bot-surface font-medium" : "hover:bg-muted"}`}>
										<span className="min-w-0 flex-1 truncate">{formatThinkingLabel(level)}</span>
										{active && <span className="text-muted-foreground shrink-0 text-[10px]">当前</span>}
									</button>
								);
							})}
						</ResponsiveMenu>
					</div>
				)}
				<div className="relative shrink-0">
					<button type="button" data-active={openMenu === "cwd" ? "true" : undefined} aria-expanded={canMove ? openMenu === "cwd" : undefined} aria-haspopup={canMove ? "dialog" : undefined} className="clearlooks-btn text-foreground inline-flex h-7 max-w-[11rem] shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50" disabled={!canMove} onClick={() => setOpenMenu((cur) => (cur === "cwd" ? null : "cwd"))} aria-label={`当前目录：${pathParts.full || "未设置"}`} title={`${CONNECTION_LABEL[connection]}${busy ? " · 工作中" : ""}${pathParts.full ? ` · ${pathParts.full}` : ""}`}>
						<FolderIcon className="size-3.5 shrink-0 opacity-80" />
						<span className="truncate">{pathParts.base || "目录"}</span>
						{canMove && <ChevronUpIcon className={`size-3.5 shrink-0 transition-transform ${openMenu === "cwd" ? "rotate-180" : "rotate-0"}`} />}
					</button>
					{canMove && (
						<ResponsiveMenu open={openMenu === "cwd"} isMobile={isMobile} title="切换工作目录" description="输入或选择要切换的工作目录" ariaLabel="切换工作目录" popoverClassName="clearlooks-frame bg-popover absolute bottom-9 left-0 z-40 w-[min(26rem,calc(100vw-2rem))] overflow-hidden p-2.5 shadow-md" onClose={() => setOpenMenu(null)}>
							<form onSubmit={handleMoveForm} className="space-y-2">
								<label htmlFor="composer-move-cwd" className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
									<FolderIcon className="size-3.5 shrink-0" />
									<span>切换工作目录</span>
								</label>
								<input id="composer-move-cwd" ref={pathInputRef} type="text" value={pathDraft} disabled={moving} spellCheck={false} autoComplete="off" onChange={(event) => { setPathDraft(event.target.value); if (pathError) setPathError(null); }} placeholder="/path/to/project" aria-invalid={Boolean(pathError)} className="clearlooks-input text-foreground h-10 w-full px-2.5 font-mono text-xs outline-none disabled:opacity-60 md:h-8" />
								{pathError && <p role="alert" data-tone="red" className="clearlooks-subframe bot-surface px-2.5 py-1.5 text-xs">{pathError}</p>}
								{!connected && !pathError && <p className="text-muted-foreground text-xs">{CONNECTION_LABEL[connection]}，暂无法切换目录。</p>}
								<div className="flex items-center justify-end gap-2">
									<button type="button" className="clearlooks-btn h-9 px-3 text-xs md:h-7 md:px-2.5" disabled={moving} onClick={() => setOpenMenu(null)}>取消</button>
									<button type="submit" data-primary="true" className="clearlooks-btn inline-flex h-9 items-center gap-1 px-4 text-xs font-medium disabled:opacity-50 md:h-7 md:px-3" disabled={moving || !connected || !pathDraft.trim() || pathDraft.trim() === pathParts.full}>
										{moving && <Loader2Icon className="size-3 animate-spin" />}
										<span>{moving ? "切换中…" : "切换"}</span>
									</button>
								</div>
							</form>
							{candidateCwds.length > 0 && (
								<div className="border-border mt-3 border-t pt-2.5">
									<p className="text-muted-foreground mb-1.5 px-1 text-[11px] font-medium">其他常用目录</p>
									<div className="max-h-48 space-y-1 overflow-y-auto md:max-h-40">
										{candidateCwds.map((candidate) => {
											const item = splitAbsolutePath(candidate);
											return (
												<button key={candidate} type="button" disabled={moving || !connected} title={candidate} onClick={() => void submitMove(candidate)} className="hover:bg-accent hover:text-accent-foreground flex w-full flex-col items-start rounded px-3 py-2.5 text-left transition-colors disabled:opacity-50 md:px-2 md:py-1.5">
													<span className="text-foreground w-full truncate text-sm font-medium md:text-xs">{item.base}</span>
													<span className="text-muted-foreground w-full truncate font-mono text-[11px] md:text-[10px]">{item.full}</span>
												</button>
											);
										})}
									</div>
								</div>
							)}
						</ResponsiveMenu>
					)}
				</div>
			</div>
		</>
	);
}

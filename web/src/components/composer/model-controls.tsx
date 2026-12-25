import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { CheckIcon, ChevronDownIcon, FolderIcon, ListChecksIcon, Loader2Icon, ZapIcon } from "lucide-react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { Sheet, SheetTrigger, SheetContent, SheetDescription, SheetTitle } from "@herd/deer-flow-ui/ui/sheet";
import { selectModeStatus, selectModelKey } from "../../protocol/store";
import type { ConnectionState } from "../../protocol/client";
import { compactModelName, formatThinkingLabel, modelNickname, resolveThinkingOptions } from "../../lib/model-display";
import { describeClientError, splitAbsolutePath } from "../../lib/shell-view";
import { useWorkspaceFiles } from "../WorkspaceFiles";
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
	disabled: boolean;
	onRefreshModels?: () => void;
	onModel: (provider: string, modelId: string) => void;
	onThinking: (level: string) => void;
};

type ContextProps = {
	modes: WebState["modes"];
	disabled: boolean;
	connection?: ConnectionState;
	busy?: boolean;
	cwd?: string | null;
	candidateCwds?: string[];
	onMode: (mode: "plan" | "vibe", action: "enter" | "exit") => void;
	onMoveDirectory?: (targetCwd: string) => Promise<void>;
};

function synthesizeModel(key: string): ModelRef {
	const parts = key.split("/");
	return {
		provider: parts[0] ?? "",
		id: parts.slice(1).join("/") || key,
		name: parts[parts.length - 1] ?? key,
	} as ModelRef;
}

function MobilePanel({ title, description, children }: {
	title: string;
	description: string;
	children: ReactNode;
}) {
	return (
		<SheetContent side="bottom" className="composer-panel max-h-[75dvh] gap-0 overflow-hidden p-0">
			<SheetTitle className="px-5 py-4 text-sm font-medium">{title}</SheetTitle>
			<SheetDescription className="sr-only">{description}</SheetDescription>
			<div className="min-h-0 overflow-y-auto px-3 pb-4">{children}</div>
		</SheetContent>
	);
}

type Choice = { key: string; label: string; detail?: string };

function ChoiceMenu({ title, ariaLabel, options, value, disabled, onChange, onOpen, children }: {
	disabled: boolean;
	title: string;
	ariaLabel: string;
	options: Choice[];
	value: string;
	onChange: (key: string) => void;
	onOpen?: () => void;
	children: ReactNode;
}) {
	const mobile = useIsMobile();
	const [open, setOpen] = useState(false);
	const changeOpen = (next: boolean) => {
		setOpen(next);
		if (next) onOpen?.();
	};
	const row = ({ key, label, detail }: Choice) => (
		<>
			<span className="min-w-0 flex-1">
				<span className="block">{label}</span>
				{detail && <span className="text-muted-foreground block text-xs">{detail}</span>}
			</span>
			{key === value && <CheckIcon className="size-4 shrink-0" />}
		</>
	);

	if (mobile) {
		return (
			<Sheet open={open} onOpenChange={changeOpen}>
				<SheetTrigger asChild>{children}</SheetTrigger>
				<MobilePanel title={title} description={ariaLabel}>
					<div role="group" aria-label={ariaLabel}>
						{options.map((option) => (
							<button key={option.key} type="button" className="composer-choice" disabled={disabled}
								aria-pressed={option.key === value}
								onClick={() => { onChange(option.key); setOpen(false); }}>
								{row(option)}
							</button>
						))}
					</div>
				</MobilePanel>
			</Sheet>
		);
	}

	return (
		<Menu.Root onOpenChange={changeOpen}>
			<Menu.Trigger asChild>{children}</Menu.Trigger>
			<Menu.Portal>
				<Menu.Content side="top" align="end" sideOffset={8} collisionPadding={12}
					aria-label={ariaLabel} className="composer-menu">
					<Menu.RadioGroup value={value} onValueChange={onChange}>
						{options.map((option) => (
							<Menu.RadioItem key={option.key} disabled={disabled} value={option.key} textValue={option.label}
								className="composer-choice">
								{row(option)}
							</Menu.RadioItem>
						))}
					</Menu.RadioGroup>
				</Menu.Content>
			</Menu.Portal>
		</Menu.Root>
	);
}

export function ModelControlsBar({
	modelKey, models, thinkingLevel, thinkingLevels, disabled, onRefreshModels, onModel, onThinking,
}: ModelControlsProps) {
	const selectedKey = modelKey || "";
	const knownModel = models.find((model) => selectModelKey(model) === selectedKey);
	const selectedModel = knownModel ?? (selectedKey ? synthesizeModel(selectedKey) : null);
	const modelOptions = !onRefreshModels && selectedModel && !knownModel ? [...models, selectedModel] : models;
	const levels = resolveThinkingOptions(thinkingLevel, thinkingLevels);
	const currentThinking = levels.length === 0 ? null : thinkingLevel && levels.includes(thinkingLevel) ? thinkingLevel : (levels[0] ?? null);
	const modelLabel = selectedModel ? modelNickname(selectedModel) : "切换模型";
	return (
		<div data-slot="composer-selectors">
			<ChoiceMenu title="切换模型" ariaLabel="模型列表" onOpen={onRefreshModels} value={selectedKey} disabled={disabled}
				options={modelOptions.map((model) => {
					const label = modelNickname(model);
					const key = selectModelKey(model);
					return { key, label, detail: key };
				})}
				onChange={(key) => {
					const choice = modelOptions.find((model) => selectModelKey(model) === key);
					if (choice) onModel(choice.provider, choice.id);
				}}>
				<button type="button" className="clearlooks-btn" aria-label="切换模型"
					disabled={disabled || (!onRefreshModels && modelOptions.length === 0)} title={modelLabel}
					aria-description={modelLabel}>
					<span className="truncate">{selectedModel ? compactModelName(selectedModel, modelOptions) : "模型"}</span>
					<ChevronDownIcon className="size-3.5 shrink-0" />
				</button>
			</ChoiceMenu>
			{currentThinking && (
				<ChoiceMenu title="思考强度" ariaLabel="思考强度列表" value={currentThinking} disabled={disabled || levels.length <= 1}
					options={levels.map((level) => ({ key: level, label: formatThinkingLabel(level) }))}
					onChange={onThinking}>
					<button type="button" className="clearlooks-btn" aria-label="思考强度"
						disabled={disabled || levels.length <= 1} title={formatThinkingLabel(currentThinking)}
						aria-description={formatThinkingLabel(currentThinking)}>
						<span className="truncate">{formatThinkingLabel(currentThinking)}</span>
						{levels.length > 1 && <ChevronDownIcon className="size-3.5 shrink-0" />}
					</button>
				</ChoiceMenu>
			)}
		</div>
	);
}

export function ComposerContextBar({
	modes, disabled, connection = "connected", busy = false, cwd = "", candidateCwds = [],
	onMode, onMoveDirectory,
}: ContextProps) {
	const [open, setOpen] = useState(false);
	const [pathDraft, setPathDraft] = useState("");
	const [pathError, setPathError] = useState<string | null>(null);
	const [moving, setMoving] = useState(false);
	const folderRef = useRef<HTMLDivElement | null>(null);
	const pathInputRef = useRef<HTMLInputElement | null>(null);
	const isMobile = useIsMobile();
	const plan = selectModeStatus(modes, "plan");
	const vibe = selectModeStatus(modes, "vibe");
	const pathParts = splitAbsolutePath(cwd || "");
	const connected = connection === "connected";
	const canMove = Boolean(onMoveDirectory);
	const workspace = useWorkspaceFiles();

	useEffect(() => {
		if (!open || isMobile) return;
		const dismiss = (event: Event) => {
			if (!folderRef.current?.contains(event.target as Node)) setOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			setOpen(false);
			folderRef.current?.querySelector("button")?.focus();
		};
		window.addEventListener("pointerdown", dismiss);
		window.addEventListener("focusin", dismiss);
		window.addEventListener("keydown", onKeyDown);
		return () => {
			window.removeEventListener("pointerdown", dismiss);
			window.removeEventListener("focusin", dismiss);
			window.removeEventListener("keydown", onKeyDown);
		};
	}, [open, isMobile]);

	useEffect(() => {
		if (!open) return;
		setPathDraft(pathParts.full);
		setPathError(null);
		if (isMobile) return;
		const frame = window.requestAnimationFrame(() => {
			pathInputRef.current?.focus();
			pathInputRef.current?.select();
		});
		return () => window.cancelAnimationFrame(frame);
	}, [open, pathParts.full, isMobile]);

	const submitMove = async (rawTarget: string) => {
		if (!onMoveDirectory || moving) return;
		const target = rawTarget.trim();
		if (!target) { setPathError("请输入要切换的目录路径。"); return; }
		if (!connected) { setPathError("当前未连接，暂无法切换目录。"); return; }
		if (target === pathParts.full) { setOpen(false); return; }
		setMoving(true);
		setPathError(null);
		try {
			await onMoveDirectory(target);
			setOpen(false);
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

	const directoryMenu = (
		<>
			{workspace && (
				<button type="button" aria-label="浏览文件" disabled={!connected} onClick={() => {
					setOpen(false);
					workspace.browse();
				}} className="hover:bg-accent mb-3 flex w-full items-center gap-2 rounded-lg border px-3 py-2.5 text-left text-sm">
					<FolderIcon className="size-4 shrink-0" />
					<span className="min-w-0 flex-1">
						<span className="block font-medium">浏览文件</span>
						<span className="text-muted-foreground block truncate text-xs" title={workspace.files.cwd}>{workspace.files.cwd}</span>
					</span>
					<span className="text-muted-foreground text-xs">预览与下载</span>
				</button>
			)}
			<form onSubmit={handleMoveForm} className="space-y-2">
				<label htmlFor="composer-move-cwd" className="text-muted-foreground flex items-center gap-1.5 text-xs font-medium">
					<FolderIcon className="size-3.5 shrink-0" />
					<span>切换工作目录</span>
				</label>
				<input id="composer-move-cwd" ref={pathInputRef} type="text" value={pathDraft} disabled={moving} spellCheck={false} autoComplete="off" onChange={(event) => { setPathDraft(event.target.value); if (pathError) setPathError(null); }} placeholder="/path/to/project" aria-invalid={Boolean(pathError)} className="clearlooks-input text-foreground h-10 w-full px-2.5 font-mono text-xs outline-none disabled:opacity-60 md:h-8" />
				{pathError && <p role="alert" data-tone="red" className="clearlooks-subframe bot-surface px-2.5 py-1.5 text-xs">{pathError}</p>}
				{!connected && !pathError && <p className="text-muted-foreground text-xs">{CONNECTION_LABEL[connection]}，暂无法切换目录。</p>}
				<div className="flex items-center justify-end gap-2">
					<button type="button" className="clearlooks-btn h-9 px-3 text-xs md:h-7 md:px-2.5" disabled={moving} onClick={() => setOpen(false)}>取消</button>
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
		</>
	);
	const folderButton = (
		<button type="button" className="clearlooks-btn" disabled={!canMove}
			aria-expanded={canMove ? open : undefined} aria-haspopup={canMove ? "dialog" : undefined}
			onClick={isMobile ? undefined : () => setOpen((current) => !current)}
			aria-label={`当前目录：${pathParts.full || "未设置"}`} title={`${CONNECTION_LABEL[connection]}${busy ? " · 工作中" : ""}${pathParts.full ? ` · ${pathParts.full}` : ""}`}>
			<FolderIcon className="size-3.5 shrink-0" />
			<span className="truncate">{pathParts.base || "目录"}</span>
			{canMove && <ChevronDownIcon className="size-3.5 shrink-0" />}
		</button>
	);

	return (
		<div data-slot="composer-context">
			<div ref={folderRef} className="relative mr-auto min-w-0">
				{isMobile && canMove ? (
					<Sheet open={open} onOpenChange={setOpen}>
						<SheetTrigger asChild>{folderButton}</SheetTrigger>
						<MobilePanel title="工作目录" description="输入或选择要切换的工作目录">
							{directoryMenu}
						</MobilePanel>
					</Sheet>
				) : (
					<>
						{folderButton}
						{open && canMove && (
							<div role="dialog" aria-label="切换工作目录" className="composer-menu composer-directory">
								{directoryMenu}
							</div>
						)}
					</>
				)}
			</div>
			<button type="button" className="clearlooks-btn" disabled={disabled}
				aria-label="Plan 模式" aria-pressed={plan === "active"}
				onClick={() => onMode("plan", plan === "active" ? "exit" : "enter")}>
				<ListChecksIcon className="size-4" /> Plan
			</button>
			<button type="button" className="clearlooks-btn" disabled={disabled}
				aria-label="Vibe 模式" aria-pressed={vibe === "active"}
				onClick={() => onMode("vibe", vibe === "active" ? "exit" : "enter")}>
				<ZapIcon className="size-3.5" /> Vibe
			</button>
		</div>
	);
}

import { useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { ListChecksIcon, Loader2Icon, CheckIcon, ChevronDownIcon, FolderOpenIcon, FolderIcon, PaperclipIcon, PlusIcon, ZapIcon } from "lucide-react";
import * as Menu from "@radix-ui/react-dropdown-menu";
import { Sheet, SheetTrigger, SheetContent, SheetDescription, SheetTitle } from "@herd/deer-flow-ui/ui/sheet";
import { selectModeStatus, selectModelKey } from "../../protocol/store";
import { compactModelName, formatThinkingLabel, modelNickname, resolveThinkingOptions } from "../../lib/model-display";
import { dirLabel } from "../../lib/session-list";
import { NativeSource } from "../NativeSource";
import { useWorkspaceFiles } from "../WorkspaceFiles";
import { ModelList } from "./ModelList";
import { useIsMobile } from "../../hooks/use-mobile";
import type { ModelRef, WebState } from "../../protocol/types";

type ModelControlsProps = {
	modelKey: string;
	models: ModelRef[];
	modelsFiltered?: boolean;
	thinkingLevel: string | null;
	thinkingLevels: string[];
	disabled: boolean;
	onResume?: () => Promise<void>;
	onRefreshModels?: () => void;
	onModel: (provider: string, modelId: string) => void;
	onThinking: (level: string) => void;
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

type Choice = { key: string; label: string };

function ChoiceMenu({ title, ariaLabel, options = [], models, value, disabled, onChange, onOpen, onResume, empty, children }: {
	disabled: boolean;
	title: string;
	ariaLabel: string;
	options?: Choice[];
	models?: ModelRef[];
	value: string;
	onChange: (key: string) => void;
	onOpen?: () => void;
	onResume?: () => Promise<void>;
	empty?: string;
	children: ReactNode;
}) {
	const mobile = useIsMobile();
	const [open, setOpen] = useState(false);
	const [failed, setFailed] = useState(false);
	const changeOpen = (next: boolean) => {
		setOpen(next);
		if (next && onResume) {
			setFailed(false);
			void onResume().catch(() => setFailed(true));
		}
	};
	useEffect(() => {
		if (open && !onResume) onOpen?.();
	}, [open, onResume, onOpen]);
	const hint = onResume ? (
		<div role="status" className="text-muted-foreground flex items-center gap-2 p-3 text-sm">
			{failed ? "加载失败，请重新打开菜单重试。" : <><Loader2Icon className="size-4 animate-spin" />正在加载…</>}
		</div>
	) : !(models ?? options).length && empty ? <p className="text-muted-foreground max-w-64 p-3 text-sm">{empty}</p> : null;
	const pick = (key: string) => { setOpen(false); onChange(key); };
	const picker = models && !hint && <ModelList models={models} value={value} disabled={disabled} onPick={pick} mobile={mobile} />;
	const row = ({ key, label }: Choice) => (
		<>
			<span className="min-w-0 flex-1">
				<span className="block">{label}</span>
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
						{hint}
						{picker}
						{options.map((option) => (
							<button key={option.key} type="button" className="composer-choice" disabled={disabled}
								aria-pressed={option.key === value}
								onClick={() => pick(option.key)}>
								{row(option)}
							</button>
						))}
					</div>
				</MobilePanel>
			</Sheet>
		);
	}

	return (
		<Menu.Root open={open} onOpenChange={changeOpen}>
			<Menu.Trigger asChild>{children}</Menu.Trigger>
			<Menu.Portal>
				<Menu.Content side="top" align="end" sideOffset={8} collisionPadding={12}
					aria-label={ariaLabel} className={models ? "composer-menu model-menu" : "composer-menu"}
					role={models ? "dialog" : "menu"}>
					{picker}
					{hint}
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
	modelKey, models, modelsFiltered, thinkingLevel, thinkingLevels, disabled, onResume, onRefreshModels, onModel, onThinking,
}: ModelControlsProps) {
	const selectedKey = modelKey || "";
	const knownModel = models.find((model) => selectModelKey(model) === selectedKey);
	const selectedModel = knownModel ?? (selectedKey ? synthesizeModel(selectedKey) : null);
	const modelOptions = onResume ? [] : !modelsFiltered && !onRefreshModels && selectedModel && !knownModel ? [...models, selectedModel] : models;
	const levels = onResume ? [] : resolveThinkingOptions(thinkingLevel, thinkingLevels);
	const currentThinking = onResume ? thinkingLevel : levels.length === 0 ? null : thinkingLevel && levels.includes(thinkingLevel) ? thinkingLevel : (levels[0] ?? null);
	const thinkingLabel = formatThinkingLabel(currentThinking) || "推理强度";
	const thinkingDisabled = disabled || (!onResume && levels.length <= 1);
	const modelLabel = selectedModel ? modelNickname(selectedModel) : "切换模型";
	return (
		<div data-slot="composer-selectors">
			<ChoiceMenu title="切换模型" ariaLabel="模型列表" onResume={onResume} onOpen={onRefreshModels} value={selectedKey} disabled={disabled}
				empty={modelsFiltered ? "所选模型当前不可用，请在设置中调整模型列表。" : undefined}
				models={modelOptions}
				onChange={(key) => {
					const choice = modelOptions.find((model) => selectModelKey(model) === key);
					if (choice) onModel(choice.provider, choice.id);
				}}>
				<button type="button" className="clearlooks-btn" aria-label="切换模型" aria-haspopup="dialog"
					disabled={disabled || (!onResume && !modelsFiltered && !onRefreshModels && modelOptions.length === 0)} title={modelLabel}
					aria-description={modelLabel}>
					<span className="truncate">{selectedModel ? compactModelName(selectedModel, modelOptions) : "模型"}</span>
					<ChevronDownIcon className="size-3.5 shrink-0" />
				</button>
			</ChoiceMenu>
			{(onResume || currentThinking) && (
				<ChoiceMenu title="思考强度" ariaLabel="思考强度列表" onResume={onResume} value={currentThinking ?? ""} disabled={thinkingDisabled}
					options={levels.map((level) => ({ key: level, label: formatThinkingLabel(level) }))}
					onChange={onThinking}>
					<button type="button" className="clearlooks-btn" aria-label="思考强度"
						disabled={thinkingDisabled} title={thinkingLabel}
						aria-description={thinkingLabel}>
						<span className="truncate">{thinkingLabel}</span>
						{(onResume || levels.length > 1) && <ChevronDownIcon className="size-3.5 shrink-0" />}
					</button>
				</ChoiceMenu>
			)}
		</div>
	);
}

export function ComposerActions({ modes, disabled, noAttachments, onAttach, onMode }: {
	modes?: WebState["modes"];
	disabled: boolean;
	noAttachments: boolean;
	onAttach: () => void;
	onMode: (mode: "plan" | "vibe", action: "enter" | "exit") => void;
}) {
	const workspace = useWorkspaceFiles();
	const source = useContext(NativeSource);
	const vibe = selectModeStatus(modes, "vibe") === "active";
	const status = selectModeStatus(modes, "plan");
	const plan = status === "active" || status === "paused";
	const label = plan ? (status === "paused" ? "Plan 已暂停" : "Plan") : "Vibe";
	return (
		<>
		{(plan || vibe) && <button type="button" disabled={disabled}
			className="bg-accent text-accent-foreground inline-flex min-h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs"
			aria-label={"退出 " + label} title={"退出 " + label} onClick={() => onMode(plan ? "plan" : "vibe", "exit")}>
			{plan ? <ListChecksIcon size={15}/> : <ZapIcon size={15}/>}{label} ×
		</button>}
		<Menu.Root onOpenChange={open => { if (open) source?.refresh(); }}>
			<Menu.Trigger asChild>
				<button type="button" className="clearlooks-btn relative inline-flex shrink-0 items-center justify-center disabled:opacity-50"
					disabled={disabled || (!modes && !source && noAttachments)}
					aria-label={vibe ? "更多操作，Vibe 已开启" : "更多操作"} title={vibe ? "Vibe 已开启" : "附件与会话工具"}>
					<PlusIcon className="size-5" />
					{vibe && <ZapIcon aria-hidden="true" className="bg-card absolute top-0 right-0 size-3 fill-current text-amber-500" />}
				</button>
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Content side="top" align="start" sideOffset={8} collisionPadding={12} className="composer-menu w-60" aria-label="附件与会话工具">
					<Menu.Item className="composer-choice min-h-11" disabled={noAttachments} onSelect={onAttach}>
						<PaperclipIcon className="size-4 shrink-0" />添加附件
					</Menu.Item>
					{(modes || source) && workspace && <Menu.Item aria-label="浏览文件" className="composer-choice min-h-11" onSelect={workspace.browse}>
						<FolderIcon className="size-4 shrink-0" />
						<span className="min-w-0">浏览文件
							<span className="text-muted-foreground block truncate text-xs" title={workspace.files.cwd}>{dirLabel(workspace.files.cwd)}</span>
						</span>
					</Menu.Item>}
					{source && <Menu.Item className="composer-choice min-h-11" onSelect={source.manage}>
						<FolderOpenIcon className="size-4 shrink-0" />
						管理会话目录{source.paths && "（" + source.paths.length + "）"}
					</Menu.Item>}
					{modes && <>
						<Menu.Separator className="bg-border mx-2 my-1 h-px" />
						<Menu.CheckboxItem className="composer-choice min-h-11" checked={plan} disabled={vibe}
							onCheckedChange={checked => onMode("plan", checked ? "enter" : "exit")}>
							<ListChecksIcon className="size-4 shrink-0" />Plan 模式
							<Menu.ItemIndicator className="ml-auto"><CheckIcon className="size-4" /></Menu.ItemIndicator>
						</Menu.CheckboxItem>
						<Menu.CheckboxItem className="composer-choice min-h-11" checked={vibe} disabled={plan}
							onCheckedChange={checked => onMode("vibe", checked ? "enter" : "exit")}>
							<ZapIcon className="size-4 shrink-0" />Vibe 模式
							<Menu.ItemIndicator className="ml-auto"><CheckIcon className="size-4" /></Menu.ItemIndicator>
						</Menu.CheckboxItem>
					</>}
				</Menu.Content>
			</Menu.Portal>
		</Menu.Root>
		</>
	);
}

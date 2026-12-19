import { useEffect, useRef, useState } from "react";
import { BrainIcon, ChevronDownIcon, GitBranchIcon, ZapIcon } from "lucide-react";
import { selectModeStatus, selectModelKey } from "../../protocol/store";
import {
	formatThinkingLabel,
	modelNickname,
	resolveThinkingOptions,
} from "../../lib/model-display";
import type { ModelRef, WebState } from "../../protocol/types";

type ModelControlsProps = {
	modelKey: string;
	models: ModelRef[];
	thinkingLevel: string | null;
	thinkingLevels: string[];
	modes: WebState["modes"];
	disabled: boolean;
	onModel: (provider: string, modelId: string) => void;
	onThinking: (level: string) => void;
	onMode: (mode: "plan" | "vibe", action: "enter" | "exit") => void;
};

type MenuId = "model" | "thinking" | null;

function synthesizeModel(key: string): ModelRef {
	const parts = key.split("/");
	return {
		provider: parts[0] ?? "",
		id: parts.slice(1).join("/") || key,
		name: parts[parts.length - 1] ?? key,
	} as ModelRef;
}

export function ModelControlsBar({
	modelKey,
	models,
	thinkingLevel,
	thinkingLevels,
	modes,
	disabled,
	onModel,
	onThinking,
	onMode,
}: ModelControlsProps) {
	const [openMenu, setOpenMenu] = useState<MenuId>(null);
	const menusRef = useRef<HTMLDivElement | null>(null);
	const selectedKey = modelKey || "";
	const knownModel = models.find((model) => selectModelKey(model) === selectedKey);
	const selectedModel = knownModel ?? (selectedKey ? synthesizeModel(selectedKey) : null);
	const modelOptions =
		selectedModel && !knownModel ? [...models, selectedModel] : models;
	const levels = resolveThinkingOptions(thinkingLevel, thinkingLevels);
	const currentThinking =
		levels.length === 0
			? null
			: thinkingLevel && levels.includes(thinkingLevel)
				? thinkingLevel
				: (levels[0] ?? null);
	const plan = selectModeStatus(modes, "plan");
	const vibe = selectModeStatus(modes, "vibe");

	useEffect(() => {
		if (!openMenu) return;
		const onPointerDown = (event: MouseEvent) => {
			if (menusRef.current && !menusRef.current.contains(event.target as Node)) {
				setOpenMenu(null);
			}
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
	}, [openMenu]);

	return (
		<>
			<button
				type="button"
				data-active={plan === "active" ? "true" : undefined}
				data-tone={plan === "active" ? "green" : undefined}
				className={`clearlooks-btn inline-flex h-7 shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50 ${
					plan === "active" ? "bot-surface" : "text-foreground"
				}`}
				onClick={() => onMode("plan", plan === "active" ? "exit" : "enter")}
				disabled={disabled}
				aria-label="Plan 模式"
			>
				<GitBranchIcon className="size-3.5" />
				<span className="hidden sm:inline">Plan</span>
			</button>
			<button
				type="button"
				data-active={vibe === "active" ? "true" : undefined}
				data-tone={vibe === "active" ? "orange" : undefined}
				className={`clearlooks-btn inline-flex h-7 shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50 ${
					vibe === "active" ? "bot-surface" : "text-foreground"
				}`}
				onClick={() => onMode("vibe", vibe === "active" ? "exit" : "enter")}
				disabled={disabled}
				aria-label="Vibe 模式"
			>
				<ZapIcon className="size-3.5" />
				<span className="hidden sm:inline">Vibe</span>
			</button>
			<div ref={menusRef} className="flex min-w-0 w-full items-center gap-1 sm:w-auto sm:flex-1">
				<div className="relative shrink-0">
					<button
						type="button"
						data-active={openMenu === "model" ? "true" : undefined}
						aria-expanded={openMenu === "model"}
						aria-haspopup="listbox"
						className="clearlooks-btn text-foreground inline-flex h-7 max-w-[12rem] shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50"
						disabled={disabled || modelOptions.length === 0}
						onClick={() => setOpenMenu((cur) => (cur === "model" ? null : "model"))}
						aria-label="切换模型"
						title={selectedModel ? modelNickname(selectedModel, models) : "切换模型"}
					>
						<span className="truncate">
							{selectedModel ? modelNickname(selectedModel, models) : "模型"}
						</span>
						<ChevronDownIcon
							className={`size-3.5 shrink-0 transition-transform ${
								openMenu === "model" ? "rotate-180" : "rotate-0"
							}`}
						/>
					</button>
					{openMenu === "model" && (
						<div
							role="listbox"
							aria-label="模型列表"
							className="clearlooks-frame bg-popover absolute bottom-9 left-0 z-40 max-h-72 w-64 overflow-y-auto p-1 shadow-md"
						>
							{modelOptions.map((model) => {
								const key = selectModelKey(model);
								const active = key === selectedKey;
								return (
									<button
										key={key}
										type="button"
										role="option"
										aria-selected={active}
										disabled={disabled}
										onClick={() => {
											onModel(model.provider, model.id);
											setOpenMenu(null);
										}}
										data-tone={active ? "green" : undefined}
										className={`flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-xs transition-colors ${
											active ? "bot-surface font-medium" : "hover:bg-muted"
										}`}
									>
										<span className="min-w-0 flex-1 truncate">
											{modelNickname(model, models)}
										</span>
										<span className="text-muted-foreground shrink-0 text-[10px]">
											{active ? "当前" : model.provider}
										</span>
									</button>
								);
							})}
						</div>
					)}
				</div>
				{levels.length > 0 && currentThinking && (
					<div className="relative shrink-0">
						<button
							type="button"
							data-active={openMenu === "thinking" ? "true" : undefined}
							aria-expanded={openMenu === "thinking"}
							aria-haspopup="listbox"
							className="clearlooks-btn text-foreground inline-flex h-7 max-w-[8rem] shrink-0 items-center gap-1 px-2 text-xs font-medium disabled:opacity-50"
							disabled={disabled || levels.length <= 1}
							onClick={() =>
								setOpenMenu((cur) => (cur === "thinking" ? null : "thinking"))
							}
							aria-label="思考强度"
							title={`思考强度：${formatThinkingLabel(currentThinking)}`}
						>
							<BrainIcon className="size-3.5 shrink-0 opacity-80" />
							<span className="truncate">{formatThinkingLabel(currentThinking)}</span>
							<ChevronDownIcon
								className={`size-3.5 shrink-0 transition-transform ${
									openMenu === "thinking" ? "rotate-180" : "rotate-0"
								}`}
							/>
						</button>
						{openMenu === "thinking" && (
							<div
								role="listbox"
								aria-label="思考强度列表"
								className="clearlooks-frame bg-popover absolute bottom-9 left-0 z-40 max-h-64 w-40 overflow-y-auto p-1 shadow-md"
							>
								{levels.map((level) => {
									const active = level === currentThinking;
									return (
										<button
											key={level}
											type="button"
											role="option"
											aria-selected={active}
											disabled={disabled}
											onClick={() => {
												onThinking(level);
												setOpenMenu(null);
											}}
											data-tone={active ? "green" : undefined}
											className={`flex w-full items-center gap-2 rounded-[5px] px-2 py-1.5 text-left text-xs transition-colors ${
												active ? "bot-surface font-medium" : "hover:bg-muted"
											}`}
										>
											<span className="min-w-0 flex-1 truncate">
												{formatThinkingLabel(level)}
											</span>
											{active && (
												<span className="text-muted-foreground shrink-0 text-[10px]">
													当前
												</span>
											)}
										</button>
									);
								})}
							</div>
						)}
					</div>
				)}
			</div>
		</>
	);
}

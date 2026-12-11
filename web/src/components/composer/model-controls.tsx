import { useState } from "react";
import { ChevronDownIcon } from "lucide-react";
import { Button } from "@herd/deer-flow-ui/ui/button";
import { selectModelKey } from "../../protocol/store";
import { formatThinkingLabel, modelNickname } from "../../lib/model-display";
import type { ModelRef, WebState } from "../../protocol/types";
import { GitBranchIcon, ZapIcon } from "lucide-react";
import { selectModeStatus } from "../../protocol/store";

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
	const [open, setOpen] = useState(false);
	const selectedKey = modelKey || "";
	const knownModel = models.find((model) => selectModelKey(model) === selectedKey);
	const selectedModel = knownModel ?? (selectedKey ? synthesizeModel(selectedKey) : null);
	const modelOptions =
		selectedModel && !knownModel ? [...models, selectedModel] : models;
	const levels = thinkingLevels.length
		? thinkingLevels
		: thinkingLevel
			? [thinkingLevel]
			: [];
	const plan = selectModeStatus(modes, "plan");
	const vibe = selectModeStatus(modes, "vibe");

	return (
		<>
			<Button
				type="button"
				size="sm"
				variant={plan === "active" ? "secondary" : "ghost"}
				className="h-7 shrink-0 gap-1 px-1.5 text-xs sm:px-2"
				onClick={() => onMode("plan", plan === "active" ? "exit" : "enter")}
				disabled={disabled}
				aria-label="Plan 模式"
			>
				<GitBranchIcon className="size-3.5" />
				<span className="hidden sm:inline">Plan</span>
			</Button>
			<Button
				type="button"
				size="sm"
				variant={vibe === "active" ? "secondary" : "ghost"}
				className="h-7 shrink-0 gap-1 px-1.5 text-xs sm:px-2"
				onClick={() => onMode("vibe", vibe === "active" ? "exit" : "enter")}
				disabled={disabled}
				aria-label="Vibe 模式"
			>
				<ZapIcon className="size-3.5" />
				<span className="hidden sm:inline">Vibe</span>
			</Button>
			<div className="relative flex min-w-0 w-full items-center sm:w-auto sm:flex-1">
				<Button
					type="button"
					size="sm"
					variant="ghost"
					className="h-7 max-w-[12rem] shrink-0 gap-1 px-1.5 text-xs sm:px-2"
					disabled={disabled || modelOptions.length === 0}
					onClick={() => setOpen((value) => !value)}
					aria-label="切换模型"
					title={selectedModel ? modelNickname(selectedModel, models) : "切换模型"}
				>
					<span className="truncate">{selectedModel ? modelNickname(selectedModel, models) : "模型"}</span>
					<ChevronDownIcon className="size-3.5 shrink-0" />
				</Button>
				{open && (
					<div className="bg-popover absolute bottom-9 left-0 z-40 max-h-72 w-64 overflow-y-auto rounded-lg border p-1 shadow-md">
						{modelOptions.map((model) => {
							const key = selectModelKey(model);
							const active = key === selectedKey;
							return (
								<button
									key={key}
									type="button"
									disabled={disabled}
									onClick={() => {
										onModel(model.provider, model.id);
										setOpen(false);
									}}
									className="hover:bg-muted flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs"
								>
									<span className="min-w-0 flex-1 truncate">{modelNickname(model, models)}</span>
									<span className="text-muted-foreground shrink-0 font-mono text-[10px]">{active ? "当前" : model.provider}</span>
								</button>
							);
						})}
					</div>
				)}
				{levels.length > 0 && (
					<select
						aria-label="思考强度"
						value={thinkingLevel ?? levels[0]}
						disabled={disabled || levels.length === 1}
						onChange={(event) => onThinking(event.target.value)}
						className="bg-transparent text-muted-foreground h-7 max-w-[7rem] shrink-0 truncate text-xs disabled:opacity-50"
						title="思考强度"
					>
						{levels.map((level) => (
							<option key={level} value={level}>{formatThinkingLabel(level)}</option>
						))}
					</select>
				)}
			</div>
		</>
	);
}

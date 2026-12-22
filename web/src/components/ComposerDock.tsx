import { memo, useEffect, useRef, useState } from "react";
import {
	CircleStopIcon,
	CornerDownRightIcon,
	FileTextIcon,
	ListEndIcon,
	Loader2Icon,
	PaperclipIcon,
	SendIcon,
	SparklesIcon,
	XIcon,
	ZapIcon,
} from "lucide-react";
import {
	PromptInput,
	PromptInputBody,
	PromptInputFooter,
	PromptInputProvider,
	PromptInputTextarea,
	PromptInputTools,
	usePromptInputController,
} from "@herd/deer-flow-ui/ai-elements/prompt-input";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@herd/deer-flow-ui/ui/tooltip";
import { ModelControlsBar } from "./composer/model-controls";
import { CompletionMenu, QueueChips } from "./composer/overlays";
import type { CompletionState, DraftState, ModelRef, WebState } from "../protocol/types";
import type { ConnectionState } from "../protocol/client";
import type { InstanceCapabilities } from "../lib/instance-capabilities";
import {
	describeConnectionNotice,
	describeSubmitError,
	isCompletionMenuVisible,
	resolveComposerPlaceholder,
	resolveComposerSubmit,
	resolveComposerBlockedReason,
	resolveComposerDeliveryChoice,
} from "../lib/composer-action";
import { resolveThinkingOptions } from "../lib/model-display";
import { resolveComposerTone } from "../lib/botanical-tone";
import { formatBytes } from "../lib/format-bytes";

export type SubmitMode = "default" | "interrupt" | "steer" | "followUp";

const MAX_ATTACHMENTS = 10;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;

function fileExtension(name: string): string {
	const dot = name.lastIndexOf(".");
	if (dot <= 0 || dot === name.length - 1) return "FILE";
	return name.slice(dot + 1).toUpperCase().slice(0, 4);
}

/**
 * One attachment chip above the textarea: image files show a thumbnail,
 * everything else shows a file glyph plus its extension.
 */
function AttachmentCard({ file, onRemove }: { file: File; onRemove: () => void }) {
	const isImage = file.type.startsWith("image/");
	const [preview, setPreview] = useState<string | null>(null);

	useEffect(() => {
		if (!isImage) {
			setPreview(null);
			return;
		}
		const url = URL.createObjectURL(file);
		setPreview(url);
		return () => URL.revokeObjectURL(url);
	}, [file, isImage]);

	return (
		<div
			className="clearlooks-subframe bg-secondary group relative size-14 shrink-0 overflow-hidden"
			title={`${file.name} · ${formatBytes(file.size)}`}
		>
			{isImage && preview ? (
				<img src={preview} alt={file.name} className="size-full object-cover" />
			) : (
				<div className="flex size-full flex-col items-center justify-center gap-0.5 px-1">
					<FileTextIcon className="text-muted-foreground size-4 shrink-0" />
					<span className="text-muted-foreground max-w-full truncate text-[9px] font-medium tracking-wide uppercase">
						{fileExtension(file.name)}
					</span>
				</div>
			)}
			<button
				type="button"
				onClick={onRemove}
				aria-label={`移除 ${file.name}`}
				title={`移除 ${file.name}`}
				className="bg-foreground/75 text-background hover:bg-foreground absolute top-0.5 right-0.5 inline-flex size-4 items-center justify-center rounded-full transition-colors"
			>
				<XIcon className="size-2.5" />
			</button>
		</div>
	);
}

type ComposerProps = {
	draft: DraftState;
	models: ModelRef[];
	modelKey: string;
	thinkingLevel: string | null;
	thinkingLevels: string[];
	modes: WebState["modes"];
	streaming: boolean;
	working: string | null;
	disabled: boolean;
	connected?: boolean;
	connection?: ConnectionState;
	hasPendingInteraction?: boolean;
	hasError?: boolean;
	capabilities: InstanceCapabilities | null;
	queue: { steering: string[]; followUp: string[] };
	completion: CompletionState;
	history?: string[];
	busy?: boolean;
	hideModelControls?: boolean;
	cwd?: string | null;
	candidateCwds?: string[];
	onKeys: (data: string) => void;
	onDraft: (text: string) => void;
	onSubmit: (
		text: string,
		mode?: SubmitMode,
		attachments?: { name: string; mimeType: string; data: string }[],
	) => Promise<void>;
	onAbort: () => void;
	onModel: (provider: string, modelId: string) => void;
	onThinking: (level: string) => void;
	onMode: (mode: "plan" | "vibe", action: "enter" | "exit") => void;
	onMoveDirectory?: (targetCwd: string) => Promise<void>;
};

function ComposerForm({
	draft,
	models,
	modelKey,
	thinkingLevel,
	thinkingLevels,
	modes,
	streaming,
	working,
	capabilities,
	queue,
	connected,
	connection,
	blocked,
	completion,
	history,
	hideModelControls,
	cwd,
	candidateCwds,
	onKeys,
	onDraft,
	onSubmit,
	onAbort,
	onModel,
	onThinking,
	onMode,
	onMoveDirectory,
}: Omit<ComposerProps, "disabled"> & { blocked: boolean }) {
	const controller = usePromptInputController();
	const [composing, setComposing] = useState(false);
	const [attachments, setAttachments] = useState<File[]>([]);
	const [attachmentError, setAttachmentError] = useState("");
	const [dragging, setDragging] = useState(false);
	const dragDepthRef = useRef(0);
	const syncedRev = useRef<number | null>(null);
	const userEdited = useRef(false);
	const onDraftRef = useRef(onDraft);
	onDraftRef.current = onDraft;
	const text = controller.textInput.value;
	const completionRef = useRef(completion);
	completionRef.current = completion;
	const onKeysRef = useRef(onKeys);
	onKeysRef.current = onKeys;

	useEffect(() => {
		const el = document.querySelector<HTMLTextAreaElement>('[data-omp-completion="1"]');
		if (!el) return;
		const handler = (event: KeyboardEvent) => {
			const current = completionRef.current;
			if (event.isComposing || !isCompletionMenuVisible(current, controller.textInput.value)) return;
			const arrows: Record<string, string> = {
				ArrowUp: "\u001b[A",
				ArrowDown: "\u001b[B",
			};
			let key: string | null = arrows[event.key] ?? null;
			if (key === null && event.key === "Tab") key = "\t";
			if (key === null && event.key === "Escape") key = "\u001b";
			if (key === null && event.key === "Enter" && !event.shiftKey) key = "\r";
			if (key === null) return;
			event.preventDefault();
			event.stopPropagation();
			onKeysRef.current(key);
		};
		el.addEventListener("keydown", handler);
		return () => el.removeEventListener("keydown", handler);
	});

	// Recall the previous prompt with the arrow keys, mirroring the terminal.
	// Only at the buffer edges: inside a multi-line draft the arrows must keep
	// moving the caret, and while the slash menu is open it owns them.
	const historyRef = useRef<string[]>(history ?? []);
	historyRef.current = history ?? [];
	const historyIndex = useRef(-1);
	const historyDraft = useRef("");
	const historyApplied = useRef<string | null>(null);

	useEffect(() => {
		const el = document.querySelector<HTMLTextAreaElement>('[data-omp-completion="1"]');
		if (!el) return;
		const apply = (next: string) => {
			historyApplied.current = next;
			controller.textInput.setInput(next);
			requestAnimationFrame(() => {
				const target = document.querySelector<HTMLTextAreaElement>('[data-omp-completion="1"]');
				if (!target) return;
				target.setSelectionRange(next.length, next.length);
			});
		};
		const handler = (event: KeyboardEvent) => {
			if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
			if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
			const current = completionRef.current;
			const value = controller.textInput.value;
			if (isCompletionMenuVisible(current, value)) return;
			const items = historyRef.current;
			if (items.length === 0) return;
			const start = el.selectionStart ?? 0;
			const end = el.selectionEnd ?? start;
			// In a single-line draft the arrow keys have no caret meaning, so recall
			// history from wherever the caret sits (that is what every shell does).
			// Multi-line drafts keep the edge rule: there the arrows must still move
			// the caret between lines.
			const multiLine = value.includes("\n");
			if (event.key === "ArrowUp") {
				if (multiLine && (start !== 0 || end !== 0)) return;
				event.preventDefault();
				event.stopPropagation();
				if (historyIndex.current < 0) historyDraft.current = value;
				const index = historyIndex.current < 0 ? items.length - 1 : Math.max(0, historyIndex.current - 1);
				historyIndex.current = index;
				apply(items[index]);
				return;
			}
			if (historyIndex.current < 0) return;
			if (multiLine && (start !== value.length || end !== value.length)) return;
			event.preventDefault();
			event.stopPropagation();
			const next = historyIndex.current + 1;
			if (next >= items.length) {
				historyIndex.current = -1;
				apply(historyDraft.current);
				return;
			}
			historyIndex.current = next;
			apply(items[next]);
		};
		el.addEventListener("keydown", handler);
		return () => el.removeEventListener("keydown", handler);
	});

	// Editing a recalled prompt leaves history mode, so the next ArrowDown does
	// not overwrite what the user is typing.
	useEffect(() => {
		if (historyIndex.current < 0) return;
		if (historyApplied.current === text) return;
		historyIndex.current = -1;
	}, [text]);

	useEffect(() => {
		if (draft.rev === syncedRev.current) return;
		syncedRev.current = draft.rev;
		if (draft.origin === "web") return;
		if (draft.text === "" && controller.textInput.value.startsWith("/")) return;
		if (controller.textInput.value !== draft.text) {
			userEdited.current = false;
			controller.textInput.setInput(draft.text);
		}
	}, [controller, draft.rev, draft.origin, draft.text]);

	useEffect(() => {
		if (!userEdited.current) return;
		const closingSlash = completionRef.current.open && text === "";
		if (composing || (!closingSlash && text === draft.text)) return;
		const timer = setTimeout(() => {
			userEdited.current = false;
			onDraftRef.current(text);
		}, 80);
		return () => clearTimeout(timer);
	}, [composing, text, draft.text]);

	const busy = Boolean(streaming || working);
	const noAttachments = capabilities?.canAttachments === false;
	const effectiveConnected =
		connection !== undefined ? connection === "connected" : connected === true;
	const dragActive = dragging && !blocked && !noAttachments;

	const appendFiles = (incoming: File[]) => {
		if (noAttachments || blocked || incoming.length === 0) return;
		setAttachments((current) => {
			const merged = [...current, ...incoming];
			if (
				merged.length > MAX_ATTACHMENTS ||
				merged.some((file) => file.size > MAX_FILE_BYTES) ||
				merged.reduce((total, file) => total + file.size, 0) > MAX_TOTAL_BYTES
			) {
				if (merged.length > MAX_ATTACHMENTS) {
					setAttachmentError(`最多添加 ${MAX_ATTACHMENTS} 个附件，请先移除不需要的文件。`);
				} else if (merged.some((file) => file.size > MAX_FILE_BYTES)) {
					const oversized = merged.find((file) => file.size > MAX_FILE_BYTES);
					setAttachmentError(
						`「${oversized?.name ?? "附件"}」超过单文件 ${Math.floor(MAX_FILE_BYTES / (1024 * 1024))}MB 限制，请更换较小的文件。`,
					);
				} else {
					setAttachmentError(
						`附件总大小超过 ${Math.floor(MAX_TOTAL_BYTES / (1024 * 1024))}MB，请减少文件后重试。`,
					);
				}
				return current;
			}
			setAttachmentError("");
			return merged;
		});
	};

	const removeAttachment = (index: number) => {
		setAttachments((current) => current.filter((_, i) => i !== index));
		setAttachmentError("");
	};

	const sendWithAttachments = async (value: string, mode: SubmitMode) => {
		const delivery = resolveComposerDeliveryChoice({ working: busy, hasContent: Boolean(value.trim() || attachments.length), connected: effectiveConnected });
		if (delivery.kind === "rejected") {
			setAttachmentError(delivery.reason);
			return;
		}
		const blockedReason = resolveComposerBlockedReason({ connected: effectiveConnected });
		if (blockedReason) {
			setAttachmentError(blockedReason);
			return;
		}
		const clean = value.trim();
		if (!clean && !attachments.length) {
			if (busy) onAbort();
			return;
		}
		if (capabilities?.canSlashCommands === false && /^[\s]*[/!$]/.test(value)) {
			setAttachmentError("当前会话不支持以 /、! 或 $ 开头的斜杠命令与终端命令，请直接输入消息。");
			return;
		}
		if (noAttachments && attachments.length) {
			setAttachmentError("当前会话未开启附件能力，请先移除附件后再发送。");
			return;
		}
		const submittedFiles = attachments;
		try {
			const encoded = await Promise.all(
				submittedFiles.map(async (file) => {
					const { promise, resolve, reject } = Promise.withResolvers<string>();
					const reader = new FileReader();
					reader.onload = () => resolve(String(reader.result).split(",", 2)[1] ?? "");
					reader.onerror = () => reject(new Error(`读取附件「${file.name}」失败，请检查文件权限或大小后重试。`));
					reader.readAsDataURL(file);
					return { name: file.name, mimeType: file.type || "text/plain", data: await promise };
				}),
			);
			const effectiveMode = mode === "default" && busy ? "steer" : mode;
			await onSubmit(clean, effectiveMode, encoded);
			setAttachments((current) => current.filter((file) => !submittedFiles.includes(file)));
			setAttachmentError("");
			if (effectiveMode !== "default" && controller.textInput.value === value) {
				controller.textInput.clear();
			}
		} catch (error) {
			const submitError = describeSubmitError(error);
			setAttachmentError(
				submitError.kind === "unconfirmed" ? `${submitError.text} 附件已保留。` : submitError.text,
			);
			throw error;
		}
	};

	const levels = resolveThinkingOptions(thinkingLevel, thinkingLevels);

	return (
		<div
			className="w-full px-3 pb-3"
			onDragEnter={(event) => {
				if (noAttachments || blocked || !event.dataTransfer?.types?.includes("Files")) return;
				dragDepthRef.current += 1;
				setDragging(true);
			}}
			onDragOver={(event) => {
				if (noAttachments || blocked) return;
				if (event.dataTransfer?.types?.includes("Files")) {
					event.preventDefault();
					if (!dragging) setDragging(true);
				}
			}}
			onDragLeave={() => {
				if (dragDepthRef.current === 0 && !dragging) return;
				dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
				if (dragDepthRef.current === 0) setDragging(false);
			}}
			onDrop={(event) => {
				dragDepthRef.current = 0;
				setDragging(false);
				if (noAttachments || blocked) return;
				const files = Array.from(event.dataTransfer?.files ?? []);
				if (files.length > 0) {
					event.preventDefault();
					appendFiles(files);
				}
			}}
		>
			{working && (
				<div className="text-muted-foreground mb-1.5 flex items-center gap-2 text-xs">
					<Loader2Icon className="text-brand size-3 animate-spin" />
					<span className="truncate">{working}</span>
				</div>
			)}
			<QueueChips queue={queue} />
			<CompletionMenu completion={completion} text={text} onKeys={onKeys} />
			<PromptInput
				onSubmit={({ text: submitted }) => sendWithAttachments(submitted, "default")}
				onCompositionStart={() => setComposing(true)}
				onCompositionEnd={() => setComposing(false)}
				className={`[&_[data-slot=input-group]]:clearlooks-input [&_[data-slot=input-group]]:rounded-[8px] [&_[data-slot=input-group]]:bg-card ${
					dragActive ? "[&_[data-slot=input-group]]:border-brand [&_[data-slot=input-group]]:ring-brand/30 [&_[data-slot=input-group]]:ring-2" : ""
				}`}
			>
				{(attachments.length > 0 || attachmentError || dragActive) && (
					<div className="flex w-full shrink-0 flex-wrap items-center gap-2 px-3 pt-2.5 pb-1 text-xs">
						{dragActive && (
							<span className="text-brand w-full font-medium">松开即可添加文件附件</span>
						)}
						{attachments.map((file, index) => (
							<AttachmentCard
								key={`${file.name}-${file.size}-${index}`}
								file={file}
								onRemove={() => removeAttachment(index)}
							/>
						))}
						{attachmentError && (
							<span role="alert" className="text-destructive w-full">
								{attachmentError}
							</span>
						)}
					</div>
				)}
				<PromptInputBody>
					<PromptInputTextarea
						data-omp-completion="1"
						placeholder={
							resolveComposerPlaceholder({
								working: busy,
								canAttachments: !noAttachments,
								connection,
							})
						}
						onChange={() => {
							userEdited.current = true;
						}}
						onPaste={(event) => {
							if (noAttachments || blocked) return;
							const items = Array.from(event.clipboardData?.items ?? []);
							const pastedImages = items
								.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
								.map((item) => item.getAsFile())
								.filter((file): file is File => file !== null);
							if (pastedImages.length > 0) {
								event.preventDefault();
								appendFiles(pastedImages);
							}
						}}
						className="min-h-16 px-4 pt-3 text-sm"
						disabled={blocked}
						onKeyDown={(event) => {
							if (
								event.key === "Enter" &&
								!event.shiftKey &&
								!event.nativeEvent.isComposing &&
								busy &&
								!text.trim() &&
								attachments.length === 0 &&
								!blocked &&
								effectiveConnected
							) {
								event.preventDefault();
								onAbort();
							}
						}}
					/>
				</PromptInputBody>
				<PromptInputFooter className="clearlooks-chrome border-border/75 flex-nowrap gap-1.5 border-t px-2 py-1.5">
					<PromptInputTools className="min-w-0 flex-1 flex-wrap gap-1 sm:flex-nowrap">
						<label
							className={`clearlooks-btn text-foreground inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 px-2 text-xs font-medium ${blocked || noAttachments ? "pointer-events-none opacity-50" : ""}`}
							aria-label="添加附件"
							title={noAttachments ? "当前会话未开启附件能力" : "添加附件（支持粘贴图片与拖拽）"}
						>
							<PaperclipIcon className="size-3.5" />
							<span className="hidden sm:inline">附件</span>
							<input
								type="file"
								className="hidden"
								disabled={blocked || noAttachments}
								multiple
								accept="image/png,image/jpeg,image/gif,image/webp,text/*,application/json,application/ld+json,application/xml,application/yaml,application/x-yaml,application/javascript"
								onChange={(event) => {
									const files = Array.from(event.target.files ?? []);
									appendFiles(files);
									event.target.value = "";
								}}
							/>
						</label>
						{!hideModelControls && (
							<ModelControlsBar
								modelKey={modelKey}
								models={models}
								thinkingLevel={thinkingLevel}
								thinkingLevels={levels}
								modes={modes}
								disabled={blocked}
								connection={connection}
								busy={busy}
								cwd={cwd}
								candidateCwds={candidateCwds}
								onModel={onModel}
								onThinking={onThinking}
								onMode={onMode}
								onMoveDirectory={onMoveDirectory}
							/>
						)}
					</PromptInputTools>
					<PromptInputTools className="ml-auto flex-none items-center gap-1.5 [order:4]">
						{(() => {
							const hasContent = Boolean(text.trim() || attachments.length);
							const action = resolveComposerSubmit({
								working: Boolean(streaming || working),
								hasContent,
							});
							if (busy && hasContent) {
								const disabledSlice = blocked || !effectiveConnected;
								return (
									<div
										role="group"
										aria-label="中途插入模式"
										data-slot="composer-trislice"
										className="clearlooks-trislice"
									>
										<button
											type="button"
											data-slice="left"
											data-mode="interrupt"
											data-tone="red"
											disabled={disabledSlice}
											onClick={() => void sendWithAttachments(text, "interrupt")}
											title="打断：立即中止当前生成并发送此消息"
											className="clearlooks-trislice-slice bot-surface"
										>
											<span className="inline-flex items-center gap-1">
												<ZapIcon className="size-3 shrink-0" />
												<span>打断</span>
											</span>
										</button>
										<button
											type="button"
											data-slice="center"
											data-mode="steer"
											data-tone="orange"
											data-default="true"
											disabled={disabledSlice}
											onClick={() => void sendWithAttachments(text, "steer")}
											title="择机：在下一步边界平滑插入对话流（Enter 默认）"
											className="clearlooks-trislice-slice bot-surface"
										>
											<span className="inline-flex items-center gap-1">
												<CornerDownRightIcon className="size-3 shrink-0" />
												<span>择机</span>
											</span>
										</button>
										<button
											type="button"
											data-slice="right"
											data-mode="followUp"
											data-tone="yellow"
											disabled={disabledSlice}
											onClick={() => void sendWithAttachments(text, "followUp")}
											title="排队：等待当前回复完整结束后再执行"
											className="clearlooks-trislice-slice bot-surface"
										>
											<span className="inline-flex items-center gap-1">
												<ListEndIcon className="size-3 shrink-0" />
												<span>排队</span>
											</span>
										</button>
										<span aria-hidden="true" data-slash="1" className="clearlooks-trislice-slash" />
										<span aria-hidden="true" data-slash="2" className="clearlooks-trislice-slash" />
									</div>
								);
							}
							if (action === "stop") {
								return (
									<Tooltip>
										<TooltipTrigger asChild>
											<button
												type="button"
												data-tone="red"
												disabled={blocked || !effectiveConnected}
												className="clearlooks-btn bot-surface inline-flex size-8 items-center justify-center disabled:opacity-45"
												aria-label="停止生成"
												title="停止生成"
												onClick={onAbort}
											>
												<CircleStopIcon className="size-4" />
											</button>
										</TooltipTrigger>
										<TooltipContent>停止生成（Enter）</TooltipContent>
									</Tooltip>
								);
							}
							return (
								<Tooltip>
									<TooltipTrigger asChild>
										<button
											type="submit"
											data-primary="true"
											className="clearlooks-btn inline-flex size-8 items-center justify-center disabled:opacity-45"
											disabled={blocked || !effectiveConnected || action === "disabled"}
											aria-label="发送"
											title="发送（Enter）"
										>
											<SendIcon className="size-3.5" />
										</button>
									</TooltipTrigger>
									<TooltipContent>发送（Enter）</TooltipContent>
								</Tooltip>
							);
						})()}
					</PromptInputTools>
				</PromptInputFooter>
			</PromptInput>
			{(() => {
				const hints = [
					noAttachments ? "当前会话未开启附件能力" : null,
					capabilities?.canSlashCommands === false
						? "当前会话不支持斜杠命令、! 与 $ 终端命令"
						: null,
				].filter(Boolean);
				if (!hints.length) return null;
				return (
					<p className="text-muted-foreground mt-1 px-1 text-[10px]">
						<SparklesIcon className="mr-1 inline size-3" />
						{hints.join("；")}
					</p>
				);
			})()}
		</div>
	);
}

function composerPropsEqual(a: ComposerProps, b: ComposerProps) {
	return (
		a.draft.rev === b.draft.rev &&
		a.draft.text === b.draft.text &&
		a.draft.origin === b.draft.origin &&
		a.modelKey === b.modelKey &&
		a.models === b.models &&
		a.thinkingLevel === b.thinkingLevel &&
		a.thinkingLevels === b.thinkingLevels &&
		a.modes === b.modes &&
		a.hideModelControls === b.hideModelControls &&
		a.streaming === b.streaming &&
		a.working === b.working &&
		a.disabled === b.disabled &&
		a.connected === b.connected &&
		a.connection === b.connection &&
		a.hasPendingInteraction === b.hasPendingInteraction &&
		a.hasError === b.hasError &&
		a.capabilities === b.capabilities &&
		a.queue === b.queue &&
		a.completion === b.completion &&
		a.cwd === b.cwd &&
		a.candidateCwds === b.candidateCwds &&
		a.onKeys === b.onKeys &&
		a.onDraft === b.onDraft &&
		a.onSubmit === b.onSubmit &&
		a.onAbort === b.onAbort &&
		a.onModel === b.onModel &&
		a.onThinking === b.onThinking &&
		a.onMode === b.onMode &&
		a.onMoveDirectory === b.onMoveDirectory
	);
}

export const ComposerDock = memo(function ComposerDock(props: ComposerProps) {
	const effectiveConnection: ConnectionState =
		props.connection ?? (props.connected === false ? "offline" : "connected");
	const connectionNotice = describeConnectionNotice(effectiveConnection);
	const blocked =
		props.disabled ||
		props.capabilities?.canCompose === false ||
		connectionNotice?.blocksSend === true;
	const hasQueue = (props.queue.steering.length + props.queue.followUp.length) > 0;
	const dockTone = resolveComposerTone({
		connected: props.connected,
		connection: effectiveConnection,
		disabled: props.disabled,
		busy: Boolean(props.streaming || props.working),
		hasPendingInteraction: Boolean(props.hasPendingInteraction),
		hasQueue,
		hasError: Boolean(props.hasError),
	});
	return (
		<div
			data-slot="composer-dock"
			data-tone={dockTone}
			className="clearlooks-chrome bot-bar shrink-0 border-t pt-2 transition-colors"
		>
			{props.disabled ? (
				<div
					data-tone="orange"
					className="clearlooks-subframe bot-surface mx-4 mb-2 flex items-center gap-2 px-3 py-1.5 text-xs"
					role="status"
				>
					<Loader2Icon className="size-3.5 animate-spin" />
					正在启动或连接会话…
				</div>
			) : effectiveConnection === "offline" ? null : connectionNotice ? (
				<div
					data-tone={connectionNotice.tone}
					className="clearlooks-subframe bot-surface mx-4 mb-2 flex items-center gap-2 px-3 py-1.5 text-xs"
					role="status"
				>
					{connectionNotice.text}
				</div>
			) : props.capabilities?.canCompose === false ? (
				<div
					data-tone="red"
					className="clearlooks-subframe bot-surface mx-4 mb-2 flex items-center gap-2 px-3 py-1.5 text-xs"
					role="status"
				>
					当前会话暂不支持发送消息，请在终端会话中继续或确认会话状态。
				</div>
			) : null}
			<PromptInputProvider initialInput={props.draft.text}>
				<ComposerForm {...props} connected={effectiveConnection === "connected"} connection={effectiveConnection} blocked={blocked} />
			</PromptInputProvider>
		</div>
	);
}, composerPropsEqual);

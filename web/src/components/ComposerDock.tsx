import { saveReloadView, type ReloadView } from "../lib/reload-view";
import { usePreferences } from "../hooks/use-preferences";
import { inputSuggestion } from "../lib/input-suggestion";
import { composerEnter, sendKeys } from "../lib/preferences";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	ArrowUpIcon,
	CircleStopIcon,
	CornerDownRightIcon,
	MessageSquarePlusIcon,
	FileTextIcon,
	ListEndIcon,
	Loader2Icon,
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
import { ComposerActions, ModelControlsBar } from "./composer/model-controls";
import { QuotePreviews } from "./QuotePreviews";
import { SelectionQuote } from "./composer/selection-quote";
import { quotedDraft, type Excerpt } from "../lib/quote";
import { PendingQueue, type QueueAction } from "./composer/PendingQueue";
import { TodoInline } from "./TodoInline";
import type { ProgressTarget } from "../lib/turn-progress";
import { CompletionMenu } from "./composer/overlays";
import type { CompletionState, DraftState, ModelRef, WebState } from "../protocol/types";
import type { ConnectionState } from "../protocol/client";
import type { InstanceCapabilities } from "../lib/instance-capabilities";
import {
	DELIVERY_LABELS,
	DELIVERY_MODES,
	type ComposerDeliveryMode,
	describeConnectionNotice,
	describeSubmitError,
	isCompletionMenuVisible,
	slashCommandDraft,
	resolveComposerPlaceholder,
	resolveComposerSubmit,
	resolveComposerBlockedReason,
	resolveComposerDeliveryChoice,
} from "../lib/composer-action";
import { modelArgument, modelCompletion } from "../lib/model-completion";
import { resolveComposerTone } from "../lib/botanical-tone";
import { formatBytes } from "../lib/format-bytes";

export type SubmitMode = "default" | ComposerDeliveryMode;

const deliveryOptions = {
	interrupt: { icon: ZapIcon, hint: "停止当前运行并立即发送" },
	steer: { icon: CornerDownRightIcon, hint: "尽快介入，可能跳过尚未执行的工具" },
	aside: { icon: MessageSquarePlusIcon, hint: "在下一步插入，保留当前工具调用" },
	followUp: { icon: ListEndIcon, hint: "等当前运行结束后再发送" },
};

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
	reloadSessionId?: string;
	takeReloadDraft?: (id: string) => ReloadView["draft"];
	draft: DraftState;
	models: ModelRef[];
	modelsFiltered?: boolean;
	modelKey: string;
	thinkingLevel: string | null;
	thinkingLevels: string[];
	modes: WebState["modes"];
	streaming: boolean;
	working: string | null;
	progressText?: string;
	progressTarget?: ProgressTarget;
	onShowSteps?: () => void;
	todoPhases?: WebState["todoPhases"];
	disabled: boolean;
	loadingLabel?: string;
	connected?: boolean;
	connection?: ConnectionState;
	hasPendingInteraction?: boolean;
	hasError?: boolean;
	capabilities: InstanceCapabilities | null;
	queue: WebState["queue"];
	onChangeQueue?: QueueAction;
	prediction?: string | null;
	onPredict?: () => void;
	completion: CompletionState;
	history?: string[];
	busy?: boolean;
	onResumeForSelection?: () => Promise<void>;
	hideModelControls?: boolean;
	onKeys: (data: string) => void;
	editedSessionId?: string;
	rememberEdit?: (id: string, text: string) => void;
	onDraft: (text: string) => void;
	onSubmit: (
		text: string,
		mode?: SubmitMode,
		attachments?: { name: string; mimeType: string; data: string }[],
	) => Promise<void>;
	onAbort: () => void;
	onRefreshModels?: () => void;
	onModel: (provider: string, modelId: string) => void;
	onThinking: (level: string) => void;
	onMode: (mode: "plan" | "vibe", action: "enter" | "exit") => void;
};

function ComposerForm({
	reloadSessionId, takeReloadDraft,
	draft,
	models,
	modelsFiltered,
	modelKey,
	thinkingLevel,
	thinkingLevels,
	modes,
	streaming,
	working, progressText, progressTarget, onShowSteps, todoPhases,
	capabilities,
	queue,
	onChangeQueue,
	connected,
	connection,
	blocked: unavailable, allowOffline,
	onResumeForSelection,
	prediction,
	onPredict,
	hasPendingInteraction,
	completion: nativeCompletion,
	history,
	hideModelControls,
	onKeys,
	editedSessionId, rememberEdit,
	onDraft,
	onSubmit,
	onAbort,
	onRefreshModels,
	onModel,
	onThinking,
	onMode,
}: Omit<ComposerProps, "disabled"> & { blocked: boolean; allowOffline: boolean }) {
	const controller = usePromptInputController();
	const preferences = usePreferences();
	const shortcut = sendKeys[preferences.sendKey];
	const resumeOnSend = Boolean(onResumeForSelection);
	const wasPreview = useRef(resumeOnSend);
	const resuming = useRef(false);
	const [sending, setSending] = useState(false);
	const blocked = unavailable || sending;
	const [composing, setComposing] = useState(false);
	const [excerpts, setExcerpts] = useState<Excerpt[]>([]);
	const quoteId = useRef(0);
	const [attachments, setAttachments] = useState<File[]>([]);
	const [attachmentError, setAttachmentError] = useState("");
	const [dragging, setDragging] = useState(false);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const attachmentPicker = useRef<HTMLInputElement>(null);
	const dragDepthRef = useRef(0);
	const syncedRev = useRef<number | null>(null);
	const userEdited = useRef(false);
	const onDraftRef = useRef(onDraft);
	onDraftRef.current = onDraft;
	const text = controller.textInput.value;
	const draftText = useMemo(() => quotedDraft(excerpts, text), [excerpts, text]);
	const allowModelCommand = !excerpts.length && !resumeOnSend && !hideModelControls && capabilities?.canSlashCommands !== false;
	const editingModel = allowModelCommand && modelArgument(text) !== null;
	useEffect(() => {
		if (editingModel && !blocked) onRefreshModels?.();
	}, [editingModel, blocked, onRefreshModels]);

	const suggestions = useMemo(() => editingModel ? modelCompletion(text, models, modelsFiltered) : null, [editingModel, text, models, modelsFiltered]);
	const [selection, setSelection] = useState<{ text: string; index: number } | null>(null);
	const selected = selection?.text === text ? selection.index : 0;
	const completion = excerpts.length && nativeCompletion.open
		? { ...nativeCompletion, open: false }
		: suggestions
			? { ...suggestions, open: suggestions.open && selected >= 0, selectedIndex: Math.min(selected, suggestions.items.length - 1) }
			: nativeCompletion;
	const completionRef = useRef(completion);
	completionRef.current = completion;
	const onKeysRef = useRef(onKeys);
	onKeysRef.current = onKeys;

	useEffect(() => {
		const el = inputRef.current;
		if (!el) return;
		const handler = (event: KeyboardEvent) => {
			const current = completionRef.current;
			if (event.isComposing || event.keyCode === 229 || composing || !isCompletionMenuVisible(current, controller.textInput.value)) return;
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
			if (suggestions) {
				const n = current.items.length;
				if (event.key === "Escape") setSelection({ text, index: -1 });
				else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
					const delta = event.key === "ArrowDown" ? 1 : -1;
					setSelection({ text, index: (current.selectedIndex + delta + n) % n });
				} else pickCompletion(current.selectedIndex);
				return;
			}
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
		const el = inputRef.current;
		if (!el) return;
		const apply = (next: string) => {
			historyApplied.current = next;
			controller.textInput.setInput(next);
			requestAnimationFrame(() => {
				const target = inputRef.current;
				if (!target) return;
				target.setSelectionRange(next.length, next.length);
			});
		};
		const handler = (event: KeyboardEvent) => {
			if (resuming.current || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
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
		const promoted = wasPreview.current && !resumeOnSend;
		wasPreview.current = resumeOnSend;
		if (promoted && draftText && !resuming.current) {
			// Keep the local editor (including separate quotes) across the live snapshot.
			syncedRev.current = draft.rev;
			userEdited.current = true;
			return;
		}
		if (draft.rev === syncedRev.current) return;
		syncedRev.current = draft.rev;
		// The first live snapshot can contain an empty terminal draft.
		if (resuming.current || draft.origin === "web") return;
		if (!excerpts.length && draft.text === "" && controller.textInput.value.startsWith("/")) return;
		if (draftText !== draft.text) {
			// A replacement from the terminal is already a complete, editable draft.
			if (excerpts.length) setExcerpts([]);
			userEdited.current = false;
			controller.textInput.setInput(draft.text);
		}
	}, [controller, draft.rev, draft.origin, draft.text, draftText, excerpts, resumeOnSend]);

	// Snapshot local edits before the network debounce or a disconnect unmounts the editor.
	useLayoutEffect(() => {
		if (userEdited.current && editedSessionId) rememberEdit?.(editedSessionId, draftText);
	}, [draftText, editedSessionId, rememberEdit]);

	useEffect(() => {
		if (!userEdited.current || sending || !connected) return;
		const closingSlash = completionRef.current.open && text === "";
		if (composing || (!closingSlash && draftText === draft.text)) return;
		const timer = setTimeout(() => {
			userEdited.current = false;
			onDraftRef.current(draftText);
		}, 80);
		return () => clearTimeout(timer);
	}, [composing, text, draftText, draft.text, sending, resumeOnSend, connected]);

	// Capture on navigation, including edits still inside the draft debounce.
	useEffect(() => {
		if (!reloadSessionId) return;
		const remember = () => {
			const local = !sending && (draftText !== draft.text || (resumeOnSend && draftText !== ""));
			saveReloadView({ id: reloadSessionId, draft: local ? { text: draftText, base: draft.text } : undefined });
		};
		window.addEventListener("pagehide", remember);
		return () => window.removeEventListener("pagehide", remember);
	}, [reloadSessionId, sending, draftText, draft.text, resumeOnSend]);

	useEffect(() => {
		if (!reloadSessionId) return;
		const copy = takeReloadDraft?.(reloadSessionId);
		if (!copy || (draft.text !== copy.base && !(resumeOnSend && !draft.text))) return;
		controller.textInput.setInput(copy.text);
		onDraftRef.current(copy.text);
	}, [reloadSessionId, takeReloadDraft, draft.text, resumeOnSend, controller]);

	const changeQuotes = (next: Excerpt[]) => {
		userEdited.current = false;
		setExcerpts(next);
		onDraft(quotedDraft(next, text));
		inputRef.current?.focus({ preventScroll: true });
	};

	const pickCompletion = (index: number) => {
		const item = completion.items[index];
		if (blocked || composing || !item || item.disabled) return;
		inputRef.current?.focus({ preventScroll: true });
		const next = suggestions
			? text.slice(0, text.length - suggestions.prefix.length) + item.value
			: slashCommandDraft(text, item.value);
		if (next !== null) {
			// Pick by value, independent of terminal selection and network latency.
			userEdited.current = false;
			setSelection(null);
			controller.textInput.setInput(next);
			onDraft(next);
			requestAnimationFrame(() => {
				const input = inputRef.current;
				if (input?.value === next && input.selectionStart === input.selectionEnd) {
					input.setSelectionRange(next.length, next.length);
				}
			});
			return;
		}
		// For provider-specific completions Tab accepts, whereas Enter can run a command.
		const delta = index - Math.max(0, completion.selectedIndex);
		for (let i = 0; i < Math.abs(delta); i++) onKeys(delta > 0 ? "\u001b[B" : "\u001b[A");
		onKeys("\t");
	};

	const busy = Boolean(streaming || working);
	const hasContent = Boolean(draftText.trim() || attachments.length);
	const action = resolveComposerSubmit({ working: busy, hasContent, preferences });
	const stopHint = hasContent ? "停止生成，保留草稿和附件" : preferences.emptyStop ? "停止生成（Enter）" : "停止生成";
	const noAttachments = capabilities?.canAttachments === false;
	const effectiveConnected =
		connection !== undefined ? connection === "connected" : connected === true;
	const dragActive = dragging && !blocked && !noAttachments;
	const [dismissed, setDismissed] = useState<string | null>(null);
	useEffect(() => setDismissed(null), [prediction]);
	const readyForPrediction =
		!blocked && !busy && !composing && effectiveConnected && !hasPendingInteraction &&
		!excerpts.length && !attachments.length && !dragging && !completion.open &&
		!queue.steering.length && !queue.followUp.length;
	const requestPrediction = readyForPrediction && !prediction && !text && !draft.text ? onPredict : undefined;
	useEffect(() => {
		if (!requestPrediction) return;
		let timer: number | undefined;
		const schedule = () => {
			window.clearTimeout(timer);
			if (!document.hidden) timer = window.setTimeout(requestPrediction, 800);
		};
		schedule();
		document.addEventListener("visibilitychange", schedule);
		return () => {
			window.clearTimeout(timer);
			document.removeEventListener("visibilitychange", schedule);
		};
	}, [requestPrediction]);
	const offer = typeof prediction === "string" && prediction !== dismissed && readyForPrediction &&
		!text && !draft.text ? inputSuggestion(prediction) : null;

	const acceptPrediction = () => {
		const area = inputRef.current;
		if (!offer || !area || area.value !== text) return;
		userEdited.current = false;
		setDismissed(offer);
		controller.textInput.setInput(offer);
		onDraft(offer);
		area.focus({ preventScroll: true });
		requestAnimationFrame(() => {
			if (area.value === offer) area.setSelectionRange(offer.length, offer.length);
		});
	};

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
		const clean = quotedDraft(excerpts, value).trim();
		const delivery = resolveComposerDeliveryChoice({ working: busy, hasContent: Boolean(clean || attachments.length), connected: effectiveConnected });
		if (delivery.kind === "rejected") {
			setAttachmentError(delivery.reason);
			return;
		}
		const blockedReason = resolveComposerBlockedReason({ connected: effectiveConnected });
		if (blockedReason) {
			setAttachmentError(blockedReason);
			return;
		}
		if (!clean && !attachments.length) {
			if (action === "stop") onAbort();
			return;
		}
		if (capabilities?.canSlashCommands === false && /^[\s]*[/!$]/.test(clean)) {
			setAttachmentError("当前会话不支持以 /、! 或 $ 开头的斜杠命令与终端命令，请直接输入消息。");
			return;
		}
		if (noAttachments && attachments.length) {
			setAttachmentError("当前会话未开启附件能力，请先移除附件后再发送。");
			return;
		}
		// Keep the guard across the preview → live snapshot until the send is acknowledged.
		if (resuming.current) throw new Error("消息正在发送");
		if (resumeOnSend) {
			resuming.current = true;
			setSending(true);
			setAttachmentError("");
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
			const effectiveMode = mode === "default" && busy ? preferences.delivery : mode;
			await onSubmit(clean, effectiveMode, encoded);
			if (excerpts.length) {
				// Keep any excerpts added while the server was acknowledging this send.
				userEdited.current = true;
				setExcerpts(current => current.filter(item => !excerpts.includes(item)));
			}
			setAttachments((current) => current.filter((file) => !submittedFiles.includes(file)));
			setAttachmentError("");
			if (effectiveMode !== "default" && inputRef.current?.value === value) {
				controller.textInput.clear();
			}
		} catch (error) {
			const submitError = describeSubmitError(error);
			setAttachmentError(
				submitError.kind === "unconfirmed" ? `${submitError.text} 附件已保留。` : submitError.text,
			);
			throw error;
		} finally {
			if (resumeOnSend) {
				resuming.current = false;
				setSending(false);
			}
		}
	};

	return (
		<div
			data-slot="composer-content"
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
				if (event.defaultPrevented || noAttachments || blocked) return;
				const files = Array.from(event.dataTransfer?.files ?? []);
				if (files.length > 0) {
					event.preventDefault();
					appendFiles(files);
				}
			}}
		>
			{effectiveConnected && (progressText || (!unavailable && (sending || working))) && (
				<div role="status" data-slot="turn-progress" className="text-muted-foreground mb-1.5 flex items-center gap-2 text-xs">
					{progressTarget === "interaction" ? <MessageSquarePlusIcon className="size-3 shrink-0" /> :
						<Loader2Icon className="text-brand size-3 shrink-0 animate-spin" />}
					{progressTarget ? <button type="button" className="min-w-0 truncate text-left hover:underline focus-visible:underline"
						onClick={progressTarget === "steps" ? onShowSteps : () => {
							const card = document.querySelector<HTMLElement>('[data-slot="interaction-card"]');
							card?.scrollIntoView({ block: "nearest" });
							card?.querySelector<HTMLElement>("button:not(:disabled), input:not(:disabled), textarea:not(:disabled)")?.focus({ preventScroll: true });
						}}>{progressText}</button> :
						<span className="min-w-0 truncate">{progressText || (sending ? "正在发送…" : working)}</span>}
					{todoPhases && <TodoInline inline phases={todoPhases} />}
				</div>
			)}
			{!blocked && (
				<SelectionQuote
					inputRef={inputRef}
					onQuote={text => changeQuotes([...excerpts, { id: ++quoteId.current, text }])}
				/>
			)}
			<PendingQueue queue={queue} change={effectiveConnected && !unavailable ? onChangeQueue : undefined} />
			<CompletionMenu completion={completion} text={text} onPick={pickCompletion} />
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
				{excerpts.length > 0 && (
					<QuotePreviews excerpts={excerpts} onRemove={index => changeQuotes(excerpts.filter((_, i) => i !== index))} />
				)}
				<PromptInputBody>
					<PromptInputTextarea
						ref={inputRef}
						aria-label="输入消息"
						data-omp-completion="1"
						data-prediction={offer ? "true" : undefined}
						aria-description={offer ? "输入建议：" + offer + "。按 Tab 填入，按 Esc 忽略。" : undefined}
						placeholder={
							offer ?? resolveComposerPlaceholder({
								working: busy,
								canAttachments: !noAttachments,
								preferences,
								connection,
							})
						}
						onChange={(event) => {
							if (prediction && event.currentTarget.value) setDismissed(prediction);
							setSelection(null);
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
						disabled={unavailable && !(allowOffline && editedSessionId)}
						readOnly={sending}
						onKeyDown={(event) => {
							if (sending) {
								if (event.key === "Enter") event.preventDefault();
								return;
							}
							if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return;
							if (offer && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
								const area = event.currentTarget;
								const atEnd = area.selectionStart === text.length && area.selectionEnd === text.length;
								if (event.key === "Escape" || (atEnd && (event.key === "Tab" || event.key === "ArrowRight"))) {
									event.preventDefault();
									event.stopPropagation();
									if (event.key === "Escape") setDismissed(offer);
									else acceptPrediction();
									return;
								}
							}
							const intent = composerEnter(event.nativeEvent, preferences, !hasContent, busy);
							if (intent === "native") return;
							event.preventDefault();
							if (intent === "stop" && !blocked && effectiveConnected) onAbort();
							if (intent === "newline") {
								const area = event.currentTarget;
								area.setRangeText("\n", area.selectionStart, area.selectionEnd, "end");
								userEdited.current = true;
								controller.textInput.setInput(area.value);
							}
						}}
					/>
					{offer && (
						<div data-slot="composer-prediction" className="absolute top-2.5 right-3 flex items-center gap-1 text-xs text-muted-foreground">
							<button type="button" title="填入建议（Tab）" aria-label={`填入建议：${offer}`}
								className="rounded border px-1.5 py-0.5 hover:bg-muted hover:text-foreground pointer-coarse:min-h-8"
								onMouseDown={event => event.preventDefault()} onClick={acceptPrediction}>
								<kbd className="hidden sm:inline pointer-coarse:sm:hidden">Tab</kbd>
								<span className="sm:hidden pointer-coarse:sm:inline">填入</span>
							</button>
							<button type="button" aria-label="忽略输入建议" title="忽略输入建议（Esc）"
								className="grid size-7 place-items-center rounded-md hover:bg-muted hover:text-foreground pointer-coarse:size-8"
								onMouseDown={event => event.preventDefault()} onClick={() => setDismissed(offer)}>
								<XIcon className="size-3.5" />
							</button>
						</div>
					)}
				</PromptInputBody>
				<PromptInputFooter className="clearlooks-chrome border-border/75 flex-nowrap gap-1.5 border-t px-2 py-1.5">
					<PromptInputTools data-slot="composer-actions" className="min-w-0 flex-1 flex-wrap gap-1 sm:flex-nowrap">
						<ComposerActions modes={hideModelControls || resumeOnSend ? undefined : modes} disabled={blocked}
							noAttachments={noAttachments} onAttach={() => attachmentPicker.current?.click()} onMode={onMode} />
						<input
							ref={attachmentPicker}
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
						{!hideModelControls && (
							<ModelControlsBar
								modelKey={modelKey}
								models={models}
								modelsFiltered={modelsFiltered}
								thinkingLevel={thinkingLevel}
								thinkingLevels={thinkingLevels}
								disabled={blocked}
								onResume={onResumeForSelection}
								onRefreshModels={onRefreshModels}
								onModel={onModel}
								onThinking={onThinking}
							/>
						)}
					</PromptInputTools>
					<PromptInputTools data-slot="submit-actions" className="ml-auto flex-none items-center gap-1.5 [order:4]">
						{busy && (
							<Tooltip>
								<TooltipTrigger asChild>
									<button
										type="button"
										data-tone="red"
										disabled={blocked || !effectiveConnected}
										className="clearlooks-btn bot-surface inline-flex size-8 items-center justify-center disabled:opacity-45"
										aria-label="停止生成"
										title={stopHint}
										onClick={onAbort}
									>
										<CircleStopIcon className="size-4" />
									</button>
								</TooltipTrigger>
								<TooltipContent>{stopHint}</TooltipContent>
							</Tooltip>
						)}
						{busy && hasContent && (
							<div role="group" aria-label="中途插入模式" data-slot="composer-delivery">
								{DELIVERY_MODES.map((mode) => {
									const { icon: Icon, hint } = deliveryOptions[mode];
									const label = DELIVERY_LABELS[mode];
									return (
										<button
											key={mode}
											type="button"
											data-mode={mode}
											data-default={mode === action || undefined}
											disabled={blocked || !effectiveConnected}
											onClick={() => void sendWithAttachments(text, mode)}
											title={label + "：" + hint + (mode === action ? `（${shortcut}）` : "")}
										>
											<Icon className="size-3.5" />
											{label}
										</button>
									);
								})}
							</div>
						)}
						{!busy && (
							<Tooltip>
								<TooltipTrigger asChild>
									<button
										type="submit"
										data-primary="true"
										className="clearlooks-btn inline-flex size-8 items-center justify-center disabled:opacity-45"
										disabled={blocked || !effectiveConnected || action === "disabled"}
										aria-label="发送"
										title={`发送（${shortcut}）`}
									>
										<ArrowUpIcon className="size-4" />
									</button>
								</TooltipTrigger>
								<TooltipContent>{`发送（${shortcut}）`}</TooltipContent>
							</Tooltip>
						)}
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
		a.reloadSessionId === b.reloadSessionId && a.takeReloadDraft === b.takeReloadDraft &&
		a.draft.rev === b.draft.rev &&
		a.draft.text === b.draft.text &&
		a.draft.origin === b.draft.origin &&
		a.modelKey === b.modelKey &&
		a.models === b.models &&
		a.modelsFiltered === b.modelsFiltered &&
		a.thinkingLevel === b.thinkingLevel &&
		a.thinkingLevels === b.thinkingLevels &&
		a.modes === b.modes &&
		a.onResumeForSelection === b.onResumeForSelection &&
		a.hideModelControls === b.hideModelControls &&
		a.streaming === b.streaming &&
		a.working === b.working &&
		a.progressText === b.progressText && a.progressTarget === b.progressTarget &&
		a.onShowSteps === b.onShowSteps && a.todoPhases === b.todoPhases &&
		a.disabled === b.disabled && a.loadingLabel === b.loadingLabel &&
		a.connected === b.connected &&
		a.connection === b.connection &&
		a.hasPendingInteraction === b.hasPendingInteraction &&
		a.hasError === b.hasError &&
		a.capabilities === b.capabilities &&
		a.queue === b.queue &&
		a.onChangeQueue === b.onChangeQueue &&
		a.prediction === b.prediction &&
		a.onPredict === b.onPredict &&
		a.completion === b.completion &&
		a.onKeys === b.onKeys &&
		a.editedSessionId === b.editedSessionId && a.rememberEdit === b.rememberEdit &&
		a.onDraft === b.onDraft &&
		a.onSubmit === b.onSubmit &&
		a.onAbort === b.onAbort &&
		a.onRefreshModels === b.onRefreshModels &&
		a.onModel === b.onModel &&
		a.onThinking === b.onThinking &&
		a.onMode === b.onMode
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
					<span className="min-w-0 truncate">{props.loadingLabel ?? "正在启动或连接会话…"}</span>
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
				<ComposerForm {...props} connected={effectiveConnection === "connected"} connection={effectiveConnection} blocked={blocked}
					allowOffline={!props.disabled && props.capabilities?.canCompose !== false &&
						(effectiveConnection === "offline" || effectiveConnection === "reconnecting")} />
			</PromptInputProvider>
		</div>
	);
}, composerPropsEqual);

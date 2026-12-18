import { useCallback, useEffect, useRef, useState } from "react";
import type { InteractionError, InteractionRequest } from "../protocol/types";
import type { ConnectionState } from "../protocol/client";
import { AskDialogCard } from "./interaction/ask-dialog";
import { FormDialogCard } from "./interaction/form-dialog";
import { KIND_LABEL, KindIcon, titleOf, type Respond } from "./interaction/shared";
import { describeClientError } from "../lib/shell-view";
import {
	ApproveCard,
	ConfirmCard,
	DialogFooter,
	EditorCard,
	InputCard,
	PlanReviewCard,
	SelectCard,
} from "./interaction/typed-dialogs";

function InteractionBody({
	item,
	error,
	onRespond,
}: {
	item: InteractionRequest;
	error?: InteractionError;
	onRespond: Respond;
}) {
	switch (item.kind) {
		case "formDialog":
			return <FormDialogCard item={item} error={error} onRespond={onRespond} />;
		case "askDialog":
			return <AskDialogCard item={item} onRespond={onRespond} />;
		case "approve":
			return <ApproveCard item={item} onRespond={onRespond} />;
		case "plan_review":
			return <PlanReviewCard item={item} onRespond={onRespond} />;
		case "select":
			return <SelectCard item={item} onRespond={onRespond} />;
		case "confirm":
			return <ConfirmCard item={item} onRespond={onRespond} />;
		case "input":
			return <InputCard item={item} onRespond={onRespond} />;
		case "editor":
			return <EditorCard item={item} onRespond={onRespond} />;
		default:
			return (
				<div className="space-y-2">
					<p className="text-muted-foreground text-sm">
						当前网页暂不支持直接填写此类交互，请在终端会话中完成。
					</p>
					<details className="text-muted-foreground text-xs">
						<summary className="cursor-pointer">调试信息（原始参数）</summary>
						<pre className="tool-terminal clearlooks-well mt-2 max-h-40 overflow-auto p-2.5 font-mono text-xs whitespace-pre-wrap">
							{JSON.stringify(item.payload, null, 2)}
						</pre>
					</details>
					<DialogFooter item={item} onRespond={onRespond} />
				</div>
			);
	}
}

/** 对话流尾的内联等待卡：agent等待输入时居流尾常显，不用浮动坞。 */
export function InteractionInline({
	items,
	errors,
	onRespond,
	connected,
	connection,
}: {
	items: InteractionRequest[];
	errors: Record<string, InteractionError>;
	onRespond: Respond;
	connected?: boolean;
	connection?: ConnectionState;
}) {
	const [pendingIds, setPendingIds] = useState<Record<string, true>>({});
	const pendingRef = useRef<Set<string>>(new Set());
	const pendingErrorsRef = useRef<Map<string, InteractionError | undefined>>(new Map());
	const disconnected =
		connection === "offline" ||
		connection === "unauthorized" ||
		(connection === undefined && connected === false);
	const blocked =
		connection !== undefined ? connection !== "connected" : connected === false;
	const blockedRef = useRef(blocked);
	blockedRef.current = blocked;
	const errorsRef = useRef(errors);
	errorsRef.current = errors;

	const releasePending = useCallback((id: string) => {
		pendingErrorsRef.current.delete(id);
		if (!pendingRef.current.delete(id)) return;
		setPendingIds((current) => {
			if (!current[id]) return current;
			const next = { ...current };
			delete next[id];
			return next;
		});
	}, []);

	// A submitted answer stays locked until the card leaves, a fresh server
	// error arrives (retryable), or the socket drops (retry after reconnect).
	useEffect(() => {
		for (const id of Array.from(pendingRef.current)) {
			const stillOpen = items.some((item) => item.id === id);
			const baseline = pendingErrorsRef.current.get(id);
			if (!stillOpen || errors[id] !== baseline || blocked) {
				releasePending(id);
			}
		}
	}, [items, errors, blocked, releasePending]);

	const respondOnce = useCallback(
		(requestId: string, payload: Record<string, unknown>) => {
			if (blockedRef.current || pendingRef.current.has(requestId)) return;
			pendingRef.current.add(requestId);
			pendingErrorsRef.current.set(requestId, errorsRef.current[requestId]);
			setPendingIds((current) =>
				current[requestId] ? current : { ...current, [requestId]: true },
			);
			onRespond(requestId, payload);
		},
		[onRespond],
	);

	if (!items.length) return null;
	return (
		<div className="mx-auto w-full max-w-[var(--chat-max-w)] space-y-2 px-4 pb-2">
			{items.map((item) => {
				const error = errors[item.id];
				const baseline = pendingErrorsRef.current.get(item.id);
				const pending =
					!blocked &&
					pendingIds[item.id] === true &&
					error === baseline;
				const visibleError = pending ? undefined : error;
				const controlsDisabled = blocked || pending;
				const tone = visibleError || disconnected ? "red" : "orange";
				const statusText = pending
					? "提交中…"
					: connection === "connecting"
						? "正在连接 · 待连接就绪后作答"
						: connection === "reconnecting"
							? "重连中 · 待重连后作答"
							: disconnected
								? "未连接 · 待重连后作答"
								: "等待你的回答";
				return (
					<section
						key={item.id}
						data-tone={tone}
						data-submitting={pending ? "true" : undefined}
						aria-busy={pending || undefined}
						className="clearlooks-frame overflow-hidden border-[var(--bot-orange-border)] data-[tone=red]:border-[var(--bot-red-border)]"
						aria-label="等待你的回答"
					>
						<div
							data-tone={tone}
							className="clearlooks-bar bot-surface flex items-center gap-2 border-b px-3 py-2 text-xs"
						>
							<KindIcon kind={item.kind} />
							<span className="font-medium">{KIND_LABEL[item.kind] ?? item.kind}</span>
							<span className="truncate opacity-80">{titleOf(item)}</span>
							<span className="tool-chip ml-auto shrink-0" aria-live="polite">
								{statusText}
							</span>
						</div>
						<div className="clearlooks-well p-3">
							<fieldset
								disabled={controlsDisabled}
								aria-busy={pending || undefined}
								data-blocked={blocked ? "true" : undefined}
								data-submitting={pending ? "true" : undefined}
								className="m-0 min-w-0 border-0 p-0 [&_button:disabled]:cursor-not-allowed [&_button:disabled]:opacity-50 [&_input:disabled]:opacity-55 [&_select:disabled]:opacity-55 [&_textarea:disabled]:opacity-55"
							>
								{visibleError && item.kind !== "formDialog" && (
									<p
										data-tone="red"
										className="clearlooks-subframe bot-surface mb-2 px-3 py-1.5 text-xs"
									>
										{describeClientError(
											visibleError.code,
											visibleError.message,
										) || "交互提交失败，请重试。"}
									</p>
								)}
								<InteractionBody
									item={item}
									error={visibleError}
									onRespond={respondOnce}
								/>
							</fieldset>
						</div>
					</section>
				);
			})}
		</div>
	);
}

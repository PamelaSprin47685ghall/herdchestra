import type { InteractionError, InteractionRequest } from "../protocol/types";
import type { ConnectionState } from "../protocol/client";
import { AskDialogCard } from "./interaction/ask-dialog";
import { FormDialogCard } from "./interaction/form-dialog";
import { KIND_LABEL, KindIcon, titleOf, type Respond } from "./interaction/shared";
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
						<summary className="cursor-pointer">查看原始参数</summary>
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
	if (!items.length) return null;
	return (
		<div className="mx-auto w-full max-w-[var(--chat-max-w)] space-y-2 px-4 pb-2">
			{items.map((item) => {
				const error = errors[item.id];
				const disconnected =
					connection === "offline" || connection === "unauthorized" || (connection === undefined && connected === false);
				const tone = error || disconnected ? "red" : "orange";
				const statusText =
					connection === "connecting"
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
							<span className="tool-chip ml-auto shrink-0">
								{statusText}
							</span>
						</div>
						<div className="clearlooks-well p-3">
							{error && item.kind !== "formDialog" && (
								<p
									data-tone="red"
									className="clearlooks-subframe bot-surface mb-2 px-3 py-1.5 text-xs"
								>
									{error.message || error.code || "交互提交失败"}
								</p>
							)}
							<InteractionBody item={item} error={error} onRespond={onRespond} />
						</div>
					</section>
				);
			})}
		</div>
	);
}

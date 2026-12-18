import { useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { BadgeCheckIcon } from "lucide-react";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@herd/deer-flow-ui/ui/select";
import { IncremarkMessage } from "../IncremarkMessage";
import { asNumber, asString, isRecord } from "../../protocol/guards";
import { stripAnsi } from "../../protocol/tool-view";
import type { InteractionRequest } from "../../protocol/types";
import {
	normalizeChoices,
	payloadRecord,
	payloadText,
	titleOf,
	type Respond,
} from "./shared";

const fallbackOptions = [
	{ id: "execute", label: "执行", disabled: false },
	{ id: "compact", label: "压缩上下文", disabled: false },
	{ id: "keep", label: "保持现状", disabled: false },
	{ id: "refine", label: "修改意见", disabled: false },
	{ id: "save", label: "保存", disabled: false },
];

export function DialogFooter({
	item,
	onRespond,
	children,
}: {
	item: InteractionRequest;
	onRespond: Respond;
	children?: ReactNode;
}) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			{children}
			<button
				type="button"
				className="clearlooks-btn h-7 px-3 text-xs font-medium"
				onClick={() => onRespond(item.id, { cancelled: true })}
			>
				取消
			</button>
		</div>
	);
}

export function ApproveCard({
	item,
	onRespond,
}: {
	item: InteractionRequest;
	onRespond: Respond;
}) {
	const payload = payloadRecord(item);
	const full =
		asString(payload.full) ||
		asString(payload.message) ||
		asString(payload.question) ||
		payloadText(item);
	const choices = normalizeChoices(payload.choices);
	const session = asString(payload.session);
	const reason = asString(payload.reason);
	const fallback: Array<{ label: string; value: string; disabled?: boolean }> = [
		{ label: "允许本次", value: "once" },
		...(session ? [{ label: session, value: "session" }] : []),
		{ label: "拒绝", value: "deny" },
	];
	const finalChoices = choices.length ? choices : fallback;
	return (
		<div className="space-y-3">
			{reason && <p className="text-sm">{reason}</p>}
			{full && (
				<pre className="tool-terminal clearlooks-well max-h-72 overflow-auto p-3 font-mono text-xs whitespace-pre-wrap">
					{stripAnsi(full)}
				</pre>
			)}
			<div className="flex flex-wrap gap-2">
				{finalChoices.map((choice) => {
					const isDeny = choice.value === "deny";
					const isGrant = choice.value.startsWith("grant:");
					return (
						<button
							key={choice.value}
							type="button"
							disabled={choice.disabled}
							data-primary={!isDeny && !isGrant ? "true" : undefined}
							data-tone={isDeny ? "red" : undefined}
							className={`clearlooks-btn inline-flex h-7 items-center gap-1 px-3 text-xs font-medium disabled:opacity-45 ${
								isDeny ? "bot-surface" : ""
							}`}
							onClick={() =>
								onRespond(item.id, { value: choice.value, choice: choice.value })
							}
						>
							{isGrant && <BadgeCheckIcon className="size-3.5" />}
							{choice.label}
						</button>
					);
				})}
			</div>
			{Array.isArray(payload.grants) && payload.grants.length > 0 && (
				<p className="text-muted-foreground text-[10px]">
					选择“允许并记住”后，后续同类操作会自动放行，无需重复确认。
				</p>
			)}
			<DialogFooter item={item} onRespond={onRespond} />
		</div>
	);
}

export function SelectCard({
	item,
	onRespond,
}: {
	item: InteractionRequest;
	onRespond: Respond;
}) {
	const payload = payloadRecord(item);
	const options = normalizeChoices(payload.options ?? payload.choices);
	const rawInitialIndex = Math.trunc(asNumber(payload.initialIndex) ?? 0);
	const initialIndex = Math.max(
		0,
		Math.min(rawInitialIndex, Math.max(0, options.length - 1)),
	);
	const checkedIndices = Array.isArray(payload.checkedIndices)
		? payload.checkedIndices
				.map(Number)
				.filter(
					(index) =>
						Number.isInteger(index) && index >= 0 && index < options.length,
				)
		: [];
	const marker = payload.selectionMarker;
	const markableCount = Math.max(
		0,
		Math.min(options.length, asNumber(payload.markableCount) ?? options.length),
	);
	const details = Array.isArray(payload.optionDetails) ? payload.optionDetails : [];
	const message = asString(payload.message);
	const [active, setActive] = useState(initialIndex);
	if (!options.length) {
		return (
			<div className="space-y-2">
				<p className="text-muted-foreground text-sm">
					这个选择框没有提供可选项，可能是会话端未发送完整选项；请取消后重新发起。
				</p>
				<DialogFooter item={item} onRespond={onRespond} />
			</div>
		);
	}
	return (
		<div className="space-y-3">
			{message && <p className="text-sm">{message}</p>}
			<div className="space-y-1.5">
				{options.map((option, index) => {
					const isMarkable = marker !== undefined && index < markableCount;
					const marked =
						marker === "checkbox"
							? checkedIndices.includes(index)
							: marker === "radio" && active === index;
					const markedLabel =
						marker === "checkbox" && isMarkable
							? marked
								? `已勾选：${option.label}`
								: `未勾选：${option.label}`
							: undefined;
					const optionDetail = isRecord(details[index]) ? details[index] : {};
					const description = option.description || asString(optionDetail.description);
					return (
						<button
							key={`${option.value}-${index}`}
							type="button"
							disabled={option.disabled}
							data-active={active === index ? "true" : undefined}
							aria-pressed={marker === "checkbox" && isMarkable ? marked : undefined}
							aria-current={
								marker === "radio" && isMarkable && marked ? "true" : undefined
							}
							aria-label={markedLabel}
							className="clearlooks-btn flex w-full items-start gap-2 px-3 py-2 text-left text-sm disabled:opacity-45"
							onMouseEnter={() => setActive(index)}
							onFocus={() => setActive(index)}
							onClick={() =>
								onRespond(item.id, { value: option.value, choice: option.value })
							}
						>
							<span
								className="text-muted-foreground w-4 shrink-0 text-center text-xs"
								aria-hidden="true"
							>
								{isMarkable
									? marker === "checkbox"
										? marked
											? "☑"
											: "☐"
										: marked
											? "◉"
											: "○"
									: ""}
							</span>
							<span className="min-w-0 flex-1">
								<span className="block">{option.label}</span>
								{description && (
									<span className="text-muted-foreground block text-xs">
										{description}
									</span>
								)}
							</span>
						</button>
					);
				})}
			</div>
			{asString(payload.helpText) && (
				<p className="text-muted-foreground text-xs">{asString(payload.helpText)}</p>
			)}
			<DialogFooter item={item} onRespond={onRespond} />
		</div>
	);
}

export function ConfirmCard({
	item,
	onRespond,
}: {
	item: InteractionRequest;
	onRespond: Respond;
}) {
	const payload = payloadRecord(item);
	return (
		<div className="space-y-3">
			<p className="text-sm">
				{asString(payload.message) || asString(payload.question) || titleOf(item)}
			</p>
			<div className="flex flex-wrap gap-2">
				<button
					type="button"
					data-primary="true"
					className="clearlooks-btn h-7 px-3 text-xs font-medium"
					autoFocus
					onClick={() => onRespond(item.id, { value: true })}
				>
					确认
				</button>
				<button
					type="button"
					className="clearlooks-btn h-7 px-3 text-xs font-medium"
					onClick={() => onRespond(item.id, { value: false, cancelled: true })}
				>
					取消
				</button>
			</div>
		</div>
	);
}

export function InputCard({
	item,
	onRespond,
}: {
	item: InteractionRequest;
	onRespond: Respond;
}) {
	const payload = payloadRecord(item);
	const [value, setValue] = useState(
		asString(payload.value ?? payload.initialValue ?? payload.prefill),
	);
	return (
		<form
			className="space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				onRespond(item.id, { value });
			}}
		>
			<p className="text-sm">{titleOf(item)}</p>
			<input
				autoFocus
				type={payload.secret === true ? "password" : "text"}
				value={value}
				onChange={(event) => setValue(event.target.value)}
				placeholder={asString(payload.placeholder) || undefined}
				className="clearlooks-input text-foreground w-full px-3 py-1.5 text-sm outline-none"
			/>
			<DialogFooter item={item} onRespond={onRespond}>
				<button
					type="submit"
					data-primary="true"
					className="clearlooks-btn h-7 px-3 text-xs font-medium"
				>
					提交
				</button>
			</DialogFooter>
		</form>
	);
}

export function EditorCard({
	item,
	onRespond,
}: {
	item: InteractionRequest;
	onRespond: Respond;
}) {
	const payload = payloadRecord(item);
	const [value, setValue] = useState(
		asString(payload.prefill ?? payload.value ?? payload.initialValue),
	);
	return (
		<form
			className="space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				onRespond(item.id, { value });
			}}
		>
			<p className="text-sm">{titleOf(item)}</p>
			<textarea
				autoFocus
				value={value}
				onChange={(event) => setValue(event.target.value)}
				onKeyDown={(event) => {
					if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
						event.preventDefault();
						onRespond(item.id, { value });
					}
				}}
				className="clearlooks-input text-foreground min-h-40 w-full p-3 font-mono text-sm outline-none"
			/>
			<DialogFooter item={item} onRespond={onRespond}>
				<button
					type="submit"
					data-primary="true"
					className="clearlooks-btn h-7 px-3 text-xs font-medium"
				>
					提交（⌘/Ctrl+Enter）
				</button>
			</DialogFooter>
		</form>
	);
}

export function PlanReviewCard({
	item,
	onRespond,
}: {
	item: InteractionRequest;
	onRespond: Respond;
}) {
	const payload = payloadRecord(item);
	const plan = asString(
		payload.planContent ?? payload.plan ?? payload.summary ?? payload.message,
	);
	const rawOptions = Array.isArray(payload.options) ? payload.options : [];
	const options = rawOptions.length
		? rawOptions
				.map((raw) => {
					if (!isRecord(raw)) return null;
					const id = asString(raw.id);
					if (!id) return null;
					return {
						id,
						label: asString(raw.label, id),
						disabled: Boolean(raw.disabled),
					};
				})
				.filter(
					(option): option is { id: string; label: string; disabled: boolean } =>
						option !== null,
				)
		: fallbackOptions;
	const tiers = Array.isArray(payload.tiers)
		? payload.tiers
				.map((raw) => {
					if (!isRecord(raw)) return null;
					const role = asString(raw.role);
					if (!role) return null;
					return {
						role,
						label: `${asString(raw.provider)}/${asString(raw.model)}${
							asString(raw.thinkingLevel) ? ` · ${asString(raw.thinkingLevel)}` : ""
						}`,
					};
				})
				.filter((tier): tier is { role: string; label: string } => tier !== null)
		: [];
	const [role, setRole] = useState("");
	const [pending, setPending] = useState<string | null>(null);
	const [feedback, setFeedback] = useState("");
	const [error, setError] = useState<string | null>(null);

	const choose = (choice: string) => {
		if (choice === "refine") {
			setPending("refine");
			return;
		}
		const input: Record<string, unknown> = {};
		if (role && (choice === "execute" || choice === "compact" || choice === "keep")) {
			input.role = role;
		}
		onRespond(item.id, {
			choice,
			input: Object.keys(input).length ? input : undefined,
		});
	};

	const submitRefine = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (!feedback.trim()) {
			setError("请填写修改意见后再提交。");
			return;
		}
		setError(null);
		onRespond(item.id, {
			choice: "refine",
			input: { feedback: feedback.trim() },
		});
	};

	return (
		<div className="space-y-3">
			<div className="flex items-center gap-2">
				<p className="min-w-0 flex-1 truncate text-sm font-medium">
					{asString(payload.title, "计划评审")}
				</p>
				{asString(payload.planFilePath) && (
					<span className="tool-chip">{asString(payload.planFilePath)}</span>
				)}
			</div>
			{plan ? (
				<div className="clearlooks-subframe overflow-hidden">
					<div className="clearlooks-well max-h-80 overflow-auto p-3.5 text-sm">
						<IncremarkMessage>{plan}</IncremarkMessage>
					</div>
				</div>
			) : (
				<p className="text-muted-foreground text-sm">计划内容为空。</p>
			)}
			{tiers.length > 0 && (
				<label className="flex flex-wrap items-center gap-2 text-xs">
					<span className="text-muted-foreground">执行档位</span>
					<Select
						value={role || "__default__"}
						onValueChange={(value) => setRole(value === "__default__" ? "" : value)}
					>
						<SelectTrigger className="clearlooks-btn h-7 w-full max-w-[280px] min-w-0 text-xs">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="__default__" className="text-xs">
								使用当前档位
							</SelectItem>
							{tiers.map((tier) => (
								<SelectItem key={tier.role} value={tier.role} className="text-xs">
									{tier.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</label>
			)}
			{pending === "refine" ? (
				<form className="space-y-2" onSubmit={submitRefine}>
					<textarea
						autoFocus
						value={feedback}
						onChange={(event) => setFeedback(event.target.value)}
						placeholder="告诉 Herdchestra 如何修改计划…"
						className="clearlooks-input text-foreground min-h-24 w-full p-2.5 text-sm outline-none"
					/>
					{error && (
						<p data-tone="red" className="clearlooks-subframe bot-surface px-2.5 py-1 text-xs">
							{error}
						</p>
					)}
					<div className="flex gap-2">
						<button
							type="submit"
							data-primary="true"
							className="clearlooks-btn h-7 px-3 text-xs font-medium"
						>
							提交反馈
						</button>
						<button
							type="button"
							className="clearlooks-btn h-7 px-3 text-xs font-medium"
							onClick={() => {
								setPending(null);
								setError(null);
							}}
						>
							返回
						</button>
					</div>
				</form>
			) : (
				<div className="flex flex-wrap gap-2">
					{options.map((option) => (
						<button
							key={option.id}
							type="button"
							disabled={option.disabled}
							data-primary={option.id === "execute" ? "true" : undefined}
							className="clearlooks-btn h-7 px-3 text-xs font-medium disabled:opacity-45"
							onClick={() => choose(option.id)}
						>
							{option.label}
						</button>
					))}
				</div>
			)}
		</div>
	);
}

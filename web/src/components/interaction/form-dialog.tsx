import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@herd/deer-flow-ui/ui/select";
import { asString, isRecord } from "../../protocol/guards";
import type { InteractionError, InteractionRequest } from "../../protocol/types";
import { describeClientError, hasClientErrorCopy } from "../../lib/shell-view";
import { payloadRecord, type Respond } from "./shared";
import {
	FORM_ERROR_COPY,
	fieldError,
	initialValues,
	normalizeForm,
	serializeForm,
	translateFormServerError,
	type FormField,
	type FormValue,
} from "./form-model";

function generalFormError(error: InteractionError | undefined): string | undefined {
	if (!error) return undefined;
	if (hasClientErrorCopy(error.code)) return describeClientError(error.code, null);
	const translated = translateFormServerError(error.message, undefined);
	if (translated && translated !== FORM_ERROR_COPY.fallback) return translated;
	if (error.message && /[\u3400-\u9fff]/.test(error.message)) return error.message.trim();
	return FORM_ERROR_COPY.fallback;
}

function serverFieldError(
	field: FormField,
	serverErrors: Record<string, string>,
): string | undefined {
	for (const key of [field.name, field.label, field.question]) {
		const message = serverErrors[key];
		if (message === undefined) continue;
		const translated = translateFormServerError(message, field);
		if (translated) return translated;
	}
	return undefined;
}

function resolveFieldLabel(
	key: string,
	fields: readonly FormField[],
): string | null {
	const normalized = key.trim().toLowerCase();
	const matched = fields.find(
		(field) =>
			field.name.toLowerCase() === normalized ||
			field.label.toLowerCase() === normalized ||
			field.question.toLowerCase() === normalized,
	);
	return matched?.label ?? null;
}

function Contexts({ contexts }: { contexts: unknown[] }) {
	if (!contexts.length) return null;
	return (
		<div className="text-muted-foreground space-y-2 text-sm">
			{contexts.map((raw, index) => {
				const context = isRecord(raw) ? raw : {};
				const type = asString(context.type);
				if (type === "list" && Array.isArray(context.items)) {
					return (
						<ul key={index} className="list-disc space-y-1 pl-5">
							{context.items.map((entry, itemIndex) => (
								<li key={itemIndex}>{String(entry)}</li>
							))}
						</ul>
					);
				}
				if (type === "table" && Array.isArray(context.rows)) {
					return (
						<div key={index} className="interaction-preview overflow-auto">
							<table className="w-full border-collapse text-xs">
								<tbody>
									{context.rows.map((row, rowIndex) => (
										<tr key={rowIndex} className="border-b border-border/60">
											{Array.isArray(row) &&
												row.map((cell, cellIndex) => (
													<td key={cellIndex} className="border-r border-border/40 px-2.5 py-1.5 last:border-r-0">
														{String(cell)}
													</td>
												))}
										</tr>
									))}
								</tbody>
							</table>
						</div>
					);
				}
				if (type === "pre") {
					return (
						<pre
							key={index}
							className="interaction-preview max-h-48 overflow-auto p-2.5 font-mono text-xs whitespace-pre-wrap"
						>
							{asString(context.text)}
						</pre>
					);
				}
				return (
					<p key={index} className="whitespace-pre-wrap">
						{asString(context.text)}
					</p>
				);
			})}
		</div>
	);
}

function FormControl({
	field,
	value,
	other,
	error,
	onChange,
	onOther,
}: {
	field: FormField;
	value: FormValue;
	other: string;
	error?: string;
	onChange: (value: FormValue) => void;
	onOther: (value: string) => void;
}) {
	const label = (
		<span className="text-sm font-medium">
			{field.label}
			{field.required && <span className="text-destructive"> *</span>}
		</span>
	);
	if (field.hidden) return null;

	if (field.type === "radio" || field.type === "checkbox") {
		const selected = Array.isArray(value) ? value : value ? [value] : [];
		const isMulti = field.type === "checkbox";
		return (
			<fieldset className="space-y-2" aria-invalid={Boolean(error)}>
				<legend>{label}</legend>
				<div className="flex flex-col">
					{field.options.map((option) => {
						const checked = isMulti
							? selected.includes(option.value)
							: value === option.value;
						return (
							<label
								key={option.value}
								className="interaction-option"
							>
								<input
									type={isMulti ? "checkbox" : "radio"}
									name={field.name}
									checked={checked}
									onChange={() => {
										if (isMulti) {
											onChange(
												selected.includes(option.value)
													? selected.filter((entry) => entry !== option.value)
													: [...selected, option.value],
											);
										} else {
											onChange(option.value);
											onOther("");
										}
									}}
								/>
								<span>{option.label}</span>
							</label>
						);
					})}
					{field.allowOther && (
						<div className="interaction-option">
							<label className="flex items-center gap-2">
								<input
									type={isMulti ? "checkbox" : "radio"}
									name={field.name}
									checked={isMulti ? Boolean(other) : value === "__other__"}
									onChange={(event) => {
										if (!event.target.checked) {
											onChange(isMulti ? selected : "");
											onOther("");
											return;
										}
										if (!isMulti) onChange("__other__");
									}}
								/>
								<span className="text-muted-foreground">其他</span>
							</label>
							<input
								value={other}
								onChange={(event) => {
									onOther(event.target.value);
									if (!isMulti && event.target.value) onChange("__other__");
								}}
								placeholder="自由输入"
								className="interaction-input h-7 flex-1 px-2 text-xs outline-none"
							/>
						</div>
					)}
				</div>
				{error && <p className="text-destructive text-xs">{error}</p>}
			</fieldset>
		);
	}

	if (field.type === "select") {
		if (field.multiple) {
			return (
				<label className="block space-y-1">
					{label}
					<select
						multiple
						value={Array.isArray(value) ? value : value ? [value] : []}
						onChange={(event) =>
							onChange(
								Array.from(
									event.currentTarget.selectedOptions,
									(option) => option.value,
								),
							)
						}
						className="interaction-input min-h-24 w-full px-2 py-1 text-sm outline-none"
					>
						{field.options.map((option) => (
							<option key={option.value} value={option.value}>
								{option.label}
							</option>
						))}
					</select>
					{error && <p className="text-destructive text-xs">{error}</p>}
				</label>
			);
		}
		return (
			<label className="block space-y-1">
				{label}
				<Select
					value={typeof value === "string" && value ? value : undefined}
					onValueChange={onChange}
				>
					<SelectTrigger className="w-full" aria-invalid={Boolean(error)}>
						<SelectValue placeholder={field.placeholder ?? "请选择"} />
					</SelectTrigger>
					<SelectContent>
						{field.options.map((option) => (
							<SelectItem key={option.value} value={option.value}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				{error && <p className="text-destructive text-xs">{error}</p>}
			</label>
		);
	}

	if (field.type === "textarea") {
		return (
			<label className="block space-y-1">
				{label}
				<textarea
					value={typeof value === "string" ? value : ""}
					onChange={(event) => onChange(event.target.value)}
					placeholder={field.placeholder}
					aria-invalid={Boolean(error)}
					className="interaction-input min-h-24 w-full p-2.5 text-sm outline-none"
				/>
				{error && <p className="text-destructive text-xs">{error}</p>}
			</label>
		);
	}

	return (
		<label className="block space-y-1">
			{label}
			<input
				type={
					field.type === "number" ||
					field.type === "date" ||
					field.type === "email" ||
					field.type === "url"
						? field.type
						: "text"
				}
				value={typeof value === "string" ? value : ""}
				onChange={(event) => onChange(event.target.value)}
				placeholder={field.placeholder}
				aria-invalid={Boolean(error)}
				className="interaction-input w-full px-3 py-1.5 text-sm outline-none"
			/>
			{error && <p className="text-destructive text-xs">{error}</p>}
		</label>
	);
}

export function FormDialogCard({
	item,
	error,
	onRespond,
}: {
	item: InteractionRequest;
	error?: InteractionError;
	onRespond: Respond;
}) {
	const payload = payloadRecord(item);
	const { contexts, fields, defaults } = useMemo(
		() => normalizeForm(payload),
		[payload],
	);
	const [values, setValues] = useState<Record<string, FormValue>>(() =>
		initialValues(fields, defaults),
	);
	const [others, setOthers] = useState<Record<string, string>>({});
	const [showValidation, setShowValidation] = useState(false);
	const [submitted, setSubmitted] = useState(false);
	const serverErrors = error?.errors ?? {};
	const generalError =
		Object.keys(serverErrors).length > 0 ? undefined : generalFormError(error);
	const fieldKeys = new Set(
		fields.flatMap((field) => [field.name, field.label, field.question]),
	);
	const extraServerErrors = Object.entries(serverErrors)
		.filter(([key]) => !fieldKeys.has(key))
		.map(([key, message]) => ({
			key,
			label: resolveFieldLabel(key, fields),
			text: translateFormServerError(message, undefined) ?? FORM_ERROR_COPY.fallback,
		}));

	useEffect(() => {
		setSubmitted(false);
	}, [error]);

	useEffect(() => {
		if (!submitted) return;
		const timer = setTimeout(() => setSubmitted(false), 2000);
		return () => clearTimeout(timer);
	}, [submitted]);

	if (!fields.length) {
		return (
			<div className="space-y-2">
				<p className="text-muted-foreground text-sm">
					这个表单没有提供可填写的字段，可能是会话端未发送表单结构；请取消后重新发起。
				</p>
				<button
					type="button"
					className="interaction-action"
					onClick={() => onRespond(item.id, { cancelled: true })}
				>
					取消
				</button>
			</div>
		);
	}

	const validate = (field: FormField) =>
		fieldError(field, values[field.name] ?? "", others[field.name] ?? "");
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		setShowValidation(true);
		if (fields.some(validate)) return;
		setSubmitted(true);
		onRespond(item.id, {
			data: serializeForm(fields, values, others),
		});
	};

	return (
		<form className="space-y-4" onSubmit={submit}>
			<Contexts contexts={contexts} />
			{generalError && (
				<p data-tone="red" className="interaction-error px-3 py-2 text-sm">
					{generalError}
				</p>
			)}
			{extraServerErrors.map(({ key, label, text }) => (
				<p
					key={key}
					data-tone="red"
					className="interaction-error px-3 py-2 text-xs"
				>
					{label ? `${label}：${text}` : text}
				</p>
			))}
			{fields.map((field) => (
				<FormControl
					key={field.name}
					field={field}
					value={values[field.name] ?? ""}
					other={others[field.name] ?? ""}
					error={(showValidation ? validate(field) : undefined) ?? serverFieldError(field, serverErrors)}
					onChange={(value) =>
						setValues((current) => ({ ...current, [field.name]: value }))
					}
					onOther={(value) =>
						setOthers((current) => ({ ...current, [field.name]: value }))
					}
				/>
			))}
			<div className="flex flex-wrap items-center gap-2">
				<button
					type="submit"
					data-primary="true"
					disabled={submitted}
					className="interaction-action"
				>
					{submitted ? "提交中…" : "提交"}
				</button>
				{payload.declinable === true && (
					<button
						type="button"
						className="interaction-action"
						disabled={submitted}
						onClick={() => onRespond(item.id, { declined: true })}
					>
						拒绝
					</button>
				)}
				<button
					type="button"
					className="interaction-action"
					disabled={submitted}
					onClick={() => onRespond(item.id, { cancelled: true })}
				>
					取消
				</button>
			</div>
		</form>
	);
}

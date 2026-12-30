import { useId, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { ArrowRightIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, CircleHelpIcon, PencilLineIcon } from "lucide-react";
import type { InteractionRequest } from "../../protocol/types";
import { payloadRecord, type Respond } from "./shared";
import { DialogFooter } from "./typed-dialogs";
import { answerWithText, normalizeQuestions, prepareAnswers, selectOption, type Answer, type Answers } from "./ask-model";

export function AskDialogCard({ item, onRespond }: { item: InteractionRequest; onRespond: Respond }) {
	const payload = payloadRecord(item);
	const questions = useMemo(
		() => normalizeQuestions(payload.questions ?? item.payload),
		[payload.questions, item.payload],
	);
	const [drafts, setDrafts] = useState<Answers>({});
	const [page, setPage] = useState(0);
	const [editing, setEditing] = useState(false);
	const [invalid, setInvalid] = useState(false);
	const title = useId();
	const heading = useRef<HTMLHeadingElement>(null);
	const index = Math.min(page, questions.length - 1);
	const question = questions[index];
	if (!question) {
		return (
			<div className="space-y-2">
				<p className="text-muted-foreground text-sm">没有收到完整的问题，请取消后重新发起。</p>
				<DialogFooter item={item} onRespond={onRespond} />
			</div>
		);
	}

	const answer = Object.hasOwn(drafts, question.id) ? drafts[question.id] : { choices: [], text: "" };
	const last = index === questions.length - 1;
	const showInput = editing || Boolean(answer.text) || !question.options.length;
	const update = (value: Answer) => {
		setDrafts(previous => ({ ...previous, [question.id]: value }));
		setInvalid(false);
	};
	const goTo = (target: number, error = false) => {
		setPage(target);
		setEditing(false);
		setInvalid(error);
		heading.current?.focus();
	};
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const result = prepareAnswers(questions, drafts, index);
		if (result.missing !== undefined) goTo(result.missing, true);
		else if (result.next !== undefined) goTo(result.next);
		else onRespond(item.id, { answers: result.answers });
	};

	return (
		<form onSubmit={submit} aria-labelledby={title}>
			<div className="flex items-start gap-2">
				<CircleHelpIcon className="question-icon text-muted-foreground mt-1.5 size-4 shrink-0" />
				<h3 id={title} ref={heading} tabIndex={-1} aria-live="polite"
					className="min-w-0 flex-1 py-1 text-sm font-medium outline-none">
					{question.header && <span className="text-muted-foreground">{question.header} · </span>}
					{question.question}
					{question.multi && <span className="question-tag">多选</span>}
				</h3>
				{questions.length > 1 && (
					<div className="question-pages">
						<button type="button" aria-label="上一题" disabled={!index} onClick={() => goTo(index - 1)}>
							<ChevronLeftIcon className="size-4" />
						</button>
						<span>{index + 1} / {questions.length}</span>
						<button type="button" aria-label="预览下一题" disabled={last} onClick={() => goTo(index + 1)}>
							<ChevronRightIcon className="size-4" />
						</button>
					</div>
				)}
			</div>
			<fieldset key={question.id} aria-labelledby={title} aria-invalid={invalid} className="mt-1 min-w-0">
				<div className="question-options">
					{question.options.map((option, i) => (
						<label key={i} className="interaction-option">
							<input type={question.multi ? "checkbox" : "radio"} name={question.id}
								checked={answer.choices.includes(option.label)}
								onChange={() => {
									update(selectOption(question, answer, option.label));
									if (!question.multi) setEditing(false);
								}} />
							<span className="min-w-0">
								{option.label}
								{question.recommended === i && <span className="question-tag">推荐</span>}
								{option.description && <span className="question-description">{option.description}</span>}
								{option.preview && <span className="interaction-preview mt-1 block font-mono text-xs whitespace-pre-wrap">{option.preview}</span>}
							</span>
						</label>
					))}
				</div>
				{showInput && (
					<input className="interaction-input mt-1 w-full px-2.5 py-1.5 text-sm"
						aria-label={question.multi ? "补充回答" : "自由输入"} autoFocus={editing}
						placeholder={!question.options.length ? "输入回答…" : question.multi ? "补充其他内容…" : "输入其他回答…"}
						value={answer.text}
						onChange={event => update(answerWithText(question, answer, event.target.value))} />
				)}
			</fieldset>
			{invalid && <p role="alert" className="interaction-error">{question.options.length ? "请选择一项或填写回答。" : "请填写回答。"}</p>}
			<div className="mt-2 flex flex-wrap items-center justify-end gap-1">
				{!showInput && (
					<button type="button" className="interaction-action mr-auto" onClick={() => setEditing(true)}>
						<PencilLineIcon className="size-3.5" />{question.multi ? "补充回答" : "其他回答"}
					</button>
				)}
				<button type="button" className="interaction-action" onClick={() => onRespond(item.id, { cancelled: true })}>取消</button>
				<button type="submit" className="interaction-action" data-primary="true">
					{last ? <>提交<CheckIcon className="size-3.5" /></> : <>下一题<ArrowRightIcon className="size-3.5" /></>}
				</button>
			</div>
		</form>
	);
}

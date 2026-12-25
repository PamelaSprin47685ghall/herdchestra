import { asString, isRecord } from "../../protocol/guards";

type AskOption = { label: string; description?: string; preview?: string };

type AskQuestion = {
	id: string;
	question: string;
	header?: string;
	options: AskOption[];
	multi: boolean;
	recommended?: number;
};

export function normalizeQuestions(raw: unknown): AskQuestion[] {
	if (!Array.isArray(raw)) return [];
	const questions: AskQuestion[] = [];
	for (const entry of raw) {
		if (!isRecord(entry)) continue;
		const id = asString(entry.id);
		if (!id) continue;
		const options = Array.isArray(entry.options)
			? entry.options
					.map((option) => {
						if (typeof option === "string") return { label: option };
						if (!isRecord(option)) return null;
						const label = asString(option.label);
						return label
							? {
									label,
									description: asString(option.description) || undefined,
									preview: asString(option.preview) || undefined,
								}
							: null;
					})
					.filter((option): option is AskOption => option !== null)
			: [];
		questions.push({
			id,
			question: asString(entry.question, id),
			header: asString(entry.header) || undefined,
			options,
			multi: entry.multi === true,
			recommended:
				typeof entry.recommended === "number" ? entry.recommended : undefined,
		});
	}
	return questions;
}

export type Answer = { choices: string[]; text: string };
export type Answers = Record<string, Answer>;

export function selectOption(question: AskQuestion, answer: Answer, label: string): Answer {
	if (!question.multi) return { choices: [label], text: "" };
	const choices = answer.choices.includes(label)
		? answer.choices.filter(value => value !== label)
		: [...answer.choices, label];
	return { ...answer, choices };
}

export function answerWithText(question: AskQuestion, answer: Answer, text: string): Answer {
	return { choices: !question.multi && text.trim() ? [] : answer.choices, text };
}

// Check the whole request on the last page. The pager also allows previewing
// a later question without committing the earlier answer.
export function prepareAnswers(questions: AskQuestion[], drafts: Answers, index: number) {
	const answers = questions.map(({ id, question, multi, options }) => ({
		id, question, multi,
		options: options.map(option => option.label),
		selectedOptions: drafts[id]?.choices ?? [],
		customInput: drafts[id]?.text?.trim() || undefined,
	}));
	const missing = answers.findIndex((answer, i) =>
		(i === index || index === questions.length - 1) &&
		!answer.selectedOptions.length && !answer.customInput,
	);
	if (missing >= 0) return { missing };
	if (index < questions.length - 1) return { next: index + 1 };
	return { answers };
}

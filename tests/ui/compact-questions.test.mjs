import { describe, expect, test } from "bun:test";
import { answerWithText, normalizeQuestions, prepareAnswers, selectOption } from "../../web/src/components/interaction/ask-model";

const questions = normalizeQuestions([
	{ id: "scope", question: "范围", options: ["项目", "全部"], recommended: 0 },
	{ id: "fields", question: "信息", multi: true, options: [{ label: "路径" }, { label: "时间" }] },
]);
const [scope, fields] = questions;
const blank = { choices: [], text: "" };

describe("compact question pager", () => {
	test("recommendations never answer a question and previewing later pages cannot skip a required answer", () => {
		expect(prepareAnswers(questions, {}, 0)).toEqual({ missing: 0 });
		expect(prepareAnswers(questions, { fields: selectOption(fields, blank, "路径") }, 1)).toEqual({ missing: 0 });
		expect(prepareAnswers(questions, { scope: selectOption(scope, blank, "全部") }, 0)).toEqual({ next: 1 });
	});

	test("single choice and custom text are alternatives, multi-select keeps notes when toggled", () => {
		const other = answerWithText(scope, selectOption(scope, blank, "项目"), "自选");
		expect(other.choices).toEqual([]);
		expect(selectOption(scope, other, "全部")).toEqual({ choices: ["全部"], text: "" });
		const both = selectOption(fields, selectOption(fields, blank, "路径"), "时间");
		const note = answerWithText(fields, both, "  大小  ");
		expect(selectOption(fields, note, "路径")).toEqual({ choices: ["时间"], text: "  大小  " });
		const drafts = { fields: note, scope: other };
		expect(prepareAnswers(questions, drafts, 0)).toEqual({ next: 1 });
		expect(prepareAnswers(questions, drafts, 1)).toEqual({ answers: [
			{ id: "scope", question: "范围", options: ["项目", "全部"], multi: false, selectedOptions: [], customInput: "自选" },
			{ id: "fields", question: "信息", options: ["路径", "时间"], multi: true, selectedOptions: ["路径", "时间"], customInput: "大小" },
		] });
	});

	test("a single free-text question accepts a nonempty response without paging", () => {
		const text = normalizeQuestions([{ id: "text", question: "补充" }]);
		expect(prepareAnswers(text, { text: answerWithText(text[0], blank, "  ") }, 0)).toEqual({ missing: 0 });
		expect(prepareAnswers(text, { text: answerWithText(text[0], blank, "描述") }, 0).answers[0].customInput).toBe("描述");
	});
});

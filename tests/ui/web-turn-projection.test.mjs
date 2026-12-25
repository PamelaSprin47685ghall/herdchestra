import { describe, expect, test } from "bun:test";
import { buildTurnGroups } from "../../web/src/lib/build-steps";
import { buildTurnPages, projectTurns } from "../../web/src/lib/turn-pages";
import { MessageLog } from "../../web/src/protocol/message-log";

const user = id => ({ id, role: "user", text: id });
const answer = (id, text) => ({ id, role: "assistant", blocks: [{ type: "text", text }] });
const full = messages => buildTurnPages(buildTurnGroups(messages));

describe("streaming turn projection", () => {
	test("a streaming reply preserves all 499 earlier page objects", () => {
		const messages = MessageLog.from(Array.from({ length: 500 }, (_, i) =>
			[user("q" + i), answer("a" + i, "正文")]).flat());
		const first = projectTurns(messages, null);
		const next = projectTurns(messages.replace(999, answer("a499", "正文追加")), first);
		expect(next.pages).toHaveLength(500);
		expect(next.pages.slice(0, -1).every((page, index) => page === first.pages[index])).toBe(true);
		expect(next.pages[499].processing.body).toBe("正文追加");
		expect(first.pages[499].processing.body).toBe("正文");
	});

	test("prepend, same-id edits, session replacement and clear invalidate the prefix", () => {
		const original = MessageLog.from([user("q"), answer("a", "旧版"), user("q2"), answer("a2", "尾部")]);
		const before = projectTurns(original, null);
		for (const messages of [
			MessageLog.from([answer("orphan", "更早的回复"), ...original]),
			original.replace(1, answer("a", "修订")).replace(3, answer("a2", "新尾部")),
			MessageLog.from([user("q"), answer("a", "另一会话")]),
			MessageLog.from([]),
		]) {
			const result = projectTurns(messages, before);
			expect(result.pages).toEqual(full(messages));
			expect(result.pages[0]).not.toBe(before.pages[0]);
		}
	});

	test("an orphan, split reply, extra, steer and subsequent prompt keep their boundaries", () => {
		let messages = MessageLog.from([]);
		let result = projectTurns(messages, null);
		for (const message of [
			answer("fragment", "上一页"), user("first"), answer("a1", "开始"),
			{ role: "fileMention", id: "file", path: "a.ts" }, answer("a2", "结束"),
			{ ...user("steer"), steering: true }, answer("b", "引导"),
			user("third"), answer("c", "最后"),
		]) {
			messages = messages.append(message);
			result = projectTurns(messages, result);
			expect(result.pages).toEqual(full(messages));
		}
		const next = projectTurns(messages.replace(8, answer("c", "新增")), result);
		expect(next.pages[1]).toBe(result.pages[1]);
		expect(next.pages[1].extras[0].id).toBe("file");
		expect(next.pages[2].isSteer).toBe(true);
		expect(next.pages).toEqual(full(next.messages));
	});
});

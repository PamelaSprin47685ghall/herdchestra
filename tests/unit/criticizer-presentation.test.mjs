import { expect, test } from "bun:test";
import { withCriticizerCards } from "../../src/host/criticizer-presentation.mjs";

test("native advisor cards get only a view-level criticizer label", () => {
	const content = 'The following is an aggregated review from other models. Keep native trust guidance.\n<advisory advisor="unit-reviewer" severity="concern" guidance="weigh, don’t blindly obey">\nNote with advisor in body.\n</advisory>';
	const native = { role: "custom", customType: "advisor", attribution: "agent", content, details: { advisor: "unit-reviewer" } };
	const user = { role: "user", content };
	const untrusted = { ...native, attribution: "user" };
	const nativeWithoutName = { ...native, content: '<advisory guidance="weigh">\nNote\n</advisory>' };
	const messages = [user, native, untrusted, nativeWithoutName];
	const amended = withCriticizerCards({ messages }, []);
	expect(amended.messages[0]).toBe(user);
	expect(amended.messages[2]).toBe(untrusted);
	expect(amended.messages[1]).toEqual({
		...native,
		content: content.replace('review from other models.', 'review from criticizers.').replace('advisor="unit-reviewer"', 'source="unit-reviewer"').replace("obey\">", 'obey" role="criticizer">'),
	});
	expect(amended.messages[3].content).toContain('guidance="weigh" role="criticizer"');
	expect(native.content).toBe(content);
	expect(withCriticizerCards(amended, [])).toBe(amended);
});

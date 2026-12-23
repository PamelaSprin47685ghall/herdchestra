import { test, expect } from "bun:test";
import { injectSystemPrompt, stewardConstitutionBlock } from "../../src/core/prompts.mjs";
import { stewardControlSpecs } from "../../src/core/tickets/control-ticket.mjs";

test("ordinary work guidance tells a child to complete finer substeps itself and yield", () => {
	const section = stewardConstitutionBlock();
	expect(section).toContain("Only MAIN may dispatch `task`");
	expect(section).toContain("local synchronous substeps");
	expect(section).toContain("perform them yourself, in sequence, in the current session and role");
	expect(section).toContain("Do not call `task` to create another agent or a nested role");
	expect(section).toContain("never create grandchildren");
	const prompt = injectSystemPrompt("Ordinary invoice reconciliation.");
	expect(prompt).toContain("Ordinary invoice reconciliation.");
	expect(prompt.match(/local synchronous substeps/g)).toHaveLength(1);
	expect(injectSystemPrompt(prompt)).toBe(prompt);
});

test("task description gives the same one-level workflow and honest handoff", () => {
	const description = stewardControlSpecs.task.description;
	expect(description).toContain("Only MAIN can dispatch.");
	expect(description).toContain("Neither role can dispatch more work.");
	expect(description).toContain("perform further subdivision as local synchronous substeps yourself");
	expect(description).toContain("do not call task or spawn grandchildren");
	expect(description).toContain("yield to MAIN with its result or blocker");
});

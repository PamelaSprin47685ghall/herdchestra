import { describe, expect, test } from "bun:test";
import {
	SYSTEM_PROMPT_START,
	SYSTEM_PROMPT_END,
	loadConstitution,
	preloadPrompts,
	stewardConstitutionBlock,
	injectSystemPrompt,
	extractRepoRulesBlock,
	injectRepoRulesBlock,
} from "../../src/core/prompts.mjs";
import { activateHerd } from "../../src/host/activate.mjs";

function stubSchema(jsonSchema = { type: 'object' }) {
	const node = {
		optional: () => node,
		regex: () => node,
		max: () => node,
		min: () => node,
		describe: () => node,
		strict: () => node,
		parse: (v) => v,
		toJsonSchema: () => jsonSchema,
	};
	return node;
}
const z = {
	string: () => stubSchema({ type: 'string' }),
	enum: (values) => stubSchema({ enum: values }),
	literal: (value) => stubSchema({ const: value }),
	object: () => stubSchema({ type: 'object' }),
	array: () => stubSchema({ type: 'array' }),
	record: () => stubSchema({ type: 'object' }),
	union: () => stubSchema({ anyOf: [] }),
};

function makeFakePi() {
	const handlers = new Map();
	const tools = new Map();
	return {
		handlers,
		tools,
		zod: z,
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		registerTool(spec) {
			tools.set(spec.name, spec);
		},
		emit(event, e, ctx) {
			let last;
			for (const fn of handlers.get(event) ?? []) {
				const out = fn(e, ctx);
				if (out !== undefined) last = out;
			}
			return last;
		},
	};
}

describe("V8 Constitution ported to v10-alpha0", () => {
	test("loads ## preamble, ## core, and ## steward once and caches", () => {
		expect(preloadPrompts()).toBe(1);
		const a = loadConstitution();
		const b = loadConstitution();
		expect(a).toBe(b);
		expect(a.preamble).toContain("Tsinghua University");
		expect(a.core).toContain("Chesterton's fence");
		expect(a.core).toContain("Anti-Goodhart");
		expect(a.core).toContain("Constrained Combinatorial Testing");
		expect(a.steward).toContain("Herdchestra Workflow");
		expect(a.steward).toContain("Verification economy");
		expect(stewardConstitutionBlock()).toBe(a.steward);
	});

	test("injectSystemPrompt is byte-stable, idempotent, and preserves string & array prompts", () => {
		const baseStr = "<project-context>\n<repo-rules>\nAlways verify.\n</repo-rules>\n</project-context>\nBase prompt.";
		const onceStr = injectSystemPrompt(baseStr);
		const twiceStr = injectSystemPrompt(onceStr);
		expect(onceStr).toContain(SYSTEM_PROMPT_START);
		expect(onceStr).toContain(SYSTEM_PROMPT_END);
		expect(onceStr).toContain("<repo-rules>\nAlways verify.\n</repo-rules>");
		expect(onceStr.endsWith(baseStr)).toBe(true);
		expect(twiceStr).toBe(onceStr);

		const baseArr = ["<project-context>\n</project-context>", "Tail block."];
		const onceArr = injectSystemPrompt(baseArr);
		const twiceArr = injectSystemPrompt(onceArr);
		expect(Array.isArray(onceArr)).toBe(true);
		expect(onceArr.length).toBe(3);
		expect(onceArr[0]).toContain(SYSTEM_PROMPT_START);
		expect(onceArr[1]).toBe(baseArr[0]);
		expect(onceArr[2]).toBe(baseArr[1]);
		expect(twiceArr).toBe(onceArr);

		expect(injectSystemPrompt(undefined)).toBeUndefined();
		expect(injectSystemPrompt(null)).toBeNull();
	});

	test("managed Constitution block has zero stale V8-only references and reflects V10 mechanics", () => {
		const block = injectSystemPrompt("");

		const forbiddenPatterns = [
			/\bBlogGet\b/,
			/\.agents\/blog/,
			/todo budget/i,
			/centipoints/i,
			/\bbeatShares\b/,
			/\bsunkSpent\b/,
			/\bsunkOverdraft\b/,
			/\bTODO_EXPLORATION_FORBIDDEN\b/,
			/\bTODO_ATTRIBUTION_REQUIRED\b/,
			/\bINVALID_TODO_TARGET\b/,
			/\bTODO_BUDGET_EXHAUSTED\b/,
			/\bPanhandle\b/i,
			/\bCriticizer\b/i,
			/\/herd-diag\b/,
			/\bTURN_TERMINATED\b/,
			/\bDISPATCH_OUTSIDE_ONLY\b/,
			/\bsolutionSpace\b/,
			/\btask\.batch\b/,
			/\bwithoutParkedGoal\b/,
			/\bgetAsyncJobSnapshot\b/,
			/\bscopes_summary\b/,
			/<tool-availability-update>/,
			/eval\("\(\{ tool/,
			/> delete tool\./,
			/\bcommitted-head\b/,
			/\{op:"PUT",path:"\/hindsight/,
			/\bDIM, MERGE and SPLIT\b/,
			/literal string "sorry"/,
			/Direct-Product Problem Spaces/i,
			/Algorithm G/i,
			/G1\. Start with instances/,
			/Finger Pointing at the Moon/i,
			/\bMoon\b/,
			/Mill[’']s method/i,
			/Pólya|Polya/i,
			/Korzybski/i,
			/Zhuangzi/i,
			/Ryle[’']s category mistake/i,
			/Ashby[’']s Law/i,
			/trickiestUnconsideredCombination/,
			/trickiestElaboration/,
			/Use the official `todo` tool to organize future work/,
		];
		for (const re of forbiddenPatterns) {
			expect(block).not.toMatch(re);
		}

		// V10 mechanics & preserved V8 Constitution pillars (CCT + Wittgenstein kept, no methodology.mjs duplication)
		expect(block).toContain("Constrained Combinatorial Testing");
		expect(block).toContain("RED: portal closed before request was seen");
		expect(block).toContain("Wittgenstein’s ladder");
		expect(block).toContain("INTO merges into the latest shared state");
		expect(block).toContain("REPLACE changes the entire tree");
		expect(block).toContain("O(1) closed loop");
		expect(block).toContain("scout");
		expect(block).toContain("qa");
		expect(block).toContain("devops");
		expect(block).toContain("side");
		expect(block).toContain("Mise en place");
	});

	test("before_agent_start injects identical Constitution prefix for parent and child and forwards <repo-rules>", () => {
		const parentPi = makeFakePi();
		const childPi = makeFakePi();
		activateHerd(parentPi, { status: false });
		activateHerd(childPi, { status: false });

		const parentFile = "/tmp/herd-constitution-parent-" + crypto.randomUUID() + ".jsonl";
		const parentMgr = {
			getSessionId: () => "parent-1",
			getSessionFile: () => parentFile,
			getHeader: () => ({}),
			getBranch: () => [],
		};
		const childMgr = {
			getSessionId: () => "child-1",
			getSessionFile: () => "/tmp/herd-constitution-child.jsonl",
			getHeader: () => ({ parentSession: parentFile }),
			getBranch: () => [],
		};

		const parentPrompt = "<project-context>\n<repo-rules>\nNever skip tests.\n</repo-rules>\n</project-context>\nMain instructions.";
		const childPrompt = "<project-context>\n</project-context>\nSubagent instructions.";

		const parentOut = parentPi.emit(
			"before_agent_start",
			{ systemPrompt: parentPrompt },
			{ sessionManager: parentMgr, session: { sessionManager: parentMgr, agent: { state: { tools: [] } } } },
		);
		const childOut = childPi.emit(
			"before_agent_start",
			{ systemPrompt: childPrompt },
			{
				sessionManager: childMgr,
				session: { sessionManager: childMgr, agent: { kind: "subagent", depth: 1, state: { tools: [] } } },
			},
		);

		expect(parentOut?.systemPrompt).toBeDefined();
		expect(childOut?.systemPrompt).toBeDefined();

		// Exact byte-for-byte managed Constitution prefix parity across parent and child (KV-cache stability)
		const parentEnd = parentOut.systemPrompt.indexOf(SYSTEM_PROMPT_END) + SYSTEM_PROMPT_END.length;
		const childEnd = childOut.systemPrompt.indexOf(SYSTEM_PROMPT_END) + SYSTEM_PROMPT_END.length;
		expect(parentOut.systemPrompt.slice(0, parentEnd)).toBe(childOut.systemPrompt.slice(0, childEnd));

		// Parent's <repo-rules> forwarded to child without mutating managed block
		expect(extractRepoRulesBlock(parentOut.systemPrompt)).toBe("<repo-rules>\nNever skip tests.\n</repo-rules>");
		expect(extractRepoRulesBlock(childOut.systemPrompt)).toBe("<repo-rules>\nNever skip tests.\n</repo-rules>");

		// Missing systemPrompt returns undefined safely
		const noPromptOut = parentPi.emit(
			"before_agent_start",
			{},
			{ sessionManager: parentMgr, session: { sessionManager: parentMgr, agent: { state: { tools: [] } } } },
		);
		expect(noPromptOut).toBeUndefined();
	});

	test("extractRepoRulesBlock ignores <repo-rules> mentions inside managed block and injectRepoRulesBlock is idempotent", () => {
		const onlyManaged = injectSystemPrompt("Plain prompt without repo rules.");
		expect(extractRepoRulesBlock(onlyManaged)).toBeNull();

		const rules = "<repo-rules>\nRule A\n</repo-rules>";
		const withRules = injectRepoRulesBlock("<project-context>\n</project-context>", rules);
		expect(withRules).toContain(rules);
		expect(injectRepoRulesBlock(withRules, rules)).toBe(withRules);
	});
});

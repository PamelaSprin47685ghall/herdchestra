// Prompt resource loader and idempotent system-prompt injection.
//
// Reads resources/prompts/constitution.md once at startup so no station method
// ever performs disk I/O. The preamble, `## core` and `## steward` live ONCE inside the
// byte-stable `systemPrompt` managed block (shared identically across main and
// all forked subscopes for KV-cache stability and DRY per-turn receipts).
// Per-turn receipts never copy these rules; they only emit dynamic state, the
// mandatory Simplified Chinese reminder (when enabled), and a one-line pointer
// to the relevant section here.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderAdvisorConstitution } from "./domain/advisor-constitution.mjs";

const PROMPTS_ROOT = new URL("../../resources/prompts/", import.meta.url);
const ADVISOR_CONSTITUTION_FILE = new URL("criticizer.md", PROMPTS_ROOT);
const CONSTITUTION_FILE = new URL("constitution.md", PROMPTS_ROOT);
const CONSTITUTION_PATH = fileURLToPath(CONSTITUTION_FILE);
const SECTION_HEADER = /^## ([a-z][a-z0-9._-]*)\s*$/;

export const SYSTEM_PROMPT_START = "<!-- herdchestra:system-prompt v1 -->";
export const SYSTEM_PROMPT_END = "<!-- /herdchestra:system-prompt -->";

const STEWARD_INTRO = [
	"Herdchestra wraps native `task`, `yield`, `goal`, and `wait` (+ read-only `BlogGet`) as a context and role-lifecycle lens. Ordinary requests stay in `NATIVE` mode; Herdchestra engages on an active native Goal or a `task({ context, sync, async })` dispatch (`agent` in `scout | qa | devops | side`).",
	"Core mental model: `task` inherits MAIN's pre-dispatch prefix (pass deltas only, never re-pasted history). `sync` stays in MAIN's live session and model so its full execution process stays visible; `async` runs isolated on the background (`@task`/configured) model and delivers only `<task-result>` (serialized `yield` `data`/`error`; >5KB previewed with full output at `agent://<id>`). `running` includes live host async jobs when available; when the host count is unavailable, trust `scheduling` as the wake signal.",
	"Ending a reply is not ending the Goal: when `scheduling` shows a wake is armed and no independent work remains, state what is running in the present tense and end your reply normally. `wait` is a no-op while Herdchestra is engaged: end your reply and let the host wake you when subagents settle; do not poll. If `wait` is the only tool call in a turn, that turn ends naturally and the host wakes you on settlement; if nothing can wake you (for example an active Goal with no background work), keep working or complete the Goal instead.",
	"Each turn's `eval(\"({ tool: Object.keys(tool), ...state })\")` receipt shows the exact mode, role, and tool projection (`> delete tool.<name>` drops tools leaving scope). Full mechanics, boundaries, and workflow live once in §Herdchestra Workflow below.",
].join(" ");

let cachedConstitution = null;
let cachedManagedBlock = null;
let cachedAdvisorBlock = null;

function parseSections(raw, name, filePath = null) {
	const sections = {};
	let current = null;
	let body = [];
	const location = filePath ? ` (${filePath})` : "";

	const flush = () => {
		if (current === null) return;
		const text = body.join("\n").trim();
		if (text === "") throw new Error(`Empty prompt section: ${name}#${current}${location}`);
		if (Object.hasOwn(sections, current)) {
			throw new Error(`Duplicate prompt section: ${name}#${current}${location}`);
		}
		sections[current] = text;
	};

	for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
		const match = SECTION_HEADER.exec(line);
		if (match) {
			flush();
			current = match[1];
			body = [];
			continue;
		}
		if (current !== null) body.push(line);
	}
	flush();
	if (Object.keys(sections).length === 0) {
		throw new Error(`Prompt document has no sections: ${filePath ?? `${name}.md`}`);
	}
	return Object.freeze(sections);
}

export function loadConstitution() {
	if (cachedConstitution !== null) return cachedConstitution;
	const raw = readFileSync(CONSTITUTION_FILE, "utf8");
	const doc = parseSections(raw, "constitution", CONSTITUTION_PATH);
	if (typeof doc.preamble !== "string" || typeof doc.core !== "string" || typeof doc.steward !== "string") {
		throw new Error(`constitution.md (${CONSTITUTION_PATH}) must define ## preamble, ## core and ## steward sections.`);
	}
	cachedConstitution = doc;
	return cachedConstitution;
}

export function preloadPrompts() {
	loadConstitution();
	return 1;
}

export function advisorConstitutionBlock() {
	if (cachedAdvisorBlock === null) cachedAdvisorBlock = renderAdvisorConstitution(loadConstitution().preamble, readFileSync(ADVISOR_CONSTITUTION_FILE, "utf8"));
	return cachedAdvisorBlock;
}

export function stewardConstitutionBlock() {
	return loadConstitution().steward;
}

function managedBlock() {
	if (cachedManagedBlock !== null) return cachedManagedBlock;
	const constitution = loadConstitution();
	cachedManagedBlock = [
		SYSTEM_PROMPT_START,
		constitution.preamble,
		"",
		STEWARD_INTRO,
		"",
		constitution.core,
		"",
		constitution.steward,
		SYSTEM_PROMPT_END,
	].join("\n");
	return cachedManagedBlock;
}

function replaceManaged(text) {
	const start = text.indexOf(SYSTEM_PROMPT_START);
	if (start < 0) return text;
	const end = text.indexOf(SYSTEM_PROMPT_END, start + SYSTEM_PROMPT_START.length);
	if (end < 0) return text;
	return text.slice(0, start) + managedBlock() + text.slice(end + SYSTEM_PROMPT_END.length);
}

function injectIntoString(text) {
	if (text.includes(SYSTEM_PROMPT_START)) return replaceManaged(text);
	return `${managedBlock()}\n\n${text}`;
}

function injectIntoArray(blocks) {
	const index = blocks.findIndex(
		(block) => typeof block === "string" && block.includes(SYSTEM_PROMPT_START),
	);
	if (index >= 0) {
		const previous = blocks[index];
		const updated = replaceManaged(previous);
		if (updated === previous) return blocks;
		const copy = blocks.slice();
		copy[index] = updated;
		return copy;
	}
	return [managedBlock(), ...blocks];
}

export function injectSystemPrompt(prompt) {
	if (typeof prompt === "string") return injectIntoString(prompt);
	if (Array.isArray(prompt)) return injectIntoArray(prompt);
	return prompt;
}

const REPO_RULES_BLOCK_RE = /(?:^|\r?\n)(<repo-rules>\r?\n[\s\S]*?\r?\n<\/repo-rules>)(?=\r?\n|$)/;
const REPO_RULES_INLINE_RE = /<repo-rules>[\s\S]*?<\/repo-rules>/;

function stripManagedPromptBlock(text) {
	const start = text.indexOf(SYSTEM_PROMPT_START);
	if (start < 0) return text;
	const end = text.indexOf(SYSTEM_PROMPT_END, start + SYSTEM_PROMPT_START.length);
	if (end < 0) return text;
	return text.slice(0, start) + text.slice(end + SYSTEM_PROMPT_END.length);
}

function matchRepoRules(text) {
	const haystack = stripManagedPromptBlock(text);
	const blockMatch = REPO_RULES_BLOCK_RE.exec(haystack);
	if (blockMatch) return blockMatch[1].trim();
	const inlineMatch = REPO_RULES_INLINE_RE.exec(haystack);
	return inlineMatch ? inlineMatch[0].trim() : null;
}

export function extractRepoRulesBlock(prompt) {
	if (typeof prompt === "string") {
		return matchRepoRules(prompt);
	}
	if (Array.isArray(prompt)) {
		for (const block of prompt) {
			if (typeof block !== "string") continue;
			const match = matchRepoRules(block);
			if (match) return match;
		}
	}
	return null;
}

function insertRepoRulesIntoString(text, block) {
	const closeTag = "</project-context>";
	const closeIndex = text.indexOf(closeTag);
	if (closeIndex < 0) return null;
	const before = text.slice(0, closeIndex).replace(/\s*$/, "");
	const after = text.slice(closeIndex);
	return `${before}\n\n${block}\n${after}`;
}

export function injectRepoRulesBlock(prompt, repoRulesBlock) {
	const block = typeof repoRulesBlock === "string" ? repoRulesBlock.trim() : "";
	if (block === "") return prompt;
	if (typeof prompt === "string") {
		if (matchRepoRules(prompt) !== null) return prompt;
		return insertRepoRulesIntoString(prompt, block) ?? (prompt ? `${prompt}\n\n${block}` : block);
	}
	if (Array.isArray(prompt)) {
		if (extractRepoRulesBlock(prompt) !== null) return prompt;
		const index = prompt.findIndex((item) => typeof item === "string" && item.includes("</project-context>"));
		if (index >= 0) {
			const copy = prompt.slice();
			copy[index] = insertRepoRulesIntoString(copy[index], block);
			return copy;
		}
		return [...prompt, block];
	}
	return prompt;
}

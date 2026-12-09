// Prompt resource loader and idempotent system-prompt injection.
//
// Reads resources/prompts/constitution.md once at startup so no station method
// ever performs disk I/O. Only the byte-stable core stance (`STEWARD_INTRO` +
// `## core`) is placed in `systemPrompt` so native sessions and read-only
// subagents pay zero holding cost for `## steward`; the Steward workflow
// constitution is appended lazily on first engagement via the mode receipt so
// KV cache prefixes are never invalidated mid-session.

import { readFileSync } from "node:fs";

const PROMPTS_ROOT = new URL("../../resources/prompts/", import.meta.url);
const SECTION_HEADER = /^## ([a-z][a-z0-9._-]*)\s*$/;

export const SYSTEM_PROMPT_START = "<!-- herdchestra:system-prompt v1 -->";
export const SYSTEM_PROMPT_END = "<!-- /herdchestra:system-prompt -->";

const STEWARD_INTRO = [
	"Ordinary requests use native tools and finish with a normal reply.",
	"Herdchestra is opt-in: only an active native Goal or a successful optional todo dispatch enters the workshop.",
	"Break is the only way to exit a scope; it is not needed to finish an ordinary reply.",
	"If Herdchestra engages, follow its current state receipt.",
].join(" ");

let cachedConstitution = null;
let cachedManagedBlock = null;

function parseSections(raw, name) {
	const sections = {};
	let current = null;
	let body = [];

	const flush = () => {
		if (current === null) return;
		const text = body.join("\n").trim();
		if (text === "") throw new Error(`Empty prompt section: ${name}#${current}`);
		if (Object.hasOwn(sections, current)) {
			throw new Error(`Duplicate prompt section: ${name}#${current}`);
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
		throw new Error(`Prompt document has no sections: ${name}.md`);
	}
	return Object.freeze(sections);
}

export function loadConstitution() {
	if (cachedConstitution !== null) return cachedConstitution;
	const raw = readFileSync(new URL("constitution.md", PROMPTS_ROOT), "utf8");
	const doc = parseSections(raw, "constitution");
	if (typeof doc.core !== "string" || typeof doc.steward !== "string") {
		throw new Error("constitution.md must define both ## core and ## steward sections.");
	}
	cachedConstitution = doc;
	return cachedConstitution;
}

export function preloadPrompts() {
	loadConstitution();
	return 1;
}

/**
 * Deferred Steward workflow constitution appended once on first engagement
 * (and once after compaction) instead of taxing every native turn in `systemPrompt`.
 */
export function stewardConstitutionBlock() {
	return loadConstitution().steward;
}

function managedBlock() {
	if (cachedManagedBlock !== null) return cachedManagedBlock;
	const constitution = loadConstitution();
	cachedManagedBlock = [
		SYSTEM_PROMPT_START,
		STEWARD_INTRO,
		"",
		constitution.core,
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

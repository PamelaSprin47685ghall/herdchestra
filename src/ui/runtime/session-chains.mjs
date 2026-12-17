// Conversation chains: one user-visible conversation can live in several
// files. `omp --resume <file>` on a conversation whose latest file is already
// owned by a running instance forks a brand-new file (a full copy, tens of
// megabytes) with a new session id. An unguarded click therefore multiplies
// both instances and sidebar rows: 4 conversations became 6 after two clicks.
//
// The header says which file this one continues: `continuationOf` (and the
// id-shaped `parentSession`) name a session id, never a path — a subagent
// transcript instead names its parent's file, so it is not a chain edge.

import { basename } from "node:path";

const JSONL_SUFFIX = ".jsonl";

function stemOf(path) {
	const name = basename(String(path ?? ""));
	return name.endsWith(JSONL_SUFFIX) ? name.slice(0, -JSONL_SUFFIX.length) : name;
}

function isIdShaped(value) {
	return typeof value === "string" && value.length > 0 && !value.includes("/") && !value.includes("\\");
}

function continuationRef(header) {
	if (!header || typeof header !== "object") return "";
	if (isIdShaped(header.continuationOf)) return header.continuationOf.trim();
	if (isIdShaped(header.parentSession)) return header.parentSession.trim();
	return "";
}

function resolveRef(ref, byId, byStem) {
	const exact = byId.get(ref);
	if (exact) return exact;
	const stem = byStem.get(ref);
	if (stem) return stem;
	// Older headers name a file stem, which carries the id after the timestamp
	// prefix (`2026-12-11T07-41-09-284Z_<id>`). Ambiguity resolves to no edge
	// rather than to the wrong conversation.
	const matches = [...byStem.values()].filter(
		(file) => stemOf(file.path).endsWith(`_${ref}`) || stemOf(file.path).includes(ref) || file.id.startsWith(ref),
	);
	return matches.length === 1 ? matches[0] : null;
}

/**
 * Group session files into conversation chains, newest file first in each.
 *
 * The first element of a chain is the file a caller may resume without
 * forking: everything else in the chain is already continued by it.
 *
 * @param {Array<{ id: string, path: string, header?: object, modified?: number }>} files
 * @returns {Array<Array<{ id: string, path: string, header?: object, modified?: number }>>}
 */
export function linkSessionChains(files) {
	const list = Array.isArray(files) ? files.filter((file) => file && typeof file.id === "string" && file.id) : [];
	const byId = new Map();
	const byStem = new Map();
	for (const file of list) {
		if (!byId.has(file.id)) byId.set(file.id, file);
		const stem = stemOf(file.path);
		if (stem && !byStem.has(stem)) byStem.set(stem, file);
	}

	const parentOf = new Map();
	for (const file of list) {
		const ref = continuationRef(file.header);
		if (!ref || ref === file.id) continue;
		const parent = resolveRef(ref, byId, byStem);
		if (parent && parent !== file) parentOf.set(file, parent);
	}

	// Union-find rather than a walk to the root: a corrupt pair of headers that
	// point at each other must still land in one group, not two.
	const parent = new Map(list.map((file) => [file, file]));
	const find = (node) => {
		let current = node;
		while (parent.get(current) !== current) current = parent.get(current);
		// Path compression keeps a long chain from costing a full walk per node.
		let walk = node;
		while (parent.get(walk) !== current) {
			const next = parent.get(walk);
			parent.set(walk, current);
			walk = next;
		}
		return current;
	};

	for (const [file, target] of parentOf) {
		const left = find(file);
		const right = find(target);
		if (left !== right) parent.set(left, right);
	}

	const chains = new Map();
	for (const file of list) {
		const key = find(file);
		const chain = chains.get(key);
		if (chain) chain.push(file);
		else chains.set(key, [file]);
	}

	const result = [...chains.values()];
	for (const chain of result) {
		chain.sort((a, b) => (b.modified ?? 0) - (a.modified ?? 0) || String(a.path).localeCompare(String(b.path)));
	}
	return result;
}

/** Every session id on the chain, canonical id first. */
export function chainIdsOf(chain) {
	const ids = [];
	for (const file of Array.isArray(chain) ? chain : []) {
		if (typeof file?.id === "string" && file.id && !ids.includes(file.id)) ids.push(file.id);
	}
	return ids;
}

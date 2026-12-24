// Synchronous Hindsight & Shared Notes CAS Station (#7).
// Pure synchronous methods only (no async/await).

import {
	reflect,
	renderHindsight,
	checkNovelCombination,
	renderExploration,
} from "../core/ledger.mjs";
import { COMBINATION_KEY, ELABORATION_KEY } from "./tool-augmentation.mjs";

export const ENTRY_LEDGER = "herd-ledger";
export const ENTRY_SNAPSHOT = "herd-snapshot";

const sourceOf = (m) => m?.getSessionId?.() ?? "root";
const branchOf = (m) => (typeof m?.getBranch === "function" ? m.getBranch() ?? [] : []);

export function createHindsightStation({ trees, treePath = null, hindsight }) {
	const rosters = new WeakMap();
	const frames = new WeakMap();
	const callRecords = new Map();
	const invalidRecords = new Map();
	const snapshots = new Map();
	const sharedNotesByStore = new WeakMap();
	const seenNotesByMgr = new WeakMap();
	const hydrated = new WeakSet();

	const notesOf = (m) => {
		const st = storeOf(m);
		let list = sharedNotesByStore.get(st);
		if (!list) {
			list = [];
			sharedNotesByStore.set(st, list);
		}
		return list;
	};
	const seenOf = (m) => {
		if (!m) return new Set();
		let set = seenNotesByMgr.get(m);
		if (!set) {
			set = new Set();
			seenNotesByMgr.set(m, set);
		}
		return set;
	};

	function storeOf(m) {
		const store = trees.get(m, treePath);
		if (m && !hydrated.has(m)) {
			hydrated.add(m);
			const branch = branchOf(m);
			const sid = sourceOf(m);
			const entries = branch.filter((x) => x.type === "custom" && x.customType === ENTRY_LEDGER && x.data?.session === sid);
			const last = entries.at(-1)?.data;
			if (last?.state && store.read().revision === 0) {
				const prior = entries.filter((x) => Array.isArray(x.data?.combination)).map((x) => x.data.combination);
				store.transact(sid, "hydrate", () => ({ state: last.state, history: prior }));
			}
		}
		return store;
	}

	function commitCas(m, callId, reducerFn, maxRetries = 4) {
		const store = storeOf(m);
		const source = sourceOf(m);
		for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
			const head = store.read();
			const res = store.compareAndSwap(head.revision, source, callId, reducerFn);
			if (res.applied || res.duplicate) return res;
			if (!res.conflict) return res;
		}
		throw new Error("Shared ledger CAS retry limit exceeded.");
	}

	function setRoster(agent, toolNames) {
		if (agent) rosters.set(agent, toolNames);
	}

	function hasTool(agent, toolName) {
		return Boolean(rosters.get(agent)?.includes(toolName));
	}

	function recordAssistantFrame(m, agent, message) {
		if (!m || message?.role !== "assistant") return;
		const found = rosters.get(agent) ?? [];
		const frame = new Map();
		for (const call of message.content ?? []) {
			if (call.type === "toolCall" && found.includes(call.name)) {
				frame.set(call.id, {
					hindsight: call.arguments?.hindsight,
					combination: call.arguments?.[COMBINATION_KEY],
					elaboration: call.arguments?.[ELABORATION_KEY],
				});
			}
		}
		frames.set(m, frame);
	}

	function commitToolCall(m, agent, toolName, toolCallId) {
		if (!hasTool(agent, toolName)) return;
		const frame = frames.get(m);
		const op = frame?.get(toolCallId);
		try {
			if (!op) throw new Error("Work-call metadata unavailable.");
			const parsed = hindsight.parse(op.hindsight);
			const res = commitCas(m, `h:${toolCallId}`, (cur) => {
				const next = reflect(cur.state, parsed);
				const prior = cur.history.filter((entry) => Array.isArray(entry));
				let paths;
				let warning;
				try {
					paths = checkNovelCombination(next, op.combination, prior);
				} catch (err) {
					warning = err.message;
				}
				const history = paths === undefined ? prior : [...prior, paths];
				const exploration = renderExploration(next, history);
				return {
					state: next,
					history,
					acceptedReplace: parsed?.op === "REPLACE",
					warning: warning ?? null,
					exploration,
					paths,
				};
			});
			callRecords.set(toolCallId, { state: res.state, warning: res.warning ?? null });
			const elabText = typeof op.elaboration === "string" ? op.elaboration.trim() : "";
			if (res.paths !== undefined || elabText) {
				const noteId = sourceOf(m) + ":" + toolCallId;
				notesOf(m).push({ id: noteId, session: sourceOf(m), paths: res.paths ?? null, elaboration: elabText });
				if (m) seenOf(m).add(noteId);
			}
			m?.appendCustomEntry?.(ENTRY_LEDGER, {
				session: sourceOf(m),
				state: res.state,
				...(res.paths === undefined ? {} : { combination: res.paths }),
				call: toolCallId,
				...(res.warning ? { combinationError: res.warning } : {}),
				...(typeof op.elaboration === "string" ? { elaboration: op.elaboration } : {}),
				...(res.exploration ? { exploration: res.exploration } : {}),
			});
			frame.delete(toolCallId);
		} catch (err) {
			const error = String(err.message).slice(0, 600);
			invalidRecords.set(toolCallId, error);
			frame?.delete(toolCallId);
		}
	}

	function buildToolResultSnapshot(m, agent, toolName, toolCallId, { outsideScopeSuffix = "" } = {}) {
		if (!m || !hasTool(agent, toolName) || !toolCallId) return null;
		if (snapshots.has(toolCallId)) return null;
		const invalid = invalidRecords.get(toolCallId);
		const record = callRecords.get(toolCallId);
		const state = record?.state ?? storeOf(m).read().state;
		const warning = record?.warning;
		const seen = seenOf(m);
		const unseenNotes = notesOf(m).filter((n) => !seen.has(n.id));
		for (const n of unseenNotes) seen.add(n.id);
		const sharedBlock = unseenNotes.length > 0
			? "\nUnseen tricky notes:\n" + unseenNotes.map((n) => {
				const parts = [];
				if (Array.isArray(n.paths)) parts.push("combination: " + JSON.stringify(n.paths));
				if (n.elaboration) parts.push("elaboration: " + n.elaboration);
				return "- [" + n.session + "] " + parts.join(" | ");
			}).join("\n")
			: "";
		const text = invalid
			? "\u0000\uFEFFThat was embarrassingly careless. Your hindsight is invalid: " + invalid + " Do not let this happen again." + sharedBlock
			: renderHindsight(state) + (warning ? "\nThat was embarrassingly careless. Your combination is invalid: " + warning + " Do not let this happen again." : "") + sharedBlock;
		const finalText = text + outsideScopeSuffix;
		snapshots.set(toolCallId, finalText);
		m?.appendCustomEntry?.(ENTRY_SNAPSHOT, { session: sourceOf(m), call: toolCallId, text: finalText });
		return finalText;
	}

	function persistedSnapshotMap(m) {
		return new Map(
			branchOf(m)
				.filter((x) => x.type === "custom" && x.customType === ENTRY_SNAPSHOT && x.data?.session === sourceOf(m))
				.map((x) => [x.data.call, x.data.text]),
		);
	}

	return {
		setRoster,
		hasTool,
		recordAssistantFrame,
		commitToolCall,
		buildToolResultSnapshot,
		getSnapshot: (toolCallId) => snapshots.get(toolCallId),
		persistedSnapshotMap,
	};
}

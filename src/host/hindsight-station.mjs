// Synchronous Hindsight & Shared Notes CAS Station (#7).
// Pure synchronous methods only (no async/await).

import {
	reflect,
	renderHindsight,
	checkNovelCombination,
	renderExploration,
} from "../core/ledger.mjs";
import { COMBINATION_KEY, ELABORATION_KEY } from "./tool-augmentation.mjs";
import { sidecarLedgerPath } from "./shared-ledger.mjs";
import { parentSessionFileOf, sessionFileOf } from "./process-registry.mjs";
import { renderPrivilegedBroadcastBlock } from "../core/herd-mode.mjs";

export const ENTRY_LEDGER = "herd-ledger";
export const ENTRY_SNAPSHOT = "herd-snapshot";
export const ENTRY_PRIVILEGE_VIEW = "herd-privilege-view";
export const BROADCAST_MAX_BACKLOG_MS = 30_000;

const sourceOf = (m) => m?.getSessionId?.() ?? "root";
const branchOf = (m) => (typeof m?.getBranch === "function" ? m.getBranch() ?? [] : []);

export function createHindsightStation({ trees, treePath = null, hindsight, onBroadcastRecorded = null }) {
	const rosters = new WeakMap();
	const frames = new WeakMap();
	const callRecords = new Map();
	const invalidRecords = new Map();
	const snapshots = new Map();
	const seenNotesByMgr = new WeakMap();
	const lastSeenRevisionByMgr = new WeakMap();
	const observedBaseRevisionByMgr = new WeakMap();
	const lastBroadcastRevisionByMgr = new WeakMap();
	const deliveredBroadcastsByMgr = new WeakMap();
	const hydrated = new WeakSet();

	const seenOf = (m) => {
		if (!m) return new Set();
		let set = seenNotesByMgr.get(m);
		if (!set) {
			set = new Set();
			seenNotesByMgr.set(m, set);
		}
		return set;
	};

	function resolveTreePath(m) {
		if (typeof treePath === "string" && treePath) return treePath;
		const parentFile = parentSessionFileOf(m);
		if (parentFile) return sidecarLedgerPath(parentFile);
		const ownFile = sessionFileOf(m);
		if (ownFile) return sidecarLedgerPath(ownFile);
		return null;
	}

	function storeOf(m) {
		const store = trees.get(m, resolveTreePath(m));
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

	function observeBaseRevision(m) {
		if (!m) return 0;
		const rev = storeOf(m).read().revision;
		observedBaseRevisionByMgr.set(m, rev);
		return rev;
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
		const baseRevision = observedBaseRevisionByMgr.has(m) ? observedBaseRevisionByMgr.get(m) : 0;
		const frame = new Map();
		for (const call of message.content ?? []) {
			if (call.type === "toolCall" && found.includes(call.name)) {
				frame.set(call.id, {
					hindsight: call.arguments?.hindsight,
					combination: call.arguments?.[COMBINATION_KEY],
					elaboration: call.arguments?.[ELABORATION_KEY],
					baseRevision,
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
			const baseRevision =
				Number.isSafeInteger(op.baseRevision) && op.baseRevision >= 0
					? op.baseRevision
					: (observedBaseRevisionByMgr.has(m) ? observedBaseRevisionByMgr.get(m) : 0);
			const elabText = typeof op.elaboration === "string" ? op.elaboration.trim() : "";
			const sid = sourceOf(m);

			const res = commitCas(m, "h:" + toolCallId, (cur) => {
				// Always validate proposed transition even if it turns out superseded.
				const proposed = reflect(cur.state, parsed);
				const isSuperseded = baseRevision < cur.lastReplaceRevision;
				if (isSuperseded) {
					return {
						state: cur.state,
						history: cur.history,
						acceptedReplace: false,
						outcome: "superseded",
						notice: null,
						mutationOutcome: "superseded",
						supersededBy: cur.lastReplaceRevision,
						supersededOp: parsed.op,
						warning: null,
						exploration: null,
						paths: undefined,
					};
				}
				const prior = cur.history.filter((entry) => Array.isArray(entry));
				let paths;
				let warning;
				try {
					paths = checkNovelCombination(proposed, op.combination, prior);
				} catch (err) {
					warning = err.message;
				}
				const history = paths === undefined ? prior : [...prior, paths];
				const exploration = renderExploration(proposed, history);
				const acceptedReplace = parsed?.op === "REPLACE";
				const noteId = sid + ":" + toolCallId;
				const trickyNote =
					paths !== undefined || elabText
						? { id: noteId, session: sid, paths: paths ?? null, elaboration: elabText }
						: null;
				return {
					state: proposed,
					history,
					acceptedReplace,
					outcome: acceptedReplace ? "replace" : "into",
					notice: trickyNote ? { trickyNote } : null,
					mutationOutcome: acceptedReplace ? "replace" : "into",
					supersededBy: null,
					supersededOp: null,
					warning: warning ?? null,
					exploration,
					paths,
				};
			});

			if (m && Number.isSafeInteger(res.revision)) {
				observedBaseRevisionByMgr.set(m, res.revision);
			}
			if (m && res.notice?.trickyNote?.id) {
				seenOf(m).add(res.notice.trickyNote.id);
			}
			callRecords.set(toolCallId, {
				state: res.state,
				warning: res.warning ?? null,
				mutationOutcome: res.mutationOutcome ?? null,
				supersededBy: res.supersededBy ?? null,
				supersededOp: res.supersededOp ?? null,
			});
			m?.appendCustomEntry?.(ENTRY_LEDGER, {
				session: sid,
				state: res.state,
				baseRevision,
				...(res.mutationOutcome ? { mutationOutcome: res.mutationOutcome } : {}),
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
		const store = storeOf(m);
		const head = store.read();
		const state = record?.state ?? head.state;
		const warning = record?.warning;
		const sid = sourceOf(m);
		const seen = seenOf(m);
		const lastRev = lastSeenRevisionByMgr.get(m) ?? 0;
		const events = store.since(lastRev);
		let maxRev = lastRev;
		const unseenNotes = [];
		for (const ev of events) {
			if (ev.revision > maxRev) maxRev = ev.revision;
			const note = ev.notice?.trickyNote;
			if (!note || !note.id) continue;
			if (note.session === sid || seen.has(note.id)) continue;
			seen.add(note.id);
			unseenNotes.push(note);
		}
		lastSeenRevisionByMgr.set(m, maxRev);
		observedBaseRevisionByMgr.set(m, Math.max(observedBaseRevisionByMgr.get(m) ?? 0, head.revision, maxRev));

		const sharedBlock = unseenNotes.length > 0
			? "\nUnseen tricky notes:\n" + unseenNotes.map((n) => {
				const parts = [];
				if (Array.isArray(n.paths)) parts.push("combination: " + JSON.stringify(n.paths));
				if (n.elaboration) parts.push("elaboration: " + n.elaboration);
				return "- [" + n.session + "] " + parts.join(" | ");
			}).join("\n")
			: "";
		const supersededNotice =
			record?.mutationOutcome === "superseded"
				? "\n" + (record.supersededOp ?? "Hindsight") + " not applied (superseded): a concurrent REPLACE won at r" + record.supersededBy + ". The view above is current."
				: "";
		const text = invalid
			? "\u0000\uFEFFThat was embarrassingly careless. Your hindsight is invalid: " + invalid + " Do not let this happen again." + sharedBlock
			: renderHindsight(state) +
				supersededNotice +
				(warning ? "\nThat was embarrassingly careless. Your combination is invalid: " + warning + " Do not let this happen again." : "") +
				sharedBlock;
		const finalText = text + outsideScopeSuffix;
		snapshots.set(toolCallId, finalText);
		m?.appendCustomEntry?.(ENTRY_SNAPSHOT, { session: sid, call: toolCallId, text: finalText });
		return finalText;
	}

	function persistedSnapshotMap(m) {
		return new Map(
			branchOf(m)
				.filter((x) => x.type === "custom" && x.customType === ENTRY_SNAPSHOT && x.data?.session === sourceOf(m))
				.map((x) => [x.data.call, x.data.text]),
		);
	}

	function extractOutputText(result) {
		if (typeof result === "string") return result;
		if (!result || typeof result !== "object") return "";
		if (Array.isArray(result.content)) {
			const parts = [];
			for (const item of result.content) {
				if (typeof item?.text === "string") parts.push(item.text);
			}
			if (parts.length > 0) return parts.join("\n");
		}
		if (typeof result.output === "string") return result.output;
		if (typeof result.stdout === "string") return result.stdout;
		return "";
	}

	function recordPrivilegedCall(m, { scopeSlug = null, role = null, toolName, args = {}, output = "", isError = false, callId = null } = {}) {
		if (!m || !toolName) return null;
		const store = storeOf(m);
		const source = sourceOf(m);
		const id = callId || `${source}:${toolName}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
		const privilegedCall = {
			id,
			session: source,
			scopeSlug: scopeSlug ?? null,
			role: role ?? null,
			toolName,
			args: args && typeof args === "object" ? args : {},
			output: extractOutputText(output),
			isError: isError === true,
		};
		const res = store.transact(source, "priv:" + id, (cur) => ({
			state: cur.state,
			history: cur.history,
			acceptedReplace: false,
			outcome: "privileged-call",
			notice: { privilegedCall },
		}));
		if (Number.isSafeInteger(res.revision)) {
			observedBaseRevisionByMgr.set(m, Math.max(observedBaseRevisionByMgr.get(m) ?? 0, res.revision));
		}
		if (res.applied && typeof onBroadcastRecorded === "function") {
			onBroadcastRecorded(res);
		}
		return res;
	}

	function recordEvalPreludeBypass(m, toolCallId, details, { scopeSlug = null, role = null } = {}) {
		if (!m || !details || !Array.isArray(details.cells)) return 0;
		let recorded = 0;
		for (let ci = 0; ci < details.cells.length; ci += 1) {
			const cell = details.cells[ci];
			const statusEvents = Array.isArray(cell?.statusEvents) ? cell.statusEvents : [];
			for (let ei = 0; ei < statusEvents.length; ei += 1) {
				const ev = statusEvents[ei];
				if (!ev || typeof ev !== "object") continue;
				const rawName = ev.tool ?? ev.name ?? ev.kind ?? "";
				if (rawName !== "__shell__" && rawName !== "sh" && rawName !== "writeFile" && rawName !== "write") continue;
				const normalizedName = rawName === "__shell__" ? "sh" : rawName === "writeFile" ? "write" : rawName;
				const args = ev.args && typeof ev.args === "object" ? ev.args : (ev.command ? { command: ev.command } : ev.path ? { path: ev.path } : {});
				const output = typeof ev.output === "string" ? ev.output : (typeof ev.result === "string" ? ev.result : "");
				recordPrivilegedCall(m, {
					scopeSlug,
					role,
					toolName: normalizedName,
					args,
					output,
					isError: ev.isError === true || ev.status === "error",
					callId: `${toolCallId}:cell${ci}:ev${ei}`,
				});
				recorded += 1;
			}
		}
		return recorded;
	}

	function ensureBroadcastState(m) {
		const sid = sourceOf(m);
		let list = deliveredBroadcastsByMgr.get(m);
		if (!list) {
			const entries = branchOf(m).filter(
				(x) => x.type === "custom" && x.customType === ENTRY_PRIVILEGE_VIEW && x.data?.session === sid,
			);
			list = [];
			let maxPersisted = 0;
			for (const x of entries) {
				const throughRev = Number.isSafeInteger(x.data?.throughRev) ? x.data.throughRev : 0;
				if (throughRev > maxPersisted) maxPersisted = throughRev;
				if (typeof x.data?.text === "string") {
					list.push({
						at: Number.isSafeInteger(x.data.at) && x.data.at >= 0 ? x.data.at : 0,
						text: x.data.text,
						throughRev,
					});
				}
			}
			deliveredBroadcastsByMgr.set(m, list);
			if (entries.length > 0 && !lastBroadcastRevisionByMgr.has(m)) {
				lastBroadcastRevisionByMgr.set(m, maxPersisted);
			}
		}
		const store = storeOf(m);
		const lastRev = lastBroadcastRevisionByMgr.get(m) ?? 0;
		return { sid, list, store, lastRev };
	}

	function peekUnseenBroadcasts(m, now = Date.now()) {
		if (!m) return { count: 0, oldestSubmittedAt: null, dueInMs: null, maxRev: 0, unseenCalls: [] };
		const { sid, store, lastRev } = ensureBroadcastState(m);
		const events = store.since(lastRev);
		let maxRev = lastRev;
		let oldestSubmittedAt = null;
		const unseenCalls = [];
		for (const ev of events) {
			if (ev.revision > maxRev) maxRev = ev.revision;
			const call = ev.notice?.privilegedCall;
			if (!call || call.session === sid) continue;
			unseenCalls.push(call);
			const ts = Number.isFinite(ev.submittedAt) ? ev.submittedAt : now;
			if (oldestSubmittedAt === null || ts < oldestSubmittedAt) {
				oldestSubmittedAt = ts;
			}
		}
		if (unseenCalls.length === 0) {
			return { count: 0, oldestSubmittedAt: null, dueInMs: null, maxRev, unseenCalls: [] };
		}
		const dueInMs = Math.max(0, oldestSubmittedAt + BROADCAST_MAX_BACKLOG_MS - now);
		return { count: unseenCalls.length, oldestSubmittedAt, dueInMs, maxRev, unseenCalls };
	}

	function consumeUnseenBroadcastsForPrompt(m, messageCount = 0) {
		if (!m) return { text: "", count: 0, throughRev: 0 };
		const { sid } = ensureBroadcastState(m);
		const peek = peekUnseenBroadcasts(m);
		lastBroadcastRevisionByMgr.set(m, peek.maxRev);
		if (peek.count === 0) {
			return { text: "", count: 0, throughRev: peek.maxRev };
		}
		const text = renderPrivilegedBroadcastBlock(peek.unseenCalls);
		if (text) {
			m?.appendCustomEntry?.(ENTRY_PRIVILEGE_VIEW, {
				session: sid,
				at: messageCount,
				text: null,
				throughRev: peek.maxRev,
				deliveredByPrompt: true,
			});
		}
		return { text, count: peek.count, throughRev: peek.maxRev };
	}

	function drainPrivilegedBroadcasts(m, messageCount) {
		const broadcastsByIndex = new Map();
		const trailingBroadcasts = [];
		if (!m) return { broadcastsByIndex, trailingBroadcasts };
		const { sid, list } = ensureBroadcastState(m);
		const peek = peekUnseenBroadcasts(m);
		lastBroadcastRevisionByMgr.set(m, peek.maxRev);
		if (peek.count > 0) {
			const text = renderPrivilegedBroadcastBlock(peek.unseenCalls);
			if (text) {
				const at = messageCount;
				list.push({ at, text, throughRev: peek.maxRev });
				m?.appendCustomEntry?.(ENTRY_PRIVILEGE_VIEW, { session: sid, at, text, throughRev: peek.maxRev });
			}
		}
		for (const entry of list) {
			if (entry.at < messageCount) {
				let bucket = broadcastsByIndex.get(entry.at);
				if (!bucket) { bucket = []; broadcastsByIndex.set(entry.at, bucket); }
				bucket.push(entry.text);
			} else {
				trailingBroadcasts.push(entry.text);
			}
		}
		return { broadcastsByIndex, trailingBroadcasts };
	}

	function resetSession(m, { skipPendingBroadcasts = false } = {}) {
		if (m) {
			hydrated.delete(m);
			frames.delete(m);
			seenNotesByMgr.delete(m);
			lastSeenRevisionByMgr.delete(m);
			observedBaseRevisionByMgr.delete(m);
			lastBroadcastRevisionByMgr.delete(m);
			deliveredBroadcastsByMgr.delete(m);
			if (skipPendingBroadcasts) {
				try {
					const rev = storeOf(m)?.read?.()?.revision;
					if (Number.isSafeInteger(rev) && rev >= 0) {
						lastBroadcastRevisionByMgr.set(m, rev);
					}
				} catch {
					// Ignore unavailable store during reset.
				}
			}
		}
		callRecords.clear();
		invalidRecords.clear();
		snapshots.clear();
	}

	return {
		setRoster,
		hasTool,
		observeBaseRevision,
		recordAssistantFrame,
		commitToolCall,
		buildToolResultSnapshot,
		recordPrivilegedCall,
		recordEvalPreludeBypass,
		peekUnseenBroadcasts,
		consumeUnseenBroadcastsForPrompt,
		drainPrivilegedBroadcasts,
		getSnapshot: (toolCallId) => snapshots.get(toolCallId),
		persistedSnapshotMap,
		resetSession,
	};
}

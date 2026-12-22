// UiBridgeStation: synchronous aggregate root for one live omp session.
//
// Ticket Station Method (AGENTS.md §2.1 & §3):
// - Strictly synchronous: zero async/await, zero disk/network I/O.
// - Never imports runtime/tickets/host modules or ManagerStation.
// - Three-phase transitions: Compute -> Commit -> Tail-dispatch capability callback.

import {
	createInteractionLedger,
	openInteraction,
	resolveInteraction,
	closeInteraction,
	listOpenInteractions,
} from "../domain/interaction-race.mjs";
import { applyAgentEvent, countTurnsBefore, messageOrdinalOfId } from "../domain/transcript.mjs";
import { createHistoryWindow } from "../domain/history-window.mjs";
import { stripAnsi } from "../../shared/tool-view.mjs";
import { capMessage, projectSnapshot } from "../domain/snapshot.mjs";
import {
	MAX_HISTORY_LIMIT,
	normalizeHistoryLimit,
	planHistoryPage,
	TURN_ALIGN_LIMIT,
} from "../domain/history-page.mjs";
import { arbitrateDraft } from "../domain/draft-arbiter.mjs";
import { normalizeMetaPatch } from "../domain/meta-normalize.mjs";
import { applyTspOpsToDocument, createEmptyDocument } from "../domain/surface-doc.mjs";
import { parseClientCommand } from "../domain/protocol.mjs";
import { commitTicketResult, ticketResultOutcomes } from "../domain/ticket-result.mjs";
import { createDeltaMerger } from "../domain/delta-merger.mjs";
import {
	applySubagentLifecycle,
	applySubagentProgress,
	createSubagentRegistry,
	hydrateSubagents,
	listSubagents,
} from "../domain/subagents.mjs";
import {
	applyLedgerTelemetry,
	applyPrefixTelemetry,
	createTelemetryState,
	snapshotTelemetry,
} from "../domain/telemetry.mjs";

export { ticketResultOutcomes, createDeltaMerger };

function wireDelta(event, next, priorStreamingId = null) {
	const update = event.assistantMessageEvent;
	if (event.type === "message_start") {
		return { type: "transcript.delta", payload: { kind: "message_start", message: next.streaming } };
	}
	if (event.type === "message_update" && update) {
		if (update.type === "text_delta" || update.type === "thinking_delta") {
			return {
				type: "transcript.delta",
				payload: {
					kind: update.type,
					messageId: next.streaming?.id ?? event.message?.id,
					blockIndex: next.blockIndex ?? 0,
					delta: update.delta ?? "",
				},
			};
		}
		if (
			update.type === "toolcall_start" ||
			update.type === "toolcall_delta" ||
			update.type === "toolcall_end"
		) {
			const block =
				update.type === "toolcall_end"
					? next.streaming?.blocks?.find(
							(item) => item.type === "toolCall" && item.id === update.toolCallId,
						)
					: null;
			return {
				type: "transcript.delta",
				payload: {
					kind: update.type,
					messageId: next.streaming?.id ?? event.message?.id,
					toolCallId: update.toolCallId,
					toolName: update.toolName,
					argsText: update.argumentsDelta ?? "",
					args: block?.args,
					delta: update.argumentsDelta ?? "",
				},
			};
		}
	}
	if (event.type === "message_end") {
		return {
			type: "transcript.delta",
			payload: {
				kind: "message_end",
				messageId: event.message?.id ?? priorStreamingId ?? next.streaming?.id,
			},
		};
	}
	if (event.type === "agent_end") {
		return {
			type: "transcript.delta",
			payload: { kind: "agent_end" },
		};
	}
	if (event.type.startsWith("tool_execution_")) {
		return {
			type: "transcript.delta",
			payload: {
				kind:
					event.type === "tool_execution_start"
						? "tool_start"
						: event.type === "tool_execution_update"
							? "tool_update"
							: "tool_end",
				toolCallId: event.toolCallId,
				toolName: event.toolName,
				args: event.args,
				partialResult: event.partialResult,
				result: event.result,
				isError: Boolean(event.isError),
			},
		};
	}
	return null;
}

const STOP_AFTER_HANDLER = Symbol("stop-after-handler");

function normalizeTodoBudgetItems(raw) {
	const items = Array.isArray(raw)
		? raw
		: raw && typeof raw === "object" && Array.isArray(raw.items)
			? raw.items
			: [];
	const out = [];
	for (const item of items) {
		if (!item || typeof item !== "object") continue;
		const content = typeof item.content === "string" ? item.content : "";
		if (!content) continue;
		const entry = {
			...(typeof item.id === "string" && item.id !== "" ? { id: item.id } : {}),
			...(typeof item.phase === "string" && item.phase !== "" ? { phase: item.phase } : {}),
			content,
			...(typeof item.status === "string" && item.status !== "" ? { status: item.status } : {}),
		};
		for (const key of ["budget", "spent", "remaining", "overdraft"]) {
			if (typeof item[key] === "number" && Number.isFinite(item[key])) entry[key] = item[key];
		}
		out.push(entry);
	}
	return out;
}

// Slash-completion payload cap. The TUI fence already trims its own list before
// handing it over, so this is only a wire-safety ceiling: anything lower than
// the real command count silently hides commands past the cut (web and TUI then
// disagree about what exists), which is what a 50-item cap used to do.
const MAX_COMPLETION_ITEMS = 400;

export function createClientCommandHandlers(transitions, dispatch) {
	return {
		"composer.draft": ({ clientId, payload }) => {
			transitions.applyDraft({ source: "web", ...payload, clientId });
		},
		"manager.history": ({ clientId, payload }) => {
			const page = transitions.historyPage({ before: payload.before, limit: payload.limit });
			dispatch({
				type: "sendClientFrame",
				payload: {
					clientId,
					frame: { type: "history.page", requestId: payload.requestId, ...page },
				},
			});
			return STOP_AFTER_HANDLER;
		},
		"composer.submit": ({ clientId, payload }) => {
			transitions.submitComposer({ ...payload, clientId });
		},
		"session.abort": ({ clientId, payload }) => {
			transitions.abort({ ...payload, clientId });
		},
		"session.set_model": ({ clientId, payload }) => {
			transitions.setModel({ ...payload, clientId });
		},
		"session.set_thinking": ({ clientId, payload }) => {
			transitions.setThinking({ ...payload, clientId });
		},
		"session.set_mode": ({ clientId, payload }) => {
			transitions.setMode({ ...payload, clientId });
		},
		"interaction.respond": ({ payload }) => {
			transitions.resolveInteraction(payload.requestId, "web", payload);
		},
		"surface.event": ({ payload }) => {
			transitions.applySurfaceEvent(payload);
		},
		"surface.keys": ({ payload }) => {
			transitions.applySurfaceKeys(payload);
		},
	};
}

export function createUiBridgeStation(options) {
	const capabilities = options?.capabilities ?? {};
	const ledger = createInteractionLedger();

	const state = {
		seq: 0,
		session: { id: null, file: null, title: null, cwd: options?.cwd ?? null },
		messages: [],
		history: { entries: null, index: null, base: 0 },
		subagents: createSubagentRegistry(),
		todos: [],
		todoBudget: [],
		usage: {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: { total: 0 },
			context: null,
		},
		meta: {
			model: null,
			thinkingLevel: null,
			modes: null,
			busy: false,
			title: null,
			setStatus: null,
			setWorkingMessage: null,
			fence: null,
		},
		draft: {
			rev: 0,
			origin: "tui",
			text: "",
			cursor: { line: 0, col: 0 },
			images: [],
			texts: [],
			composer: {},
		},
		draftTrail: [],
		completion: { open: false, prefix: "", items: [], selectedIndex: -1, enterAccepts: false },
		completionSig: "",
		streaming: null,
		toolExecutions: {},
		widgets: {},
		surface: createEmptyDocument(),
		toasts: [],
		models: [],
		sessions: [],
		queue: { steering: [], followUp: [] },
		fenceStatus: null,
		telemetry: createTelemetryState(),
	};

	function dispatch(event) {
		if (typeof capabilities.dispatch === "function") capabilities.dispatch(event);
	}

	const deltaMerger = createDeltaMerger(dispatch, options?.schedule);

	function pendingInteractions() {
		return listOpenInteractions(ledger).map((entry) => ({
			id: entry.id,
			kind: entry.kind,
			payload: entry.payload,
		}));
	}

	function interactionKind(id) {
		return listOpenInteractions(ledger).find((entry) => entry.id === id)?.kind;
	}

	const history = createHistoryWindow(state);

	function currentHistoryIndex() {
		return history.currentIndex();
	}

	function historyTotal() {
		return history.total();
	}

	function messagesInRange(from, to) {
		return history.range(from, to);
	}

	function resetHistory(entries) {
		history.reset(entries);
	}

	function trimHistoryWindow() {
		history.trim();
	}

	function commitOpenInteraction(request) {
		const result = openInteraction(ledger, request);
		if (!result.ok) return result;
		dispatch({ type: "interaction.open", payload: request });
		return result;
	}

	function commitResolveInteraction(id, source, value) {
		const result = resolveInteraction(ledger, id, source, value);
		if (!result.accepted) return result;
		dispatch({ type: "interaction.close", payload: { requestId: id, resolvedBy: source } });
		return result;
	}

	function snapshot(limit) {
		return projectSnapshot({
			state,
			total: historyTotal(),
			range: messagesInRange,
			interactions: pendingInteractions(),
			limit,
			countEarlierTurns: (start) => countTurnsBefore(currentHistoryIndex(), start),
		});
	}

	function switchSession(ctx) {
		const manager = ctx?.sessionManager;
		state.session = {
			id: manager?.getSessionId?.() ?? null,
			file: manager?.getSessionFile?.() ?? null,
			title: manager?.getSessionName?.() ?? null,
			cwd: ctx?.cwd ?? state.session.cwd,
		};
		for (const openItem of listOpenInteractions(ledger)) {
			closeInteraction(ledger, openItem.id);
		}
		resetHistory(manager?.getBranch?.() ?? []);
		state.subagents = createSubagentRegistry();
		state.telemetry = createTelemetryState();
		state.streaming = null;
		state.toolExecutions = {};
		state.todoBudget = [];
		state.queue = { steering: [], followUp: [] };
		state.usage = {
			tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			cost: { total: 0 },
			context: null,
		};
		state.todos = [];
		dispatch({
			type: "session.switched",
			seq: state.seq ?? 0,
			payload: { snapshot: snapshot() },
		});
		return { ok: true };
	}

	function commitSessionInfo(info) {
		if (!info || typeof info !== "object") return { ok: false };
		const next = { ...state.session };
		if (typeof info.id === "string" || info.id === null) next.id = info.id;
		if (typeof info.file === "string" || info.file === null) next.file = info.file;
		if (typeof info.title === "string" || info.title === null) next.title = info.title;
		if (typeof info.cwd === "string" || info.cwd === null) next.cwd = info.cwd;
		state.session = next;
		const patch = {};
		if (next.title !== undefined) patch.title = next.title;
		if (next.cwd !== undefined) patch.cwd = next.cwd;
		if (Object.keys(patch).length === 0) return { ok: false };
		state.meta = { ...state.meta, ...patch };
		dispatch({ type: "meta.update", payload: patch });
		return { ok: true };
	}

	function commitMeta(patch) {
		const next = normalizeMetaPatch(patch);
		state.meta = { ...state.meta, ...next };
		dispatch({ type: "meta.update", payload: next });
		return { ok: true };
	}

	function commitDraft(input) {
		const text = String(input?.text ?? "");
		const origin = input?.source === "web" ? "web" : "tui";
		const clientId = input?.clientId;
		const requestId = input?.requestId;
		const decision = arbitrateDraft(
			{ rev: state.draft.rev, text: state.draft.text, trail: state.draftTrail },
			{ text, origin },
		);
		if (decision.kind === "noop") {
			if (origin === "web" && clientId && requestId) {
				dispatch({
					type: "sendClientFrame",
					payload: { clientId, frame: { type: "command.result", requestId, ok: true } },
				});
			}
			return { rev: state.draft.rev };
		}
		state.draftTrail = decision.trail;
		if (decision.kind === "echo") return { rev: state.draft.rev };
		const rev = decision.rev;
		state.draft = {
			...state.draft,
			rev,
			origin,
			text,
			cursor: input?.cursor ?? state.draft.cursor,
			images: input?.images ?? state.draft.images,
			texts: input?.texts ?? state.draft.texts,
			composer: input?.composer ?? state.draft.composer,
		};
		dispatch({
			type: origin === "tui" ? "draft.sync" : "syncEditorDraft",
			payload: { rev, origin, text, cursor: state.draft.cursor, clientId, requestId },
		});
		return { rev };
	}

	const station = {
		snapshot,

		registeredSubagentFiles() {
			const files = [];
			for (const item of state.subagents) {
				if (typeof item?.sessionFile === "string" && item.sessionFile) {
					files.push(item.sessionFile);
				}
			}
			return files;
		},

		historyPage(input) {
			if (normalizeHistoryLimit(input?.limit) === null) {
				return { ok: false, code: "invalid_limit" };
			}
			const index = currentHistoryIndex();
			if (!index) {
				const plan = planHistoryPage({
					messages: state.messages,
					before: input?.before,
					limit: input?.limit,
				});
				if (!plan.ok) return plan;
				return {
					ok: true,
					messages: plan.messages.map(capMessage),
					history: plan.history,
				};
			}
			const cursor = String(input?.before ?? "");
			let ordinal = messageOrdinalOfId(index, cursor);
			if (ordinal < 0) {
				const local = state.messages.findIndex((message) => message.id === cursor);
				if (local < 0) return { ok: false, code: "stale_cursor" };
				ordinal = state.history.base + local;
			}
			const floor = Math.max(0, ordinal - MAX_HISTORY_LIMIT - TURN_ALIGN_LIMIT);
			const window = messagesInRange(floor, ordinal + 1);
			const plan = planHistoryPage({
				messages: window,
				before: input?.before,
				limit: input?.limit,
				origin: floor,
			});
			if (!plan.ok) return plan;
			return {
				ok: true,
				messages: plan.messages.map(capMessage),
				history: {
					...plan.history,
					earlierTurns: countTurnsBefore(index, plan.start),
				},
			};
		},

		pendingInteractionKind(id) {
			return interactionKind(id);
		},

		interactionRoute(id) {
			if (interactionKind(id) === "plan_review") {
				return { route: "ticket", ticket: "resolvePlanReviewTicket", reviewId: id };
			}
			return { route: "bridge" };
		},

		openInteraction(request) {
			return commitOpenInteraction(request);
		},

		resolveInteraction(id, source, value) {
			return commitResolveInteraction(id, source, value);
		},

		closeInteraction(id) {
			const closed = closeInteraction(ledger, id);
			if (closed) {
				dispatch({ type: "interaction.close", payload: { requestId: id, resolvedBy: "abort" } });
			}
			return { ok: closed };
		},

		onSubagentLifecycle(event, now = Date.now()) {
			const applied = applySubagentLifecycle(state.subagents, event, now);
			if (!applied.subagent) return { ok: false };
			state.subagents = applied.list;
			// Tail dispatch after state commit.
			dispatch({
				type: "subagent.update",
				payload: {
					subagent: { ...applied.subagent },
					subagents: listSubagents(state.subagents),
				},
			});
			return { ok: true, subagent: applied.subagent };
		},

		onSubagentProgress(event, now = Date.now()) {
			const applied = applySubagentProgress(state.subagents, event, now);
			if (!applied.subagent) return { ok: false };
			state.subagents = applied.list;
			// Tail dispatch after state commit.
			dispatch({
				type: "subagent.update",
				payload: {
					subagent: { ...applied.subagent },
					subagents: listSubagents(state.subagents),
				},
			});
			return { ok: true, subagent: applied.subagent };
		},

		onSubagentsHydrate(runs, now = Date.now()) {
			if (!Array.isArray(runs) || runs.length === 0) return { ok: false, count: state.subagents.length };
			const before = state.subagents;
			const merged = hydrateSubagents(before, runs, now);
			state.subagents = merged;
			dispatch({
				type: "snapshot",
				seq: state.seq ?? 0,
				payload: snapshot(),
			});
			return { ok: true, count: state.subagents.length };
		},

		onTuiCompletionChanged(input) {
			const items = Array.isArray(input?.items)
				? input.items.slice(0, MAX_COMPLETION_ITEMS).map((item) => ({
						value: String(item?.value ?? ""),
						label: String(item?.label ?? item?.value ?? ""),
						description: typeof item?.description === "string" ? item.description : undefined,
						hint: typeof item?.hint === "string" ? item.hint : undefined,
						disabled: item?.disabled === true,
					}))
				: [];
			const completion = {
				open: input?.open === true,
				prefix: String(input?.prefix ?? ""),
				items,
				selectedIndex: Number.isInteger(input?.selectedIndex) ? input.selectedIndex : -1,
				enterAccepts: input?.enterAccepts === true,
			};
			const sig = JSON.stringify(completion);
			if (sig === state.completionSig) return { open: completion.open };
			state.completionSig = sig;
			state.completion = completion;
			dispatch({ type: "completion.state", payload: completion });
			return { open: completion.open };
		},

		applyDraft(input) {
			return commitDraft(input);
		},

		submitComposer(input) {
			const payload = {
				text: String(input?.text ?? ""),
				mode: input?.mode ?? "default",
				attachments: input?.attachments ?? [],
				requestId: input?.requestId,
				clientId: input?.clientId,
			};
			dispatch({ type: "submitComposer", payload });
			return { ok: true };
		},

		abort(input) {
			dispatch({ type: "abort", payload: { clientId: input?.clientId, requestId: input?.requestId } });
			return { ok: true };
		},

		setModel(input) {
			const payload = {
				provider: input?.provider,
				modelId: input?.modelId,
				clientId: input?.clientId,
				requestId: input?.requestId,
			};
			dispatch({ type: "setModel", payload });
			return { ok: true };
		},

		setThinking(input) {
			const payload = {
				level: input?.level,
				clientId: input?.clientId,
				requestId: input?.requestId,
			};
			dispatch({ type: "setThinking", payload });
			return { ok: true };
		},

		setMode(input) {
			const payload = {
				mode: input?.mode,
				action: input?.action,
				objective: input?.objective,
				tokenBudget: input?.tokenBudget,
				prompt: input?.prompt,
				clientId: input?.clientId,
				requestId: input?.requestId,
			};
			dispatch({ type: "setMode", payload });
			return { ok: true };
		},

		applySurfaceEvent(event) {
			dispatch({ type: "surfaceEvent", payload: event });
			return { ok: true };
		},

		applySurfaceKeys(input) {
			dispatch({ type: "surfaceKeys", payload: { data: String(input?.data ?? "") } });
			return { ok: true };
		},

		onSessionHydrate(session, entries) {
			state.session = { ...state.session, ...session };
			resetHistory(entries ?? []);
			dispatch({ type: "snapshot", seq: state.seq ?? 0, payload: snapshot() });
			return { ok: true };
		},

		onSessionSwitch(ctx) {
			return switchSession(ctx);
		},

		onSessionInfoUpdate(info) {
			return commitSessionInfo(info);
		},

		onSessionClear(ctx) {
			return switchSession(ctx);
		},

		onSessionBranch(ctx) {
			return switchSession(ctx);
		},

		onAgentEvent(event) {
			const priorStreamingId = state.streaming?.id ?? null;
			const next = applyAgentEvent(
				{
					messages: state.messages,
					streaming: state.streaming,
					toolExecutions: state.toolExecutions,
				},
				event,
			);
			state.messages = next.messages;
			state.streaming = next.streaming;
			state.toolExecutions = next.toolExecutions;
			if (Object.keys(state.toolExecutions).length > 256) {
				state.toolExecutions = Object.fromEntries(Object.entries(state.toolExecutions).slice(-256));
			}
			trimHistoryWindow();
			state.meta = { ...state.meta, busy: event?.type !== "agent_end" };
			const delta = wireDelta(event, next, priorStreamingId);
			if (delta) {
				state.seq = (state.seq ?? 0) + 1;
				delta.seq = state.seq;
				deltaMerger.push(delta);
			}
			if (event?.type === "message_end" || event?.type === "agent_end") {
				deltaMerger.flush();
				dispatch({ type: "snapshot", seq: state.seq ?? 0, payload: snapshot() });
			}
			if (event?.type === "tool_execution_end" && event?.toolName === "todo") {
				const result = event?.result;
				const details = result && typeof result === "object" ? result.details ?? null : null;
				if (details && typeof details === "object") {
					if (Array.isArray(details.phases)) state.todos = details.phases;
					if (details.todoBudget !== undefined) {
						state.todoBudget = normalizeTodoBudgetItems(details.todoBudget);
					}
					dispatch({ type: "todo.update", payload: { phases: state.todos, budget: state.todoBudget } });
				}
			}
			return { ok: true };
		},

		flushDeltas() {
			deltaMerger.flush();
		},

		onTodoUpdate(phases) {
			state.todos = Array.isArray(phases) ? phases : [];
			if (state.todos.length === 0) state.todoBudget = [];
			dispatch({ type: "todo.update", payload: { phases: state.todos, budget: state.todoBudget } });
			return { ok: true };
		},

		onUsageUpdate(usage) {
			state.usage = { ...state.usage, ...(usage ?? {}) };
			dispatch({ type: "usage.update", payload: state.usage });
			return { ok: true };
		},

		onMetaUpdate(patch) {
			return commitMeta(patch);
		},

		onModelsUpdate(models) {
			state.models = Array.isArray(models) ? models : [];
			dispatch({ type: "meta.update", payload: { models: state.models } });
			return { ok: true };
		},

		onSessionsUpdate(sessions) {
			state.sessions = Array.isArray(sessions) ? sessions : [];
			dispatch({ type: "meta.update", payload: { sessions: state.sessions } });
			return { ok: true };
		},

		onQueueUpdate(queue) {
			state.queue = {
				steering: Array.isArray(queue?.steering) ? queue.steering : [],
				followUp: Array.isArray(queue?.followUp) ? queue.followUp : [],
			};
			dispatch({ type: "meta.update", payload: { queue: state.queue } });
			return { ok: true };
		},

		onWidgetUpdate(key, lines) {
			if (lines === null || lines === undefined) delete state.widgets[key];
			else {
				state.widgets[key] = (Array.isArray(lines) ? lines : [String(lines)]).map((line) =>
					stripAnsi(String(line)),
				);
			}
			dispatch({ type: "widget.update", payload: { key, lines: state.widgets[key] ?? null } });
			return { ok: true };
		},

		onNotify(message, level) {
			const toast = { level: level ?? "info", message: String(message ?? "") };
			state.toasts = [...state.toasts.slice(-19), toast];
			dispatch({ type: "toast", payload: toast });
			return { ok: true };
		},

		onSurfaceFrame(frame) {
			state.surface = applyTspOpsToDocument(state.surface, frame?.ops ?? []);
			dispatch({ type: "surface.frame", payload: frame });
			return { ok: true };
		},

		onClientConnected(clientId) {
			dispatch({ type: "client.connected", payload: { clientId } });
			return { ok: true };
		},

		onClientDisconnected(clientId) {
			dispatch({ type: "client.disconnected", payload: { clientId } });
			return { ok: true };
		},

		onClientCommand(clientId, raw) {
			const parsed = parseClientCommand(raw);
			if (!parsed.ok) {
				const command = raw && typeof raw === "object" ? raw : null;
				const requestId = command?.requestId ?? command?.payload?.requestId;
				if (typeof requestId === "string" && requestId) {
					dispatch({
						type: "sendClientFrame",
						payload: {
							clientId,
							frame: {
								type: "command.result",
								requestId,
								ok: false,
								code: parsed.code,
								...(parsed.message ? { message: parsed.message } : {}),
							},
						},
					});
				} else {
					dispatch({
						type: "client.error",
						payload: {
							clientId,
							ok: false,
							code: parsed.code,
							...(parsed.message ? { message: parsed.message } : {}),
							...(parsed.field ? { field: parsed.field } : {}),
						},
					});
				}
				return parsed;
			}
			const { type, payload } = parsed;
			const handler = clientCommandHandlers[type];
			if (handler) {
				const outcome = handler({ clientId, payload: payload ?? {} });
				if (outcome === STOP_AFTER_HANDLER) return;
			}
			return { ok: true, type };
		},

		reconcileTicketResult(event, result) {
			return commitTicketResult(commitMeta, event, result);
		},

		onTuiDraftChanged(draft) {
			return commitDraft({ source: "tui", ...draft });
		},

		onPlanReviewRequested(review) {
			return commitOpenInteraction({
				id: review?.reviewId ?? review?.id,
				kind: "plan_review",
				payload: review,
			});
		},

		onPlanReviewResolved(review) {
			return commitResolveInteraction(review?.reviewId ?? review?.id, "tui", review);
		},

		onPrefixTelemetry(event) {
			const next = applyPrefixTelemetry(state.telemetry, event);
			if (next === state.telemetry) return { ok: false };
			state.telemetry = next;
			dispatch({
				type: "telemetry.update",
				payload: { telemetry: snapshotTelemetry(state.telemetry) },
			});
			return { ok: true };
		},

		onLedgerTelemetry(event) {
			const next = applyLedgerTelemetry(state.telemetry, event);
			if (next === state.telemetry) return { ok: false };
			state.telemetry = next;
			dispatch({
				type: "telemetry.update",
				payload: { telemetry: snapshotTelemetry(state.telemetry) },
			});
			return { ok: true };
		},
	};

	const clientCommandHandlers = createClientCommandHandlers(
		{
			applyDraft: station.applyDraft,
			historyPage: station.historyPage,
			submitComposer: station.submitComposer,
			abort: station.abort,
			setModel: station.setModel,
			setThinking: station.setThinking,
			setMode: station.setMode,
			resolveInteraction: station.resolveInteraction,
			applySurfaceEvent: station.applySurfaceEvent,
			applySurfaceKeys: station.applySurfaceKeys,
		},
		dispatch,
	);

	return station;
}

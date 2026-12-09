// One-line status widget above the editor aggregating root + all QA sub-sessions,
// plus orthogonal multi-model cost ledger emission on `herd:telemetry:ledger`.
//
// Each session (root and independent QA sub-sessions) owns its own SessionManager
// and contributes its usage bucket to the process-wide shared totals map so `Σ`
// and the Web Workbench ledger always reflect the whole session tree's spend.

import os from "node:os";
import { inferRoleFromScopeId, isValidRole } from "../core/domain/roles.mjs";
import { record } from "./diagnostics.mjs";
import { getProcessRegistry } from "./process-registry.mjs";
import {
	accumulateUsage,
	cacheRate,
	entryUsage,
	hostLabel,
	sessionPrefix,
	totalUsage,
	usageLine,
	usageSnapshot,
	zeroUsage,
} from "./usage.mjs";

export const TELEMETRY_LEDGER_CHANNEL = "herd:telemetry:ledger";

function freshSessionRecord() {
	return {
		totals: zeroUsage(),
		last: zeroUsage(),
		usageText: "",
		prefix: "",
		host: "",
		widgetLine: null,
	};
}

function isSubagentContext(ctx) {
	const agent = ctx?.agent;
	if (!agent) return false;
	if (typeof agent.parentId === "string" && agent.parentId !== "") return true;
	if (agent.kind === "sub" || agent.kind === "subagent") return true;
	return typeof agent.depth === "number" && agent.depth > 0;
}

function roleOfContext(ctx) {
	if (!isSubagentContext(ctx)) return "root";
	const agent = ctx?.agent;
	if (isValidRole(agent?.role)) return agent.role;
	return inferRoleFromScopeId(agent?.id, "qa");
}

function anyPositive(snapshot) {
	return (
		snapshot.input > 0 ||
		snapshot.cacheRead > 0 ||
		snapshot.cacheWrite > 0 ||
		snapshot.output > 0 ||
		snapshot.cost > 0
	);
}

function hostLabelFromProcess() {
	try {
		return hostLabel(os.userInfo().username, os.hostname());
	} catch {
		return null;
	}
}

function modelInfoOf(message, ctx) {
	const provider =
		(typeof message?.provider === "string" && message.provider.trim() !== ""
			? message.provider.trim()
			: null) ??
		(typeof ctx?.model?.provider === "string" && ctx.model.provider.trim() !== ""
			? ctx.model.provider.trim()
			: null) ??
		(typeof ctx?.session?.model?.provider === "string" && ctx.session.model.provider.trim() !== ""
			? ctx.session.model.provider.trim()
			: null) ??
		"unknown";
	const modelId =
		(typeof message?.model === "string" && message.model.trim() !== ""
			? message.model.trim()
			: null) ??
		(typeof ctx?.model?.id === "string" && ctx.model.id.trim() !== ""
			? ctx.model.id.trim()
			: null) ??
		(typeof ctx?.session?.model?.id === "string" && ctx.session.model.id.trim() !== ""
			? ctx.session.model.id.trim()
			: null) ??
		"unknown";
	return { provider, modelId };
}

function sharedStatusState() {
	const state = getProcessRegistry().statusState(() => ({
		sessions: new WeakMap(),
		totals: new Map(),
		buckets: new Map(),
		orphanKey: {},
		activeUsageKey: null,
		displayHost: null,
		rootRecord: null,
		eventBus: null,
	}));
	if (!state.buckets) state.buckets = new Map();
	return state;
}

export function createStatusRuntime(options = {}) {
	const diagnostics = options.diagnostics ?? null;
	const shared = sharedStatusState();

	function canUseWidget(ctx) {
		return Boolean(ctx?.ui && typeof ctx.ui.setWidget === "function" && ctx.hasUI !== false);
	}

	function rememberDisplayHost(ctx) {
		if (canUseWidget(ctx) && !isSubagentContext(ctx)) {
			shared.displayHost = ctx;
		}
	}

	function sessionIdOf(manager) {
		try {
			const id = manager?.getSessionId?.();
			return typeof id === "string" && id !== "" ? id : null;
		} catch {
			return null;
		}
	}

	function keyFor(ctx) {
		const key = ctx?.sessionManager ?? ctx;
		return key && (typeof key === "object" || typeof key === "function") ? key : shared.orphanKey;
	}

	function recordModelBucket(role, provider, modelId, snapshot) {
		const bucketKey = `${role}:${provider}/${modelId}`;
		let bucket = shared.buckets.get(bucketKey);
		if (!bucket) {
			bucket = {
				key: bucketKey,
				role,
				provider,
				modelId,
				usage: zeroUsage(),
				requests: 0,
			};
			shared.buckets.set(bucketKey, bucket);
		}
		accumulateUsage(bucket.usage, snapshot);
		bucket.requests += 1;
	}

	function ledgerSnapshot() {
		const total = totalUsage(shared.totals.values());
		let totalRequests = 0;
		const buckets = [];
		for (const bucket of shared.buckets.values()) {
			totalRequests += bucket.requests;
			buckets.push({
				key: bucket.key,
				role: bucket.role,
				provider: bucket.provider,
				modelId: bucket.modelId,
				input: bucket.usage.input,
				cacheRead: bucket.usage.cacheRead,
				cacheWrite: bucket.usage.cacheWrite,
				output: bucket.usage.output,
				cost: bucket.usage.cost,
				cacheRate: cacheRate(bucket.usage),
				requests: bucket.requests,
			});
		}
		buckets.sort((left, right) => {
			const leftRoot = left.role === "root";
			const rightRoot = right.role === "root";
			if (leftRoot !== rightRoot) return leftRoot ? -1 : 1;
			if (right.cost !== left.cost) return right.cost - left.cost;
			return left.key.localeCompare(right.key);
		});
		return {
			updatedAt: Date.now(),
			total: {
				input: total.input,
				cacheRead: total.cacheRead,
				cacheWrite: total.cacheWrite,
				output: total.output,
				cost: total.cost,
				cacheRate: cacheRate(total),
				requests: totalRequests,
			},
			buckets,
		};
	}

	function emitLedger(bus = shared.eventBus) {
		if (typeof bus?.emit !== "function") return;
		try {
			bus.emit(TELEMETRY_LEDGER_CHANNEL, ledgerSnapshot());
		} catch {
			// Telemetry must never disrupt status updates.
		}
	}

	function readBranchUsage(manager, recordEntry, ctx) {
		try {
			const branch = manager?.getBranchView?.() ?? manager?.getBranch?.() ?? [];
			const role = roleOfContext(ctx);
			for (const entry of Array.isArray(branch) ? branch : []) {
				const usage = entryUsage(entry);
				if (!usage) continue;
				const snap = usageSnapshot(usage);
				accumulateUsage(recordEntry.totals, snap);
				const message = entry?.type === "message" ? entry.message : entry;
				const { provider, modelId } = modelInfoOf(message, ctx);
				recordModelBucket(role, provider, modelId, snap);
			}
		} catch (error) {
			record("status", error, { stage: "branch-usage" });
		}
	}

	function initSessionUsage(ctx, sessionId = sessionIdOf(keyFor(ctx))) {
		const key = keyFor(ctx);
		const recordEntry = freshSessionRecord();
		shared.sessions.set(key, { sessionId, session: recordEntry });
		shared.totals.set(key, recordEntry.totals);
		if (!isSubagentContext(ctx)) shared.rootRecord = recordEntry;
		readBranchUsage(key, recordEntry, ctx);
		return recordEntry;
	}

	function resetTreeTotals(key, ctx) {
		shared.totals.clear();
		shared.buckets.clear();
		const session = initSessionUsage(ctx);
		shared.totals.set(key, session.totals);
		shared.activeUsageKey = null;
		return session;
	}

	function ensureInitialized(ctx) {
		rememberDisplayHost(ctx);
		const key = keyFor(ctx);
		const currentId = sessionIdOf(key);
		const existing = shared.sessions.get(key);
		if (existing && existing.sessionId === currentId) {
			return { key, session: existing.session, created: false };
		}
		const isSessionSwitch = Boolean(existing && existing.sessionId !== currentId);
		if (isSessionSwitch && !isSubagentContext(ctx)) {
			const session = resetTreeTotals(key, ctx);
			return { key, session, created: true };
		}
		const recordEntry = initSessionUsage(ctx, currentId);
		return { key, session: recordEntry, created: true };
	}

	function writeWidget(ctx, line) {
		if (!canUseWidget(ctx)) return false;
		try {
			ctx.ui.setWidget("herd", [line], { placement: "aboveEditor" });
			return true;
		} catch {
			return false;
		}
	}

	function totalOfAllSessions() {
		return totalUsage(shared.totals.values());
	}

	function usageCurrentText(displaySession) {
		const activeKey = shared.activeUsageKey;
		const activeLast = activeKey ? shared.sessions.get(activeKey)?.session?.last : null;
		const current = activeLast && anyPositive(activeLast) ? activeLast : displaySession.last;
		return usageLine(current, totalOfAllSessions());
	}

	function stylePart(ctx, role, text) {
		const theme = ctx?.ui?.theme;
		if (!theme || typeof theme.fg !== "function") return text;
		return theme.fg(role, text);
	}

	function styleUsage(ctx, text) {
		return text
			.split(/(\[¥[^\]\s;]*\])/g)
			.filter((part) => part.length > 0)
			.map((part) => stylePart(ctx, part.startsWith("[¥") ? "accent" : "dim", part))
			.join("");
	}

	function flushWidget(ctx, recordEntry) {
		const isSub = isSubagentContext(ctx);
		const host = !isSub && canUseWidget(ctx) ? ctx : shared.displayHost;
		const targetRecord = isSub && shared.rootRecord ? shared.rootRecord : recordEntry;
		if (!host || !targetRecord) return;

		targetRecord.usageText = usageCurrentText(targetRecord);
		const parts = [];
		if (targetRecord.host) parts.push(stylePart(host, "accent", targetRecord.host));
		if (targetRecord.usageText) parts.push(styleUsage(host, targetRecord.usageText));
		if (targetRecord.prefix) parts.push(stylePart(host, "dim", targetRecord.prefix));
		const issues = typeof diagnostics?.total === "function" ? diagnostics.total() : 0;
		if (issues > 0) parts.push(stylePart(host, "dim", `⚠ ${issues}`));
		if (parts.length === 0) return;

		const line = parts.join(stylePart(host, "dim", "  ---  "));
		if (line === targetRecord.widgetLine) return;
		if (writeWidget(host, line)) targetRecord.widgetLine = line;
	}

	function showUsage(ctx) {
		const { session } = ensureInitialized(ctx);
		flushWidget(ctx, session);
	}

	function showSessionPrefix(ctx) {
		if (isSubagentContext(ctx)) return;
		const { session } = ensureInitialized(ctx);
		let name;
		try {
			name = ctx?.sessionManager?.getSessionName?.();
		} catch {
			name = undefined;
		}
		const prefix = sessionPrefix(name);
		if (prefix === null) return;
		session.prefix = prefix;
		flushWidget(ctx, session);
	}

	function showHost(ctx) {
		if (isSubagentContext(ctx)) return;
		const { session } = ensureInitialized(ctx);
		const label = hostLabelFromProcess();
		if (!label) return;
		session.host = label;
		flushWidget(ctx, session);
	}

	function messageEnd(message, ctx) {
		const { key, session } = ensureInitialized(ctx);
		if (message?.role === "assistant" && message.usage) {
			const snapshot = usageSnapshot(message.usage);
			accumulateUsage(session.totals, snapshot);
			session.last = snapshot;
			shared.activeUsageKey = key;
			const role = roleOfContext(ctx);
			const { provider, modelId } = modelInfoOf(message, ctx);
			recordModelBucket(role, provider, modelId, snapshot);
			emitLedger();
		}
		showSessionPrefix(ctx);
		showHost(ctx);
		flushWidget(ctx, session);
	}

	function safe(handler) {
		return (...args) => {
			try {
				return handler(...args);
			} catch (error) {
				record("status", error);
				return undefined;
			}
		};
	}

	function install(pi) {
		if (pi?.events && typeof pi.events.emit === "function") {
			shared.eventBus = pi.events;
		}
		const on = (event, handler) => {
			try {
				pi?.on?.(event, handler);
			} catch {
				// Continue wiring remaining status hooks.
			}
		};

		on(
			"session_start",
			safe((_event, ctx) => {
				if (pi?.events && typeof pi.events.emit === "function" && !isSubagentContext(ctx)) {
					shared.eventBus = pi.events;
				}
				const { key, created } = ensureInitialized(ctx);
				if (created && !isSubagentContext(ctx)) {
					resetTreeTotals(key, ctx);
				}
				showSessionPrefix(ctx);
				showHost(ctx);
				showUsage(ctx);
				emitLedger(pi?.events ?? shared.eventBus);
			}),
		);

		const handleReset = (event, ctx) => {
			const reason = event?.reason ?? event?.handoffReason;
			if (event?.type === "session_switch" && (reason === "handoff" || event?.handoff === true)) {
				showUsage(ctx);
				return;
			}
			if (!isSubagentContext(ctx)) {
				rememberDisplayHost(ctx);
				resetTreeTotals(keyFor(ctx), ctx);
			}
			showSessionPrefix(ctx);
			showHost(ctx);
			showUsage(ctx);
			emitLedger(pi?.events ?? shared.eventBus);
		};

		on("session_switch", safe(handleReset));
		on("session_branch", safe(handleReset));
		on("message_end", safe((event, ctx) => messageEnd(event?.message, ctx)));
		on("message_update", safe((_event, ctx) => showUsage(ctx)));
		on("message_start", safe((_event, ctx) => showUsage(ctx)));
		on("before_agent_start", safe((_event, ctx) => showUsage(ctx)));
		on(
			"tool_execution_start",
			safe((_event, ctx) => {
				showUsage(ctx);
				queueMicrotask(() => showUsage(ctx));
			}),
		);
		on("tool_execution_update", safe((_event, ctx) => showUsage(ctx)));
		on("tool_execution_end", safe((_event, ctx) => showUsage(ctx)));
	}

	return {
		install,
		initSessionUsage,
		messageEnd,
		showUsage,
		showSessionPrefix,
		showHost,
		ledgerSnapshot,
		stateFor: (ctx) => ensureInitialized(ctx).session,
		totalOfAllSessions,
	};
}

export function installStatus(pi, options = {}) {
	const runtime = createStatusRuntime(options);
	runtime.install(pi);
	return { installed: true, runtime };
}

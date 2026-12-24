// Pure synchronous todo-anchored budget ledger domain.
//
// Budget belongs to todo entries, never to scopes. Each new todo carries a
// self-reported positive integer budget (1 point = one assistant beat =
// 100 centipoints). Every chargeable action must name an eligible open todo. Overdraft is public and never refunded.

export const TODO_ATTRIBUTION_FIELD = "for";
export const BUDGET_SCALE = 100;
export const OVERDRAFT_CIRCUIT_BREAKER_POINTS = 1;
export const OVERDRAFT_CIRCUIT_BREAKER_CP = OVERDRAFT_CIRCUIT_BREAKER_POINTS * BUDGET_SCALE;
export const PANHANDLE_WARNING = "Panhandling is discredit, not rescue.";
export const TODO_OP_NAMES = Object.freeze([
	"init",
	"start",
	"done",
	"rm",
	"drop",
	"append",
	"view",
]);

const FREE_TOOL_NAMES = new Set([
	"todo",
	"task",
	"yield",
	"goal",
	"ask",
	"wait",
	"BlogGet",
]);

const INTERNAL_URI_SCHEMES = new Set([
	"agent",
	"cfg",
	"help",
	"history",
	"issue",
	"local",
	"mcp",
	"omp",
	"pr",
	"proc",
	"skill",
	"ssh",
	"session",
	"xd",
]);

const OPEN_STATUSES = new Set(["pending", "in_progress"]);
const CLOSED_STATUSES = new Set(["completed", "abandoned", "removed"]);

const EXPLORATION_RE =
	/^\s*(read|view|inspect|examine|explore|investigate|understand|analyz(?:e|ing)|analyse|locate|find|search|grep|glob|scan|check|trace|review|research|study|look|阅读|查看|检查|分析|排查|调研|了解|梳理|搜索|定位|探索|研究)/iu;

const CHANGE_RE =
	/(?:^|[^\p{L}\p{N}_])(edit|write|create|add|update|modify|delete|remove|rename|move|fix|implement|refactor|patch|run|build|verify|install|configure|commit|migrate|persist|serialize|wire|replace|drop|start|complete|land)(?:$|[^\p{L}\p{N}_])|改动|编辑|修改|新增|添加|更新|删除|移除|重命名|修复|实现|重构|运行|构建|验证|安装|配置|提交|落地|持久化|序列化/iu;

function isPlainObject(value) {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cloneJson(value) {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(cloneJson);
	const out = {};
	for (const key of Object.keys(value)) out[key] = cloneJson(value[key]);
	return out;
}

function points(cp) {
	const value = Number.isFinite(cp) ? cp : 0;
	return Math.round(value) / BUDGET_SCALE;
}

function roundPoints(value) {
	return Number.isFinite(value) ? Math.round(value * 100) / 100 : 0;
}

export function isFreeTool(name) {
	return typeof name === "string" && FREE_TOOL_NAMES.has(name);
}

export function internalScheme(path) {
	if (typeof path !== "string") return null;
	const end = path.indexOf("://");
	if (end <= 0) return null;
	const scheme = path.slice(0, end).toLowerCase();
	return INTERNAL_URI_SCHEMES.has(scheme) ? scheme : null;
}

export function isInternalUriCall(toolName, args) {
	if (toolName !== "read" && toolName !== "write") return false;
	if (!isPlainObject(args)) return false;
	return internalScheme(args.path) !== null;
}

export function isFreeCall(toolName, args) {
	return isFreeTool(toolName) || isInternalUriCall(toolName, args);
}

export function validateTodoImpactGate(content) {
	const text = typeof content === "string" ? content.trim() : "";
	if (text === "") {
		return { ok: false, reason: "Todo content must be a non-empty string." };
	}
	const exploration = EXPLORATION_RE.test(text);
	const changes = CHANGE_RE.test(text);
	if (exploration && !changes) {
		return {
			ok: false,
			reason:
				"Todo must be an O(1) real-environment change, not pure exploration. Fold reconnaissance into the concrete change it serves.",
		};
	}
	return { ok: true, reason: null };
}

export function normalizeTodoContent(content) {
	return String(content ?? "")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim();
}

function contentMatches(left, right) {
	if (!left || !right) return false;
	if (left === right) return true;
	const min = 6;
	if (left.length >= min && right.length >= min) {
		return left.includes(right) || right.includes(left);
	}
	return false;
}

export function createTodoBudgetLedger() {
	return {
		version: 1,
		nextId: 1,
		items: {},
		order: [],
		sunkSpentCp: 0,
		sunkOverdraftCp: 0,
		panhandleEvents: [],
	};
}

function normalizeItem(raw) {
	if (!isPlainObject(raw) || typeof raw.id !== "string" || raw.id === "") return null;
	const budgetCp = Number.isInteger(raw.budgetCp) && raw.budgetCp >= 0 ? raw.budgetCp : 0;
	const spentCp = Number.isInteger(raw.spentCp) && raw.spentCp >= 0 ? raw.spentCp : 0;
	const status =
		OPEN_STATUSES.has(raw.status) || CLOSED_STATUSES.has(raw.status) ? raw.status : "pending";
	return {
		id: raw.id,
		phase: typeof raw.phase === "string" ? raw.phase : "",
		content: typeof raw.content === "string" ? raw.content : "",
		normalized: typeof raw.normalized === "string" ? raw.normalized : normalizeTodoContent(raw.content),
		status,
		budgetCp,
		spentCp,
		flushedSpentCp:
			Number.isInteger(raw.flushedSpentCp) && raw.flushedSpentCp >= 0 ? raw.flushedSpentCp : 0,
		flushedOverdraftCp:
			Number.isInteger(raw.flushedOverdraftCp) && raw.flushedOverdraftCp >= 0
				? raw.flushedOverdraftCp
				: 0,
		createdBeatKey: typeof raw.createdBeatKey === "string" ? raw.createdBeatKey : null,
	};
}

export function restoreTodoBudgetLedger(snapshot) {
	if (!isPlainObject(snapshot) || snapshot.version !== 1) return createTodoBudgetLedger();
	const ledger = createTodoBudgetLedger();
	const rawItems = isPlainObject(snapshot.items) ? snapshot.items : {};
	const order = [];
	const seen = new Set();
	const sourceOrder = Array.isArray(snapshot.order) ? snapshot.order : [];
	for (const id of sourceOrder) {
		if (typeof id !== "string" || seen.has(id) || !isPlainObject(rawItems[id])) continue;
		const item = normalizeItem(rawItems[id]);
		if (!item || item.id !== id) continue;
		ledger.items[id] = item;
		order.push(id);
		seen.add(id);
	}
	for (const id of Object.keys(rawItems)) {
		if (seen.has(id)) continue;
		const item = normalizeItem(rawItems[id]);
		if (!item || item.id !== id) continue;
		ledger.items[id] = item;
		order.push(id);
	}
	ledger.order = order;
	const maxId = order.reduce((max, id) => {
		const match = /^T(\d+)$/.exec(id);
		return match ? Math.max(max, Number(match[1])) : max;
	}, 0);
	ledger.nextId =
		Number.isInteger(snapshot.nextId) && snapshot.nextId > maxId ? snapshot.nextId : maxId + 1;
	ledger.sunkSpentCp =
		Number.isInteger(snapshot.sunkSpentCp) && snapshot.sunkSpentCp >= 0 ? snapshot.sunkSpentCp : 0;
	ledger.sunkOverdraftCp =
		Number.isInteger(snapshot.sunkOverdraftCp) && snapshot.sunkOverdraftCp >= 0
			? snapshot.sunkOverdraftCp
			: 0;
	ledger.panhandleEvents = Array.isArray(snapshot.panhandleEvents)
		? snapshot.panhandleEvents.map(normalizePanhandleEvent).filter(Boolean)
		: [];
	return ledger;
}

export function serializeTodoBudgetLedger(ledger) {
	const source = isPlainObject(ledger) ? ledger : createTodoBudgetLedger();
	const items = {};
	for (const id of source.order ?? Object.keys(source.items ?? {})) {
		const item = source.items?.[id];
		if (item) items[id] = cloneJson(item);
	}
	return {
		version: 1,
		nextId: Number.isInteger(source.nextId) ? source.nextId : 1,
		items,
		order: Array.isArray(source.order) ? [...source.order] : [],
		sunkSpentCp: Number.isInteger(source.sunkSpentCp) ? source.sunkSpentCp : 0,
		sunkOverdraftCp: Number.isInteger(source.sunkOverdraftCp) ? source.sunkOverdraftCp : 0,
		panhandleEvents: Array.isArray(source.panhandleEvents)
			? source.panhandleEvents.map(cloneJson)
			: [],
	};
}

function isOpenStatus(status) {
	return OPEN_STATUSES.has(status);
}

function openItems(ledger) {
	if (!isPlainObject(ledger) || !isPlainObject(ledger.items)) return [];
	const out = [];
	for (const id of ledger.order ?? []) {
		const item = ledger.items[id];
		if (item && isOpenStatus(item.status)) out.push(item);
	}
	return out;
}

export function hasOpenTodo(ledger) {
	return openItems(ledger).length > 0;
}

function isExplorationTool(toolName) {
	return (
		toolName === "read" ||
		toolName === "grep" ||
		toolName === "glob" ||
		toolName === "find" ||
		toolName === "ast_grep" ||
		toolName === "lsp" ||
		toolName === "web_search"
	);
}

function formatPointsForProbe(cp) {
	const value = points(cp);
	return Number.isInteger(value) ? String(value) : String(roundPoints(value));
}

export function projectTodoBudgetLines(snapshot) {
	const lines = [];
	for (const item of snapshot?.items ?? []) {
		if (!item || !isOpenStatus(item.status)) continue;
		const base = `${item.id} ${item.status} ${formatPointsForProbe(Math.round(item.remaining * BUDGET_SCALE))}/${formatPointsForProbe(Math.round(item.budget * BUDGET_SCALE))} ${item.content}`;
		lines.push(item.overdraft > 0 ? `${base} (+${formatPointsForProbe(Math.round(item.overdraft * BUDGET_SCALE))})` : base);
	}
	return lines;
}

export function planBeatShares(toolCalls) {
	const list = Array.isArray(toolCalls) ? toolCalls : [];
	const chargeable = [];
	const shares = {};
	for (const entry of list) {
		const id = typeof entry?.id === "string" ? entry.id : typeof entry?.toolCallId === "string" ? entry.toolCallId : "";
		const name = typeof entry?.name === "string" ? entry.name : typeof entry?.toolName === "string" ? entry.toolName : "";
		if (id === "" || name === "") continue;
		shares[id] = 0;
		if (isFreeCall(name, entry.args ?? entry.arguments ?? entry.input)) continue;
		chargeable.push(id);
	}
	if (chargeable.length === 0) return shares;
	const base = Math.floor(BUDGET_SCALE / chargeable.length);
	let remainder = BUDGET_SCALE - base * chargeable.length;
	for (const id of chargeable) {
		shares[id] = base + (remainder > 0 ? 1 : 0);
		if (remainder > 0) remainder -= 1;
	}
	return shares;
}

export function validateBlogHindsightShape(hindsight) {
	if (!isPlainObject(hindsight)) {
		return { ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight is required." };
	}
	for (const key of Object.keys(hindsight)) {
		if (key !== "keep" && key !== "append") {
			return {
				ok: false,
				code: "INVALID_BLOG_HINDSIGHT",
				message: "blogHindsight only accepts keep and append.",
			};
		}
	}
	if (!Array.isArray(hindsight.keep)) {
		return { ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.keep must be an array of positive integer ids." };
	}
	for (const id of hindsight.keep) {
		if (!Number.isSafeInteger(id) || id <= 0) {
			return { ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.keep needs positive integer ids." };
		}
	}
	if (!Array.isArray(hindsight.append)) {
		return { ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.append must be an array." };
	}
	for (const entry of hindsight.append) {
		if (!isPlainObject(entry) || typeof entry.q !== "string" || entry.q.trim() === "" || typeof entry.a !== "string" || entry.a.trim() === "") {
			return { ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.append entries need non-empty q and a." };
		}
		for (const key of Object.keys(entry)) {
			if (key !== "q" && key !== "a") {
				return { ok: false, code: "INVALID_BLOG_HINDSIGHT", message: "blogHindsight.append entries only accept q and a." };
			}
		}
	}
	return { ok: true };
}

function validateBudgetedItem(raw, where) {
	if (!isPlainObject(raw)) {
		return { ok: false, code: "INVALID_TODO_ITEM", message: `${where} must be {content, budget}.` };
	}
	for (const key of Object.keys(raw)) {
		if (key !== "content" && key !== "budget") {
			return { ok: false, code: "INVALID_TODO_ITEM", message: `${where} only accepts content and budget.` };
		}
	}
	if (typeof raw.content !== "string" || raw.content.trim() === "") {
		return { ok: false, code: "INVALID_TODO_ITEM", message: `${where}.content must be non-empty.` };
	}
	if (!Number.isInteger(raw.budget) || raw.budget < 1) {
		return {
			ok: false,
			code: "INVALID_TODO_BUDGET",
			message: `${where}.budget must be a positive integer.`,
		};
	}
	const gate = validateTodoImpactGate(raw.content);
	if (!gate.ok) {
		return { ok: false, code: "TODO_EXPLORATION_FORBIDDEN", message: gate.reason };
	}
	return {
		ok: true,
		addition: {
			phase: null,
			content: raw.content.trim(),
			budgetCp: raw.budget * BUDGET_SCALE,
		},
	};
}

export function prepareTodoCallOnLedger(ledger, args) {
	if (!isPlainObject(args)) {
		return { ok: false, code: "INVALID_TODO", message: "todo requires an object argument." };
	}
	const op = args.op;
	if (typeof op !== "string" || !TODO_OP_NAMES.includes(op)) {
		return { ok: false, code: "INVALID_TODO_OP", message: `Unknown todo op: ${String(op)}.` };
	}
	for (const key of Object.keys(args)) {
		if (!["op", "list", "items", "task", "phase", "blogHindsight"].includes(key)) {
			return { ok: false, code: "INVALID_TODO", message: `Unknown todo field: ${key}.` };
		}
	}
	// Older serialized callers may still supply BlogHindsight metadata. It is
	// optional and never drives a new blog mutation in the todo ticket.
	if (args.blogHindsight !== undefined) {
		const blogCheck = validateBlogHindsightShape(args.blogHindsight);
		if (!blogCheck.ok) return blogCheck;
	}

	const additions = [];
	let canonicalArgs = { op };
	if (op === "init") {
		if (!Array.isArray(args.list) || args.list.length === 0) {
			return { ok: false, code: "INVALID_TODO", message: "todo init requires a non-empty list of phases." };
		}
		const list = [];
		for (const [phaseIndex, phaseEntry] of args.list.entries()) {
			if (!isPlainObject(phaseEntry) || typeof phaseEntry.phase !== "string" || phaseEntry.phase.trim() === "" || !Array.isArray(phaseEntry.items) || phaseEntry.items.length === 0) {
				return { ok: false, code: "INVALID_TODO", message: `list[${phaseIndex}] needs a non-empty phase and non-empty items.` };
			}
			for (const key of Object.keys(phaseEntry)) {
				if (key !== "phase" && key !== "items") {
					return { ok: false, code: "INVALID_TODO", message: `list[${phaseIndex}] only accepts phase and items.` };
				}
			}
			const nativeItems = [];
			for (const [itemIndex, rawItem] of phaseEntry.items.entries()) {
				const checked = validateBudgetedItem(rawItem, `list[${phaseIndex}].items[${itemIndex}]`);
				if (!checked.ok) return checked;
				additions.push({ ...checked.addition, phase: phaseEntry.phase.trim() });
				nativeItems.push(checked.addition.content);
			}
			list.push({ phase: phaseEntry.phase.trim(), items: nativeItems });
		}
		canonicalArgs = { op: "init", list };
	} else if (op === "append") {
		if (!Array.isArray(args.items) || args.items.length === 0) {
			return { ok: false, code: "INVALID_TODO_ITEM", message: "todo append requires non-empty items [{content, budget}]." };
		}
		const phase = typeof args.phase === "string" && args.phase.trim() !== "" ? args.phase.trim() : null;
		const nativeItems = [];
		for (const [itemIndex, rawItem] of args.items.entries()) {
			const checked = validateBudgetedItem(rawItem, `items[${itemIndex}]`);
			if (!checked.ok) return checked;
			additions.push({ ...checked.addition, phase });
			nativeItems.push(checked.addition.content);
		}
		canonicalArgs = { op: "append", items: nativeItems, ...(phase ? { phase } : {}) };
	} else {
		if (op !== "view") {
			const task = args.task;
			const validTask =
				(typeof task === "string" && task.trim() !== "") ||
				(Array.isArray(task) && task.length > 0 && task.every((t) => typeof t === "string" && t.trim() !== ""));
			if (!validTask) {
				return { ok: false, code: "INVALID_TODO", message: `todo ${op} requires task text.` };
			}
			canonicalArgs.task = task;
		} else if (args.task !== undefined) {
			canonicalArgs.task = args.task;
		}
		if (args.phase !== undefined) canonicalArgs.phase = args.phase;
	}
	return {
		ok: true,
		prepared: {
			op,
			canonicalArgs,
			additions,
			...(args.blogHindsight === undefined ? {} : { blogHindsight: cloneJson(args.blogHindsight) }),
		},
	};
}

function findExistingMatch(ledger, phase, normalized) {
	const ordered = [...(ledger.order ?? [])].reverse();
	const samePhase = normalizedPhase(phase);
	for (const id of ordered) {
		const item = ledger.items?.[id];
		if (!item) continue;
		if (normalizedPhase(item.phase) !== samePhase) continue;
		if (item.normalized === normalized || contentMatches(item.normalized, normalized)) return item;
	}
	for (const id of ordered) {
		const item = ledger.items?.[id];
		if (item && item.normalized === normalized) return item;
	}
	return null;
}

function normalizedPhase(phase) {
	return typeof phase === "string" ? phase.trim() : "";
}

function flushClosedItem(ledger, item) {
	const spent = Math.max(0, item.spentCp ?? 0);
	const overdraft = Math.max(0, spent - Math.max(0, item.budgetCp ?? 0));
	const spentDelta = spent - Math.max(0, item.flushedSpentCp ?? 0);
	const overdraftDelta = overdraft - Math.max(0, item.flushedOverdraftCp ?? 0);
	if (spentDelta > 0) ledger.sunkSpentCp += spentDelta;
	if (overdraftDelta > 0) ledger.sunkOverdraftCp += overdraftDelta;
	item.flushedSpentCp = spent;
	item.flushedOverdraftCp = overdraft;
}

function normalizeTaskStatus(status) {
	if (OPEN_STATUSES.has(status) || CLOSED_STATUSES.has(status)) return status;
	return "pending";
}

function findTaskEntry(taskEntries, phase, content) {
	const norm = normalizeTodoContent(content);
	const p = normalizedPhase(phase);
	for (const entry of taskEntries) {
		if (normalizedPhase(entry.phase) !== p) continue;
		if (normalizeTodoContent(entry.content) === norm) return entry;
	}
	for (const entry of taskEntries) {
		if (normalizeTodoContent(entry.content) === norm) return entry;
	}
	return null;
}

function findTaskForItem(taskEntries, item) {
	const exact = findTaskEntry(taskEntries, item.phase, item.content);
	if (exact) return exact;
	for (const entry of taskEntries) {
		if (contentMatches(item.normalized, normalizeTodoContent(entry.content))) return entry;
	}
	return null;
}

export function commitTodoCallOnLedger(ledger, prepared, phases) {
	if (!isPlainObject(prepared) || !Array.isArray(phases)) {
		return { ok: false, code: "TODO_COMMIT_FAILED", message: "Native todo result carried no phases." };
	}
	const next = restoreTodoBudgetLedger(serializeTodoBudgetLedger(ledger));
	const taskEntries = [];
	for (const phase of phases) {
		if (!isPlainObject(phase) || typeof phase.name !== "string" || !Array.isArray(phase.tasks)) continue;
		for (const task of phase.tasks) {
			if (!isPlainObject(task) || typeof task.content !== "string") continue;
			taskEntries.push({
				phase: phase.name,
				content: task.content,
				status: normalizeTaskStatus(task.status),
			});
		}
	}
	const additions = Array.isArray(prepared.additions) ? prepared.additions : [];
	const beatKey = typeof prepared.beatKey === "string" ? prepared.beatKey : null;
	const additionIds = [];
	for (const addition of additions) {
		const normalized = normalizeTodoContent(addition.content);
		const existing = findExistingMatch(next, addition.phase, normalized);
		if (existing) {
			const task = findTaskEntry(taskEntries, addition.phase ?? existing.phase, addition.content);
			if (task) {
				existing.phase = task.phase;
				existing.content = task.content;
				existing.normalized = normalizeTodoContent(task.content);
				existing.status = task.status;
			} else {
				existing.status = "pending";
			}
			additionIds.push(existing.id);
			continue;
		}
		const task = findTaskEntry(taskEntries, addition.phase, addition.content);
		const id = `T${next.nextId}`;
		next.nextId += 1;
		const content = task?.content ?? addition.content;
		const phase = task?.phase ?? addition.phase ?? "";
		const status = task ? task.status : "pending";
		next.items[id] = {
			id,
			phase,
			content,
			normalized: normalizeTodoContent(content),
			status,
			budgetCp: addition.budgetCp,
			spentCp: 0,
			flushedSpentCp: 0,
			flushedOverdraftCp: 0,
			createdBeatKey: beatKey,
		};
		next.order.push(id);
		additionIds.push(id);
	}
	for (const id of next.order) {
		const item = next.items[id];
		if (!item) continue;
		const task = findTaskForItem(taskEntries, item);
		if (task) {
			item.phase = task.phase;
			item.content = task.content;
			item.normalized = normalizeTodoContent(task.content);
			item.status = task.status;
		} else if (!isOpenStatus(item.status)) {
			// Already closed and absent from the current list: keep its record and spend.
		} else if (!additionIds.includes(id) || additions.length === 0) {
			item.status = "abandoned";
		} else if (!task) {
			item.status = "abandoned";
		}
		if (!isOpenStatus(item.status)) flushClosedItem(next, item);
	}
	return { ok: true, ledger: next };
}

// Worker todos live in the forked ledger, not the host's independently
// initialized native todo store. Project the same phased result contract.
export function localTodoResult(ledger, prepared) {
	const args = prepared?.canonicalArgs ?? {};
	const phases = [];
	const phaseFor = (name) => {
		let phase = phases.find((entry) => entry.name === name);
		if (!phase) { phase = { name, tasks: [] }; phases.push(phase); }
		return phase;
	};
	const append = (phase, items) => {
		const target = phaseFor(phase);
		for (const content of items) {
			if (!target.tasks.some((task) => task.content === content)) {
				target.tasks.push({ content, status: "pending" });
			}
		}
	};
	if (args.op === "init") {
		for (const p of args.list) append(p.phase, p.items);
	} else {
		for (const item of todoBudgetSnapshot(ledger).items) {
			if (item.status === "removed" || item.status === "abandoned") continue;
			phaseFor(item.phase).tasks.push({ content: item.content, status: item.status });
		}
		if (args.op === "append") {
			append(args.phase ?? phases.at(-1)?.name ?? "Tasks", args.items);
		} else if (args.op !== "view") {
			const requested = Array.isArray(args.task) ? args.task : [args.task];
			for (const content of requested) {
				const matches = phases.flatMap((p) => args.phase && args.phase !== p.name ? [] :
					p.tasks.filter((t) => t.content === content).map((t) => [p, t]));
				if (matches.length !== 1) {
					return { isError: true, content: [{ type: "text", text: "Use exact unambiguous todo task text and phase: " + content }] };
				}
				const [p, task] = matches[0];
				if (args.op === "rm") task.status = "removed";
				else if (args.op === "drop") task.status = "abandoned";
				else if (args.op === "start") task.status = "in_progress";
				else if (args.op === "done") task.status = "completed";
			}
		}
	}
	return {
		content: [{ type: "text", text: "Updated this session's local todo list." }],
		details: { phases },
	};
}

export function todoBudgetSnapshot(ledger) {
	const source = isPlainObject(ledger) ? ledger : createTodoBudgetLedger();
	const items = [];
	for (const id of source.order ?? []) {
		const item = source.items?.[id];
		if (!item) continue;
		const budgetCp = Math.max(0, item.budgetCp ?? 0);
		const spentCp = Math.max(0, item.spentCp ?? 0);
		items.push({
			id: item.id,
			phase: item.phase ?? "",
			content: item.content ?? "",
			status: item.status,
			budget: roundPoints(points(budgetCp)),
			spent: roundPoints(points(spentCp)),
			remaining: roundPoints(points(Math.max(0, budgetCp - spentCp))),
			overdraft: roundPoints(points(Math.max(0, spentCp - budgetCp))),
		});
	}
	return {
		items,
		sunk: {
			spent: roundPoints(points(source.sunkSpentCp ?? 0)),
			overdraft: roundPoints(points(source.sunkOverdraftCp ?? 0)),
		},
		...(Array.isArray(source.panhandleEvents) && source.panhandleEvents.some((e) => e && e.shortfallCp > 0)
			? { panhandle: panhandleSummaryFromLedger(source) }
			: {}),
	};
}

function beatOpenItems(ledger, beatKey) {
	const open = openItems(ledger);
	if (!beatKey) return open;
	return open.filter((item) => !item.createdBeatKey || item.createdBeatKey !== beatKey);
}

export function admitToolActionOnLedger(ledger, { callId = null, toolName, args, shareCp, beatKey = null, nativeFor = false } = {}) {
	const source = isPlainObject(ledger) ? ledger : createTodoBudgetLedger();
	if (isFreeCall(toolName, args)) {
		return { allowed: true, charged: false, free: true };
	}
	const available = beatOpenItems(source, beatKey);
	if (nativeFor) {
		return {
			allowed: false,
			code: "TODO_ATTRIBUTION_UNAVAILABLE",
			message: 'This tool already uses "for" as a native argument. Use a tool that supports todo budget attribution.',
		};
	}
	const target = isPlainObject(args) ? args[TODO_ATTRIBUTION_FIELD] : undefined;
	const targetId = typeof target === "string" ? target.trim() : "";
	if (targetId === "") {
		return {
			allowed: false,
			code: "TODO_ATTRIBUTION_REQUIRED",
			message: 'Required: pass for: "T<k>" with an eligible open todo ID. Missing for blocks execution. If there is no eligible todo, create one and call the tool in a later beat.',
		};
	}
	if (available.length === 0) {
		return {
			allowed: false,
			code: "INVALID_TODO_TARGET",
			message: 'No eligible open todo for this beat. Create a todo and call the tool in a later beat. "none" is not a todo ID.',
		};
	}
	const item = source.items?.[targetId];
	if (!item || !isOpenStatus(item.status) || (item.createdBeatKey && beatKey && item.createdBeatKey === beatKey)) {
		return {
			allowed: false,
			code: "INVALID_TODO_TARGET",
			message: `Todo "${targetId}" is not an open todo for this action. Choose one of: ${available.map((entry) => entry.id).join(", ")}.`,
		};
	}
	const amount = Number.isFinite(shareCp) && shareCp > 0 ? Math.round(shareCp) : BUDGET_SCALE;
	const projectedSpent = item.spentCp + amount;
	const projectedOverdraft = Math.max(0, projectedSpent - item.budgetCp);
	if (
		projectedOverdraft >= OVERDRAFT_CIRCUIT_BREAKER_CP &&
		isExplorationTool(toolName)
	) {
		return {
			allowed: false,
			code: "TODO_BUDGET_EXHAUSTED",
			message: `Todo ${item.id} is over budget (spent ${points(projectedSpent)}/${points(item.budgetCp)}). Exploration is circuit-broken; land a converging write/verification or decompose the todo into O(1) items.`,
		};
	}
	const next = restoreTodoBudgetLedger(serializeTodoBudgetLedger(source));
	const nextItem = next.items[item.id];
	nextItem.spentCp = projectedSpent;
	const remainingCp = Math.max(0, nextItem.budgetCp - projectedSpent);
	const overdraftCp = Math.max(0, projectedSpent - nextItem.budgetCp);
	const warning =
		overdraftCp > 0
			? `Todo ${item.id} budget overdraft: spent ${points(projectedSpent)}/${points(nextItem.budgetCp)} (overdraft ${points(overdraftCp)}). Land the change and mark done, or decompose the todo.`
			: null;
	return {
		allowed: true,
		charged: true,
		ledger: next,
		todoId: item.id,
		amountCp: amount,
		remainingCp,
		overdraftCp,
		notice: `Todo ${item.id} remaining: ${formatPointsForProbe(remainingCp)}.`,
		...(warning ? { warning } : {}),
	};
}

function toPanhandleCp(value) {
	const cp = Math.round(value * BUDGET_SCALE);
	if (
		typeof value !== "number" ||
		!Number.isFinite(value) ||
		!Number.isSafeInteger(cp) ||
		value < 0 ||
		Math.abs(value * BUDGET_SCALE - cp) > 1e-8
	) {
		return null;
	}
	return cp;
}

function normalizePanhandleEvent(raw) {
	if (!isPlainObject(raw) || typeof raw.id !== "string" || raw.id.trim() === "") return null;
	const task = typeof raw.task === "string" ? raw.task : raw.task === null ? null : undefined;
	if (task === undefined) return null;
	const requestedCp = Number.isInteger(raw.requestedCp) && raw.requestedCp >= 0 ? raw.requestedCp : null;
	const availableCp = Number.isInteger(raw.availableCp) && raw.availableCp >= 0 ? raw.availableCp : null;
	const shortfallCp = Number.isInteger(raw.shortfallCp) && raw.shortfallCp >= 0 ? raw.shortfallCp : null;
	if (requestedCp === null || availableCp === null || shortfallCp === null) return null;
	return { id: raw.id, task, requestedCp, availableCp, shortfallCp };
}

function toPanhandleIncidentView(entry) {
	return {
		event: entry.id,
		task: entry.task,
		requested: roundPoints(points(entry.requestedCp)),
		available: roundPoints(points(entry.availableCp)),
		shortfall: roundPoints(points(entry.shortfallCp)),
	};
}

function panhandleSummaryFromLedger(ledger) {
	const incidents = (ledger.panhandleEvents ?? [])
		.filter((entry) => entry && entry.shortfallCp > 0)
		.map(toPanhandleIncidentView);
	const totalShortfallCp = (ledger.panhandleEvents ?? []).reduce(
		(sum, entry) => sum + (entry && entry.shortfallCp > 0 ? entry.shortfallCp : 0),
		0,
	);
	return {
		count: incidents.length,
		points: roundPoints(points(totalShortfallCp)),
		incidents,
		...(incidents.length > 0 ? { warning: PANHANDLE_WARNING } : {}),
	};
}

function formatPanhandleFeedback(entry, count, totalShortfallCp) {
	return `${PANHANDLE_WARNING} ${entry.task ?? "Unassigned work"} needs ${formatPointsForProbe(entry.shortfallCp)} points outside its plan. Budget unchanged. Total: ${count} incident(s) / ${formatPointsForProbe(totalShortfallCp)} points.`;
}

/** Record a planning-demand observation without granting, debiting, or altering any TODO budget. */
export function recordPanhandleOnLedger(ledger, { id, task = null, points: requestedPoints } = {}) {
	const source = isPlainObject(ledger) ? ledger : createTodoBudgetLedger();
	if (typeof id !== "string" || id.trim() === "") {
		return { ok: false, code: "INVALID_PANHANDLE_EVENT", message: "Missing event ID." };
	}
	const requestedCp = toPanhandleCp(requestedPoints);
	if (requestedCp === null) {
		return {
			ok: false,
			code: "INVALID_PANHANDLE_POINTS",
			message: "Expected nonnegative planning points to 2 decimal places.",
		};
	}
	const target = task === null || task === undefined ? null : typeof task === "string" ? task : undefined;
	if (target === undefined) {
		return { ok: false, code: "INVALID_PANHANDLE_TARGET", message: "Invalid TODO target." };
	}
	const events = Array.isArray(source.panhandleEvents) ? source.panhandleEvents : [];
	const existing = events.find((entry) => entry && entry.id === id);
	if (existing) {
		if (existing.task !== target || existing.requestedCp !== requestedCp) {
			return {
				ok: false,
				code: "PANHANDLE_EVENT_CONFLICT",
				message: `Conflicting event ID: ${id}`,
			};
		}
		const summary = panhandleSummaryFromLedger(source);
		return {
			ok: true,
			ledger: source,
			duplicate: true,
			incident: existing.shortfallCp > 0 ? toPanhandleIncidentView(existing) : null,
			feedback:
				existing.shortfallCp > 0
					? formatPanhandleFeedback(
							existing,
							summary.count,
							Math.round(summary.points * BUDGET_SCALE),
						)
					: null,
			panhandle: summary,
		};
	}
	const item = target === null ? null : source.items?.[target];
	if (target !== null && !item) {
		return { ok: false, code: "UNKNOWN_TODO_TARGET", message: `Unknown TODO: ${target}` };
	}
	const availableCp = item && isOpenStatus(item.status) ? Math.max(0, item.budgetCp - item.spentCp) : 0;
	const shortfallCp = Math.max(0, requestedCp - availableCp);
	const entry = { id, task: target, requestedCp, availableCp, shortfallCp };
	const next = restoreTodoBudgetLedger(serializeTodoBudgetLedger(source));
	next.panhandleEvents.push(entry);
	const summary = panhandleSummaryFromLedger(next);
	const feedback =
		shortfallCp > 0
			? formatPanhandleFeedback(entry, summary.count, Math.round(summary.points * BUDGET_SCALE))
			: null;
	return {
		ok: true,
		ledger: next,
		duplicate: false,
		incident: shortfallCp > 0 ? toPanhandleIncidentView(entry) : null,
		feedback,
		panhandle: summary,
	};
}

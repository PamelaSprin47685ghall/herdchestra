import { isRecord } from "../protocol/guards";

export type Scope = "global" | "project";
export type Agent = { name: string; models: string[] };
export type Role = string | string[];
export type Values = {
	taskModel: Role | null;
	agentModels: Record<string, Role> | null;
	concurrency: number | null;
	parallelLimit: number | null;
	depth: number | null;
	runtime: number | null;
	budget: number | null;
	plan: boolean | null;
	vibe: boolean | null;
	herdVibe: boolean | null;
	review: string | null;
	herdchestra: boolean | null;
	model: string | null;
	thinking: string | null;
	compaction: boolean | null;
	retry: boolean | null;
	retries: number | null;
};
export type Field = keyof Values;
export const labels = {
	taskModel: "默认子代理模型", agentModels: "按代理类型指定模型",
	concurrency: "最大并发数", parallelLimit: "上次并发数", depth: "最大嵌套深度",
	runtime: "最长运行时间", budget: "请求软预算",
	plan: "Plan 模式", vibe: "Vibe 模式", herdVibe: "Vibe 编排", review: "自动审查",
	model: "新对话默认模型", thinking: "默认思考强度", compaction: "自动压缩上下文",
	retry: "自动重试", retries: "最多重试", herdchestra: "Herdchestra 编排",
};
export const sections = {
	models: ["model", "thinking"], context: ["compaction", "retry", "retries"], herd: ["herdchestra", "herdVibe", "review"],
	agents: ["taskModel", "agentModels", "concurrency", "parallelLimit", "depth", "runtime", "budget"],
	modes: ["plan", "vibe"],
} as const;
export const fields = Object.keys(labels) as Field[];
export const levels = new Map([
	["auto", "自动"], ["minimal", "最低"], ["low", "低"], ["medium", "中"],
	["high", "高"], ["xhigh", "很高"], ["max", "最高"],
]);

export type Draft = {
	agents: Agent[];
	host: string;
	file: string;
	version: string;
	parentVersion?: string;
	global?: Values;
	recent?: { global: string | null; project: string | null } | null;
	inherited: Values;
	values: Values;
	saved: Values;
};
function valid(value: unknown): value is Values {
	if (!isRecord(value)) return false;
	const role = (v: unknown) => typeof v === "string" || (Array.isArray(v) && v.every(x => typeof x === "string"));
	return fields.every(key => {
		const v = value[key];
		if (v === null) return true;
		if (key === "taskModel") return role(v);
		if (key === "agentModels") return isRecord(v) && Object.values(v).every(role);
		if (["model", "thinking", "review"].includes(key)) return typeof v === "string";
		if (["concurrency", "parallelLimit", "depth", "runtime", "budget", "retries"].includes(key)) return typeof v === "number";
		return typeof v === "boolean";
	});
}

export function parseDraft(scope: Scope, raw: unknown): Draft {
	if (!isRecord(raw) || raw.scope !== scope || typeof raw.host !== "string" || typeof raw.file !== "string" ||
		typeof raw.version !== "string" || !valid(raw.values) || !valid(raw.inherited)) throw new Error("unsupported");
	const draft: Draft = {
		agents: Array.isArray(raw.agents) ? raw.agents.filter(a => isRecord(a) && typeof a.name === "string" && Array.isArray(a.models)) : [],
		host: raw.host, file: raw.file, version: raw.version,
		saved: raw.values, values: raw.values, inherited: raw.inherited,
	};
	if (raw.recent === null) draft.recent = null;
	if (isRecord(raw.recent)) {
		draft.recent = {
			global: typeof raw.recent.global === "string" ? raw.recent.global : null,
			project: typeof raw.recent.project === "string" ? raw.recent.project : null,
		};
	}
	if (scope === "project") {
		if (typeof raw.parentVersion !== "string" || !valid(raw.global)) throw new Error("unsupported");
		draft.parentVersion = raw.parentVersion;
		draft.global = raw.global;
	}
	return draft;
}

export function edits(draft: Draft) {
	const patch: Record<string, unknown> = {};
	for (const key of fields) {
		if (key !== "agentModels" && draft.values[key] !== draft.saved[key]) patch[key] = draft.values[key];
	}
	const before = draft.saved.agentModels ?? {};
	const after = draft.values.agentModels ?? {};
	const names = new Set([...Object.keys(before), ...Object.keys(after)]);
	const changes = [...names].filter(name => before[name] !== after[name]);
	if (changes.length) patch.agentModels = Object.fromEntries(changes.map(name => [name, after[name] ?? null]));
	return patch;
}

// Only a confirmed save of the profile we inherited from can advance its version.
// The project file and any unsaved project edits remain independent.
export function afterGlobalSave(project: Draft | undefined, previous: Draft, next: Draft) {
	if (!project || project.parentVersion !== previous.version) return project;
	const inherited = { ...next.inherited };
	for (const key of fields) {
		if (next.saved[key] !== null) Object.assign(inherited, { [key]: next.saved[key] });
	}
	return { ...project, recent: next.recent, parentVersion: next.version, global: next.saved, inherited };
}

export function displayValue(key: Field, value: Values[Field]) {
	if (key === "review") return value === "plusplus" ? "Review++" : value === "plus" ? "Review+" : value === "on" ? "Review" : "关闭";
	if (key === "model" && value === "last") return "使用上次对话的模型（跨项目）";
	if (value === null || (key === "model" && value === "omp")) return "使用 OMP 默认模型";
	if (typeof value === "boolean") return value ? "开启" : "关闭";
	if (key === "thinking") return levels.get(String(value)) ?? String(value);
	return key === "retries" ? value + " 次" : String(value);
}

import { isRecord } from "../protocol/guards";

export type Scope = "global" | "project";
export type Values = {
	herdchestra: boolean | null;
	model: string | null;
	thinking: string | null;
	compaction: boolean | null;
	retry: boolean | null;
	retries: number | null;
};
export type Field = keyof Values;
export const labels = {
	model: "新对话默认模型", thinking: "默认思考强度", compaction: "自动压缩上下文",
	retry: "自动重试", retries: "最多重试", herdchestra: "Herdchestra 编排",
};
export const sections = {
	models: ["model", "thinking"], context: ["compaction", "retry", "retries"], herd: ["herdchestra"],
} as const;
export const fields = Object.keys(labels) as Field[];
export const levels = new Map([
	["auto", "自动"], ["minimal", "最低"], ["low", "低"], ["medium", "中"],
	["high", "高"], ["xhigh", "很高"], ["max", "最高"],
]);

export type Draft = {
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
	return isRecord(value) && fields.every(key => value[key] === null ||
		typeof value[key] === (key === "model" || key === "thinking" ? "string" : key === "retries" ? "number" : "boolean"));
}

export function parseDraft(scope: Scope, raw: unknown): Draft {
	if (!isRecord(raw) || raw.scope !== scope || typeof raw.host !== "string" || typeof raw.file !== "string" ||
		typeof raw.version !== "string" || !valid(raw.values) || !valid(raw.inherited)) throw new Error("unsupported");
	const draft: Draft = {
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
	return Object.fromEntries(fields.filter(key => draft.values[key] !== draft.saved[key]).map(key => [key, draft.values[key]]));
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
	if (key === "model" && value === "last") return "使用上次对话的模型（跨项目）";
	if (value === null || (key === "model" && value === "omp")) return "使用 OMP 默认模型";
	if (typeof value === "boolean") return value ? "开启" : "关闭";
	if (key === "thinking") return levels.get(String(value)) ?? String(value);
	return key === "retries" ? value + " 次" : String(value);
}

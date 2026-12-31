import type { ConnectionState } from "../protocol/client";
import type { BotanicalTone } from "./botanical-tone";

/**
 * 外壳呈现派生：页头徽标、上下文提示、错误文案与侧栏行状态。
 * 全部纯函数，无副作用，供组件渲染与单测直接引用。
 */

const MODE_NAMES = {
	goal: "Goal",
	loop: "Loop",
	plan: "Plan",
} as const;

const MODE_STATUS_COPY: Record<string, string> = {
	active: "进行中",
	running: "进行中",
	in_progress: "进行中",
	inprogress: "进行中",
	paused: "已暂停",
	pause: "已暂停",
	completed: "已完成",
	complete: "已完成",
	done: "已完成",
	success: "已完成",
	finished: "已完成",
	pending: "待启动",
	queued: "待启动",
};

const MODE_HIDDEN_STATUSES = new Set(["", "inactive", "off", "disabled", "none"]);

/**
 * 模式徽标文案：已知状态映射为克制中文标签，未知或未激活状态不显示徽标，
 * 绝不把英文状态枚举原样泄漏到界面。
 */
export function formatModeBadge(
	mode: "goal" | "loop" | "plan",
	status: string | null | undefined,
): string | null {
	const name = MODE_NAMES[mode];
	if (!name) return null;
	const normalized = typeof status === "string" ? status.trim().toLowerCase() : "";
	if (MODE_HIDDEN_STATUSES.has(normalized)) return null;
	const copy = MODE_STATUS_COPY[normalized];
	if (!copy) return null;
	return `${name} · ${copy}`;
}

export interface ContextUsageView {
	percent?: number;
	percentKnown?: boolean;
	tokens?: number | null;
	contextWindow?: number | null;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: number | null;
}

function finiteNumber(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function formatCount(value: number): string {
	return Math.round(value).toLocaleString("zh-CN");
}

/**
 * 上下文用量悬停提示：无数据时如实说未获取；有数据时呈现百分比、token 比率
 * 与输入/输出/缓存分项，保留可核对的细节。
 */
export function formatContextTooltip(
	usage: ContextUsageView | null | undefined,
): string {
	if (!usage) return "上下文用量暂未获取";

	const percentRaw = usage.percentKnown === false ? null : finiteNumber(usage.percent);
	const percent =
		percentRaw === null ? null : Math.floor(Math.max(0, Math.min(100, percentRaw)));
	const tokens = finiteNumber(usage.tokens);
	const contextWindow = finiteNumber(usage.contextWindow);
	const input = finiteNumber(usage.input);
	const output = finiteNumber(usage.output);
	const cacheRead = finiteNumber(usage.cacheRead);
	const cacheWrite = finiteNumber(usage.cacheWrite);
	const cost = finiteNumber(usage.cost);

	const hasBreakdown =
		(input !== null && input > 0) ||
		(output !== null && output > 0) ||
		(cacheRead !== null && cacheRead > 0) ||
		(cacheWrite !== null && cacheWrite > 0) ||
		cost !== null;
	const hasRatio = tokens !== null && contextWindow !== null && contextWindow > 0;

	if (percent === null && tokens === null && !hasBreakdown) {
		return "上下文用量暂未获取";
	}

	const parts: string[] = [];
	parts.push(percent === null ? "上下文用量" : `上下文已用 ${percent}%`);
	if (hasRatio) {
		parts.push(`已用 ${formatCount(tokens)} / 窗口 ${formatCount(contextWindow)} 个 token`);
	} else if (tokens !== null) {
		parts.push(`已用 ${formatCount(tokens)} tokens（暂无窗口上限）`);
	}
	if (input !== null && input > 0) parts.push(`输入 ${formatCount(input)}`);
	if (output !== null && output > 0) parts.push(`输出 ${formatCount(output)}`);
	if (cacheRead !== null && cacheRead > 0) parts.push(`缓存读 ${formatCount(cacheRead)}`);
	if (cacheWrite !== null && cacheWrite > 0) parts.push(`缓存写 ${formatCount(cacheWrite)}`);
	if (cost !== null) parts.push(`费用 $${cost.toFixed(2)}`);
	return parts.join(" · ");
}

const CLIENT_ERROR_COPY: Record<string, string> = {
	selection_superseded: "选择已变化，已切换到最新会话。",
	invalid_payload: "请求内容不完整，未能执行。",
	invalid_json: "请求格式异常，未能执行。",
	unknown_type: "不支持的操作，未能执行。",
	unauthorized: "访问凭据已失效，请重新解锁。",
	timeout: "操作超时，结果尚未确认；请先核对当前状态再重试。",
	not_connected: "连接已断开，操作未执行；待重连后重试。",
	offline: "当前离线，操作未执行；待重连后重试。",
	submission_unconfirmed: "提交结果未知，请先核对会话内容，避免重复发送。",
	unsupported: "当前会话暂不支持这项操作。",
	editor_not_ready: "输入框尚未就绪，请稍候再试。",
	editor_unavailable: "当前会话无法写入输入内容。",
	draft_conflict: "草稿内容已在别处更新，请核对后再发送。",
	invalid_title: "请输入不超过 120 个字符的会话名称。",
	rename_failed: "会话名称保存失败，请重试。",
	rename_pending: "请等待上一次改名完成。",
	rename_timeout: "改名结果尚未确认，请刷新会话列表核对。",
	session_in_use: "会话正由其他进程使用，请在对应的工作台中改名。",
	unknown_model: "这个模型已不可用，请重新打开模型列表。",
	model_rejected: "OMP 未能切换到所选模型，请检查模型配置。",
	invalid_level: "不支持的思考等级，请重新选择。",
	conflict: "请先退出当前的 Plan、Vibe 或目标模式，再切换模式。",
	disabled: "OMP 已禁用该模式或扩展模式控制，请检查宿主配置。",
	busy: "会话正在运行或恢复，请在空闲后重试。",
	mode_rejected: "当前状态无法切换该模式。",
	instance_gone: "对应会话已结束或已关闭。",
	failed: "操作未能完成，请重试。",
	result_unknown: "操作结果尚未确认，请先核对当前状态。",
	launch_failed: "打开会话失败，请确认该会话仍存在后重试。",
	launch_timeout: "启动会话超时，请稍后重试。",
	registration_timeout: "会话进程已启动，但等待连接管理器超时。",
	registration_failed: "会话进程未能完成注册，请重试。",
	snapshot_timeout: "等待会话快照超时，请重试。",
	snapshot_overflow: "会话快照缓冲区已满，请重试。",
	unknown_session: "未找到该会话记录，请刷新会话列表后重试。",
	unavailable: "当前管理器不支持此操作。",
	unsupported_remote: "远端管理器不支持此操作。",
	catalog_failed: "读取会话目录失败，请重试。",
	missing_cwd: "该会话缺少工作目录记录，无法重新启动。",
	missing_path: "该会话缺少会话文件路径，无法重新启动。",
	invalid_cwd: "工作目录已变化或不可用，请重新选择项目目录。",
	workspace_unavailable: "默认附加目录已移动或不可用，请通过「管理工作目录」移除后重新选择。",
	workspace_mismatch: "OMP 实际打开的目录与所选目录不符，请在侧栏检查该会话。",
	directory_changed: "目录已变化或选择已过期，请重新选择目录。",
};

/**
 * 客户端错误文案：已知内部 code 映射为易懂中文；未知 code 优先保留服务端说明，
 * 两者都没有时给出克制的通用提示，绝不裸露英文错误码。
 */
export function describeClientError(
	code: string | null | undefined,
	message?: string | null,
): string {
	const cleanCode = typeof code === "string" ? code.trim() : "";
	const cleanMessage = typeof message === "string" ? message.trim() : "";
	const known = cleanCode ? CLIENT_ERROR_COPY[cleanCode] : undefined;
	if (known) return known;
	if (cleanMessage && /[\u3400-\u9fff]/.test(cleanMessage)) return cleanMessage;
	return "操作未成功，请重试。";
}

/** Whether an internal client error code has a dedicated Chinese mapping. */
export function hasClientErrorCopy(code: string | null | undefined): boolean {
	const cleanCode = typeof code === "string" ? code.trim() : "";
	return cleanCode !== "" && Object.hasOwn(CLIENT_ERROR_COPY, cleanCode);
}

export interface SplitPath {
	parent: string;
	base: string;
	full: string;
}

/**
 * 将绝对路径拆分为父路径与末尾目录名，便于在页头保留完整绝对路径的同时
 * 弱化前缀、突出当前项目名；窄屏截断时优先保留末尾目录名。
 */
export function splitAbsolutePath(cwd: string | null | undefined): SplitPath {
	const full = typeof cwd === "string" ? cwd.trim() : "";
	if (!full) return { parent: "", base: "", full: "" };
	// Strip trailing slashes except root "/"
	const normalized = full.length > 1 ? full.replace(/\/+$/, "") : full;
	if (normalized === "/" || normalized === "") {
		return { parent: "", base: "/", full: "/" };
	}
	const lastSlash = normalized.lastIndexOf("/");
	if (lastSlash < 0) {
		return { parent: "", base: normalized, full: normalized };
	}
	if (lastSlash === 0) {
		return { parent: "/", base: normalized.slice(1), full: normalized };
	}
	return {
		parent: normalized.slice(0, lastSlash + 1),
		base: normalized.slice(lastSlash + 1),
		full: normalized,
	};
}

/**
 * 汇总可快速切换的目录列表：去重、排除当前目录、按出现顺序保留前 limit 条。
 */
export function collectCandidateCwds(
	currentCwd: string | null | undefined,
	candidates: ReadonlyArray<string | null | undefined>,
	limit = 5,
): string[] {
	const current = typeof currentCwd === "string" ? currentCwd.trim().replace(/\/+$/, "") || "/" : "";
	const seen = new Set<string>();
	if (currentCwd && currentCwd.trim()) seen.add(current);
	const out: string[] = [];
	for (const raw of candidates) {
		if (typeof raw !== "string") continue;
		const trimmed = raw.trim();
		if (!trimmed) continue;
		const key = trimmed.length > 1 ? trimmed.replace(/\/+$/, "") : trimmed;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(key);
		if (out.length >= limit) break;
	}
	return out;
}

export interface SidebarRowState {
	tone: BotanicalTone;
	statusTag: string | null;
}

/**
 * 侧栏会话行状态：当前会话的待确认/异常/子代理失败只染当前行，后台运行会话
 * 只标「运行中」，启动中标「启动中」；当前行不重复标注，绝不输出英文标签，
 * 非当前行绝不继承当前会话的状态。
 */
export function resolveSidebarRowState(input: {
	isActive: boolean;
	isBusy: boolean;
	isStarting?: boolean;
	connection: ConnectionState;
	activeHasPendingInteraction: boolean;
	activeHasError: boolean;
	activeHasFailedSubagent: boolean;
}): SidebarRowState {
	const {
		isActive,
		isBusy,
		isStarting = false,
		connection,
		activeHasPendingInteraction,
		activeHasError,
		activeHasFailedSubagent,
	} = input;

	if (isStarting) return { tone: "orange", statusTag: "启动中" };

	if (isActive) {
		// Concurrent conditions must not collapse into one label: a session that is
		// both offline and waiting for an answer loses whichever fact is dropped.
		// Collect every hit in severity order and show at most two.
		const tags: string[] = [];
		let tone: BotanicalTone = "yellow";
		if (activeHasError) {
			tags.push("异常");
			tone = "red";
		}
		if (connection === "offline" || connection === "unauthorized") {
			tags.push("已断开");
			tone = "red";
		}
		if (activeHasPendingInteraction) {
			tags.push("待确认");
			if (tone !== "red") tone = "orange";
		}
		if (activeHasFailedSubagent) {
			tags.push("子代理失败");
			if (tone !== "red") tone = "orange";
		}
		if (
			tags.length === 0 &&
			(connection === "connecting" || connection === "reconnecting")
		) {
			tags.push(connection === "connecting" ? "连接中" : "重连中");
			tone = "orange";
		}
		if (tags.length > 0) {
			return { tone, statusTag: tags.slice(0, 2).join(" · ") };
		}
		return { tone: "yellow", statusTag: null };
	}

	return { tone: "yellow", statusTag: isBusy ? "运行中" : null };
}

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
		parts.push(`已用 ${formatCount(tokens)} / ${formatCount(contextWindow)} tokens`);
	} else if (tokens !== null) {
		parts.push(`已用 ${formatCount(tokens)} tokens`);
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
	if (cleanMessage) return cleanMessage;
	return "操作未成功，请重试。";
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
	isLive: boolean;
	isStarting?: boolean;
	connection: ConnectionState;
	activeHasPendingInteraction: boolean;
	activeHasError: boolean;
	activeHasFailedSubagent: boolean;
}): SidebarRowState {
	const {
		isActive,
		isLive,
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
			tags.push("需关注");
			if (tone !== "red") tone = "orange";
		}
		if (
			tags.length === 0 &&
			(connection === "connecting" || connection === "reconnecting")
		) {
			tags.push("需关注");
			tone = "orange";
		}
		if (tags.length > 0) {
			return { tone, statusTag: tags.slice(0, 2).join(" · ") };
		}
		if (isLive) return { tone: "green", statusTag: null };
		return { tone: "yellow", statusTag: null };
	}

	if (isLive) return { tone: "green", statusTag: "运行中" };
	return { tone: "yellow", statusTag: null };
}

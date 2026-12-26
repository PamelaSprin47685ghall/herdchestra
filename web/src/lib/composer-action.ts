import { sendKeys, deliveries, type Interaction } from "./preferences";
import type { ConnectionState } from "../protocol/client";

export const DELIVERY_MODES = ["interrupt", "steer", "aside", "followUp"] as const;
export type ComposerDeliveryMode = (typeof DELIVERY_MODES)[number];
export const DELIVERY_LABELS = {
	interrupt: "打断",
	...deliveries,
} satisfies Record<ComposerDeliveryMode, string>;

export type ComposerAction = "send" | Interaction["delivery"] | "stop" | "disabled";

export type ComposerDelivery =
	| { kind: "send" }
	| { kind: "stop" }
	| { kind: "choose"; choices: typeof DELIVERY_MODES }
	| { kind: "disabled"; reason: string }
	| { kind: "rejected"; reason: string };

const DISCONNECTED_REASON = "连接已断开，消息未发送；待重连后重试。";

/** The explicit interrupt button is never a keyboard default. */
export function resolveComposerSubmit(input: {
	working: boolean;
	hasContent: boolean;
	preferences?: Interaction;
}): ComposerAction {
	if (input.working) return input.hasContent ? input.preferences?.delivery ?? "aside"
		: input.preferences?.emptyStop === false ? "disabled" : "stop";
	return input.hasContent ? "send" : "disabled";
}

/**
 * 提交语义全积：生成状态 × 内容 × 连接。connected 缺省/undefined 不当已连接。
 */
export function resolveComposerDeliveryChoice(input: {
	working: boolean;
	hasContent: boolean;
	connected?: boolean;
}): ComposerDelivery {
	if (input.connected !== true) {
		return { kind: "rejected", reason: DISCONNECTED_REASON };
	}
	if (!input.hasContent) {
		return input.working
			? { kind: "stop" }
			: { kind: "disabled", reason: "消息为空，请输入内容后再发送。" };
	}
	if (input.working) return { kind: "choose", choices: DELIVERY_MODES };
	return { kind: "send" };
}

/** 断线时拒绝发送并给出可读原因；连接正常返回 null。connected 必须显式为 true。 */
export function resolveComposerBlockedReason(input: {
	connected?: boolean;
}): string | null {
	if (input.connected === true) return null;
	return DISCONNECTED_REASON;
}

/** Only command names are plain text. OMP owns file, mention and argument completion. */
export function slashCommandDraft(text: string, value: string): string | null {
	if (!/^\/(?:[^\s/]*|skill:\S*)$/.test(text)) return null;
	const name = value.replace(/^\//, "");
	if (!name || /[\s"]/.test(name) || (name.includes("/") && !name.startsWith("skill:"))) return null;
	return name === "skill:" ? "/skill:" : `/${name} `;
}

/**
 * 命令补全菜单的唯一可见性判定：菜单渲染与键盘拦截共用，避免菜单不可见时仍吞掉按键。
 */
export function isCompletionMenuVisible(
	completion: { open: boolean; prefix: string; sourceText?: string; items: readonly unknown[] },
	text: string,
): boolean {
	if (!completion.open || !completion.items.length || !text.startsWith("/")) return false;
	if (completion.sourceText !== undefined) return text === completion.sourceText;
	// Older bridges only report the active token.
	return !completion.prefix.startsWith("/") || text.endsWith(completion.prefix);
}

export interface InteractionCardStateView {
	status: "waiting" | "answered" | "error" | "gone";
	label: string;
}

/**
 * 内联等待卡呈现态（纯函数）：未答→waiting（含「等待你的回答」），已 close→answered，
 * 有 error→error，不在等待列表且未答→gone。
 */
export function interactionCardState(
	request: { id: string } | null | undefined,
	state: {
		openInteractions?: readonly { id: string }[];
		resolvedInteractions?: Record<string, string>;
		interactionErrors?: Record<string, { code?: string; message?: string } | undefined>;
	},
): InteractionCardStateView {
	const id = request?.id;
	if (!id) return { status: "gone", label: "" };
	const open = (state.openInteractions ?? []).some((item) => item.id === id);
	const error = state.interactionErrors?.[id];
	if (open && error) return { status: "error", label: "回答未被接受，请重试" };
	if (open) return { status: "waiting", label: "等待你的回答" };
	if (state.resolvedInteractions && id in state.resolvedInteractions) {
		return { status: "answered", label: "已回答" };
	}
	return { status: "gone", label: "" };
}

export interface ConnectionNotice {
	tone: "orange" | "red";
	text: string;
	blocksSend: boolean;
}

export function describeConnectionNotice(connection: ConnectionState): ConnectionNotice | null {
	switch (connection) {
		case "connected":
			return null;
		case "connecting":
			return { tone: "orange", text: "正在连接会话，连接就绪后可发送。", blocksSend: true };
		case "reconnecting":
			return { tone: "orange", text: "连接已中断，正在尝试重连；消息尚未发送。", blocksSend: true };
		case "offline":
			return { tone: "red", text: "连接已断开，消息未发送；待重连后重试。", blocksSend: true };
		case "unauthorized":
			return { tone: "red", text: "当前连接未授权，请重新解锁。", blocksSend: true };
	}
}

export interface SubmitErrorView {
	kind: "not_sent" | "unconfirmed" | "rejected";
	text: string;
}

export function describeSubmitError(error: unknown): SubmitErrorView {
	const text = errorTextOf(error);
	if (text.includes("未发送") || text.includes("未连接")) {
		return { kind: "not_sent", text: "消息未发送，待连接恢复后可重试。" };
	}
	if (
		text.includes("submission_unconfirmed") ||
		text.includes("结果未知") ||
		text.includes("超时")
	) {
		return {
			kind: "unconfirmed",
			text: "消息已提交，但结果尚未确认；请先核对会话记录，再决定是否重发，避免重复发送。",
		};
	}
	const readable = text.trim();
	return {
		kind: "rejected",
		text: /[\u3400-\u9fff]/.test(readable) ? readable : "提交未被接受，请稍后重试。",
	};
}

function errorTextOf(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	if (error && typeof error === "object") {
		const entry = error as { message?: unknown; code?: unknown };
		if (typeof entry.message === "string" && entry.message !== "") return entry.message;
		if (typeof entry.code === "string") return entry.code;
	}
	return "";
}

export function resolveComposerPlaceholder(input: {
	working: boolean;
	canAttachments: boolean;
	preferences?: Interaction;
	connection?: ConnectionState;
}): string {
	if (input.connection === "connecting") return "正在连接会话…";
	if (input.connection === "reconnecting") return "正在重连…";
	if (input.connection === "offline") return "连接已断开，待重连后可输入发送";
	if (input.connection === "unauthorized") return "当前连接未授权，请重新解锁后发送";
	if (input.working) {
		const prefs = input.preferences;
		const shortcut = sendKeys[prefs?.sendKey ?? "enter"];
		const mode = deliveries[prefs?.delivery ?? "aside"];
		return `运行中可打断、引导、择机或排队。${shortcut} 默认${mode}${prefs?.emptyStop === false ? "" : "，留空回车停止"}`;
	}
	return input.canAttachments
		? "描述任务，或拖放文件…"
		: "描述任务…";
}

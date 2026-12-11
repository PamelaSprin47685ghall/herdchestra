export type ComposerAction = "send" | "steer" | "stop" | "disabled";

export type ComposerDeliveryMode = "interrupt" | "steer" | "followUp";

export type ComposerDelivery =
	| { kind: "send" }
	| { kind: "stop" }
	| { kind: "choose"; choices: ["interrupt", "steer", "followUp"] }
	| { kind: "disabled"; reason: string }
	| { kind: "rejected"; reason: string };

const DISCONNECTED_REASON = "连接已断开，消息未发送；待重连后重试。";

/**
 * The footer has exactly one primary action.
 * - running with text/attachments -> steer
 * - running without text -> stop
 * - idle with text -> send
 * - idle without text -> disabled
 */
export function resolveComposerSubmit(input: {
	working: boolean;
	hasContent: boolean;
}): ComposerAction {
	if (input.working) return input.hasContent ? "steer" : "stop";
	return input.hasContent ? "send" : "disabled";
}

/**
 * 提交语义全积：生成状态 × 内容 × 连接。connected 缺省/undefined 不当已连接。
 * 生成中且有内容时必须给出 interrupt(打断) / steer(择机) / followUp(排队) 三片动作（顺序固定）。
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
	if (input.working) return { kind: "choose", choices: ["interrupt", "steer", "followUp"] };
	return { kind: "send" };
}

/** 断线时拒绝发送并给出可读原因；连接正常返回 null。connected 必须显式为 true。 */
export function resolveComposerBlockedReason(input: {
	connected?: boolean;
}): string | null {
	if (input.connected === true) return null;
	return DISCONNECTED_REASON;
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

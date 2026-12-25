import type { UiMessage } from "../protocol/types";
import type { TurnPage } from "./turn-pages";

export const failureLabels = {
	auth: "模型服务拒绝了请求，请检查登录状态或模型权限。",
	network: "无法连接模型服务，请检查网络或稍后重试。",
	timeout: "等待模型回复超时，请稍后重试。",
	rate_limit: "模型服务请求过多，请稍后重试或切换模型。",
	failed: "模型回复失败，请稍后重试或切换模型。",
	empty: "本轮已结束，但没有收到模型回复。",
};

export function failedReply(page: TurnPage) {
	const last = page.processing?.messages.findLast(message => message.role === "assistant");
	if (last) return last.replyFailure ? last : undefined;
	if (!page.processing && !page.extras.length && page.user?.message.replyFailure) return page.user.message;
}

// omp's /retry resumes the failed turn in place, including its original images.
// A normal empty stop has no retryable host turn. Only offer an explicit
// resend for a complete plain-text question, never an editor command.
export function retryText(failed: UiMessage, prompt?: UiMessage) {
	if (failed.replyFailure !== "empty") return failed.replyFailure ? "/retry" : null;
	if (!prompt || prompt.steering || prompt.blocks?.some(block => block.type !== "text")) return null;
	const text = (prompt.blocks?.map(block => block.type === "text" ? block.text : "").join("") || prompt.text || "").trim();
	return !text || /^[/!$]/.test(text) || text.includes("[truncated]") ? null : text;
}

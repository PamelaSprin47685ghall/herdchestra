// Registers the `/web` slash command to surface the local Herdchestra Web URL.

const DEFAULT_REASON = "当前会话不是交互式主会话；请在运行 omp 的终端主会话中输入 /web。";

export function wireCommands({ pi, getStatus } = {}) {
	pi.registerCommand("web", {
		description: "显示本地 Herdchestra Web 地址",
		handler: async (_args, ctx) => {
			const status = getStatus?.() ?? { url: null, reason: DEFAULT_REASON };
			const message = status.url
				? `Herdchestra Web 已就绪：${status.url}`
				: `Herdchestra Web 暂不可用：${status.reason ?? DEFAULT_REASON}`;
			if (typeof ctx?.ui?.notify === "function") {
				ctx.ui.notify(message, status.url ? "info" : "warning");
			}
			return message;
		},
	});
}

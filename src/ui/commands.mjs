// Registers the `/web` slash command to surface the local Herdchestra Web URL.

export function wireCommands({ pi, getStatus } = {}) {
	pi.registerCommand("web", {
		description: "显示本地 Herdchestra Web 地址",
		handler: async (_args, ctx) => {
			const status = getStatus?.() ?? { url: null, reason: "桥接尚未启动" };
			const message = status.url
				? `Herdchestra Web 已就绪：${status.url}`
				: `Herdchestra Web 暂不可用：${status.reason ?? "当前会话不是交互式主会话"}`;
			if (typeof ctx?.ui?.notify === "function") {
				ctx.ui.notify(message, status.url ? "info" : "warning");
			}
			return message;
		},
	});
}

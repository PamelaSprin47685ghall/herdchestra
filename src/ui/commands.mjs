// Registers the `/web` slash command to surface the local Herdchestra Web URL.

const DEFAULT_REASON = "当前会话不是交互式主会话；请在运行 omp 的终端主会话中输入 /web。";

async function webMessage(url) {
	const target = new URL(url);
	const token = target.searchParams.get("token");
	if (token) {
		try {
			const response = await fetch(new URL("/api/browser/pair", target), {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
				redirect: "error",
				signal: AbortSignal.timeout(3000),
			});
			if (response.ok) {
				const { code, link } = await response.json();
				return `Herdchestra Web  ${target.origin}/\n配对码  ${code}  （2 分钟内有效，仅可使用一次）\n或直接打开  ${target.origin}/#pair=${link}`;
			}
			// Managers predating browser sessions return 404 for this endpoint.
			if (response.status !== 404) return "未能生成配对码，请重新运行 /web。";
		} catch {
			return "连接管理器失败，请稍后重新运行 /web。";
		}
	}
	return `Herdchestra Web 已就绪：${url}`;
}

export function wireCommands({ pi, getStatus } = {}) {
	pi.registerCommand("web", {
		description: "显示 Herdchestra Web 地址与一次性配对码",
		handler: async (_args, ctx) => {
			const status = getStatus?.() ?? { url: null, reason: DEFAULT_REASON };
			const message = status.url
				? await webMessage(status.url)
				: `Herdchestra Web 暂不可用：${status.reason ?? DEFAULT_REASON}`;
			if (typeof ctx?.ui?.notify === "function") {
				ctx.ui.notify(message, status.url ? "info" : "warning");
			}
			return message;
		},
	});
}

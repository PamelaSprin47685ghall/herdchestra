import { webCommandTicket } from "./tickets/web-command.mjs";

export function wireCommands({ pi, getStatus, timeoutMs = 20_000 } = {}) {
	pi.registerCommand("web", {
		description: "/web lan 开启并打印局域网 URL；/web lan off 关闭局域网；/web wan 开启并打印云 URL；/web wan off 关闭上云；/web off 全部关闭",
		handler: async (args = "", ctx) => {
			const { message, level } = await webCommandTicket(args.trim(), getStatus, ctx?.signal, timeoutMs);
			ctx?.ui?.notify?.(message, level);
			return message;
		},
	});
}

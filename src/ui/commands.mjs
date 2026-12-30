import { webCommandTicket } from "./tickets/web-command.mjs";

export function wireCommands({ pi, getStatus, timeoutMs = 20_000 } = {}) {
	pi.registerCommand("web", {
		description: "上云并显示九位 PIN 和地址；/web lan 仅查看局域网地址和 PIN；/web off 关闭上云",
		handler: async (args = "", ctx) => {
			const { message, level } = await webCommandTicket(args.trim(), getStatus, ctx?.signal, timeoutMs);
			ctx?.ui?.notify?.(message, level);
			return message;
		},
	});
}

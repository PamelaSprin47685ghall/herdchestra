// Registers the `/web` slash command to surface the local Herdchestra Web URL.

export function wireCommands({ pi, getStatus } = {}) {
	pi.registerCommand("web", {
		description: "Show the local Herdchestra Web UI URL",
		handler: async (_args, ctx) => {
			const status = getStatus?.() ?? { url: null, reason: "bridge not started" };
			const message = status.url
				? `Herdchestra Web: ${status.url}`
				: `Herdchestra Web is not available yet: ${status.reason ?? "session is not a TUI main session"}`;
			if (typeof ctx?.ui?.notify === "function") {
				ctx.ui.notify(message, status.url ? "info" : "warning");
			}
			return message;
		},
	});
}

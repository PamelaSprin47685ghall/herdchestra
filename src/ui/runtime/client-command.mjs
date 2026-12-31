// Host adaptation for browser commands. The Station decides which route an
// interaction takes; this module executes that route and frames the answer. It
// holds no opinion about interaction kinds. Project preferences have a private response, not a transcript frame.
// Other commands are a single hop
// into the Station. The composition root passes live getters so late-bound
// runtime fields stay observable.
export function createClientCommandHandler({ getStation, getTickets, getBridge, getServer, refreshModels, renameSession, changeQueue, record }) {
	const ROUTE_HANDLERS = {
		// A plan review belongs to the host ticket that owns the host's own
		// pending promise; the browser sends labels, the ticket re-measures them.
		ticket: ({ route, payload }) =>
			getTickets()?.[route.ticket]?.({
				reviewId: route.reviewId,
				choice: payload.choice ?? payload.value,
				input: payload.input,
			}),
		bridge: ({ station, payload }) => {
			const result = getBridge().resolve(payload.requestId, payload);
			if (result.ok) station.resolveInteraction(payload.requestId, "web", payload);
			return result;
		},
	};

	return async (command, clientId) => {
		if (command?.type === "manager.rename_session") {
			const { requestId } = command.payload;
			const result = await renameSession(command.payload);
			getServer().sendToClient(clientId, { type: "command.result", requestId, ...result });
			return;
		}
		if (command?.type === "session.queue_change") {
			const requestId = command.payload?.requestId;
			if (typeof requestId !== "string" || !requestId) return;
			const result = changeQueue?.(command.payload) ?? { ok: false, code: "unsupported" };
			getServer().sendToClient(clientId, { type: "command.result", requestId, ...result });
			return;
		}
		if (command?.type === "session.fork") {
			const requestId = command.payload?.requestId;
			if (typeof requestId !== "string" || !requestId) return;
			const result = await getTickets().forkReplyTicket(command.payload);
			getServer().sendToClient(clientId, { type: "command.result", requestId, ...result });
			return;
		}
		if (command?.type === "session.directories") {
			const { requestId } = command.payload;
			const result = await getTickets().sessionDirectoriesTicket(command.payload);
			getServer().sendToClient(clientId, { type: "command.result", requestId, ...result });
			return;
		}
		if (command?.type === "session.refresh_models") {
			const requestId = command.payload?.requestId;
			if (!requestId || !refreshModels) return;
			refreshModels();
			getServer().sendToClient(clientId, { type: "command.result", requestId, ok: true });
			return;
		}
		if (command?.type === "project.settings.read" || command?.type === "project.settings.save") {
			const requestId = command.payload?.requestId;
			if (typeof requestId !== "string" || !requestId) return;
			const result = await getTickets().projectSettingsTicket(command);
			getServer().sendToClient(clientId, { type: "command.result", requestId, ...result });
			return;
		}
		if (command?.type === "interaction.respond") {
			const payload = command.payload ?? {};
			const station = getStation();
			const route = station?.interactionRoute?.(payload.requestId) ?? { route: "bridge" };
			let result;
			try {
				result = await ROUTE_HANDLERS[route.route]?.({ station, route, payload });
			} catch (error) {
				record("interaction-response", error);
				result = { ok: false, code: "failed" };
			}
			const server = getServer();
			if (payload.commandId) {
				server.sendToClient(clientId, {
					type: "command.result",
					requestId: payload.commandId,
					ok: Boolean(result?.ok),
					...(!result?.ok ? { code: result?.code ?? "failed", errors: result?.errors ?? null } : {}),
				});
			}
			if (!result?.ok) {
				server.sendToClient(clientId, {
					type: "interaction.error",
					requestId: payload.requestId,
					code: result?.code ?? "failed",
					errors: result?.errors ?? null,
				});
			}
			return;
		}
		getStation()?.onClientCommand?.(clientId, command);
	};
}

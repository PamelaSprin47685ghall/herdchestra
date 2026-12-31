// Async tickets for ManagerStation: open-session, new-session, and close-instance.
// Every ticket performs the await work and commits back into ManagerStation.

export async function previewSessionTicket({ station, client, command, readSaved }) {
	const { sessionId, requestId } = command;
	if (!sessionId || typeof sessionId !== "string" || sessionId.includes("/") || sessionId.includes("\\")) {
		return station.result(client, requestId, false, "unknown_session");
	}
	const live = station.agentBySessionId(sessionId);
	if (live) return station.select(client, live.instanceId, requestId);
	const { operation } = station.beginOperation(client, requestId, sessionId);
	const snapshot = await readSaved(sessionId).catch(() => null);
	station.showSaved(client, operation, snapshot);
}

export async function savedPageTicket({ station, client, command, readSaved }) {
	const { preview, generation } = client;
	const page = await readSaved(preview.id, command).catch(() => null);
	station.savedPage(client, preview, generation, command.requestId, page);
}

// OMP may include more directories from the project configuration or saved header.
function matchesWorkspace(agent, cwd, paths) {
	return agent.session?.cwd === cwd && (!paths.length || (Array.isArray(agent.launchDirectories) &&
		paths.every(path => agent.launchDirectories.includes(path))));
}

async function launchAndAwait({ station, id, ensureSession }) {
	const outcome = await ensureSession(id, station.catalogOptions());
	if (!outcome?.ok) return { outcome };
	const agent = station.agentById(outcome.instanceId) ?? (await station.waitForSession(id));
	const desired = outcome.workspace;
	if (agent && desired && !matchesWorkspace(agent, desired.cwd, desired.paths)) {
		return { outcome: { ok: false, code: "workspace_mismatch" } };
	}
	return { outcome, agent };
}

export async function openSessionTicket({ station, client, command, ensureSession }) {
	const id = command.sessionId ?? command.payload?.sessionId;
	const requestId = command.requestId ?? command.payload?.requestId;
	const { operation, generation } = station.beginOperation(client, requestId);

	if (typeof id !== "string" || !id || id.includes("/") || id.includes("\\")) {
		station.releaseOperation(client, operation);
		station.result(client, requestId, false, "unknown_session");
		return;
	}

	try {
		let agent = station.agentBySessionId(id);
		if (!agent) {
			if (typeof ensureSession !== "function") {
				station.releaseOperation(client, operation);
				station.result(client, requestId, false, "unavailable");
				return;
			}
			let task = station.openingFor(id);
			if (!task) task = station.trackOpening(id, launchAndAwait({ station, id, ensureSession }));
			const resolved = await task;
			if (!station.operationCurrent(client, operation)) return;
			if (!resolved.outcome?.ok) {
				station.releaseOperation(client, operation);
				station.result(
					client,
					requestId,
					false,
					resolved.outcome?.code ?? "launch_failed",
					resolved.outcome?.message,
				);
				return;
			}
			agent = resolved.agent;
		}

		if (!station.operationCurrent(client, operation)) return;
		station.releaseOperation(client, operation);
		if (!agent) {
			station.result(client, requestId, false, "registration_timeout");
			return;
		}
		if (station.registered(client) && station.generationOf(client) === generation) {
			station.select(client, agent.instanceId, requestId);
		}
	} catch (error) {
		if (!station.operationCurrent(client, operation)) return;
		station.releaseOperation(client, operation);
		throw error;
	}
}

export async function newSessionTicket({ station, client, command, newSession, additionalDirectories, native }) {
	const requestId = command.requestId;
	if (typeof newSession !== "function") {
		station.result(client, requestId, false, "unavailable");
		return;
	}
	if (typeof command.cwd !== "string" || !command.cwd) {
		station.result(client, requestId, false, "invalid_cwd");
		return;
	}

	const { operation, generation } = station.beginOperation(client, requestId);
	station.launchStarted(command.cwd);
	try {
		await Promise.resolve();
		const outcome = await newSession({ cwd: command.cwd, ...(additionalDirectories?.length && { additionalDirectories }) }, station.waitForLaunch);
		if (!station.operationCurrent(client, operation) || !station.registered(client)) return;
		station.releaseOperation(client, operation);
		if (!outcome?.ok) {
			station.result(client, requestId, false, outcome?.code || "launch_failed", outcome?.message);
			return;
		}
		const agent = station.agentById(outcome.instanceId);
		if (!agent || !outcome.launchId || agent.launchId !== outcome.launchId) {
			station.result(client, requestId, false, "registration_failed");
			return;
		}
		if (native && !matchesWorkspace(agent, command.cwd, outcome.additionalDirectories ?? additionalDirectories ?? [])) {
			station.result(client, requestId, false, "workspace_mismatch");
			return;
		}
		if (station.generationOf(client) === generation) {
			station.select(client, agent.instanceId, requestId);
		} else {
			station.result(client, requestId, false, "selection_superseded");
		}
	} catch (error) {
		if (!station.operationCurrent(client, operation) || !station.registered(client)) return;
		station.releaseOperation(client, operation);
		throw error;
	} finally {
		station.launchFinished(command.cwd);
	}
}

export async function closeInstanceTicket({
	station,
	client,
	command,
}) {
	const requestId = command.requestId;
	const target = station.agentById(command.instanceId);
	if (!target) {
		station.result(client, requestId, false, "instance_gone");
		return;
	}

	const survivor = station.firstAgent(command.instanceId);
	if (survivor) {
		station.moveClients(command.instanceId, survivor.instanceId);
	}
	station.shutdown(target, requestId);
	station.publish();
	station.result(client, requestId, true);
}

export async function quitManagerTicket({
	station,
	client,
	command,
	shutdownManager,
	graceMs = 200,
	wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
	const requestId = command?.requestId;
	const count = station.shutdownAll(requestId);
	if (client && requestId) {
		station.result(client, requestId, true);
	}
	if (count > 0 && graceMs > 0) {
		await wait(graceMs);
	}
	if (typeof shutdownManager === "function") {
		await shutdownManager();
	}
}

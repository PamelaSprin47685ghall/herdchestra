// Async tickets for ManagerStation: open-session, new-session, and close-instance.
// Every ticket performs the await work and commits back into ManagerStation.

import { stat } from "node:fs/promises";
import { normalizeDirectoryPath } from "../runtime/fs-dirs.mjs";

/**
 * The Web UI may ask for a session in any project the user can see, not only in
 * a directory that already runs an instance — that was the old gate and it made
 * a fresh project unusable. What still has to hold is that the path names one
 * real directory: `tmux -c` would otherwise fail deep inside the launcher with
 * an opaque error.
 */
async function creatableCwd(raw) {
	const target = normalizeDirectoryPath(raw);
	if (!target || target === "/") return null;
	const info = await stat(target).catch(() => null);
	if (!info?.isDirectory()) return null;
	return target;
}

async function launchAndAwait({ station, id, ensureSession }) {
	const outcome = await ensureSession(id, station.catalogOptions());
	if (!outcome?.ok) return { outcome };
	return {
		outcome,
		agent: station.agentById(outcome.instanceId) ?? (await station.waitForSession(id)),
	};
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

export async function newSessionTicket({ station, client, command, newSession }) {
	const requestId = command.requestId;
	if (typeof newSession !== "function") {
		station.result(client, requestId, false, "unavailable");
		return;
	}
	if (typeof command.cwd !== "string") {
		station.result(client, requestId, false, "invalid_cwd");
		return;
	}
	const cwd = await creatableCwd(command.cwd);
	if (!cwd) {
		station.result(client, requestId, false, "invalid_cwd");
		return;
	}

	const { operation, generation } = station.beginOperation(client, requestId);
	try {
		await Promise.resolve();
		const outcome = await newSession({ cwd }, station.waitForLaunch);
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
		if (station.generationOf(client) === generation) {
			station.select(client, agent.instanceId, requestId);
		} else {
			station.result(client, requestId, false, "selection_superseded");
		}
	} catch (error) {
		if (!station.operationCurrent(client, operation) || !station.registered(client)) return;
		station.releaseOperation(client, operation);
		throw error;
	}
}

function awaitRegistration(station, { instanceId, exceptId, timeout = 5000 }) {
	const deadline = Date.now() + timeout;
	return new Promise((resolve) => {
		const tick = () => {
			const candidate = instanceId ? station.agentById(instanceId) : station.firstAgent(exceptId);
			if (candidate) return resolve(candidate);
			if (Date.now() >= deadline) return resolve(null);
			setTimeout(tick, 10);
		};
		tick();
	});
}

export async function closeInstanceTicket({
	station,
	client,
	command,
	newSession,
	keepaliveCwd,
}) {
	const requestId = command.requestId;
	const target = station.agentById(command.instanceId);
	if (!target) {
		station.result(client, requestId, false, "instance_gone");
		return;
	}

	if (station.agentCount() > 1) {
		const survivor = station.firstAgent(command.instanceId);
		station.moveClients(command.instanceId, survivor?.instanceId);
		station.shutdown(target, requestId);
		station.publish();
		station.result(client, requestId, true);
		return;
	}

	if (typeof newSession !== "function") {
		station.result(client, requestId, false, "unavailable");
		return;
	}

	await Promise.resolve();
	const outcome = await newSession({ cwd: keepaliveCwd }, station.waitForLaunch);
	if (!outcome?.ok) {
		station.result(client, requestId, false, outcome?.code || "launch_failed", outcome?.message);
		return;
	}

	const keepalive = await awaitRegistration(station, {
		instanceId: outcome.instanceId,
		exceptId: command.instanceId,
	});
	if (!keepalive || keepalive.instanceId === command.instanceId) {
		station.result(client, requestId, false, "registration_failed");
		return;
	}

	station.moveClients(command.instanceId, keepalive.instanceId);
	if (client.selected !== keepalive.instanceId) station.select(client, keepalive.instanceId);
	station.shutdown(target, requestId);
	station.publish();
	station.result(client, requestId, true);
}

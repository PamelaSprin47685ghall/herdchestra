import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const worker = fileURLToPath(new URL("../runtime/session-trash.py", import.meta.url));

export function sessionRecycler(root) {
	return async command => {
		const input = new TextEncoder().encode(JSON.stringify(command));
		if (input.length > 1024 * 1024) throw new Error("recycle request too large");
		const proc = Bun.spawn(["python3", "-IB", worker, root], {
			stdin: input, stdout: "pipe", stderr: "inherit",
		});
		const [status, response] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
		if (status !== 0) throw new Error("recycler unavailable");
		return JSON.parse(response);
	};
}

export async function exitWriter(station, plan) {
	station.requestIdleExit(plan);
	// OMP owns its writer. Wait for its explicit consent AND disconnect.
	for (let i = 0; i < 120 && station.waitingForExit(plan); i++) await delay(60);
	if (!station.exitedForTrash(plan)) return false;
	// OMP can append a final continuation or draft as it exits.
	await delay(150);
	return true;
}

async function moveToTrash({ station, recycle, list }, plan) {
	const { id, agent } = plan;
	const find = async () => (await list(station.catalogOptions())).find(row => row.id === id);
	let saved = await find();
	if (!saved?.path) return { code: "trash_unsaved" };
	if (!station.canRecycle(plan)) return { code: "trash_busy" };
	if (agent) {
		if (!await exitWriter(station, plan)) return { code: "trash_busy" };
		saved = await find();
	}
	if (!saved?.path || !station.exitedForTrash(plan)) return { code: "trash_busy" };
	return recycle({ action: "delete", id, title: saved.title || agent?.session?.title || "未命名会话",
		cwd: saved.cwd ?? "", projectId: saved.projectId, sources: [saved.path, ...(saved.previousPaths ?? [])] });
}

export async function sessionTrashTicket(deps, plan) {
	const { station, recycle, sessionList, search, report } = deps;
	const { action, id, token, client, requestId } = plan;
	let outcome;
	try {
		if (action === "restore" && deps.projects && !deps.projects.allowsRestore(plan.item)) {
			outcome = { code: "trash_conflict" };
			return;
		}
		outcome = action === "delete" ? await moveToTrash(deps, plan) : await recycle({ action, id, token });
		if (outcome.ok) {
			if (action === "delete") search.invalidate(id);
			if (action === "purge" || action === "expire") {
				try { station.publishSessionList(sessionList.forget(id)); }
				catch (error) { report("trash-placement", error); }
			}
			station.commitTrash(plan, outcome.item);
		}
	} catch (error) {
		report("session-trash", error);
		// Lost acknowledgement: reconcile the durable manifest without replaying a destructive operation.
		try {
			const { items } = await recycle({ action: "list" });
			const saved = items.find(item => item.id === id);
			if (action === "delete" ? saved : !saved) {
				search.invalidate(id);
				station.commitTrash(plan, saved);
			}
		} catch (error) { report("trash-check", error); }
	} finally {
		station.finishTrash(plan);
		if (client) station.result(client, requestId, Boolean(outcome?.ok), outcome?.code);
	}
}

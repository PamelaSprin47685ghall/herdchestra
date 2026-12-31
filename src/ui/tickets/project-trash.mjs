import { createHmac, randomBytes } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { FileError } from "../runtime/file-policy.mjs";
import { exitWriter } from "./session-trash.mjs";

function check(ok, message = "项目或对话已变化，请重新确认。") {
	if (!ok) throw new FileError(409, message);
}

function directoryId(cwd) {
	try {
		const info = lstatSync(cwd, { bigint: true });
		if (info.isDirectory() && realpathSync(cwd) === cwd) return [info.dev, info.ino, info.birthtimeNs].join("/");
	} catch { /* Missing or moved. */ }
	throw new FileError(409, "找不到原项目目录，请先将原目录移回 " + cwd);
}

export function projectTrashTickets({ station, projects, list, recycle, sessionList, search, report }) {
	const key = randomBytes(32);
	const sign = data => createHmac("sha256", key).update(JSON.stringify(data)).digest("hex");

	async function inspect(id, deadline) {
		const rows = await list({ ...station.catalogOptions(), strict: true });
		const project = projects.get(id);
		check(project && !projects.blocked(project.cwd));
		const { cwd } = project;
		const sessions = rows.filter(row => row.projectId === id && row.cwd === cwd)
			.sort((a, b) => a.id.localeCompare(b.id));
		const members = sessions.map(row => ({ id: row.id, title: row.title || "未命名会话" }));
		const sources = sessions.flatMap(row => [row.path, ...(row.previousPaths ?? [])]);
		const placement = sessionList.apply({ type: "manager.sync_session_list", pinned: [], archived: [] }).list;
		const ids = new Set(members.map(member => member.id));
		const pinned = placement.pinned.filter(value => ids.has(value));
		const archived = placement.archived.filter(value => ids.has(value));
		const title = project.displayName || basename(cwd);
		const item = { kind: "project", id, cwd, title, members, identity: directoryId(cwd) };
		const revision = sign([item, pinned, archived, project.archived, deadline]);
		return { item, sources, revision, pinned: pinned.length, archived: archived.length };
	}

	async function change(action, input) {
		const { projectId: id, token } = input;
		const deleting = action === "delete";
		const deadline = action === "preview" ? Date.now() + 120000 : input.deadline;
		let item;
		if (deleting || action === "preview") {
			const snapshot = await inspect(id, deadline);
			item = snapshot.item;
			const { pinned, archived, revision } = snapshot;
			const { title, cwd, members } = item;
			if (!deleting) return { title, cwd, count: members.length, pinned, archived, deadline, revision,
				blockers: station.blockers(cwd, members) };
			check(revision === input.revision && deadline > Date.now() && input.confirmed === true &&
				(!members.length || input.name === title));
		} else {
			item = station.batches().find(batch => batch.id === id);
			check(item && token === item.token);
			if (action === "restore") {
				check(item.expiresAt > Date.now(), "已超过 30 天保留期。");
				check(directoryId(item.cwd) === item.identity, "原路径已被其他目录占用，请先将原目录移回 " + item.cwd);
			} else check(action === "expire" ? item.expiresAt <= Date.now() : action === "purge" && input.confirmed === true && input.name === item.title);
		}

		const plans = station.reserveProject(item, deleting);
		check(plans, "项目正在使用中，请等待任务结束、保存草稿后重试。");
		try {
			let command = { action, kind: "project", id, token };
			if (deleting) {
				const exits = await Promise.all(plans.filter(plan => plan.agent).map(plan => exitWriter(station, plan)));
				check(exits.every(Boolean), "仍有对话未停止，请稍后重试。");
				const fresh = await inspect(id, deadline);
				check(fresh.revision === input.revision && plans.every(station.exitedForTrash) && !station.hasAgentWithCwd(item.cwd));
				command = { action, ...fresh.item, sources: fresh.sources };
			} else projects.prepare(id, action === "restore");

			let result;
			try {
				result = await recycle(command);
			} catch (error) {
				report("project-trash", error);
				// Read the committed batch after a lost acknowledgement. Never replay a move.
				const { items } = await recycle({ action: "list" });
				const saved = items.find(row => row.kind === "project" && row.id === id);
				result = { ok: deleting === Boolean(saved), item: saved };
			}
			const batches = station.batches();
			if (!result.ok) {
				projects.reconcile(batches);
				throw new FileError(409, "对话记录冲突或仍有未保存的草稿，请核对后重试。");
			}
			projects.reconcile(deleting ? [...batches, result.item] : batches.filter(batch => batch.id !== id));
			station.commitProject(action, result.item ?? item);
			for (const member of item.members) search.invalidate(member.id);
			if (action === "purge" || action === "expire") {
				station.publishSessionList(sessionList.forgetGroup(item.members.map(m => m.id)));
			}
			station.projectsChanged();
			return { ok: true };
		} finally {
			station.finishProject(plans);
		}
	}

	function expire() {
		const batch = station.batches().find(item => item.expiresAt <= Date.now());
		if (batch) change("expire", { projectId: batch.id, token: batch.token }).catch(error => report("project-expiry", error));
	}
	return { change, expire, busy: station.projectBusy };
}

// The manager owns authentication, session identity and browser download tickets.
// Reads files directly in-process under the running OS user's permissions.
import { browsable } from "./native-file-locations.mjs";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { randomUUID } from "node:crypto";
import { fileHeaders, json, denied, changed, tooMany,
	failure, FileError } from "./file-policy.mjs";
import { createFileReader } from "./file-reader.mjs";

function sessionScope(station, { sessionId, cwd }, owner) {
	const instance = sessionId && station.list().find(item => item.session?.id === sessionId);
	if (!sessionId || !cwd) throw changed();
	const preview = owner && station.previewScope?.(owner, sessionId, cwd);
	if (!preview && instance?.session.cwd !== cwd) throw changed();
	const check = () => {
		const current = preview ? station.previewScope(owner, sessionId, cwd) : station.agentById(instance.instanceId)?.session;
		if (current?.id !== sessionId || current.cwd !== cwd) throw changed();
	};
	return { cwd, check };
}

function nativeScope(station, projects, { sessionId, cwd, workspace = cwd, selection }, owner, resolveSelection) {
	const browsing = selection !== undefined;
	if (!sessionId || typeof workspace !== "string" || !isAbsolute(workspace) || (!browsing && workspace === "/")) throw denied();
	const preview = station.previewScope?.(owner, sessionId, cwd);
	const agent = preview ? null : station.agentBySessionId(sessionId);
	if (!cwd || (!preview && agent?.session?.cwd !== cwd)) throw changed();
	if (preview && !browsing && workspace !== cwd) throw denied();
	const check = () => {
		if (browsing && (!browsable(workspace) || (agent && !station.ownsWorkspace(owner, agent)))) throw denied();
		if (projects?.blocked?.(workspace) || projects?.blocked?.(cwd)) throw changed();
		if (preview) {
			if (station.previewScope(owner, sessionId, cwd) !== preview) throw changed();
		} else if (station.agentById(agent.instanceId) !== agent || agent.session?.id !== sessionId || agent.session.cwd !== cwd) throw changed();
	};
	let pinned;
	async function verify() {
		check();
		// The main root is already identified by the session. Only extra
		// roots require the live directory protocol introduced in this release.
		// Native navigation requires a separate, short-lived, browser-owned choice.
		// It never changes live workspace membership or grants a launch.
		const choice = browsing && resolveSelection?.(owner, selection);
		if (browsing && choice?.path !== workspace) throw denied();
		const live = browsing || workspace === cwd ? { cwd } : await station.readWorkspace(agent);
		check();
		if (live?.cwd !== cwd) throw changed();
		if (!browsing && workspace !== cwd && (!Array.isArray(live.paths) || !live.paths.includes(workspace))) throw denied();
		const stat = await lstat(workspace, { bigint: true }).catch(() => null);
		if (!stat?.isDirectory()) throw changed();
		const identity = stat.dev + "/" + stat.ino;
		check();
		const project = projects?.nativeWorkspace(cwd);
		const saved = workspace === cwd ? project : project?.entries.find(item => item.cwd === workspace);
		if ((choice && choice.identity !== identity) || (saved && saved.identity !== identity) || (pinned && pinned !== identity)) throw changed();
		if (agent && !browsing && !station.confirmWorkspaceRoot(agent, live, workspace, identity)) throw changed();
		pinned = identity;
		return identity;
	}
	return { cwd: workspace, check, verify, browsing };
}

function forward(response, check) {
	const headers = new Headers(fileHeaders);
	for (const name of ["content-type", "content-length", "content-disposition", "x-herd-image-type"]) {
		if (response.headers.has(name)) headers.set(name, response.headers.get(name));
	}
	const reader = response.body?.getReader();
	const body = reader && new ReadableStream({
		async pull(controller) {
			try {
				const chunk = await reader.read();
				check();
				if (chunk.done) controller.close();
				else controller.enqueue(chunk.value);
			} catch (error) {
				controller.error(error);
				await reader.cancel().catch(() => {});
			}
		},
		cancel(reason) { return reader.cancel(reason); },
	});
	return new Response(body, { status: response.status, headers });
}

export function createWorkspaceFiles(station, tickets, native = false, projects, resolveSelection) {
	const reader = createFileReader();
	async function handleFiles(request, path, owner) {
		try {
			let scope;
			let task;
			if (request.method === "GET" && path.startsWith("/api/files/download/")) {
				if (!owner) throw denied();
				const plan = tickets.take(path.slice("/api/files/download/".length), owner);
				if (!plan) throw denied();
				scope = plan.scope;
				task = { action: "deliver", id: plan.id };
			} else {
				if (request.method !== "POST" || path !== "/api/files") throw denied();
				const length = Number(request.headers.get("content-length"));
				if (!length || length > 128 * 1024) throw tooMany();
				const body = await request.json().catch(() => null);
				if (!body || !["list", "preview", "download"].includes(body.action)) throw denied();
				if (native && !owner) throw denied();
				if (!native && body.selection !== undefined) throw denied();
				scope = native ? nativeScope(station, projects, body, owner, resolveSelection) : sessionScope(station, body, owner);
				task = body.action === "download"
					? { action: "download", paths: body.paths, reserve: Boolean(owner) }
					: { action: body.action, path: body.path, search: body.search };
			}
			const identity = native ? await scope.verify() : undefined;
			scope.check();
			const response = await reader.handle({ ...task, cwd: scope.cwd, identity, browsing: scope.browsing }, request.signal);
			try {
				if (native && response.ok) await scope.verify();
				scope.check();
			} catch (error) {
				await response.body?.cancel();
				throw error;
			}
			if (task.reserve && response.ok) {
				const plan = await response.json();
				scope.check();
				const id = randomUUID();
				if (!tickets.issue(id, owner, { scope, id: plan.id })) throw new FileError(429, "下载请求过多，请稍后重试。");
				return json({ url: "/api/files/download/" + id, name: plan.name });
			}
			return forward(response, scope.check);
		} catch (error) {
			return failure(error);
		}
	}
	handleFiles.stop = reader.stop;
	return handleFiles;
}

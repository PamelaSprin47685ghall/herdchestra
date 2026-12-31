// The manager owns authentication, session identity and browser download tickets.
// Reads files directly in-process under the running OS user's permissions.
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

export function createWorkspaceFiles(station, tickets) {
	const reader = createFileReader();
	return async function handleFiles(request, path, owner) {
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
				scope = sessionScope(station, body, owner);
				task = body.action === "download"
					? { action: "download", paths: body.paths, reserve: Boolean(owner) }
					: { action: body.action, path: body.path, search: body.search };
			}
			scope.check();
			const response = await reader.handle({ ...task, cwd: scope.cwd }, request.signal);
			try { scope.check(); } catch (error) {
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
	};
}

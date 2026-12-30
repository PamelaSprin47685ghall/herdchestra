import { describe, expect, test } from "bun:test";
import { checkLogin } from "../../web/src/protocol/browser-login";
import { createBridgeClient } from "../../web/src/protocol/client";

describe("workbench startup", () => {
	test("reuses the authorized bootstrap and ignores anonymous or legacy bootstrap data", async () => {
		const checks = (modern, response) => Promise.allSettled([Response.json({ browserLogin: modern }), response]);
		const instances = [{ instanceId: "active" }];
		expect(await checkLogin(checks(true, Response.json({ instances })))).toEqual({
			modern: true, session: { token: null, instances },
		});
		expect(await checkLogin(checks(true, new Response(null, { status: 401 })))).toEqual({ modern: true, session: null });
		expect(await checkLogin(checks(false, Response.json({ instances })))).toEqual({ modern: false, session: null });
		await expect(checkLogin(checks(true, new Response(null, { status: 503 })))).rejects.toThrow();
	});

	test("overlaps catalog and socket, preserves manager state across a snapshot and refreshes only on demand", async () => {
		await withBridge(async (client, sockets, requests) => {
			expect(sockets.length).toBe(1);
			expect(requests.map(item => item.path)).toEqual(["/api/sessions"]);
			expect(requests[0].options.cache).toBe("no-store");
			expect(requests[0].options.headers).toEqual({ "X-Herd-Browser": "1" });
			const ws = sockets[0];
			ws.onopen();
			ws.frame({ type: "manager.instances", instances: [{ instanceId: "current" }] });
			ws.frame({ type: "manager.session_list", pinned: ["test"] });
			ws.frame({ type: "transcript.delta", text: "superseded" });
			ws.frame({ type: "snapshot", session: { id: "test" } });
			ws.frame({ type: "transcript.delta", text: "live" });
			const frames = [];
			client.subscribe(frame => { if (frame) frames.push(frame.type); });
			expect(frames).toEqual(["manager.instances", "manager.session_list", "snapshot", "transcript.delta"]);
			expect(await client.fetchSessions()).toEqual([{ id: 1 }]);
			expect(await client.fetchSessions()).toEqual([{ id: 2 }]);
			expect(requests).toHaveLength(2);
		});
	});

	test("a rename invalidates an early catalog before the first subscription", async () => {
		await withBridge(async (client, [ws], requests) => {
			ws.onopen();
			ws.frame({ type: "manager.session_renamed", id: "example" });
			expect(requests[0].options.signal.aborted).toBe(true);
			expect(await client.fetchSessions()).toEqual([{ id: 2 }]);
		});
	});

	test("a slow download cannot leave a partial stream after buffer overflow", async () => {
		await withBridge(async (client, sockets, requests) => {
			const ws = sockets[0];
			ws.onopen();
			ws.frame({ type: "snapshot" });
			for (let i = 0; i < 210; i++) ws.frame({ type: "transcript.delta" });
			const frames = [];
			client.subscribe(frame => { if (frame) frames.push(frame); });
			expect(frames).toEqual([]);
			expect(ws.closed).toBe(true);
			expect(requests[0].options.signal.aborted).toBe(true);
			expect(sockets).toHaveLength(2);
			sockets[1].onopen();
			sockets[1].frame({ type: "snapshot", revision: 2 });
			expect(frames).toEqual([{ type: "snapshot", revision: 2 }]);
		});
	});

	test("revocation while loading cancels the catalog and stops reconnection", async () => {
		await withBridge(async (client, sockets, requests) => {
			sockets[0].onclose({ code: 4401 });
			expect(client.state).toBe("unauthorized");
			expect(requests[0].options.signal.aborted).toBe(true);
			client.reconnect();
			expect(sockets).toHaveLength(1);
		});
	});
});

async function withBridge(run) {
	const requests = [];
	const sockets = [];
	const globals = {
		window: { setTimeout },
		location: { origin: "http://localhost" },
		WebSocket: class {
			constructor() { sockets.push(this); }
			frame(value) { this.onmessage({ data: JSON.stringify(value) }); }
			close() { this.closed = true; }
		},
		fetch: async (path, options) => {
			requests.push({ path, options });
			return Response.json([{ id: requests.length }]);
		},
	};
	const original = Object.getOwnPropertyDescriptors(globalThis);
	let client;
	try {
		Object.assign(globalThis, globals);
		client = createBridgeClient(null);
		await run(client, sockets, requests);
	} finally {
		client?.dispose();
		for (const key of Object.keys(globals)) {
			if (original[key]) Object.defineProperty(globalThis, key, original[key]);
			else delete globalThis[key];
		}
	}
}

test("a background launch, both selectors and a first message share one open and wait for the live snapshot", async () => {
	await withBridge(async (client, [ws]) => {
		const sent = [];
		ws.send = data => sent.push(JSON.parse(data));
		ws.onopen();
		const session = { id: "saved" };
		ws.frame({ type: "snapshot", session, readOnlyHistory: true });
		const background = client.resumeSession(session.id, true);
		const selectors = [client.resumeSession(session.id), client.resumeSession(session.id)];
		const submit = client.submitCommand({ text: "once", targetSessionId: session.id });
		expect(sent.map(item => item.type)).toEqual(["manager.open_session"]);
		expect(sent[0].payload).toMatchObject({ sessionId: session.id, fromPreview: true });
		ws.frame({ type: "session.select", sessionId: session.id });
		ws.frame({ type: "snapshot", session });
		expect(sent).toHaveLength(1);
		ws.frame({ type: "command.result", requestId: sent[0].payload.requestId, ok: true });
		await Promise.all([background, ...selectors]);
		await client.resumeSession(session.id, true);
		expect(sent.map(item => item.type)).toEqual(["manager.open_session", "composer.submit"]);
		ws.frame({ type: "command.result", requestId: sent[1].payload.requestId, ok: true });
		await submit;
	});
});

test("an unsuccessful background launch is quiet, with an explicit retry only", async () => {
	await withBridge(async (client, [ws]) => {
		const sent = [], results = [];
		ws.send = data => sent.push(JSON.parse(data));
		ws.onopen();
		client.subscribe(frame => { if (frame?.type === "command.result") results.push(frame); });
		const session = { id: "saved" };
		ws.frame({ type: "snapshot", session, readOnlyHistory: true });
		await client.resumeSession("different", true);
		const background = client.resumeSession(session.id, true);
		ws.frame({ type: "command.result", requestId: sent[0].payload.requestId, ok: false, code: "launch_failed" });
		await expect(background).rejects.toThrow("launch_failed");
		await client.resumeSession(session.id, true);
		expect(sent).toHaveLength(1);
		expect(results).toHaveLength(0);
		const retry = client.resumeSession(session.id);
		expect(sent[1].type).toBe("manager.open_session");
		ws.frame({ type: "snapshot", session });
		ws.frame({ type: "command.result", requestId: sent[1].payload.requestId, ok: true });
		await retry;
	});
});

test("background launch leaves a pending history read intact and yields to navigation before its snapshot", async () => {
	await withBridge(async (client, [ws]) => {
		const sent = [];
		const opened = Promise.withResolvers();
		ws.send = data => {
			const command = JSON.parse(data);
			sent.push(command);
			if (command.type === "manager.open_session") opened.resolve();
		};
		ws.onopen();
		const session = { id: "saved" };
		ws.frame({ type: "snapshot", session, readOnlyHistory: true });
		const page = client.requestHistory("oldest");
		const start = client.resumeSession(session.id, true);
		expect(sent.map(item => item.type)).toEqual(["manager.history"]);
		ws.frame({ type: "history.page", requestId: sent[0].payload.requestId, messages: [] });
		await Promise.all([page, opened.promise]);
		expect(sent[1].type).toBe("manager.open_session");
		const submit = client.submitCommand({ text: "stay", targetSessionId: session.id });
		const outcomes = Promise.allSettled([start, submit]);
		client.sendCommand("manager.preview_session", { sessionId: "next" });
		ws.frame({ type: "snapshot", session });
		ws.frame({ type: "command.result", requestId: sent[1].payload.requestId, ok: true });
		expect((await outcomes).map(result => result.status)).toEqual(["rejected", "rejected"]);
		expect(sent.map(item => item.type)).toEqual(["manager.history", "manager.open_session", "manager.preview_session"]);
	});
});

test("sending from saved history waits for the matching live snapshot and only sends once", async () => {
	await withBridge(async (client, [ws]) => {
		const sent = [];
		ws.send = data => sent.push(JSON.parse(data));
		ws.onopen();
		const session = { id: "saved" };
		ws.frame({ type: "snapshot", session, readOnlyHistory: true });
		const payload = { text: "hello", targetSessionId: session.id };
		const submit = client.submitCommand(payload);
		expect(sent.map(item => item.type)).toEqual(["manager.open_session"]);
		expect(sent[0].payload.sessionId).toBe(session.id);
		ws.frame({ type: "snapshot", session });
		ws.frame({ type: "command.result", requestId: sent[0].payload.requestId, ok: true });
		await Promise.resolve();
		expect(sent.map(item => item.type)).toEqual(["manager.open_session", "composer.submit"]);
		expect(sent[1].payload).toMatchObject(payload);
		ws.frame({ type: "command.result", requestId: sent[1].payload.requestId, ok: true });
		await submit;
	});
});

test("a superseded selection cannot deliver a draft to a different OMP", async () => {
	await withBridge(async (client, [ws]) => {
		const sent = [];
		ws.send = data => sent.push(JSON.parse(data));
		ws.onopen();
		ws.frame({ type: "snapshot", session: { id: "saved" }, readOnlyHistory: true });
		const submit = client.submitCommand({ text: "hello", targetSessionId: "saved" });
		ws.frame({ type: "snapshot", session: { id: "other" } });
		ws.frame({ type: "command.result", requestId: sent[0].payload.requestId, ok: true });
		await expect(submit).rejects.toThrow();
		expect(sent).toHaveLength(1);
	});
});

test("failed resume never submits the draft and permits an explicit retry", async () => {
	await withBridge(async (client, [ws]) => {
		const sent = [];
		ws.send = data => sent.push(JSON.parse(data));
		ws.onopen();
		const session = { id: "saved" };
		ws.frame({ type: "snapshot", session, readOnlyHistory: true });
		const payload = { text: "retry", targetSessionId: session.id, attachments: [{ name: "a.txt", mimeType: "text/plain", data: "YQ==" }] };
		const first = client.submitCommand(payload);
		expect(sent[0].payload).toMatchObject({ sessionId: session.id, fromPreview: true });
		ws.frame({ type: "command.result", requestId: sent[0].payload.requestId, ok: false, code: "result_unknown" });
		await expect(first).rejects.toThrow("消息尚未发出");
		expect(sent).toHaveLength(1);

		const retry = client.submitCommand(payload);
		ws.frame({ type: "snapshot", session });
		ws.frame({ type: "command.result", requestId: sent[1].payload.requestId, ok: true });
		await Promise.resolve();
		expect(sent.map(item => item.type)).toEqual(["manager.open_session", "manager.open_session", "composer.submit"]);
		expect(sent[2].payload).toMatchObject(payload);
		ws.frame({ type: "command.result", requestId: sent[2].payload.requestId, ok: true });
		await retry;
	});
});

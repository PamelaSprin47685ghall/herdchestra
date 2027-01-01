import { describe, expect, test } from "bun:test";
import { checkLogin, signIn } from "../../web/src/protocol/browser-login";
import { createBridgeClient } from "../../web/src/protocol/client";

describe("workbench startup", () => {
	test("reuses the authorized bootstrap and ignores anonymous or legacy bootstrap data", async () => {
		const checks = (modern, response, flags = {}) => Promise.allSettled([Response.json({ browserLogin: modern, ...flags }), response]);
		const instances = [{ instanceId: "active" }];
		for (const [flags, localAccess, lanAccess] of [
			[{}, false, false], [{ lanAccess: true }, false, true], [{ localAccess: true }, true, false],
			[{ localAccess: true, lanAccess: true }, true, false],
		]) {
			expect(await checkLogin(checks(true, Response.json({ instances }), flags))).toEqual({
				modern: true, localAccess, lanAccess, cloudAccess: false, session: { token: null, instances },
			});
			expect(await checkLogin(checks(true, new Response(null, { status: 401 }), flags))).toEqual({ modern: true, localAccess, lanAccess, cloudAccess: false, session: null });
		}
		expect(await checkLogin(checks(false, Response.json({ instances })))).toEqual({ modern: false, localAccess: false, lanAccess: false, cloudAccess: false, session: null });
		await expect(checkLogin(checks(true, new Response(null, { status: 503 })))).rejects.toThrow();
	});

	test("cloud PINs use one header with no persistent or bearer login", async () => {
		const original = globalThis.fetch;
		const calls = [];
		const value = "357913579";
		const login = (pin = value) => signIn({ kind: "cloud-pin", value: pin }, true, true);
		try {
			const checks = Promise.allSettled([Response.json({ browserLogin: true, cloudAccess: true }), new Response(null, { status: 401 })]);
			expect((await checkLogin(checks)).cloudAccess).toBe(true);
			globalThis.fetch = async (path, { method, headers, redirect }) => {
				calls.push({ path, method, headers, redirect });
				return Response.json({ instances: [] });
			};
			await expect(login("A".repeat(43))).rejects.toThrow(/9 位/);
			await expect(login("123456")).rejects.toThrow(/9 位/);
			expect((await login()).token).toBeNull();
			expect(calls).toEqual([
				{ path: "/api/browser/login", method: "POST", redirect: "error", headers: { "X-Herd-Browser": "1", "X-Herd-Pin": value } },
				{ path: "/api/bootstrap", method: undefined, redirect: "error", headers: { "X-Herd-Browser": "1" } },
			]);
			globalThis.fetch = async () => new Response(null, { status: 401 });
			await expect(login()).rejects.toThrow(/PIN 错误或已失效/);
		} finally {
			globalThis.fetch = original;
		}
	});

	test("LAN login uses a nine-digit header only, honors cooldown and requires a working cookie", async () => {
		const original = globalThis.fetch;
		const calls = [];
		let status = 401;
		let authorized = false;
		globalThis.fetch = async (path, { headers, method = "GET" }) => {
			calls.push({ path, method, headers });
			if (path === "/api/browser/login") return new Response(null, { status, headers: { "Retry-After": "37" } });
			return authorized ? Response.json({ instances: ["desktop"] }) : new Response(null, { status: 401 });
		};
		try {
			const login = value => signIn({ kind: "lan-pin", value }, true, true);
			await expect(login("123456")).rejects.toThrow(/9 位/);
			await expect(login("12345678X")).rejects.toThrow(/9 位/);
			expect(calls).toEqual([]);
			await expect(login("012345678")).rejects.toThrow(/配对码错误/);
			status = 429;
			await expect(login("012345678")).rejects.toThrow(/37 秒/);
			status = 200;
			await expect(login("012345678")).rejects.toThrow(/Cookie/);
			authorized = true;
			expect(await login("012345678")).toEqual({ token: null, instances: ["desktop"] });
			const post = { path: "/api/browser/login", method: "POST", headers: { "X-Herd-Browser": "1", "X-Herd-Pin": "012345678" } };
			const get = { path: "/api/bootstrap", method: "GET", headers: { "X-Herd-Browser": "1" } };
			expect(calls).toEqual([post, post, post, get, post, get]);
		} finally {
			globalThis.fetch = original;
		}
	});

	test("HTTP browsers without randomUUID can send commands and match out-of-order receipts", async () => {
		await withBridge(async (client, [ws]) => {
			ws.onopen();
			const original = Object.getOwnPropertyDescriptor(crypto, "randomUUID");
			Object.defineProperty(crypto, "randomUUID", { configurable: true, value: undefined });
			try {
				const receipts = [];
				client.subscribe(frame => { if (frame?.type === "command.result") receipts.push(frame.requestId); });
				client.sendCommand("manager.select", { instanceId: "desktop" });
				const pending = client.syncSessionList({ pinned: [] });
				const [selection, list] = ws.sent.map(frame => JSON.parse(frame).payload.requestId);
				expect(selection).not.toEqual(list);
				ws.frame({ type: "command.result", requestId: list, ok: true });
				ws.frame({ type: "command.result", requestId: selection, ok: true });
				await pending;
				expect(receipts).toEqual([selection]);
			} finally {
				if (original) Object.defineProperty(crypto, "randomUUID", original);
				else delete crypto.randomUUID;
			}
		});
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

	test("reconnect restores this tab's conversation before exposing the default agent", async () => {
		await withBridge(async (client, sockets) => {
			const [old] = sockets;
			old.onopen();
			const instances = [{ instanceId: "one", session: { id: "A" } }, { instanceId: "two", session: { id: "B" } }];
			old.frame({ type: "manager.instances", instances });
			old.frame({ type: "snapshot", session: { id: "B" } });
			const seen = [];
			client.subscribe(frame => { if (frame?.type === "snapshot") seen.push(frame.session.id); });
			old.emit("disconnect");
			await new Promise(resolve => setTimeout(resolve, 0));
			client.reconnect();
			const fresh = sockets[1];
			let restore;
			fresh.send = data => { restore = JSON.parse(data); };
			fresh.onopen();
			fresh.frame({ type: "manager.instances", instances });
			expect(restore.payload.instanceId).toBe("two");
			fresh.frame({ type: "snapshot", session: { id: "A" } });
			expect(client.state).not.toBe("connected");
			fresh.frame({ type: "snapshot", session: { id: "B" }, streaming: false });
			expect(seen).toEqual(["B", "B"]);
			expect(client.state).toBe("connected");
		});
	});

	test.each(["connect_error", "disconnect"])("revocation on %s cancels the catalog and stops reconnection", async event => {
		await withBridge(async (client, sockets, requests) => {
			if (event === "disconnect") sockets[0].onopen();
			const revoked = Promise.withResolvers();
			client.subscribe((_, state) => { if (state === "unauthorized") revoked.resolve(); });
			sockets[0].emit(event);
			await revoked.promise;
			expect(requests[0].options.signal.aborted).toBe(true);
			client.reconnect();
			expect(sockets).toHaveLength(1);
		}, 401);
	});

	test("loss during submission does not replay a draft or accept stale responses on reconnect", async () => {
		await withBridge(async (client, sockets) => {
			const offline = Promise.withResolvers();
			const frames = [];
			client.subscribe((frame, state) => {
				if (state === "offline") offline.resolve();
				if (frame) frames.push(frame);
			});
			const first = sockets[0];
			first.onopen();
			const submit = client.submitCommand({ text: "once" });
			first.emit("disconnect");
			await expect(submit).rejects.toThrow("提交结果未知");
			await offline.promise;
			await expect(client.submitCommand({ text: "offline" })).rejects.toThrow("未发送");
			client.reconnect();
			sockets[1].onopen();
			first.frame({ type: "snapshot", session: { id: "old" } });
			expect(frames).toEqual([]);
			expect(first.sent).toHaveLength(1);
			expect(sockets[1].sent).toEqual([]);
		});
	});
});

async function withBridge(run, authStatus = 200) {
	const requests = [];
	const sockets = [];
	function openSocket() {
		const handlers = new Map();
		const peer = {
			connected: false,
			sent: [],
			on(event, listener) { handlers.set(event, listener); },
			emit(event, data) { handlers.get(event)(data); },
			onopen() { this.connected = true; this.emit("connect"); },
			frame(value) { this.emit("message", JSON.stringify(value)); },
			send(data) { this.sent.push(data); },
			disconnect() { this.connected = false; this.closed = true; },
		};
		sockets.push(peer);
		return peer;
	}
	const globals = {
		window: { setTimeout },
		location: { origin: "http://localhost" },
		fetch: async (path, options) => {
			requests.push({ path, options });
			if (path === "/api/bootstrap") return new Response(null, { status: authStatus });
			return Response.json([{ id: requests.length }]);
		},
	};
	const original = Object.getOwnPropertyDescriptors(globalThis);
	let client;
	try {
		Object.assign(globalThis, globals);
		client = createBridgeClient(null, openSocket);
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

test("a missing restore snapshot cannot strand the tab or replay the selection forever", async () => {
	await withBridge(async (client, sockets) => {
		const instances = [{ instanceId: "two", session: { id: "B" } }];
		const [first] = sockets;
		first.onopen();
		first.frame({ type: "manager.instances", instances });
		first.frame({ type: "snapshot", session: { id: "B" } });
		first.emit("disconnect");
		await new Promise(resolve => setTimeout(resolve, 0));
		client.reconnect();
		const retry = sockets[1];
		let expire;
		window.setTimeout = (fn, ms) => {
			if (ms === 30000) { expire = fn; return 0; }
			return setTimeout(fn, ms);
		};
		retry.onopen();
		retry.frame({ type: "manager.instances", instances });
		expect(retry.sent).toHaveLength(1);
		expire();
		expect(retry.closed).toBe(true);
		await new Promise(resolve => setTimeout(resolve, 0));
		client.reconnect();
		const fresh = sockets[2];
		fresh.onopen();
		fresh.frame({ type: "manager.instances", instances });
		expect(fresh.sent).toHaveLength(0);
		expect(client.state).toBe("connected");
	});
});

test("rapid selections ignore earlier snapshots, drafts and deltas even when returning to the same target", async () => {
	await withBridge(async (client, [ws]) => {
		ws.onopen();
		const seen = [];
		client.subscribe(frame => { if (frame && !frame.type.startsWith("command.")) seen.push(frame.type); });
		const select = id => {
			client.sendCommand("manager.select", { instanceId: id, sessionId: id });
			return JSON.parse(ws.sent.at(-1)).payload.requestId;
		};
		const first = select("A");
		select("B");
		const last = select("A");
		ws.frame({ type: "session.select", requestId: first, sessionId: "A" });
		ws.frame({ type: "snapshot", session: { id: "A" } });
		ws.frame({ type: "draft.update", text: "stale" });
		ws.frame({ type: "transcript.delta" });
		expect(seen).toEqual([]);
		ws.frame({ type: "session.select", requestId: last, sessionId: "A" });
		ws.frame({ type: "snapshot", session: { id: "B" } });
		ws.frame({ type: "snapshot", session: { id: "A" } });
		ws.frame({ type: "command.result", requestId: last, ok: true });
		ws.frame({ type: "draft.update", text: "current" });
		expect(seen).toEqual(["session.select", "snapshot", "draft.update"]);
	});
});

test("failed navigation restores only the confirmed view and cannot replay a late snapshot", async () => {
	await withBridge(async (client, sockets) => {
		const [ws] = sockets;
		ws.onopen();
		const instances = [{ instanceId: "one", session: { id: "confirmed" } }];
		ws.frame({ type: "manager.instances", instances });
		ws.frame({ type: "snapshot", session: { id: "confirmed" } });
		const ids = [];
		client.subscribe(frame => { if (frame?.type === "snapshot") ids.push(frame.session.id); });
		client.sendCommand("manager.preview_session", { sessionId: "next" });
		const { requestId } = JSON.parse(ws.sent[0]).payload;
		ws.frame({ type: "command.result", requestId, ok: false, code: "snapshot_timeout" });
		ws.frame({ type: "snapshot", session: { id: "next" } });
		expect(ws.closed).toBe(true);
		const fresh = sockets[1];
		fresh.onopen();
		fresh.frame({ type: "manager.instances", instances });
		expect(JSON.parse(fresh.sent[0]).payload.instanceId).toBe("one");
		fresh.frame({ type: "snapshot", session: { id: "confirmed" } });
		expect(ids).toEqual(["confirmed", "confirmed"]);
		expect(client.state).toBe("connected");
	});
});

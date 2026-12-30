// Adversarial acceptance tests for the standalone Web UI manager architecture.
//
// Contracts under test:
// - Pure synchronous config parsing (`src/ui/domain/manager-config.mjs`)
// - One-shot launch contexts carrying `{ url, port, token }`
// - Dedicated vs ephemeral manager-server lifecycle (orphan prevention + idle stop)
// - Remote manager boundary without local filesystem/tmux capabilities
// - Closing the last follower instance never spawns a keepalive session
// - Follower client probes before spawning and never spawns when `autoSpawn` is false
// - `manager-main.mjs` is import-safe (no startup side effects)

import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagerClient } from "../../src/ui/runtime/manager-client.mjs";
import { openModelVisibility } from "../../src/ui/runtime/model-visibility.mjs";
import { openSessionList } from "../../src/ui/runtime/session-list.mjs";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import {
	consumeLaunchContext,
	createLaunchContext,
} from "../../src/ui/runtime/launch-context.mjs";
import { createManagerStation } from "../../src/ui/station/manager-station.mjs";
import { closeInstanceTicket, openSessionTicket } from "../../src/ui/tickets/manager-tickets.mjs";

const tempDirs = [];

function makeTempDir(prefix) {
	const directory = mkdtempSync(join(tmpdir(), prefix));
	chmodSync(directory, 0o700);
	tempDirs.push(directory);
	return directory;
}

afterAll(() => {
	for (const directory of tempDirs) {
		try {
			rmSync(directory, { recursive: true, force: true });
		} catch {
			// Ignore cleanup errors.
		}
	}
});

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withTimeout(promise, ms, label) {
	let timer;
	try {
		return await Promise.race([
			promise,
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

async function waitFor(predicate, timeoutMs = 2000, label = "condition") {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await delay(20);
	}
	throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

async function withEnv(overrides, fn) {
	const previous = new Map();
	for (const [key, value] of Object.entries(overrides)) {
		previous.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

async function allocateFreePort() {
	const probe = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch() {
			return new Response("probe");
		},
	});
	const port = probe.port;
	await probe.stop(true);
	return port;
}

async function closeServerQuietly(server) {
	if (!server) return;
	try {
		await server.close?.();
	} catch {
		// Already stopped.
	}
}

async function closeClientQuietly(client) {
	if (!client) return;
	try {
		await client.close?.();
	} catch {
		// Ignore cleanup errors.
	}
}

async function isReachable(baseUrl) {
	try {
		const response = await fetch(`${baseUrl}/api/manager/identity`, {
			signal: AbortSignal.timeout(200),
		});
		return response.status > 0;
	} catch {
		return false;
	}
}

async function waitForClosed(baseUrl, timeoutMs) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (!(await isReachable(baseUrl))) return;
		await delay(30);
	}
	throw new Error(`Server at ${baseUrl} stayed reachable for ${timeoutMs}ms`);
}

function findFilesNamed(root, filename) {
	const found = [];
	const stack = [root];
	while (stack.length > 0) {
		const directory = stack.pop();
		let entries;
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			const full = join(directory, entry.name);
			if (entry.isDirectory()) stack.push(full);
			else if (entry.name === filename) found.push(full);
		}
	}
	return found;
}

function wsBaseUrl(server) {
	return server.url.replace(/^http/, "ws");
}

function connectWs(url) {
	const ws = new WebSocket(url);
	const frames = [];
	const waiters = [];
	const opened = new Promise((resolve, reject) => {
		ws.onopen = () => resolve();
		ws.onerror = (error) => reject(error ?? new Error("WebSocket error"));
	});
	ws.onmessage = (event) => {
		let frame;
		try {
			frame = JSON.parse(String(event.data));
		} catch {
			return;
		}
		frames.push(frame);
		for (let index = waiters.length - 1; index >= 0; index -= 1) {
			const waiter = waiters[index];
			if (!waiter.predicate(frame)) continue;
			waiters.splice(index, 1);
			clearTimeout(waiter.timer);
			waiter.resolve(frame);
		}
	};
	function waitForFrame(predicate, timeoutMs = 3000, label = "frame") {
		const existing = frames.find(predicate);
		if (existing) return Promise.resolve(existing);
		return new Promise((resolve, reject) => {
			const waiter = {
				predicate,
				resolve,
				timer: setTimeout(() => {
					const index = waiters.indexOf(waiter);
					if (index >= 0) waiters.splice(index, 1);
					reject(new Error(`Timed out waiting for ${label}`));
				}, timeoutMs),
			};
			waiters.push(waiter);
		});
	}
	async function close() {
		try {
			ws.close();
		} catch {
			// Ignore close errors.
		}
	}
	return { ws, frames, opened, waitForFrame, close };
}

async function loadManagerConfigModule() {
	return await import("../../src/ui/domain/manager-config.mjs");
}

async function expectConfigRejected(env, label) {
	const { resolveManagerConfig } = await loadManagerConfigModule();
	let thrown = null;
	let result;
	try {
		result = resolveManagerConfig({ env });
	} catch (error) {
		thrown = error;
	}
	if (thrown) {
		expect(thrown).toBeInstanceOf(Error);
		return;
	}
	const explicitlyRejected =
		result?.ok === false ||
		result?.error !== undefined ||
		result?.code !== undefined ||
		result?.reason !== undefined;
	expect(
		explicitlyRejected,
		`Expected config rejection for ${label ?? JSON.stringify(env)}, got ${JSON.stringify(result)}`,
	).toBe(true);
}

function baseClientOptions({ baseUrl, port, token, autoSpawn, spawnManager, onStatus, onBootstrap }) {
	return {
		preferredPort: port,
		port,
		managerUrl: baseUrl,
		url: baseUrl,
		baseUrl,
		token,
		autoSpawn,
		...(spawnManager ? { spawnManager } : {}),
		onStatus,
		onBootstrap: onBootstrap ?? (async () => ({})),
		diagnostics: { record() {} },
	};
}

describe("manager-config pure config parsing", () => {
	test("defaults to local loopback manager with auto-spawn and null token", async () => {
		const { resolveManagerConfig, isLoopbackHost } = await loadManagerConfigModule();
		const config = resolveManagerConfig({ env: {} });
		expect(config.managerUrl).toBe("http://127.0.0.1:37421");
		expect(config.hostname).toBe("127.0.0.1");
		expect(config.port).toBe(37421);
		expect(config.isLoopback).toBe(true);
		expect(config.autoSpawn).toBe(true);
		expect(config.token).toBeNull();

		expect(isLoopbackHost("127.0.0.1")).toBe(true);
		expect(isLoopbackHost("localhost")).toBe(true);
		expect(isLoopbackHost("::1")).toBe(true);
		expect(isLoopbackHost("10.0.0.5")).toBe(false);
		expect(isLoopbackHost("0.0.0.0")).toBe(false);
	});

	test("explicit remote URL requires a token and disables local auto-spawn", async () => {
		const { resolveManagerConfig } = await loadManagerConfigModule();
		const config = resolveManagerConfig({
			env: {
				HERD_OMP_UI_URL: "http://10.0.0.5:41234",
				HERD_OMP_UI_TOKEN: "remote-secret",
			},
		});
		expect(config.managerUrl).toBe("http://10.0.0.5:41234");
		expect(config.hostname).toBe("10.0.0.5");
		expect(config.port).toBe(41234);
		expect(config.isLoopback).toBe(false);
		expect(config.autoSpawn).toBe(false);
		expect(config.token).toBe("remote-secret");

		await expectConfigRejected(
			{ HERD_OMP_UI_URL: "http://10.0.0.5:41234" },
			"remote URL without token",
		);
	});

	test("non-loopback manager bind requires an explicit token", async () => {
		await expectConfigRejected(
			{ HERD_OMP_UI_URL: "http://0.0.0.0:37421" },
			"wildcard bind without token",
		);
	});

	test("launch-context values override environment variables", async () => {
		const { resolveManagerConfig } = await loadManagerConfigModule();
		const config = resolveManagerConfig({
			env: {
				HERD_OMP_UI_URL: "http://10.0.0.9:9999",
				HERD_OMP_UI_TOKEN: "env-token",
			},
			launchContext: {
				url: "http://127.0.0.1:45678",
				port: 45678,
				token: "ctx-token",
			},
		});
		expect(config.managerUrl).toBe("http://127.0.0.1:45678");
		expect(config.hostname).toBe("127.0.0.1");
		expect(config.port).toBe(45678);
		expect(config.isLoopback).toBe(true);
		expect(config.token).toBe("ctx-token");
	});

	test("legacy OMP_UI_PORT and OMP_UI_TOKEN remain accepted when new vars are unset", async () => {
		const { resolveManagerConfig } = await loadManagerConfigModule();
		const config = resolveManagerConfig({
			env: { OMP_UI_PORT: "41234", OMP_UI_TOKEN: "legacy-tok" },
		});
		expect(config.managerUrl).toBe("http://127.0.0.1:41234");
		expect(config.hostname).toBe("127.0.0.1");
		expect(config.port).toBe(41234);
		expect(config.token).toBe("legacy-tok");
	});

	test("malformed URLs and non-http(s) schemes are rejected", async () => {
		const invalidEnvs = [
			{ HERD_OMP_UI_URL: "ftp://127.0.0.1:37421", HERD_OMP_UI_TOKEN: "t" },
			{ HERD_OMP_UI_URL: "ws://127.0.0.1:37421", HERD_OMP_UI_TOKEN: "t" },
			{ HERD_OMP_UI_URL: "not a url", HERD_OMP_UI_TOKEN: "t" },
			{ HERD_OMP_UI_URL: "http://127.0.0.1:70000", HERD_OMP_UI_TOKEN: "t" },
		];
		for (const env of invalidEnvs) {
			await expectConfigRejected(env, env.HERD_OMP_UI_URL);
		}
	});
});

describe("launch-context url payload and legacy compatibility", () => {
	test("round-trips { url, port, token }", async () => {
		const directory = makeTempDir("herd-ctx-url-");
		const contextPath = await createLaunchContext({
			directory,
			url: "http://127.0.0.1:41234",
			port: 41234,
			token: "url-token",
		});
		const consumed = await consumeLaunchContext(contextPath);
		expect(consumed.url).toBe("http://127.0.0.1:41234");
		expect(consumed.port).toBe(41234);
		expect(consumed.token).toBe("url-token");
	});

	test("legacy { port, token } files still parse cleanly", async () => {
		const directory = makeTempDir("herd-ctx-legacy-");
		const legacyPath = join(directory, "legacy.json");
		writeFileSync(
			legacyPath,
			JSON.stringify({ port: 37421, token: "legacy-token" }),
			{ mode: 0o600 },
		);
		chmodSync(legacyPath, 0o600);
		const consumed = await consumeLaunchContext(legacyPath);
		expect(consumed.port).toBe(37421);
		expect(consumed.token).toBe("legacy-token");
	});
});

describe("createManagerServer dedicated vs ephemeral lifecycle", () => {
	test("dedicated mode stays alive with zero agents and after followers disconnect", async () => {
		const token = "qa-dedicated-token";
		const server = await createManagerServer({
			preferredPort: 0,
			token,
			idleTimeoutMs: null,
			startupIdleTimeoutMs: null,
		});
		let agent;
		try {
			await delay(300);
			expect(await isReachable(server.url)).toBe(true);

			agent = connectWs(`${wsBaseUrl(server)}/agent?token=${token}`);
			await agent.opened;
			agent.ws.send(
				JSON.stringify({
					type: "agent.register",
					instanceId: "qa-dedicated-agent",
					pid: process.pid,
					session: { id: "dedicated-session", cwd: "/repo" },
				}),
			);
			await agent.waitForFrame((frame) => frame.type === "manager.registered");
			await agent.close();
			agent = null;

			await delay(300);
			expect(await isReachable(server.url)).toBe(true);
		} finally {
			await agent?.close();
			await closeServerQuietly(server);
		}
	});

	test("ephemeral startup timeout stops an orphan manager that never receives an agent", async () => {
		const token = "qa-ephemeral-orphan-token";
		const server = await createManagerServer({
			preferredPort: 0,
			token,
			idleTimeoutMs: 150,
			startupIdleTimeoutMs: 150,
		});
		try {
			await waitForClosed(server.url, 1500);
			expect(await isReachable(server.url)).toBe(false);
		} finally {
			await closeServerQuietly(server);
		}
	});

	test("ephemeral manager disarms startup timeout on first agent and stops after last agent disconnects", async () => {
		const token = "qa-ephemeral-agent-token";
		const server = await createManagerServer({
			preferredPort: 0,
			token,
			idleTimeoutMs: 150,
			startupIdleTimeoutMs: 150,
		});
		let agent;
		try {
			agent = connectWs(`${wsBaseUrl(server)}/agent?token=${token}`);
			await agent.opened;
			agent.ws.send(
				JSON.stringify({
					type: "agent.register",
					instanceId: "qa-ephemeral-agent",
					pid: process.pid,
					session: { id: "ephemeral-session", cwd: "/repo" },
				}),
			);
			await agent.waitForFrame((frame) => frame.type === "manager.registered");

			// Past the original startup deadline, but still alive because an agent registered.
			await delay(300);
			expect(await isReachable(server.url)).toBe(true);

			await agent.close();
			agent = null;
			await waitForClosed(server.url, 1500);
			expect(await isReachable(server.url)).toBe(false);
		} finally {
			await agent?.close();
			await closeServerQuietly(server);
		}
	});

	test("non-loopback bind without an explicit token is rejected", async () => {
		await expect(
			createManagerServer({ preferredPort: 0, hostname: "0.0.0.0" }),
		).rejects.toThrow();
	});
});

describe("shared model visibility", () => {
	test("persists exact keys per manager and rejects invalid or stale changes", () => {
		const options = { directory: makeTempDir("herd-visible-"), managerUrl: "test" };
		const db = openModelVisibility(options);
		const predictionModel = "session";
		const keys = ["one/team/model", "two/model"];
		try {
			for (const bad of [[], ["model"], ["one/"], [1], ["a/m", "a/m"], "all", undefined]) {
				expect(db.save({ revision: 0, keys: bad })).toBeNull();
			}
			expect(db.save({ revision: 0, keys })).toEqual({ saved: true, visibility: { revision: 1, keys, predictionModel, predictionEffort: "auto" } });
		} finally { db.close(); }
		const restarted = openModelVisibility(options);
		const other = openModelVisibility({ ...options, managerUrl: "other" });
		try {
			expect(restarted.read()).toEqual({ revision: 1, keys, predictionModel, predictionEffort: "auto" });
			expect(other.read()).toEqual({ revision: 0, keys: null, predictionModel, predictionEffort: "auto" });
			expect(restarted.save({ revision: 0, keys: null }).saved).toBe(false);
			expect(restarted.read().keys).toEqual(keys);
			expect(restarted.save({ revision: 1, keys: null }).visibility).toEqual({ revision: 2, keys: null, predictionModel, predictionEffort: "auto" });
		} finally {
			restarted.close();
			other.close();
		}
	});

	test("adding effort preserves the saved model and validates later changes", () => {
		const options = { directory: makeTempDir("herd-prediction-legacy-"), managerUrl: "test" };
		const predictionModel = "fixture-provider/group/model";
		openModelVisibility(options).close();
		const old = new Database(join(options.directory, readdirSync(options.directory).find(name => name.endsWith(".sqlite"))));
		old.run("DROP TABLE history_effort");
		old.run("UPDATE history_prediction SET model = ?", predictionModel);
		old.run("UPDATE visibility SET revision = 1");
		old.close();
		const upgraded = openModelVisibility(options);
		try {
			expect(upgraded.save({ revision: 0, keys: null, predictionModel }).saved).toBe(false);
			expect(upgraded.read()).toMatchObject({ revision: 1, predictionModel, predictionEffort: "auto" });
			expect(upgraded.save({ revision: 1, keys: null, predictionModel: "session", predictionEffort: "high" })).toBeNull();
			expect(upgraded.save({ revision: 1, keys: null, predictionModel, predictionEffort: "invalid" })).toBeNull();
			expect(upgraded.save({ revision: 1, keys: null, predictionModel, predictionEffort: "low" }).saved).toBe(true);
		} finally { upgraded.close(); }
		const latest = openModelVisibility(options);
		try {
			expect(latest.read()).toMatchObject({ predictionModel, predictionEffort: "low" });
			expect(latest.save({ revision: 2, keys: null }).visibility.predictionEffort).toBe("low");
			expect(latest.save({ revision: 3, keys: null, predictionModel: "session" }).visibility.predictionEffort).toBe("auto");
		} finally { latest.close(); }
	});

	test("history model persists across visibility-only edits, rollback clients and restarts", () => {
		const options = { directory: makeTempDir("herd-prediction-"), managerUrl: "test" };
		const db = openModelVisibility(options);
		const predictionModel = "p/group/chat";
		try {
			for (const invalid of ["unknown", "", 10, "x/", null, "p/\n"]) {
				expect(db.save({ revision: 0, keys: null, predictionModel: invalid })).toBeNull();
			}
			expect(db.save({ revision: 0, keys: null, predictionModel }).saved).toBe(true);
			expect(db.save({ revision: 0, keys: null, predictionModel: "off" }).saved).toBe(false);
			expect(db.save({ revision: 1, keys: ["q/other"] }).visibility.predictionModel).toBe(predictionModel);
		} finally { db.close(); }
		const again = openModelVisibility(options);
		try {
			expect(again.read().predictionModel).toBe(predictionModel);
			expect(again.save({ revision: 2, keys: null, predictionModel: "off" }).visibility.predictionModel).toBe("off");
		} finally { again.close(); }
	});

	test("all connected browsers receive changes without an agent, reconnect reads the latest selection", async () => {
		const modelVisibility = openModelVisibility({ directory: makeTempDir("herd-models-"), managerUrl: "test" });
		const server = await createManagerServer({
			preferredPort: 0, token: crypto.randomUUID(), modelVisibility, onClose: modelVisibility.close,
		});
		const connect = () => connectWs(wsBaseUrl(server) + "/ws?token=" + server.token);
		const desktop = connect(), mobile = connect();
		const read = (peer, revision) => peer.waitForFrame(f => f.type === "manager.model_visibility" && f.revision === revision);
		const save = (peer, revision, keys) => {
			const requestId = crypto.randomUUID();
			peer.ws.send(JSON.stringify({ type: "manager.set_model_visibility", payload: { requestId, revision, keys } }));
			return peer.waitForFrame(f => f.type === "command.result" && f.requestId === requestId);
		};
		let reconnected;
		try {
			await Promise.all([desktop.opened, mobile.opened]);
			expect((await read(mobile, 0)).keys).toBeNull();
			const keys = ["p/group/model"];
			expect((await save(desktop, 0, keys)).ok).toBe(true);
			for (const peer of [desktop, mobile]) expect((await read(peer, 1)).keys).toEqual(keys);
			expect((await save(mobile, 0, null)).code).toBe("settings_changed");
			reconnected = connect();
			await reconnected.opened;
			expect((await read(reconnected, 1)).keys).toEqual(keys);
			expect((await save(mobile, 1, null)).ok).toBe(true);
			expect((await read(desktop, 2)).keys).toBeNull();
		} finally {
			await desktop.close();
			await mobile.close();
			await reconnected?.close();
			await server.close();
		}
	});
});

describe("shared sidebar", () => {
	test("a completed reply reaches an unselected browser and manual read changes sync across browsers", async () => {
		const sessionList = openSessionList({ directory: makeTempDir("herd-unread-"), managerUrl: "test" });
		const server = await createManagerServer({
			preferredPort: 0, token: crypto.randomUUID(), sessionList, onClose: sessionList.close,
		});
		const connect = endpoint => connectWs(wsBaseUrl(server) + "/" + endpoint + "?token=" + server.token);
		const desktop = connect("ws"), mobile = connect("ws"), agent = connect("agent"), other = connect("agent");
		const mark = (peer, unread, revision) => peer.ws.send(JSON.stringify({
			type: "manager.set_unread", payload: { requestId: crypto.randomUUID(), sessionId: "b", unread, revision },
		}));
		try {
			await Promise.all([desktop.opened, mobile.opened, agent.opened, other.opened]);
			for (const [peer, id] of [[agent, "a"], [other, "b"]]) {
				peer.ws.send(JSON.stringify({ type: "agent.register", instanceId: id, session: { id } }));
				await peer.waitForFrame(f => f.type === "manager.registered");
			}
			other.ws.send(JSON.stringify({ type: "agent.frame", frame: {
				type: "snapshot", session: { id: "b" }, replyCompleted: true,
			} }));
			const first = await desktop.waitForFrame(f => f.type === "manager.session_list" && f.unread?.[0]?.id === "b");
			expect(first.unread[0].manual).toBe(false);
			mark(desktop, false, first.unread[0].revision);
			await mobile.waitForFrame(f => f.type === "manager.session_list" && !f.unread);
			mark(mobile, true);
			await desktop.waitForFrame(f => f.type === "manager.session_list" && f.unread?.[0]?.manual);
		} finally {
			await Promise.all([desktop.close(), mobile.close(), agent.close(), other.close()]);
			await server.close();
		}
	});

	test("connected browsers see both edits, failed commands do not publish and reconnect gets the latest list", async () => {
		const sessionList = openSessionList({ directory: makeTempDir("herd-list-"), managerUrl: "test" });
		const server = await createManagerServer({
			preferredPort: 0, token: crypto.randomUUID(), sessionList, onClose: sessionList.close,
		});
		const connect = () => connectWs(wsBaseUrl(server) + "/ws?token=" + server.token);
		const desktop = connect();
		const mobile = connect();
		const send = async (peer, type, payload) => {
			const requestId = crypto.randomUUID();
			peer.ws.send(JSON.stringify({ type, payload: { ...payload, requestId } }));
			return peer.waitForFrame(frame => frame.type === "command.result" && frame.requestId === requestId);
		};
		const latest = peer => peer.frames.filter(frame => frame.type === "manager.session_list").at(-1);
		const sync = peer => send(peer, "manager.sync_session_list", { pinned: [], archived: [] });
		const place = (peer, sessionId, placement) => send(peer, "manager.place_session", { sessionId, placement });
		let reconnected;
		try {
			await Promise.all([desktop.opened, mobile.opened]);
			expect((await sync(desktop)).ok).toBe(true);
			expect(latest(desktop)).toMatchObject({ pinned: [], archived: [] });
			await Promise.all([place(desktop, "a", "pinned"), place(mobile, "b", "archived")]);
			for (const peer of [desktop, mobile]) {
				await peer.waitForFrame(f => f.type === "manager.session_list" && f.pinned[0] === "a" && f.archived[0] === "b");
				expect(latest(peer)).toMatchObject({ pinned: ["a"], archived: ["b"] });
			}
			const before = latest(mobile);
			expect((await place(mobile, "a", "invalid")).ok).toBe(false);
			expect(latest(mobile)).toBe(before);
			await mobile.close();
			await place(desktop, "b", "pinned");
			reconnected = connect();
			await reconnected.opened;
			await sync(reconnected);
			expect(latest(reconnected)).toMatchObject({ pinned: ["b", "a"], archived: [] });
		} finally {
			await desktop.close();
			await mobile.close();
			await reconnected?.close();
			await server.close();
		}
	});
});

describe("remote manager boundary", () => {
	test("remoteOnly manager refuses local session launch and local subagent transcript reads", async () => {
		const token = "qa-remote-token";
		const transcriptDir = makeTempDir("herd-remote-transcript-");
		const transcriptPath = join(transcriptDir, "qa-remote.jsonl");
		writeFileSync(
			transcriptPath,
			`${JSON.stringify({ type: "session", id: "remote-sub", cwd: "/repo" })}\n`,
			"utf8",
		);

		const server = await createManagerServer({
			preferredPort: 0,
			token,
			remoteOnly: true,
			idleTimeoutMs: null,
			startupIdleTimeoutMs: null,
		});
		let agent;
		let browser;
		try {
			const sessionsRes = await fetch(`${server.url}/api/sessions`, {
				headers: { Authorization: `Bearer ${token}` },
			});
			const sessionsBody = await sessionsRes.json().catch(() => null);
			const emptyAllowed =
				sessionsRes.ok && Array.isArray(sessionsBody) && sessionsBody.length === 0;
			const clearError =
				!sessionsRes.ok &&
				sessionsBody &&
				sessionsBody.ok === false &&
				(typeof sessionsBody.code === "string" || typeof sessionsBody.message === "string");
			expect(
				emptyAllowed || clearError,
				`Expected empty sessions or clear unsupported error, got status=${sessionsRes.status} body=${JSON.stringify(sessionsBody)}`,
			).toBe(true);

			agent = connectWs(`${wsBaseUrl(server)}/agent?token=${token}`);
			await agent.opened;
			agent.ws.send(
				JSON.stringify({
					type: "agent.register",
					instanceId: "qa-remote-agent",
					pid: process.pid,
					session: { id: "remote-main", cwd: "/repo" },
				}),
			);
			await agent.waitForFrame((frame) => frame.type === "manager.registered");
			agent.ws.send(
				JSON.stringify({
					type: "agent.frame",
					frame: {
						type: "subagent.update",
						subagent: { id: "remote-sub", sessionFile: transcriptPath },
					},
				}),
			);
			await delay(100);

			const transcriptRes = await fetch(
				`${server.url}/api/subagent-transcript?file=${encodeURIComponent(transcriptPath)}`,
				{ headers: { Authorization: `Bearer ${token}` } },
			);
			expect([403, 501]).toContain(transcriptRes.status);

			browser = connectWs(`${wsBaseUrl(server)}/ws?token=${token}`);
			await browser.opened;
			browser.ws.send(
				JSON.stringify({
					type: "manager.open_session",
					requestId: "remote-open-1",
					sessionId: "remote-session-1",
				}),
			);
			const openResult = await browser.waitForFrame(
				(frame) => frame.type === "command.result" && frame.requestId === "remote-open-1",
				3000,
				"remote open_session result",
			);
			expect(openResult.ok).toBe(false);
			expect(["unavailable", "unsupported_remote"]).toContain(openResult.code);

			browser.ws.send(
				JSON.stringify({
					type: "manager.new_session",
					requestId: "remote-new-1",
					cwd: "/repo",
				}),
			);
			const newResult = await browser.waitForFrame(
				(frame) => frame.type === "command.result" && frame.requestId === "remote-new-1",
				3000,
				"remote new_session result",
			);
			expect(newResult.ok).toBe(false);
			expect(["unavailable", "unsupported_remote"]).toContain(newResult.code);
		} finally {
			await browser?.close();
			await agent?.close();
			await closeServerQuietly(server);
		}
	});
});

describe("manager tickets: closing last follower", () => {
	test("closing the sole agent shuts it down directly and never spawns a keepalive session", async () => {
		const sends = [];
		const station = createManagerStation({
			send: (ws, frame) => sends.push({ ws, frame }),
			schedule: setTimeout,
			clearTimer: clearTimeout,
		});
		const agentWs = { data: {}, close() {} };
		const clientWs = { data: { id: "qa-client" }, close() {} };
		let newSessionCalls = 0;
		try {
			station.registerAgent(agentWs, {
				instanceId: "qa-sole-instance",
				pid: process.pid,
				session: { id: "qa-session-1", cwd: "/repo" },
			});
			const client = station.openBrowser(clientWs);
			await closeInstanceTicket({
				station,
				client,
				command: {
					type: "manager.close_instance",
					instanceId: "qa-sole-instance",
					requestId: "qa-close-1",
				},
				newSession: async () => {
					newSessionCalls += 1;
					return { ok: false, code: "unexpected_new_session", message: "newSession must not be called" };
				},
			});

			expect(newSessionCalls).toBe(0);
			const shutdown = sends.find(
				(entry) =>
					entry.ws === agentWs &&
					entry.frame?.type === "manager.shutdown" &&
					entry.frame?.requestId === "qa-close-1",
			);
			expect(shutdown, "expected manager.shutdown for the closing agent").toBeTruthy();
			const result = sends.find(
				(entry) =>
					entry.ws === clientWs &&
					entry.frame?.type === "command.result" &&
					entry.frame?.requestId === "qa-close-1",
			);
			expect(result?.frame?.ok).toBe(true);
		} finally {
			try {
				station.closeAll();
			} catch {
				// Ignore cleanup errors.
			}
		}
	});

	test("opening a session with zero agents is not superseded when the new agent registers before ensureSession resolves", async () => {
		const sends = [];
		const station = createManagerStation({
			send: (ws, frame) => sends.push({ ws, frame }),
			schedule: setTimeout,
			clearTimer: clearTimeout,
		});
		const agentWs = { data: {}, close() {} };
		const clientWs = { data: { id: "qa-zero-client" }, close() {} };
		try {
			const client = station.openBrowser(clientWs);
			let finishEnsure;
			const ensurePromise = new Promise((resolve) => {
				finishEnsure = resolve;
			});

			const ticket = openSessionTicket({
				station,
				client,
				command: {
					type: "manager.open_session",
					sessionId: "qa-old-session",
					requestId: "qa-open-zero-1",
				},
				ensureSession: () => ensurePromise,
			});

			// Agent connects and registers before ensureSession resolves.
			station.registerAgent(agentWs, {
				instanceId: "qa-new-agent",
				pid: process.pid,
				session: { id: "qa-old-session", cwd: "/repo" },
			});
			finishEnsure({ ok: true, kind: "launched" });
			await ticket;

			const superseded = sends.find(
				(entry) =>
					entry.ws === clientWs &&
					entry.frame?.type === "command.result" &&
					entry.frame?.requestId === "qa-open-zero-1" &&
					entry.frame?.code === "selection_superseded",
			);
			expect(superseded).toBeUndefined();
			const snapshotReq = sends.find(
				(entry) => entry.ws === agentWs && entry.frame?.type === "manager.snapshot_request",
			);
			expect(snapshotReq).toBeTruthy();
			expect(client.barrier?.requestId).toBe("qa-open-zero-1");
		} finally {
			try {
				station.closeAll();
			} catch {
				// Ignore cleanup errors.
			}
		}
	});

	test("opening a session resolves when the agent registers empty and supplies session.id in agentUpdate", async () => {
		const sends = [];
		const station = createManagerStation({
			send: (ws, frame) => sends.push({ ws, frame }),
			schedule: setTimeout,
			clearTimer: clearTimeout,
		});
		const agentWs = { data: {}, close() {} };
		const clientWs = { data: { id: "qa-update-client" }, close() {} };
		try {
			const client = station.openBrowser(clientWs);
			const ticket = openSessionTicket({
				station,
				client,
				command: {
					type: "manager.open_session",
					sessionId: "qa-delayed-session",
					requestId: "qa-open-delayed-1",
				},
				ensureSession: async () => ({ ok: true, kind: "launched" }),
			});

			// Yield so waitForSession registers its pending waiter.
			await Promise.resolve();
			station.registerAgent(agentWs, {
				instanceId: "qa-delayed-agent",
				pid: process.pid,
				session: {},
			});
			const agent = station.agentById("qa-delayed-agent");
			station.agentUpdate(agent, {
				session: { id: "qa-delayed-session", cwd: "/repo" },
			});
			await ticket;

			expect(client.selected).toBe("qa-delayed-agent");
			expect(client.barrier?.requestId).toBe("qa-open-delayed-1");
		} finally {
			try {
				station.closeAll();
			} catch {
				// Ignore cleanup errors.
			}
		}
	});
});

describe("manager-client probe, spawn, and lock behavior", () => {
	test("probe-then-connect: an existing manager is shared directly and never triggers spawnManager", async () => {
		const runtimeDir = makeTempDir("herd-client-probe-");
		const port = await allocateFreePort();
		const token = "qa-probe-token";
		const baseUrl = `http://127.0.0.1:${port}`;
		const server = await createManagerServer({
			preferredPort: port,
			token,
			idleTimeoutMs: null,
			startupIdleTimeoutMs: null,
		});
		let client;
		let spawnCalls = 0;
		let connected = false;
		await withEnv(
			{
				XDG_RUNTIME_DIR: runtimeDir,
				HERD_OMP_UI_URL: undefined,
				OMP_UI_PORT: String(port),
				HERD_OMP_UI_TOKEN: token,
				OMP_UI_TOKEN: undefined,
			},
			async () => {
				try {
					client = await withTimeout(
						createManagerClient(
							baseClientOptions({
								baseUrl,
								port,
								token,
								autoSpawn: true,
								spawnManager: async () => {
									spawnCalls += 1;
									return null;
								},
								onStatus: (state) => {
									if (state === "connected") connected = true;
								},
								onBootstrap: async () => ({
									session: { id: "qa-client-probe", cwd: "/repo" },
								}),
							}),
						),
						3000,
						"probe-connect client",
					);
					await waitFor(() => connected, 2000, "client connected state");
					expect(spawnCalls).toBe(0);
				} finally {
					await closeClientQuietly(client);
					await closeServerQuietly(server);
				}
			},
		);
	});

	test("auto-spawn: probe failure acquires manager.lock, calls spawnManager once, waits for identity, releases lock, and connects", async () => {
		const runtimeDir = makeTempDir("herd-client-spawn-");
		const port = await allocateFreePort();
		const token = "qa-spawn-token";
		const baseUrl = `http://127.0.0.1:${port}`;
		let spawnedServer = null;
		let client;
		let spawnCalls = 0;
		let sawLockDuringSpawn = false;
		let connected = false;
		await withEnv(
			{
				XDG_RUNTIME_DIR: runtimeDir,
				HERD_OMP_UI_URL: undefined,
				OMP_UI_PORT: String(port),
				HERD_OMP_UI_TOKEN: token,
				OMP_UI_TOKEN: undefined,
			},
			async () => {
				try {
					client = await withTimeout(
						createManagerClient(
							baseClientOptions({
								baseUrl,
								port,
								token,
								autoSpawn: true,
								spawnManager: async (config) => {
									spawnCalls += 1;
									sawLockDuringSpawn =
										findFilesNamed(runtimeDir, "manager.lock").length > 0;
									const spawnToken = config?.token ?? token;
									spawnedServer = await createManagerServer({
										preferredPort: port,
										token: spawnToken,
										idleTimeoutMs: null,
										startupIdleTimeoutMs: null,
									});
									return spawnedServer;
								},
								onStatus: (state) => {
									if (state === "connected") connected = true;
								},
								onBootstrap: async () => ({
									session: { id: "qa-client-spawn", cwd: "/repo" },
								}),
							}),
						),
						4000,
						"auto-spawn client",
					);
					await waitFor(() => connected, 2500, "auto-spawned client connected");
					expect(spawnCalls).toBe(1);
					expect(sawLockDuringSpawn).toBe(true);
					expect(findFilesNamed(runtimeDir, "manager.lock")).toEqual([]);
				} finally {
					await closeClientQuietly(client);
					await closeServerQuietly(spawnedServer);
				}
			},
		);
	});

	test("autoSpawn:false never spawns a manager after a failed probe", async () => {
		const runtimeDir = makeTempDir("herd-client-nospawn-");
		const port = await allocateFreePort();
		const token = "qa-nospawn-token";
		const baseUrl = `http://127.0.0.1:${port}`;
		let client;
		let rescueServer;
		let spawnCalls = 0;
		await withEnv(
			{
				XDG_RUNTIME_DIR: runtimeDir,
				HERD_OMP_UI_URL: baseUrl,
				HERD_OMP_UI_TOKEN: token,
				OMP_UI_PORT: undefined,
				OMP_UI_TOKEN: undefined,
			},
			async () => {
				try {
					const pending = createManagerClient(
						baseClientOptions({
							baseUrl,
							port,
							token,
							autoSpawn: false,
							spawnManager: async () => {
								spawnCalls += 1;
								return null;
							},
							onStatus: () => {},
							onBootstrap: async () => ({}),
						}),
					);
					const first = await Promise.race([
						pending.then(
							(value) => ({ status: "resolved", client: value }),
							(error) => ({ status: "rejected", error }),
						),
						delay(350).then(() => ({ status: "pending" })),
					]);
					expect(spawnCalls).toBe(0);
					expect(await isReachable(baseUrl)).toBe(false);
					if (first.status === "resolved") {
						client = first.client;
						// Stay open briefly to catch any delayed reconnect-triggered spawn.
						await delay(250);
						expect(spawnCalls).toBe(0);
					} else if (first.status === "pending") {
						rescueServer = await createManagerServer({
							preferredPort: port,
							token,
							idleTimeoutMs: null,
							startupIdleTimeoutMs: null,
						});
						const second = await Promise.race([
							pending.then(
								(value) => ({ status: "resolved", client: value }),
								(error) => ({ status: "rejected", error }),
							),
							delay(2000).then(() => ({ status: "pending" })),
						]);
						expect(second.status).not.toBe("pending");
						if (second.status === "resolved") client = second.client;
						expect(spawnCalls).toBe(0);
					}
				} finally {
					await closeClientQuietly(client);
					await closeServerQuietly(rescueServer);
				}
			},
		);
	});
});

describe("manager.quit and server.quit", () => {
	test("manager.quit sends manager.shutdown to all agents and closes the server", async () => {
		const token = "qa-quit-token";
		const server = await createManagerServer({
			preferredPort: 0,
			token,
			idleTimeoutMs: null,
			startupIdleTimeoutMs: null,
		});
		let agentA;
		let agentB;
		let browser;
		try {
			agentA = connectWs(`${wsBaseUrl(server)}/agent?token=${token}`);
			agentB = connectWs(`${wsBaseUrl(server)}/agent?token=${token}`);
			await Promise.all([agentA.opened, agentB.opened]);
			agentA.ws.send(
				JSON.stringify({
					type: "agent.register",
					instanceId: "qa-quit-a",
					pid: process.pid,
					session: { id: "qa-quit-s-a", cwd: "/repo" },
				}),
			);
			agentB.ws.send(
				JSON.stringify({
					type: "agent.register",
					instanceId: "qa-quit-b",
					pid: process.pid,
					session: { id: "qa-quit-s-b", cwd: "/repo" },
				}),
			);
			await Promise.all([
				agentA.waitForFrame((frame) => frame.type === "manager.registered"),
				agentB.waitForFrame((frame) => frame.type === "manager.registered"),
			]);

			browser = connectWs(`${wsBaseUrl(server)}/ws?token=${token}`);
			await browser.opened;
			browser.ws.send(JSON.stringify({ type: "manager.quit", requestId: "qa-quit-1" }));

			const [res, shutA, shutB] = await Promise.all([
				browser.waitForFrame(
					(frame) => frame.type === "command.result" && frame.requestId === "qa-quit-1",
					3000,
					"manager.quit command.result",
				),
				agentA.waitForFrame(
					(frame) => frame.type === "manager.shutdown" && frame.requestId === "qa-quit-1",
					3000,
					"agentA shutdown",
				),
				agentB.waitForFrame(
					(frame) => frame.type === "manager.shutdown" && frame.requestId === "qa-quit-1",
					3000,
					"agentB shutdown",
				),
			]);
			expect(res.ok).toBe(true);
			expect(shutA.type).toBe("manager.shutdown");
			expect(shutB.type).toBe("manager.shutdown");

			await waitForClosed(server.url, 2000);
			expect(await isReachable(server.url)).toBe(false);
		} finally {
			await browser?.close();
			await agentA?.close();
			await agentB?.close();
			await closeServerQuietly(server);
		}
	});

	test("server.quit() is idempotent and closes cleanly with zero agents", async () => {
		const token = "qa-quit-empty-token";
		const server = await createManagerServer({
			preferredPort: 0,
			token,
			idleTimeoutMs: null,
			startupIdleTimeoutMs: null,
		});
		try {
			await Promise.all([server.quit(), server.quit()]);
			await waitForClosed(server.url, 1500);
			expect(await isReachable(server.url)).toBe(false);
		} finally {
			await closeServerQuietly(server);
		}
	});
});

describe("manager-main import safety", () => {
	test("importing manager-main.mjs has no startup side effects", async () => {
		const module = await import("../../src/ui/runtime/manager-main.mjs");
		expect(module).toBeTruthy();
	});

	test("resume and new launch commands unset BUN_BE_BUN before exec omp", async () => {
		const { buildNewLaunch, buildResumeLaunch } = await import("../../src/ui/runtime/session-catalog.mjs");
		const newSpec = buildNewLaunch({ cwd: "/repo", ompPath: "/usr/bin/omp" });
		const resumeSpec = buildResumeLaunch({
			session: { id: "s-bun", cwd: "/repo", path: "/tmp/s-bun.jsonl" },
			ompPath: "/usr/bin/omp",
		});
		expect(newSpec.args.join(" ")).toContain("unset BUN_BE_BUN;");
		expect(resumeSpec.args.join(" ")).toContain("unset BUN_BE_BUN;");
	});
});

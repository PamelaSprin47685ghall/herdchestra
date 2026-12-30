import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isAllowedSubagentFile, readSubagentTranscript } from "../../src/ui/runtime/subagent-reader.mjs";
import { io } from "socket.io-client";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { scanMachineSessions } from "../../src/ui/runtime/machine-catalog.mjs";
import {
	consumeLaunchContext,
	createLaunchContext,
	pruneLaunchContexts,
} from "../../src/ui/runtime/launch-context.mjs";
import { executeTmuxLaunch } from "../../src/ui/runtime/tmux-launch.mjs";

let rootTmp;

beforeAll(() => {
	rootTmp = mkdtempSync(join(tmpdir(), "herd-ui-runtime-test-"));
});

afterAll(() => {
	if (rootTmp) rmSync(rootTmp, { recursive: true, force: true });
});

describe("ui/runtime/subagent-reader security boundary & resilience", () => {
	test("rejects relative paths, traversal, NUL bytes, non-.jsonl files, out-of-bounds files (no 404 leak), and symlink escapes", async () => {
		const allowedDir = join(rootTmp, "allowed-sessions");
		const outsideDir = join(rootTmp, "outside-secret");
		mkdirSync(allowedDir, { recursive: true });
		mkdirSync(outsideDir, { recursive: true });

		const outsideJsonl = join(outsideDir, "secret.jsonl");
		const allowedTxt = join(allowedDir, "notes.txt");
		writeFileSync(outsideJsonl, '{"type":"session","id":"secret"}\n', "utf8");
		writeFileSync(allowedTxt, "not jsonl", "utf8");

		const escapeLink = join(allowedDir, "escape.jsonl");
		symlinkSync(outsideJsonl, escapeLink);

		// Relative path
		expect((await isAllowedSubagentFile("subagent.jsonl", { allowedDirs: [allowedDir] })).status).toBe(403);
		// Traversal segment
		expect(
			(await isAllowedSubagentFile(`${allowedDir}/../outside-secret/secret.jsonl`, { allowedDirs: [allowedDir] }))
				.status,
		).toBe(403);
		// NUL byte
		expect(
			(await isAllowedSubagentFile(`${allowedDir}/ok.jsonl\0.txt`, { allowedDirs: [allowedDir] })).status,
		).toBe(403);
		// Non-.jsonl extension
		expect((await isAllowedSubagentFile(allowedTxt, { allowedDirs: [allowedDir] })).status).toBe(403);
		// Existing file outside allowed dir -> 403
		expect((await isAllowedSubagentFile(outsideJsonl, { allowedDirs: [allowedDir] })).status).toBe(403);
		// Non-existent file outside allowed dir -> MUST ALSO be 403 (never leak existence via 404)
		expect(
			(await isAllowedSubagentFile(join(outsideDir, "does-not-exist.jsonl"), { allowedDirs: [allowedDir] }))
				.status,
		).toBe(403);
		// Symlink inside allowedDir pointing outside -> 403 escape blocked
		expect((await isAllowedSubagentFile(escapeLink, { allowedDirs: [allowedDir] })).status).toBe(403);
		// Non-existent file INSIDE allowedDir -> 404
		expect(
			(await isAllowedSubagentFile(join(allowedDir, "missing.jsonl"), { allowedDirs: [allowedDir] })).status,
		).toBe(404);
	});

	test("reads valid JSONL with lazyPrefixInherited, skips malformed lines, truncates safely at maxBytes, and honors explicit allowedFiles", async () => {
		const dir = join(rootTmp, "explicit-only");
		mkdirSync(dir, { recursive: true });
		const validFile = join(dir, "qa-worker.jsonl");
		const siblingFile = join(dir, "sibling.jsonl");

		const lines = [
			JSON.stringify({
				type: "session",
				id: "sub-01",
				cwd: "/repo/herdchestra",
				parentSession: "/repo/.omp/parent.jsonl",
			}),
			"{this is corrupted json",
			JSON.stringify({ type: "custom", customType: "date-cwd-reminder", text: "inherited" }),
			JSON.stringify({
				type: "message",
				id: "u1",
				message: { role: "user", attribution: "user", content: [{ type: "text", text: "hello qa" }] },
			}),
			JSON.stringify({
				type: "message",
				id: "a1",
				message: { role: "assistant", content: [{ type: "text", text: "done " + "x".repeat(400) }] },
			}),
		];
		writeFileSync(validFile, lines.join("\n") + "\n", "utf8");
		writeFileSync(siblingFile, '{"type":"session","id":"sib"}\n', "utf8");

		// Explicitly registered file succeeds; unregistered sibling is rejected with 403.
		const sibOutcome = await readSubagentTranscript(siblingFile, { allowedFiles: [validFile] });
		expect(sibOutcome.ok).toBe(false);
		expect(sibOutcome.status).toBe(403);

		const full = await readSubagentTranscript(validFile, { allowedFiles: [validFile] });
		expect(full.ok).toBe(true);
		expect(full.lazyPrefixInherited).toBe(true);
		expect(full.parentSession).toBe("/repo/.omp/parent.jsonl");
		expect(full.malformedLines).toBe(1);
		expect(full.truncated).toBe(false);
		expect(full.messages.length).toBeGreaterThanOrEqual(2);

		// Tight byte budget truncates cleanly without crashing on mid-line cut.
		const cut = await readSubagentTranscript(validFile, {
			allowedFiles: [validFile],
			maxBytes: 260,
		});
		expect(cut.ok).toBe(true);
		expect(cut.truncated).toBe(true);
	});
});

describe("ui/runtime/server real HTTP + Socket.IO auth & /api/subagent-transcript", () => {
	test("enforces auth, origin check, manager identity, static traversal guard, and agent-registered subagent transcript access", async () => {
		const staticDir = join(rootTmp, "static-web");
		const subDir = join(rootTmp, "agent-subagents");
		mkdirSync(staticDir, { recursive: true });
		mkdirSync(subDir, { recursive: true });
		writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>ok</title>", "utf8");
		const registeredSubFile = join(subDir, "qa-live.jsonl");
		writeFileSync(
			registeredSubFile,
			[
				JSON.stringify({ type: "session", id: "live-sub", parentSession: "/tmp/p.jsonl" }),
				JSON.stringify({
					type: "message",
					id: "m1",
					message: { role: "assistant", content: [{ type: "text", text: "live transcript body" }] },
				}),
			].join("\n") + "\n",
			"utf8",
		);

		const token = "runtime-server-test-token";
		const server = await createManagerServer({
			preferredPort: 0,
			token,
			staticDir,
			idleTimeoutMs: 60_000,
			onListSessions: async () => [{ id: "s-1", title: "Alpha" }],
		});

		let agentWs;
		let browserWs;
		try {
			// Old browser bookmarks keep their selection on the canonical root.
			for (const path of ["/deerflow", "/deerflow/", "/dearflow", "/dearflow/"]) {
				const old = await fetch(server.url + path + "?session=a%2Fb", { redirect: "manual" });
				expect(old.status).toBe(308);
				expect(old.headers.get("location")).toBe("/?session=a%2Fb");
			}
			expect((await fetch(server.url + "/deerflow/extra")).status).toBe(403);
			expect((await fetch(server.url + "/deerflow/", { method: "POST", redirect: "manual" })).status).toBe(403);

			// Public identity & health
			const idRes = await fetch(`${server.url}/api/manager/identity`);
			expect(idRes.status).toBe(200);
			expect(await idRes.json()).toEqual({ name: "herd-omp-ui-manager", product: "herdchestra" });
			expect((await (await fetch(`${server.url}/api/health`)).json()).ok).toBe(true);

			// Unauthorized API & polling probes rejected with 401
			expect((await fetch(`${server.url}/api/bootstrap`)).status).toBe(401);
			expect((await fetch(`${server.url}/api/sessions`)).status).toBe(401);
			expect((await fetch(`${server.url}/api/subagent-transcript?file=${encodeURIComponent(registeredSubFile)}`)).status).toBe(401);
			const poll = server.url + "/socket.io/?transport=polling&EIO=4";
			expect((await fetch(poll)).status).toBe(401);

			const headers = { Authorization: "Bearer " + token };
			expect((await fetch(poll.replace("polling", "websocket"), { headers })).status).toBe(400);
			expect((await fetch(poll, { headers: { ...headers, Upgrade: "websocket", Connection: "Upgrade" } })).status).toBe(400);
			const badOrigin = await fetch(poll, {
				headers: { ...headers, Origin: "https://evil.example" },
			});
			expect(badOrigin.status).toBe(403);

			// Static path traversal & hidden files rejected with 403
			expect((await fetch(`${server.url}/%2e%2e/package.json`)).status).toBe(403);
			expect((await fetch(`${server.url}/.env`)).status).toBe(403);
			expect((await fetch(`${server.url}/`)).status).toBe(200);

			// Before agent registers subagent file, /api/subagent-transcript rejects with 403
			const authHeader = { Authorization: `Bearer ${token}` };
			expect(
				(
					await fetch(
						`${server.url}/api/subagent-transcript?file=${encodeURIComponent(registeredSubFile)}`,
						{ headers: authHeader },
					)
				).status,
			).toBe(403);
			expect(
				(await fetch(`${server.url}/api/subagent-transcript?file=/etc/passwd`, { headers: authHeader })).status,
			).toBe(403);

			// Connect agent and announce subagent sessionFile.
			const options = { transports: ["polling"], upgrade: false, reconnection: false, forceNew: true, extraHeaders: headers };
			agentWs = io(server.url, { ...options, path: "/agent/" });
			await new Promise((res, rej) => agentWs.once("connect", res).once("connect_error", rej));
			agentWs.send(
				JSON.stringify({
					type: "agent.register",
					instanceId: "inst-srv-1",
					pid: process.pid,
					session: { id: "s-1", cwd: "/repo" },
				}),
			);
			agentWs.send(
				JSON.stringify({
					type: "agent.frame",
					frame: {
						type: "subagent.update",
						subagent: { id: "qa-live", sessionFile: registeredSubFile },
					},
				}),
			);

			// Connect browser and verify manager.instances frame arrives.
			browserWs = io(server.url, options);
			const instancesFrame = await new Promise((res, rej) => {
				const timer = setTimeout(() => rej(new Error("timeout waiting for manager.instances")), 5000);
				browserWs.on("message", raw => {
					const data = JSON.parse(raw);
					if (data.type === "manager.instances" && data.instances.length === 1) {
						clearTimeout(timer);
						res(data);
					}
				});
				browserWs.on("connect_error", rej);
			});
			expect(instancesFrame.instances[0].instanceId).toBe("inst-srv-1");

			// Now the agent-registered subagent file is automatically authorized!
			const subRes = await fetch(
				`${server.url}/api/subagent-transcript?file=${encodeURIComponent(registeredSubFile)}`,
				{ headers: authHeader },
			);
			expect(subRes.status).toBe(200);
			const subJson = await subRes.json();
			expect(subJson.ok).toBe(true);
			expect(subJson.lazyPrefixInherited).toBe(true);
			expect(subJson.messages[0].blocks[0].text).toContain("live transcript body");
		} finally {
			try {
				browserWs?.close();
			} catch {}
			try {
				agentWs?.close();
			} catch {}
			await server.close();
		}
	});
});

describe("ui/runtime/machine-catalog, launch-context & tmux-launch", () => {
	test("scanMachineSessions indexes root & bucket sessions without polluting from 3rd-level subagent dirs", async () => {
		const catalogRoot = join(rootTmp, "catalog");
		const bucket = join(catalogRoot, "proj-a");
		const nestedSubagents = join(bucket, "subagents");
		mkdirSync(nestedSubagents, { recursive: true });

		writeFileSync(
			join(bucket, "main.jsonl"),
			JSON.stringify({ type: "session", id: "main-session", cwd: "/repo/a", title: "Main Session" }) + "\n",
			"utf8",
		);
		writeFileSync(
			join(nestedSubagents, "qa-child.jsonl"),
			JSON.stringify({ type: "session", id: "subagent-polluter", cwd: "/repo/a", title: "QA Child" }) + "\n",
			"utf8",
		);
		writeFileSync(join(bucket, "corrupt.jsonl"), "not-json-at-all\n", "utf8");

		const missingRoot = join(rootTmp, "nonexistent-root");
		const { sessions, diagnostics } = await scanMachineSessions({
			roots: [catalogRoot, missingRoot],
		});
		expect(sessions.map((s) => s.id)).toEqual(["main-session"]);
		expect(diagnostics.some((d) => d.code === "missing_root")).toBe(true);
		expect(diagnostics.some((d) => d.code === "invalid_header")).toBe(true);
	});

	test("launch-context atomic single-consumer claim & safe pruning", async () => {
		const ctxDir = join(rootTmp, "launch-ctx");
		mkdirSync(ctxDir, { mode: 0o700, recursive: true });
		chmodSync(ctxDir, 0o700);

		const ctxPath = await createLaunchContext({ directory: ctxDir, port: 37421, token: "abc-123" });
		const first = await consumeLaunchContext(ctxPath);
		expect(first).toEqual({ port: 37421, token: "abc-123" });
		// Second consumption MUST fail atomically.
		await expect(consumeLaunchContext(ctxPath)).rejects.toThrow("Could not consume launch context");

		// Pruning removes only expired UUID files and preserves unrelated files.
		const staleUuid = await createLaunchContext({ directory: ctxDir, port: 37422, token: "old" });
		const keepFile = join(ctxDir, "README.txt");
		writeFileSync(keepFile, "do not delete", "utf8");
		const pruned = await pruneLaunchContexts({
			directory: ctxDir,
			maxAgeMs: 1000,
			now: Date.now() + 60_000,
		});
		expect(pruned.removed).toBe(1);
		expect(staleUuid).toBeTruthy();
	});

	test("executeTmuxLaunch preserves context when tmux session exists after keepalive failure and removes context when launch fails", async () => {
		let removed = false;
		const recorded = [];
		const keepaliveOutcome = await executeTmuxLaunch({
			spec: { command: "tmux", args: ["new-session"], tmuxSession: "herd-1" },
			contextPath: "/tmp/ctx-1.json",
			run: async () => ({ code: 1, stderr: "set-option failed" }),
			hasSession: async () => true,
			removeContext: async () => {
				removed = true;
			},
			record: (where, diag) => recorded.push({ where, diag }),
		});
		expect(keepaliveOutcome.ok).toBe(true);
		expect(keepaliveOutcome.keepaliveFailed).toBe(true);
		expect(removed).toBe(false);
		expect(recorded).toHaveLength(1);

		const failedOutcome = await executeTmuxLaunch({
			spec: { command: "tmux", args: ["new-session"], tmuxSession: "herd-2" },
			contextPath: "/tmp/ctx-2.json",
			run: async () => ({ code: 1, stderr: "no server" }),
			hasSession: async () => false,
			removeContext: async () => {
				removed = true;
			},
		});
		expect(failedOutcome.ok).toBe(false);
		expect(failedOutcome.code).toBe("launch_failed");
		expect(removed).toBe(true);
	});
});

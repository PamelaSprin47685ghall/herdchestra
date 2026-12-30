import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";
import { createIsolatedLaunch } from "../../src/ui/runtime/isolated-launch.mjs";
import { buildNewLaunch, buildResumeLaunch } from "../../src/ui/runtime/session-catalog.mjs";

describe("separate manager and OMP runtime", () => {
	test("the private transport exposes agent identity, not browser or manager APIs", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "iso-")));
		const socket = join(dir, "agent.sock");
		const server = await createManagerServer({ preferredPort: 0, token: crypto.randomUUID(), agentSocket: socket });
		try {
			const read = path => fetch("http://localhost" + path, { unix: socket });
			expect((await read("/api/manager/identity")).status).toBe(200);
			for (const path of ["/", "/api/files", "/api/browser/login", "/api/sessions", "/socket.io/"]) {
				expect((await read(path)).status).toBe(404);
			}
			const path = "/agent/?EIO=4&transport=polling";
			expect((await fetch(server.url + path)).status).toBe(404);
			const { sid, upgrades } = JSON.parse((await (await read(path)).text()).slice(1));
			expect(upgrades).toEqual([]);
			const poll = path + "&sid=" + sid;
			const post = body => fetch("http://localhost" + poll, { unix: socket, method: "POST", body });
			expect((await post("40")).status).toBe(200);
			expect(await (await read(poll)).text()).toStartWith("40");
			await post('42["message",' + JSON.stringify(JSON.stringify({ type: "agent.register", instanceId: "iso", session: { id: "local" } })) + ']');
			expect(await (await read(poll)).text()).toContain("manager.registered");
		} finally {
			await server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("new and resumed sessions run on the agent tmux with no manager launch context", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "iso-")));
		try {
			const env = {
				HERD_OMP_AGENT_SOCKET: "/agent/link", HERD_OMP_AGENT_TMUX: "/control/tmux",
				HERD_OMP_FILE_ACCESS: JSON.stringify({ roots: [cwd] }), HERD_OMP_FILE_SOCKET: "/files/reader",
			};
			const calls = [];
			const run = (cmd, args) => { calls.push([cmd, ...args]); return { code: 0 }; };
			expect(createIsolatedLaunch({}, run)).toBeNull();
			expect(() => createIsolatedLaunch({ HERD_OMP_AGENT_SOCKET: "/agent" }, run)).toThrow();
			const launch = createIsolatedLaunch(env, run);
			await launch(buildNewLaunch({ cwd }));
			await launch(buildResumeLaunch({ session: { cwd, path: join(cwd, "data.jsonl"), id: "test" } }));
			await expect(launch(buildNewLaunch({ cwd: cwd + "-other" }))).rejects.toThrow();
			expect(calls.length).toBe(2);
			for (const call of calls) {
				expect(call.slice(0, 6)).toEqual(["tmux", "-N", "-S", "/control/tmux", "new-session", "-E"]);
				expect(call.join(" ")).not.toContain("OMP_UI_LAUNCH_CONTEXT");
			}
		} finally { rmSync(cwd, { recursive: true, force: true }); }
	});
});

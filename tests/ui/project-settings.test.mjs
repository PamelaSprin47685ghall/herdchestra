import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activate as activateHost } from "../../src/host/main.mjs";
import { activate as activateWeb } from "../../src/ui/main.mjs";
import { orchestrationEnabled } from "../../src/project-config.mjs";
import { createClientCommandHandler } from "../../src/ui/runtime/client-command.mjs";
import { createHostTickets } from "../../src/ui/tickets/host-tickets.mjs";

const roots = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(initial) {
	const cwd = mkdtempSync(join(tmpdir(), "herd-project-"));
	roots.push(cwd);
	const dir = join(cwd, ".omp");
	const file = join(dir, "config.yml");
	if (initial !== undefined) {
		mkdirSync(dir);
		writeFileSync(file, initial);
	}
	const adapter = {
		sessionInfo: () => ({ cwd, id: "main" }),
		models: () => [{ provider: "local", id: "team/model-a" }],
	};
	const tickets = createHostTickets({ adapter });
	const payload = { directory: cwd, sessionId: "main", requestId: "req" };
	const read = () => tickets.projectSettingsTicket({ type: "project.settings.read", payload });
	const save = (patch, version = read().settings.version) =>
		tickets.projectSettingsTicket({ type: "project.settings.save", payload: { ...payload, patch, version } });
	return { cwd, dir, file, read, save, tickets, payload };
}

describe("directory-scoped OMP settings", () => {
	test("default is enabled, reads are side-effect free, native-only skips all host patches and keeps /web", () => {
		const a = project();
		const b = project();
		expect(a.read().settings.values.herdchestra).toBe(true);
		expect(existsSync(a.dir)).toBe(false);
		expect(a.save({ herdchestra: false }).ok).toBe(true);
		expect(orchestrationEnabled(b.cwd)).toBe(true);
		expect(orchestrationEnabled(join(a.cwd, "child"))).toBe(true);
		expect(activateHost({ cwd: a.cwd, get pi() { throw new Error("host patch attempted"); } })).toBeUndefined();
		const commands = [];
		activateWeb({ cwd: a.cwd, on() {}, registerMessageRenderer() {}, registerCommand(name) { commands.push(name); } });
		expect(commands).toContain("web");
		expect(a.save({ herdchestra: true }).ok).toBe(true);
		expect(orchestrationEnabled(a.cwd)).toBe(true);
	});

	test("edits OMP keys, preserves other roles and comments, removes overrides on reset", () => {
		const p = project("# local\nmodelRoles:\n  task: fast # worker\nretry:\n  enabled: true # keep\n  baseDelayMs: 450\nother: private\n");
		const patch = { model: "local/team/model-a", thinking: "high", retry: false, retries: 3, compaction: true, herdchestra: false };
		expect(p.save(patch).ok).toBe(true);
		expect(p.read().settings.values).toEqual(patch);
		const source = readFileSync(p.file, "utf8");
		expect(source).toContain("task: fast # worker");
		expect(source).toContain("enabled: false # keep");
		expect(Bun.YAML.parse(source)).toEqual({
			modelRoles: { task: "fast", default: patch.model }, defaultThinkingLevel: "high",
			retry: { enabled: false, maxRetries: 3, baseDelayMs: 450 }, compaction: { enabled: true },
			herdchestra: { enabled: false }, other: "private",
		});
		expect(JSON.stringify(p.read())).not.toContain("private");
		expect(p.save({ model: null, retry: null, compaction: null, retries: null, thinking: null, herdchestra: true }).ok).toBe(true);
		expect(Bun.YAML.parse(readFileSync(p.file, "utf8"))).toEqual({
			modelRoles: { task: "fast" }, retry: { baseDelayMs: 450 }, other: "private", herdchestra: { enabled: true },
		});
	});

	test("stale changes, unexpected keys and unavailable models cannot overwrite the file", () => {
		const p = project();
		const first = p.read().settings.version;
		for (const bad of [{ model: "unknown" }, { retries: 0 }, { retries: 3.5 }, { thinking: "wrong" },
			{ retry: "on" }, { cwd: "/tmp" }, { herdchestra: null }, { shellPath: "none" }, { constructor: true }]) {
			expect(p.save(bad).code).toBe("invalid_setting");
		}
		expect(existsSync(p.file)).toBe(false);
		expect(p.save({ retries: 5 }, first).ok).toBe(true);
		expect(p.save({ retries: 1 }, first).code).toBe("settings_changed");
		expect(p.read().settings.values.retries).toBe(5);
	});

	test("binds requests to the active instance, replies only to the requesting browser", async () => {
		const p = project();
		const replies = [];
		const handle = createClientCommandHandler({
			getTickets: () => p.tickets,
			getServer: () => ({ sendToClient: (...args) => replies.push(args) }),
		});
		await handle({ type: "project.settings.read", payload: p.payload }, "client");
		const [target, frame] = replies[0];
		expect(target).toBe("client");
		expect(frame.type).toBe("command.result");
		expect(frame.requestId).toBe("req");
		for (const changed of [{ sessionId: "other" }, { directory: project().cwd }]) {
			await handle({ type: "project.settings.save", payload: { ...p.payload, ...changed, patch: { retry: true }, version: frame.settings.version } }, "client");
			expect(replies.at(-1)[1].code).toBe("session_changed");
		}
		expect(existsSync(p.file)).toBe(false);
	});

	test("rejects invalid YAML, symlinks and unsupported edits without touching the source", () => {
		const broken = project("bad: [");
		expect(broken.read().ok).toBe(false);
		const linked = project();
		symlinkSync(broken.dir, linked.dir);
		expect(linked.read().ok).toBe(false);
		const inline = project("retry: { enabled: true }\n");
		expect(inline.save({ retry: false }).ok).toBe(false);
		expect(readFileSync(inline.file, "utf8")).toBe("retry: { enabled: true }\n");
	});
});

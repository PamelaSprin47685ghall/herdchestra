import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentDirectory, orchestrationEnabled } from "../../src/project-config.mjs";
import { projectSettingsTicket } from "../../src/ui/tickets/project-settings.mjs";
import { afterGlobalSave, edits, parseDraft } from "../../web/src/lib/runtime-settings";
import { applyNewSessionModel } from "../../web/src/lib/new-session-model";

const roots = [];
afterEach(() => {
	for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "herd-profile-"));
	roots.push(root);
	const dir = join(root, "profiles", "staff", "agent");
	mkdirSync(dir, { recursive: true });
	const profile = { dir };
	function session(name) {
		const cwd = join(root, name);
		mkdirSync(cwd);
		const adapter = {
			sessionInfo: () => ({ cwd, id: name }),
			models: () => [{ provider: "local", id: "test/a" }],
			agentDirectory: () => profile.dir,
		};
		const send = (scope, data) => projectSettingsTicket(adapter, {
			type: data ? "project.settings.save" : "project.settings.read",
			payload: { scope, directory: cwd, sessionId: name, ...data },
		});
		const read = (scope = "project") => send(scope).settings;
		const save = (scope, patch, { version, parentVersion } = read(scope)) => send(scope, { version, parentVersion, patch });
		return { read, save, send, cwd };
	}
	return { a: session("a"), b: session("b"), profile, dir, file: join(dir, "config.yml") };
}

test("runtime supplies profile identity, including custom directories and yaml fallback", () => {
	const { a, dir, file } = fixture();
	expect(agentDirectory({ pi: { settings: { getAgentDir: () => dir }, getAgentDir: () => "/other" } })).toBe(dir);
	expect(agentDirectory({ pi: { getAgentDir: () => "relative" } })).toBeNull();
	const alternate = join(dir, "config.yaml");
	const source = "# staff\nretry:\n  maxRetries: 6 # count\n  baseDelayMs: 123\nother: hidden-unrelated-value\n";
	writeFileSync(alternate, source);
	const first = a.read("global");
	expect(first.file).toBe(alternate);
	expect(JSON.stringify(first)).not.toContain("hidden-unrelated-value");
	expect(a.save("global", { retries: 8 }).ok).toBe(true);
	expect(readFileSync(alternate, "utf8")).toBe(source.replace("6", "8"));
	expect(existsSync(file)).toBe(false);
	writeFileSync(file, source);
	expect(a.read("global").file).toBe(file);
	expect(a.save("global", { retries: 5 }, first).code).toBe("settings_changed");
});

test("six fields inherit dynamically across projects, explicit false/true and reset survive restarts", () => {
	const { a, b, file, dir } = fixture();
	const global = { herdchestra: false, model: "local/test/a", thinking: "low", retry: false, retries: 7, compaction: false };
	expect(a.read().values.herdchestra).toBeNull();
	expect(a.read().effective.herdchestra).toBe(true);
	expect(existsSync(file)).toBe(false);
	expect(a.save("global", global).ok).toBe(true);
	expect(b.read().effective).toEqual(global);
	expect(b.read().sources.herdchestra).toBe("global");
	expect(orchestrationEnabled(b.cwd, dir)).toBe(false);
	expect(a.save("project", { herdchestra: true, retries: 2 }).ok).toBe(true);
	expect(orchestrationEnabled(a.cwd, dir)).toBe(true);
	expect(a.read().sources.herdchestra).toBe("project");
	expect(b.save("global", { retries: 4 }).ok).toBe(true);
	expect(a.read().effective.retries).toBe(2);
	expect(b.read().effective.retries).toBe(4);
	expect(a.save("project", { herdchestra: null, retries: null }).ok).toBe(true);
	expect(orchestrationEnabled(a.cwd, dir)).toBe(false);
	expect(a.read().effective.retries).toBe(4);
	expect(existsSync(join(b.cwd, ".omp"))).toBe(false);
	expect(a.save("global", { herdchestra: null, retries: null }).ok).toBe(true);
	expect(a.read().sources.herdchestra).toBe("builtin");
	expect(orchestrationEnabled(a.cwd, dir)).toBe(true);
});

test("profile revision binds both browsers, target, scope, and project inheritance", () => {
	const { a, b, dir, profile, file } = fixture();
	const global = a.read("global");
	const local = a.read();
	expect(b.save("global", { retries: 9 }).ok).toBe(true);
	expect(a.save("global", { retries: 6 }, global).code).toBe("settings_changed");
	expect(a.save("project", { retries: 6 }, local).code).toBe("settings_changed");
	expect(a.save("global", { retries: 6 }, local).code).toBe("settings_changed");
	expect(a.read("global").values.retries).toBe(9);
	for (const patch of [{ shell: "x" }, { retries: 21 }, { model: "unknown" }, { retry: 1 }]) {
		expect(a.save("global", patch).code).toBe("invalid_setting");
	}
	expect(a.send("other").ok).toBe(false);
	profile.dir = join(dir, "alternate");
	expect(a.save("global", { retries: 6 }, global).code).toBe("settings_changed");
	profile.dir = undefined;
	expect(a.send("global").code).toBe("unknown_profile");
	profile.dir = dir;
	writeFileSync(file, "not: [");
	expect(a.send("global").code).toBe("global_config_error");
	expect(readFileSync(file, "utf8")).toBe("not: [");
	symlinkSync(dir, join(dir, "link"));
	profile.dir = join(dir, "link");
	expect(a.send("global").ok).toBe(false);
});

test("canonical JSON host config preserves other keys and rejects ambiguous documents", () => {
	const { file, a } = fixture();
	const base = { startup: { flag: true }, modelRoles: { task: "local/other" } };
	const original = JSON.stringify(base, null, 2) + "\n";
	writeFileSync(file, original);
	expect(a.save("global", { model: "local/test/a", herdchestra: false }).ok).toBe(true);
	expect(a.save("global", { model: null, herdchestra: null }).ok).toBe(true);
	expect(readFileSync(file, "utf8")).toBe(original);
	const complex = '{"retry":{"enabled":true}, "extra": 1}';
	writeFileSync(file, complex);
	expect(a.save("global", { retry: false }).code).toBe("complex_yaml");
	expect(readFileSync(file, "utf8")).toBe(complex);
});

test("refresh inherited labels after save without rebasing a stale or edited project", async () => {
	const { a } = fixture();
	const project = parseDraft("project", a.read());
	project.values = { ...project.values, thinking: "minimal" };
	const before = parseDraft("global", a.read("global"));
	const next = parseDraft("global", a.save("global", { thinking: "medium", model: "local/test/a" }).settings);
	const updated = afterGlobalSave(project, before, next);
	expect(updated.inherited.thinking).toBe("medium");
	expect(edits(updated)).toEqual({ thinking: "minimal" });
	expect(afterGlobalSave(project, next, next)).toBe(project);
	expect(() => parseDraft("global", { values: {}, version: "legacy" })).toThrow("unsupported");
	expect(a.save("project", edits(updated), updated).ok).toBe(true);
	const calls = [];
	await applyNewSessionModel({
		projectSettings: async () => a.read(), setSessionModel: async () => calls.push(true),
	}, { sessionId: "a", directory: a.cwd, provider: "other", modelId: "b" }, () => true);
	expect(calls).toEqual([]);
});

test("web policies preserve the native role, inherit the right history, and reset independently", () => {
	const { a, b, file } = fixture();
	const initial = a.read();
	expect(initial.effective.model).toBe("last");
	expect(initial.sources.model).toBe("builtin");
	expect(initial.recent).toEqual({ global: null, project: null });
	writeFileSync(file, 'modelRoles:\n  default: local/test/a # keep\n');
	expect(a.read().effective.model).toBe("local/test/a");
	expect(a.save("global", { model: "last" }).ok).toBe(true);
	expect(readFileSync(file, "utf8")).toContain("default: local/test/a # keep");
	expect(a.read().sources.model).toBe("global");
	expect(a.save("project", { model: "last" }).settings.sources.model).toBe("project");
	expect(b.save("project", { model: "omp" }).settings.effective.model).toBe("omp");
	expect(a.save("project", { model: null }).settings.sources.model).toBe("global");
	expect(a.save("global", { model: "local/test/a" }).ok).toBe(true);
	expect(a.read().effective.model).toBe("local/test/a");
	expect(b.read().effective.model).toBe("omp");
	expect(b.save("project", { model: null }).settings.effective.model).toBe("local/test/a");
	expect(readFileSync(file, "utf8")).not.toContain("newSessionModel");
});

test("real sends update profile and directory together, never on history, synthetic messages or model changes", async () => {
	const { createUiBridgeStation } = await import("../../src/ui/station/bridge-station.mjs");
	const { buildBridgeCapabilities } = await import("../../src/ui/capabilities.mjs");
	const { createHostTickets } = await import("../../src/ui/tickets/host-tickets.mjs");
	const { a, b, dir, file } = fixture();
	const other = fixture();
	const user = { role: "user", content: "hello" };
	function activate(project, model) {
		const info = { id: "session", cwd: project.cwd };
		const tickets = createHostTickets({ adapter: {
			sessionInfo: () => info, agentDirectory: () => dir, currentModel: () => ({ provider: "demo", id: model }),
		} });
		const station = createUiBridgeStation({ capabilities: buildBridgeCapabilities({ tickets }) });
		station.onSessionHydrate(info, [{ type: "message", message: user }]);
		return station;
	}
	const first = activate(a, "team/a");
	first.onMetaUpdate({ model: { provider: "demo", id: "other" } });
	for (const message of [{ ...user, synthetic: true }, { ...user, attribution: "agent" }, { ...user, role: "assistant" }]) {
		first.onAgentEvent({ type: "message_end", message });
	}
	expect(a.read().recent.global).toBeNull();
	first.onAgentEvent({ type: "message_end", message: user });
	expect(a.read().recent).toEqual({ global: "demo/team/a", project: "demo/team/a" });
	expect(b.read().recent).toEqual({ global: "demo/team/a", project: null });
	activate(b, "b").onAgentEvent({ type: "message_end", message: user });
	expect(a.read().recent).toEqual({ global: "demo/b", project: "demo/team/a" });
	expect(other.a.read().recent.global).toBeNull();
	expect(existsSync(file)).toBe(false);
	expect(existsSync(join(a.cwd, ".omp"))).toBe(false);
});

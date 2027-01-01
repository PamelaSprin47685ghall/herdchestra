import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentDirectory, orchestrationDefaults, orchestrationEnabled } from "../../src/project-config.mjs";
import { createHostTickets } from "../../src/ui/tickets/host-tickets.mjs";
import { createScopeStation } from "../../src/host/scope-station.mjs";
import { projectSettingsTicket } from "../../src/ui/tickets/project-settings.mjs";
import { afterGlobalSave, displayValue, edits, parseDraft } from "../../web/src/lib/runtime-settings";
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
			discoverAgents: async () => ({ agents: [{ name: "qa-probe", model: ["@task"] }, { name: "scout", model: "@smol" }] }),
		};
		const send = (scope, data) => projectSettingsTicket(adapter, {
			type: data ? "project.settings.save" : "project.settings.read",
			payload: { scope, directory: cwd, sessionId: name, ...data },
		});
		const read = (scope = "project") => send(scope).settings;
		const save = (scope, patch, { version, parentVersion } = read(scope)) => send(scope, { version, parentVersion, patch });
		return { read, save, send, cwd, adapter };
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
	expect(b.read().effective).toEqual({ ...global, taskModel: null, agentModels: {}, concurrency: 32, parallelLimit: 32, depth: 1, runtime: 0, budget: 200, plan: false, vibe: false, herdVibe: false, review: "off" });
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

test("per-agent overrides merge by name without flattening role lists or removing unrelated YAML", async () => {
	const { a, b, file } = fixture();
	const role = "local/test/a";
	const source = "task:\n  agentModelOverrides: # keep\n    scout: old # original\n    external: [one, two]\n  batch: false\n";
	writeFileSync(file, source);
	expect((await a.save("global", { taskModel: role, agentModels: { scout: role } })).ok).toBe(true);
	expect(readFileSync(file, "utf8")).toContain('scout: "local/test/a" # original\n    external: [one, two]\n  batch: false');
	expect((await a.save("project", { agentModels: { "qa-probe": role } })).ok).toBe(true);
	const draft = parseDraft("project", a.read());
	expect(a.read().effective.agentModels).toEqual({ scout: role, "qa-probe": role, external: ["one", "two"] });
	expect(b.read().effective.agentModels).not.toHaveProperty("qa-probe");
	draft.values = { ...draft.values, agentModels: null };
	expect(edits(draft)).toEqual({ agentModels: { "qa-probe": null } });
	expect((await a.save("project", edits(draft), draft)).settings.effective.agentModels).toEqual(b.read().effective.agentModels);
	expect((await a.save("global", { agentModels: { scout: null } })).ok).toBe(true);
	expect(b.read().effective.agentModels).toEqual({ external: ["one", "two"] });
	for (const overrides of [{ scout: "unknown" }, { unknown: role }, { constructor: role }, { ["__proto__"]: role }]) {
		expect((await a.save("project", { agentModels: overrides })).code).toBe("invalid_setting");
	}
});

test("discovery exposes only model hints, filters disabled agents and rechecks session after awaiting OMP", async () => {
	const { a, file } = fixture();
	writeFileSync(file, JSON.stringify({ task: { disabledAgents: ["scout"] } }));
	let moved = false;
	const pi = { pi: { discoverAgents: async cwd => {
		expect(cwd).toBe(a.cwd);
		if (moved) a.adapter.sessionInfo = () => ({ id: "other", cwd });
		return { agents: [{ name: "scout" }, { name: "custom-tool", model: ["@task"], prompt: "private" }] };
	} } };
	a.adapter.discoverAgents = pi.pi.discoverAgents;
	const tickets = createHostTickets({ pi, adapter: a.adapter });
	const command = { type: "project.settings.read", payload: { scope: "project", sessionId: "a", directory: a.cwd, includeAgents: true } };
	expect((await tickets.projectSettingsTicket(command)).settings.agents).toEqual([{ name: "custom-tool", models: ["@task"] }]);
	moved = true;
	expect((await tickets.projectSettingsTicket(command)).code).toBe("session_changed");
});

test("serial execution retains unlimited or numeric parallel limits and respects generation, time and request caps", () => {
	const { a, b, file } = fixture();
	expect(a.save("global", { concurrency: 0, depth: 3, runtime: 60000, budget: 150 }).ok).toBe(true);
	expect(Bun.YAML.parse(readFileSync(file, "utf8")).task).toEqual({
		maxConcurrency: 0, maxRecursionDepth: 3, maxRuntimeMs: 60000, softRequestBudget: 150,
	});
	expect(a.save("project", { concurrency: 1, parallelLimit: 0, depth: 0 }).ok).toBe(true);
	expect(a.read().effective).toMatchObject({ concurrency: 1, parallelLimit: 0, depth: 0, budget: 150 });
	expect(b.read().effective.concurrency).toBe(0);
	expect(a.save("project", { concurrency: a.read().values.parallelLimit, parallelLimit: null }).settings.effective.concurrency).toBe(0);
	for (const patch of [{ depth: -1 }, { concurrency: 2.5 }, { parallelLimit: 1 }, { runtime: 2 ** 32 }, { budget: false }]) {
		expect(a.save("global", patch).code).toBe("invalid_setting");
	}
});

test("Herd defaults initialize the scope, session flags stay local and startup modes remain independent", async () => {
	const { a, b, dir } = fixture();
	expect(a.save("global", { review: "plus", herdVibe: true, plan: true, vibe: false }).ok).toBe(true);
	expect(a.save("project", { herdVibe: false, plan: false, vibe: true }).ok).toBe(true);
	const station = createScopeStation({ initialMode: orchestrationDefaults(a.cwd, dir) });
	expect(station.getHerdMode()).toEqual({ review: "plus", vibe: false });
	expect(orchestrationDefaults(b.cwd, dir).vibe).toBe(true);
	expect(a.save("global", { review: "plusplus" }).ok).toBe(true);
	expect(a.read().effective.review).toBe("plusplus");
	expect(orchestrationDefaults(a.cwd, dir).review).toBe("plusplus");
	expect(createScopeStation({ initialMode: orchestrationDefaults(a.cwd, dir) }).getHerdMode()).toEqual({ review: "plusplus", vibe: false });
	expect(a.save("project", { review: "plus" }).settings.effective.review).toBe("plus");
	expect(b.read().effective.review).toBe("plusplus");
	expect(a.save("project", { review: null }).settings.effective.review).toBe("plusplus");
	expect(displayValue("review", "plusplus")).toBe("Review++");
	expect(displayValue("review", "plus")).toBe("Review+");
	expect(a.save("project", { review: "review++" }).ok).toBe(false);
	expect(a.save("project", { review: "bad" }).ok).toBe(false);
	expect(a.save("project", { plan: true, vibe: true }).ok).toBe(false);
	const calls = [];
	for (const [scope, current] of [[a, true], [a, false], [b, true]]) {
		await applyNewSessionModel({
			projectSettings: async () => scope.read(), startVibe: async target => calls.push(target),
		}, { sessionId: "a", directory: scope.cwd, startupModel: "local/test/a" }, () => current);
	}
	expect(calls).toEqual([{ sessionId: "a", directory: a.cwd }]);
});

test("Plan uses the confirmed host state, exits without approval, and routes review decisions separately", async () => {
	const { a } = fixture();
	const calls = [];
	const ctx = {
		sessionModes: { set: async ({ mode, action }) => {
			calls.push([mode, action]);
			return { ok: true, state: { [mode]: { status: action === "enter" ? "active" : "inactive" } } };
		} },
		resolvePlanReview: (id, choice) => calls.push([id, choice]),
	};
	const tickets = createHostTickets({ ctx, adapter: a.adapter });
	expect((await tickets.setModeTicket({ mode: "plan", action: "enter" })).reported.modes.plan.status).toBe("active");
	expect((await tickets.setModeTicket({ mode: "plan", action: "exit" })).reported.modes.plan.status).toBe("inactive");
	await tickets.setModeTicket({ mode: "vibe", action: "enter", newSession: { sessionId: "old", directory: a.cwd } });
	expect(calls).toEqual([["plan", "enter"], ["plan", "exit"]]);
	await tickets.resolvePlanReviewTicket({ reviewId: "pending", choice: "execute" });
	expect(calls.at(-1)).toEqual(["pending", "execute"]);
});

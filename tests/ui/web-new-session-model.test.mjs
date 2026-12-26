import { expect, test } from "bun:test";
import { normalizePreferences } from "../../web/src/lib/preferences";
import { applyNewSessionModel, modelTarget } from "../../web/src/lib/new-session-model";
import { createHostTickets } from "../../src/ui/tickets/host-tickets.mjs";

const frame = {
	type: "snapshot",
	session: { id: "new", cwd: "/project" },
	meta: { model: { provider: "p", id: "ember" } },
};
const target = modelTarget(frame, "new");
const recent = { global: "q/group/model", project: "p/other" };
const settings = (source, model = "last") => ({ effective: { model }, sources: { model: source }, recent });

test("retired local preferences cannot override the host, snapshots must match the newly selected session", () => {
	for (const defaultModel of ["project", "last", "p/group/model"]) {
		expect(normalizePreferences({ defaultModel })).not.toHaveProperty("defaultModel");
	}
	expect(target).toEqual({ sessionId: "new", directory: "/project", startupModel: "p/ember" });
	expect(modelTarget(frame, undefined)).toBeUndefined();
	expect(modelTarget(frame, "old")).toBeUndefined();
	expect(modelTarget({ ...frame, meta: {} }, "new")).toBeUndefined();
});

test("resolve the destination, preserve nested model ids and do not switch for OMP, fixed or empty defaults", async () => {
	const calls = [];
	for (const value of [
		settings("builtin"), settings("global"), settings("project"), settings("project", "omp"),
		settings("global", "p/fixed"), { ...settings("global"), recent: { global: "p/ember" } },
		{ ...settings("project"), recent: { global: "p/other", project: null } },
	]) {
		await applyNewSessionModel({
			projectSettings: async input => {
				expect(input).toEqual({ scope: "project", sessionId: "new", directory: "/project" });
				return value;
			},
			setSessionModel: async (...args) => calls.push(args),
		}, target, () => true);
	}
	expect(calls).toEqual([["q", "group/model", target], ["q", "group/model", target], ["p", "other", target]]);
});

test("late reads, unreadable projects and non-project directories", async () => {
	const calls = [];
	const read = Promise.withResolvers();
	const client = {
		projectSettings: () => read.promise,
		setSessionModel: async (...args) => calls.push(args),
	};
	let active = true;
	const pending = applyNewSessionModel(client, target, () => active);
	active = false;
	read.resolve(settings("global"));
	await pending;
	expect(calls).toEqual([]);
	client.projectSettings = async () => { throw new Error("project_config_error"); };
	await expect(applyNewSessionModel(client, target, () => true)).rejects.toThrow("project_config_error");
	expect(calls).toEqual([]);
	client.projectSettings = async ({ scope }) => {
		if (scope === "project") throw new Error("not_project");
		return settings("global");
	};
	await applyNewSessionModel(client, target, () => true);
	expect(calls).toEqual([["q", "group/model", target]]);
});

test("automatic selection cannot override a manual change, another session, a submitted turn or a missing model", async () => {
	const selected = [];
	const available = { provider: "q", id: "group/model" };
	let current = frame.meta.model;
	let branch = [];
	const ticket = createHostTickets({
		adapter: { sessionInfo: () => frame.session, currentModel: () => current, branch: () => branch },
		ctx: { models: { list: () => [available] } },
		pi: { setModel: async model => selected.push(model) },
	}).setModelTicket;
	const request = { newSession: target, provider: "q", modelId: "group/model" };
	expect((await ticket({ ...request, modelId: "missing" })).code).toBe("recent_model_unavailable");
	await ticket({ ...request, newSession: { ...target, sessionId: "another" } });
	await ticket({ ...request, newSession: { ...target, directory: "/elsewhere" } });
	current = { provider: "p", id: "manual" };
	await ticket(request);
	current = frame.meta.model;
	branch = [{ type: "message", message: { role: "user" } }];
	await ticket(request);
	expect(selected).toEqual([]);
	branch = [];
	await ticket(request);
	expect(selected).toEqual([available]);
});

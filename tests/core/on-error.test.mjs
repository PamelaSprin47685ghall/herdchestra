import { describe, expect, test } from "bun:test";
import { ALL_ROLES, ROLES, inferRoleFromScopeId, normalizeRole } from "../../src/core/roles.mjs";
import { taskParameters } from "../../src/core/task-dispatch.mjs";
import {
	ON_ERROR_TOOL_NAME,
	buildOnErrorTaskDispatch,
	classifyOnErrorCall,
} from "../../src/core/on-error.mjs";
import { createScopeStation } from "../../src/host/scope-station.mjs";
import { createTreeRegistry } from "../../src/host/shared-ledger.mjs";

function makeManager(id, file = null) {
	const entries = [];
	return {
		entries,
		getSessionId: () => id,
		getSessionFile: () => file,
		getHeader: () => ({}),
		getBranch: () => entries,
		appendCustomEntry: (customType, data) => entries.push({ type: "custom", customType, data }),
		flushSync: () => {},
	};
}

describe("onError ERROR semisync scope", () => {
	test("tool name and role schema keep ERROR out of task dispatch", () => {
		expect(ON_ERROR_TOOL_NAME).toBe("onError");
		expect(ALL_ROLES).toContain("error");
		expect(ROLES).not.toContain("error");
		expect(normalizeRole("error")).toBe("error");
		expect(inferRoleFromScopeId("error-1")).toBe("error");
		expect(taskParameters.properties.sync.properties.agent.enum).not.toContain("error");

		expect(classifyOnErrorCall({ task: "repair crash" }).kind).toBe("error");
		expect(classifyOnErrorCall({ task: "repair commit", context: "keep cache" }).kind).toBe("error");
		expect(classifyOnErrorCall({ task: "repair", model: "cheap" }).kind).toBe("invalid");
		expect(classifyOnErrorCall({ task: "   " }).kind).toBe("invalid");
	});

	test("ERROR scope registers delegated, delegates to real task payload, and resolves on child yield", async () => {
		const station = createScopeStation({ trees: createTreeRegistry() });
		const root = makeManager("root");
		station.registerSession(root);

		const plan = station.prepareErrorDispatch({ task: "repair crash", context: "shared constraint" }, root);
		expect(plan.kind).toBe("dispatch");
		expect(plan.translated.tasks).toHaveLength(1);
		const taskSpec = plan.translated.tasks[0];
		expect(taskSpec.agent).toBe("task");
		expect(taskSpec.name).toBe(plan.slug);
		expect(taskSpec.task).toContain(`<herd-subscope slug="${plan.slug}" role="error" origin="error-semisync">`);
		expect(taskSpec.task).toContain("shared constraint\n\nrepair crash");
		expect(plan.translated.context).toBe("shared constraint");

		const rec = station.getScopeLedger().scopes[plan.slug];
		expect(rec.role).toBe("error");
		expect(rec.status).toBe("delegated");

		const child = makeManager("child");
		station.bindChildSession(root, child, []);
		expect(station.observeChildContext(child, [{ role: "user", content: taskSpec.task }])).toBe(true);
		expect(station.getScopeMeta(child)).toMatchObject({ slug: plan.slug, role: "error", origin: "error-semisync" });

		const wait = station.waitForErrorScope(plan.slug);
		station.handleYieldSideEffects(child, "fixed the crash; tests pass", { data: "fixed the crash; tests pass" });
		const result = await wait;
		expect(result.isError).toBeUndefined();
		expect(result.content[0].text).toBe("fixed the crash; tests pass");
		expect(result.details.errorScope).toBe(true);
		expect(station.getScopeLedger().scopes[plan.slug].status).toBe("delivered");
	});

	test("nested ERROR scope inside an async child is allowed and picks its own last subscope tag", async () => {
		const station = createScopeStation({ trees: createTreeRegistry() });
		const root = makeManager("root");
		station.registerSession(root);
		const parentChild = makeManager("async-child");
		station.bindChildSession(root, parentChild, []);

		const plan = station.prepareErrorDispatch({ task: "nested repair", slug: "nested-error" }, parentChild);
		expect(plan.kind).toBe("dispatch");
		const nestedChild = makeManager("nested-error-child");
		station.bindChildSession(parentChild, nestedChild, []);
		const inheritedParentMessage = `<herd-subscope slug="parent" role="scope" origin="async">\nold`;
		const nestedPrompt = plan.translated.tasks[0].task;
		expect(station.observeChildContext(nestedChild, [{ role: "user", content: inheritedParentMessage }, { role: "user", content: nestedPrompt }])).toBe(true);
		expect(station.getScopeMeta(nestedChild).slug).toBe(plan.slug);
		expect(station.getScopeMeta(nestedChild).role).toBe("error");
	});

	test("child yield error resolves onError result as error", async () => {
		const station = createScopeStation({ trees: createTreeRegistry() });
		const root = makeManager("root");
		station.registerSession(root);
		const plan = station.prepareErrorDispatch({ task: "broken" }, root);
		const child = makeManager("child");
		station.bindChildSession(root, child, []);
		station.observeChildContext(child, [{ role: "user", content: plan.translated.tasks[0].task }]);
		const wait = station.waitForErrorScope(plan.slug);
		station.handleYieldSideEffects(child, "cannot repair", { error: "cannot repair" });
		const result = await wait;
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toBe("cannot repair");
		expect(result.details.status).toBe("error");
	});

	test("buildOnErrorTaskDispatch preserves payload shape and cancelling settles scope", () => {
		const payload = buildOnErrorTaskDispatch({ slug: "error-x", context: "ctx", task: "fix" });
		expect(payload.wake).toBe("all");
		expect(payload.tasks[0].agent).toBe("task");
		expect(payload.tasks[0].task).toContain("ERROR semisync scope");
		const station = createScopeStation({ trees: createTreeRegistry() });
		const root = makeManager("root");
		station.registerSession(root);
		const plan = station.prepareErrorDispatch({ task: "fix" }, root);
		const wait = station.waitForErrorScope(plan.slug);
		expect(station.cancelErrorScope(plan.slug, "start failed")).toBe(true);
		return wait.catch((error) => {
			expect(error.message).toBe("start failed");
			expect(station.getScopeLedger().scopes[plan.slug].status).toBe("delivered");
		});
	});
});

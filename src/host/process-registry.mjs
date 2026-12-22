// Process-wide shared registry slots across parent and child extension instances.
//
// Each spawned omp sub-session loads its own extension instance, so cross-session
// state (active QA worker routing, AgentSession capture maps, tree usage totals,
// and user-abort routing) lives on one non-enumerable global symbol slot.

const REGISTRY_KEY = Symbol.for("herdchestra.process-registry.v1");

function ensureRegistry() {
	let registry = globalThis[REGISTRY_KEY];
	if (!registry) {
		registry = {
			sharedWorkers: null,
			captureState: null,
			statusState: null,
			blogState: null,
			userAbortEngines: new Set(),
			officialForkState: null,
			sharedTodoState: null,
		};
		Object.defineProperty(globalThis, REGISTRY_KEY, {
			value: registry,
			enumerable: false,
			configurable: true,
		});
	}
	return registry;
}

export function getProcessRegistry() {
	const registry = ensureRegistry();
	return {
		sharedWorkers(init) {
			if (!registry.sharedWorkers) {
				registry.sharedWorkers = typeof init === "function"
					? init()
					: { workers: new Map(), flights: new Map() };
			}
			return registry.sharedWorkers;
		},
		captureState(init) {
			if (!registry.captureState && typeof init === "function") {
				registry.captureState = init();
			}
			return registry.captureState;
		},
		statusState(init) {
			if (!registry.statusState && typeof init === "function") {
				registry.statusState = init();
			}
			return registry.statusState;
		},
		blogState(init) {
			if (!registry.blogState && typeof init === "function") {
				registry.blogState = init();
			}
			return registry.blogState;
		},
		userAbortEngines() {
			return registry.userAbortEngines;
		},
		sharedTodoState() {
			if (!registry.sharedTodoState) {
				registry.sharedTodoState = { roots: new Map(), pointers: new WeakMap(), owners: new WeakMap() };
			}
			return registry.sharedTodoState;
		},
		officialForkState() {
			if (!registry.officialForkState) {
				registry.officialForkState = {
					pending: new Set(),
					forks: new Map(),
				};
			}
			return registry.officialForkState;
		},
	};
}

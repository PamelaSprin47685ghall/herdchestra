// Use OMP's available chat models, never the unauthenticated getAll() catalog.
// Keep the original records for pi.setModel. The station projects display fields.
function registryFor(ctx) {
	return ctx?.modelRegistry ?? ctx?.session?.modelRegistry;
}

export function availableModels(ctx) {
	for (const read of [() => registryFor(ctx)?.getAvailable?.(), () => ctx?.models?.list?.()]) {
		try {
			const models = read();
			if (!Array.isArray(models)) continue;
			const unique = new Map();
			for (const model of models) {
				if (!model?.provider || !model.id || (model.kind && model.kind !== "chat")) continue;
				unique.set(model.provider + "/" + model.id, model);
			}
			if (unique.size) return [...unique.values()];
		} catch {
			// Older extension hosts may only expose the models facade.
		}
	}
	return [];
}

export function resolveAvailableModel(ctx, provider, id) {
	if (!provider || !id) return null;
	const exact = availableModels(ctx).find(model => model.provider === provider && model.id === id);
	if (exact) return exact;
	// resolve() may fuzzy-match another model, even for a qualified selector.
	try {
		const resolved = ctx?.models?.resolve?.(provider + "/" + id);
		return resolved?.provider === provider && resolved.id === id ? resolved : null;
	} catch {
		return null;
	}
}

// CLI discovery may start only after the first TUI frame. Never hold up session
// startup waiting for it. An embedded host may not start discovery at all.
export function observeModels(ctx, station, record) {
	const controller = new AbortController();
	const { signal } = controller;
	const registry = registryFor(ctx);
	const publish = () => {
		if (!signal.aborted) station.onModelsUpdate(availableModels(ctx));
	};
	const report = error => record("model-discovery", error);
	const initial = registry?.awaitInitialBackgroundRefresh ?? registry?.awaitBackgroundRefresh;
	if (initial) {
		void Promise.resolve().then(() => initial.call(registry, signal)).then(publish, report);
	}
	let pending;
	return {
		refresh() {
			if (signal.aborted || pending) return;
			// Show the current cache immediately, then any newly discovered models.
			publish();
			if (!registry?.refreshIfStale) return;
			pending = Promise.resolve().then(() => registry.refreshIfStale())
				.then(publish, report).finally(() => { pending = undefined; });
		},
		dispose() { controller.abort(); },
	};
}

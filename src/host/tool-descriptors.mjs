// Canonical OMP setting, written ONLY to the live session override layer.
const inlineSetting = {
	id: "inlineToolDescriptors",
	segments: ["inlineToolDescriptors"],
	definition: {
		id: "inlineToolDescriptors", type: "enum",
		values: ["auto", "on", "off"], default: "auto", pathScoped: false,
	},
	default: "auto",
	assertWritable() {},
	get(settings) { return settings.rawValue?.(this) ?? "auto"; },
};
const sessions = new WeakMap();
const settingsPins = new WeakMap();
const agents = new WeakMap();

// OMP can make its first head before a host extension starts. Recommit only a
// known-pruned wire; never synthesize descriptions or expand an active roster.
export function keepAgentToolDescriptors(agent, session) {
	if (!sessions.has(session) || typeof agent?.pruneToolDescriptions !== "boolean") return;
	const binding = sessions.get(session);
	if (!binding.agents.has(agent)) {
		binding.agents.add(agent);
		const state = agents.get(agent) ?? { count: 0, prior: agent.pruneToolDescriptions };
		state.count++;
		agents.set(agent, state);
	}
	if (agent.pruneToolDescriptions) agent.pruneToolDescriptions = false;
	if (agent.wireTools?.pruned === true) agent.commitWireTools?.();
}

export function releaseSessionToolDescriptors(session) {
	const binding = sessions.get(session);
	if (!binding) return;
	sessions.delete(session);
	const settings = binding.settings;
	const pin = settingsPins.get(settings);
	if (pin && --pin.count === 0) {
		settingsPins.delete(settings);
		pin.unlisten?.();
		if (pin.wrote && inlineSetting.get(settings) === "off") {
			if (pin.hadOverride) settings.writeValue(inlineSetting, pin.prior, "override");
			else settings.clearOverrideValue?.(inlineSetting);
		}
	}
	for (const agent of binding.agents) {
		const state = agents.get(agent);
		if (!state || --state.count > 0) continue;
		agents.delete(agent);
		if (agent.pruneToolDescriptions !== state.prior) {
			agent.pruneToolDescriptions = state.prior;
			agent.commitWireTools?.();
		}
	}
}

export function setSessionToolDescriptors(session, settings, engaged) {
	if (!session) return;
	if (!engaged) return releaseSessionToolDescriptors(session);
	if (sessions.has(session) && sessions.get(session).settings !== settings) {
		releaseSessionToolDescriptors(session);
	}
	if (!sessions.has(session)) {
		sessions.set(session, { settings, agents: new Set() });
		if (typeof settings?.writeValue === "function") {
			let pin = settingsPins.get(settings);
			if (!pin) {
				const prior = settings.rawValue?.(inlineSetting);
				const lower = settings.underlyingValue?.(inlineSetting);
				pin = { count: 0, wrote: false, prior,
					hadOverride: prior !== undefined && prior !== lower, unlisten: null };
				const apply = () => {
					if (inlineSetting.get(settings) !== "off") {
						pin.wrote = true;
						settings.writeValue(inlineSetting, "off", "override");
					}
				};
				settingsPins.set(settings, pin);
				apply();
				// Reload and native model changes continue to consult the effective
				// session setting. This callback is scoped to the enabled session.
				pin.unlisten = settings.onAnyEffectiveChange?.(apply);
			}
			pin.count++;
		}
	}
	keepAgentToolDescriptors(session.agent, session);
}

export function hasSessionToolDescriptorPolicy(session) {
	return sessions.has(session);
}

// Reference-counted host policy pinning `inlineToolDescriptors: "off"` and
// disabling `agent.pruneToolDescriptions` so tool-definition prefixes stay stable.

const inlineSetting = {
	id: "inlineToolDescriptors",
	segments: ["inlineToolDescriptors"],
	definition: {
		id: "inlineToolDescriptors",
		type: "enum",
		values: ["auto", "on", "off"],
		default: "auto",
		pathScoped: false,
	},
	default: "auto",
	assertWritable() {},
	get(settings) {
		return settings.rawValue?.(this) ?? "auto";
	},
};

const sessions = new WeakMap();
const settingsPins = new WeakMap();
const agents = new WeakMap();

export function keepAgentToolDescriptors(agent, session) {
	if (!sessions.has(session) || typeof agent?.pruneToolDescriptions !== "boolean") return;
	const binding = sessions.get(session);
	if (!binding.agents.has(agent)) {
		binding.agents.add(agent);
		const state = agents.get(agent) ?? { count: 0, prior: agent.pruneToolDescriptions };
		state.count += 1;
		agents.set(agent, state);
	}
	if (agent.pruneToolDescriptions) agent.pruneToolDescriptions = false;
	if (agent.wireTools?.pruned === true) agent.commitWireTools?.();
}

export function releaseToolDescriptors(session) {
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

export function pinToolDescriptors(session, settings, engaged = true) {
	if (!session) return;
	if (!engaged) return releaseToolDescriptors(session);
	if (sessions.has(session) && sessions.get(session).settings !== settings) {
		releaseToolDescriptors(session);
	}
	if (!sessions.has(session)) {
		sessions.set(session, { settings, agents: new Set() });
		if (typeof settings?.writeValue === "function") {
			let pin = settingsPins.get(settings);
			if (!pin) {
				const prior = settings.rawValue?.(inlineSetting);
				const lower = settings.underlyingValue?.(inlineSetting);
				pin = {
					count: 0,
					wrote: false,
					prior,
					hadOverride: prior !== undefined && prior !== lower,
					unlisten: null,
				};
				const apply = () => {
					if (inlineSetting.get(settings) !== "off") {
						pin.wrote = true;
						settings.writeValue(inlineSetting, "off", "override");
					}
				};
				settingsPins.set(settings, pin);
				apply();
				pin.unlisten = settings.onAnyEffectiveChange?.(apply);
			}
			pin.count += 1;
		}
	}
	keepAgentToolDescriptors(session.agent, session);
}

export function hasToolDescriptorPolicy(session) {
	return sessions.has(session);
}

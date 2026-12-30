import { activateHerd } from "./activate.mjs";
import { agentDirectory, orchestrationDefaults } from "../project-config.mjs";

export function activate(pi, options) {
	const defaults = orchestrationDefaults(pi?.cwd ?? process.cwd(), agentDirectory(pi));
	if (!defaults.enabled) return;
	return activateHerd(pi, { ...options, initialMode: defaults });
}

export default activate;

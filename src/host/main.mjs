import { activateHerd } from "./activate.mjs";
import { agentDirectory, orchestrationEnabled } from "../project-config.mjs";

export function activate(pi, options) {
	if (!orchestrationEnabled(pi?.cwd ?? process.cwd(), agentDirectory(pi))) return;
	return activateHerd(pi, options);
}

export default activate;

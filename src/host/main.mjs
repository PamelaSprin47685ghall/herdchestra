// Extension entry point for omp (`omp.extensions: ["./src/host/main.mjs"]`).

import { preloadPrompts } from "../core/prompts.mjs";
import { installRunnerCapture } from "./capture.mjs";
import { total } from "./diagnostics.mjs";
import { installStatus } from "./status.mjs";
import { installTodoPresentationPatch } from "./todo-presentation.mjs";
import { wireExtension } from "./wiring.mjs";

export function activate(pi, env = process.env) {
	preloadPrompts();
	installRunnerCapture(pi?.pi?.AgentSession);
	installTodoPresentationPatch(pi?.pi?.AgentSession);
	const engine = wireExtension(pi, env);
	installStatus(pi, { diagnostics: { total } });
	return engine;
}

export default activate;

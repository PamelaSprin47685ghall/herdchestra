// Independent UI extension entry (`omp.extensions: ["./src/host/main.mjs", "./src/ui/main.mjs"]`).
//
// Registers a harmless noop renderer so omp loads this extension eagerly on startup
// rather than deferring until first user input, then delegates all lifecycle wiring
// to the mechanical composition root.

import { wireUiExtension } from "./wiring.mjs";
import { record } from "./runtime/diagnostics.mjs";
import { installInteractiveModeCapture, loadTuiModules } from "./runtime/tui-fence/index.mjs";

export function activate(pi, env = {}) {
	pi.registerMessageRenderer("herd-ui/noop", () => undefined);
	wireUiExtension(pi, env);
	void (async () => {
		try {
			const modules = await loadTuiModules(pi);
			if (modules?.InteractiveMode) {
				installInteractiveModeCapture({ InteractiveModeClass: modules.InteractiveMode });
			}
		} catch (error) {
			record("mode-capture", error);
		}
	})();
}

export default activate;

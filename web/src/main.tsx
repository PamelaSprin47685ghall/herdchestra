import "katex/dist/katex.css";
import "@incremark/theme/styles.css";
import "./styles/deerflow.css";
import "./styles/network-diagnostics.css";
import "./styles/settings.css";
import { createRoot } from "react-dom/client";
import { lazy, useEffect, useState } from "react";
import { createBridgeClient, type BridgeClient } from "./protocol/client";
import type { LoginChecks } from "./protocol/browser-login";
import { BrowserLogin, type BrowserSession } from "./components/BrowserLogin";
import { Deferred } from "./components/Deferred";

function loadStyle(meta: HTMLMetaElement) {
	return new Promise<void>((resolve, reject) => {
		const link = document.createElement("link");
		link.rel = "stylesheet";
		link.href = meta.content;
		link.onload = () => resolve();
		link.onerror = () => reject(new Error("工作台样式加载失败"));
		document.head.append(link);
	});
}

const Workbench = lazy(async () => {
	const styles = document.querySelectorAll<HTMLMetaElement>('meta[name="workbench-style"]');
	const [module] = await Promise.all([import("./components/AppShell"), ...Array.from(styles, loadStyle)]);
	return module;
});

// Start the connection in a committed effect. Opening it during a lazy render could
// leak a socket if React abandons that render or a chunk fails to load.
function ConnectedWorkbench(session: BrowserSession) {
	const [client, setClient] = useState<BridgeClient>();
	useEffect(() => {
		const bridge = createBridgeClient(session.token);
		setClient(bridge);
		return () => bridge.dispose();
	}, [session.token]);
	return client ? <Workbench {...session} client={client} /> : null;
}

export function mount(checks: LoginChecks, takePair?: () => string | null) {
	const root = document.getElementById("root");
	if (root) createRoot(root).render(
		<BrowserLogin checks={checks} takePair={takePair}>{session => (
			<Deferred label="工作台"><ConnectedWorkbench {...session} /></Deferred>
		)}</BrowserLogin>,
	);
}

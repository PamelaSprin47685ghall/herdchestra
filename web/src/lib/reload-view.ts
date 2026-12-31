// A reload resumes this tab's confirmed conversation. A new tab or an explicit
// session link starts independently. Only unsynced editor text needs a copy.
const key = "herd.omp-ui.reload";

export type ReloadView = { id: string; draft?: { text: string; base: string } };

export function readReloadView(): ReloadView | null {
	try {
		const navigation = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
		if (navigation?.type !== "reload") return null;
		const view = JSON.parse(sessionStorage.getItem(key) ?? "null");
		if (typeof view?.id !== "string") return null;
		const linked = new URL(location.href).searchParams.get("session");
		if (linked && linked !== view.id) return null;
		if (typeof view.draft?.text === "string" && typeof view.draft.base === "string") return view;
		return { id: view.id };
	} catch { return null; }
}

export function saveReloadView(view: ReloadView | null) {
	try {
		if (view) sessionStorage.setItem(key, JSON.stringify(view));
		else sessionStorage.removeItem(key);
	} catch { /* The workbench still works without browser storage. */ }
}

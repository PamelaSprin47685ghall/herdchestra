export type ShortcutAction =
	| "command-palette"
	| "toggle-sidebar"
	| "toggle-workbench"
	| "close-panel";

export interface ShortcutKeyEvent {
	key: string;
	metaKey?: boolean;
	ctrlKey?: boolean;
	altKey?: boolean;
	shiftKey?: boolean;
	isComposing?: boolean;
	target?: { tagName?: string; isContentEditable?: boolean } | null;
}

function isEditableTarget(target: ShortcutKeyEvent["target"]): boolean {
	if (!target) return false;
	if (target.isContentEditable) return true;
	const tag = target.tagName?.toUpperCase();
	return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

/**
 * Pure keyboard shortcut matcher for desktop workbench ergonomics.
 * Never fires during IME composition.
 */
export function matchShortcut(event: ShortcutKeyEvent): ShortcutAction | null {
	if (!event || event.isComposing) return null;
	const mod = Boolean(event.metaKey || event.ctrlKey);
	const key = typeof event.key === "string" ? event.key.toLowerCase() : "";

	if (event.altKey) return null;

	if (mod && !event.shiftKey && key === "k") {
		return "command-palette";
	}
	if (mod && !event.shiftKey && key === "b") {
		if (isEditableTarget(event.target)) return null;
		return "toggle-sidebar";
	}
	if (mod && !event.shiftKey && key === ".") {
		return "toggle-workbench";
	}
	if (!mod && key === "escape") {
		return "close-panel";
	}
	return null;
}

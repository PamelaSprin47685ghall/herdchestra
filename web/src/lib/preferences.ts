export const preferencesKey = "herd.omp-ui.preferences.v1";
export const sendKeys = { enter: "Enter", ctrl: "Ctrl+Enter", meta: "⌘+Enter" };
export const deliveries = { steer: "引导", aside: "择机", followUp: "排队" };
export const readingDefaults = {
	thinking: false, tools: false, wrap: false, numbers: false,
	time: true, duration: true, tokens: true, follow: true, foldPrompt: true,
};
export type Reading = typeof readingDefaults;
export type Interaction = {
	sendKey: keyof typeof sendKeys;
	delivery: keyof typeof deliveries;
	emptyStop: boolean;
	notify: boolean;
	sound: boolean;
};
export const interactionDefaults: Interaction = {
	sendKey: "enter", delivery: "aside", emptyStop: false, notify: false, sound: false,
};
export type Preferences = Reading & Interaction;
export const preferenceDefaults = { ...readingDefaults, ...interactionDefaults };

export function normalizePreferences(input: unknown): Preferences {
	const next = { ...preferenceDefaults };
	if (!input || typeof input !== "object") return next;
	for (const [key, value] of Object.entries(input)) {
		if (!Object.hasOwn(next, key)) continue;
		const valid = key === "sendKey" || key === "delivery"
			? typeof value === "string" && Object.hasOwn(key === "sendKey" ? sendKeys : deliveries, value)
			: typeof value === "boolean";
		if (valid) Object.assign(next, { [key]: value });
	}
	return next;
}

export function composerEnter(event: Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "metaKey" | "altKey" | "repeat" | "isComposing" | "keyCode">,
	prefs: Interaction, empty: boolean, busy: boolean) {
	if (event.key !== "Enter" || event.isComposing || event.keyCode === 229 || event.shiftKey) return "native";
	if (event.repeat) return "ignore";
	const plain = !event.ctrlKey && !event.metaKey && !event.altKey;
	if (empty && busy && plain && prefs.emptyStop) return "stop";
	if (plain && prefs.sendKey !== "enter") return "newline";
	if (empty || event.altKey || event.ctrlKey !== (prefs.sendKey === "ctrl") || event.metaKey !== (prefs.sendKey === "meta")) return "ignore";
	return "native";
}

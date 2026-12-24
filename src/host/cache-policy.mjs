// Disable silent host pruning of sent tool results so KV cache prefixes remain append-only (#2).

function boolSetting(id, fallback = true) {
	const segments = id.split(".");
	return {
		id,
		segments,
		definition: { id, type: "boolean", default: fallback, pathScoped: false },
		type: "boolean",
		default: fallback,
		assertWritable() {},
		get(settings) {
			return settings.rawValue?.(this) ?? fallback;
		},
	};
}

const historySettings = [
	boolSetting("compaction.supersedeReads", true),
	boolSetting("compaction.dropUseless", true),
];
const taskStructuredSetting = boolSetting("task.structured", false);
const unexpectedStopValues = new Set(["none", "mechanical", "smart"]);
const unexpectedStopSetting = {
	id: "features.unexpectedStopDetection",
	segments: ["features", "unexpectedStopDetection"],
	definition: {
		id: "features.unexpectedStopDetection",
		type: "enum",
		values: ["none", "mechanical", "smart"],
		default: "mechanical",
		pathScoped: false,
	},
	type: "enum",
	default: "mechanical",
	assertWritable() {},
	get(settings) {
		return settings.rawValue?.(this) ?? "mechanical";
	},
};

const pinnedHistory = new WeakSet();
const pinnedStops = new WeakMap();

export function pinAppendOnlyHistory(settings) {
	if (typeof settings?.writeValue !== "function") return false;
	if (pinnedHistory.has(settings)) return true;
	try {
		for (const setting of historySettings) settings.writeValue(setting, false, "override");
		pinnedHistory.add(settings);
		return true;
	} catch {
		return false;
	}
}

export function pinTaskStructured(settings, enabled = true) {
	if (typeof settings?.writeValue !== "function") return false;
	try {
		settings.writeValue(taskStructuredSetting, Boolean(enabled), "override");
		return true;
	} catch {
		return false;
	}
}

export function pinUnexpectedStopDetection(settings, suppressed) {
	if (typeof settings?.writeValue !== "function") return false;
	const state = pinnedStops.get(settings);
	try {
		if (suppressed === true) {
			if (state?.pinned === true) return true;
			const raw = typeof settings.rawValue === "function" ? settings.rawValue(unexpectedStopSetting) : undefined;
			const original = typeof raw === "string" && unexpectedStopValues.has(raw) ? raw : "mechanical";
			settings.writeValue(unexpectedStopSetting, "none", "override");
			pinnedStops.set(settings, { original, pinned: true });
			return true;
		}
		if (state?.pinned !== true) return true;
		settings.writeValue(unexpectedStopSetting, state.original, "override");
		pinnedStops.set(settings, { original: state.original, pinned: false });
		return true;
	} catch {
		return false;
	}
}

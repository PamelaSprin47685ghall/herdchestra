// Disable silent host pruning of sent tool results so KV cache prefixes remain append-only.

const historySettings = [
	"compaction.supersedeReads",
	"compaction.dropUseless",
].map((id) => ({
	id,
	segments: id.split("."),
	definition: { id, type: "boolean", default: true, pathScoped: false },
	type: "boolean",
	default: true,
	assertWritable() {},
	get(settings) {
		return settings.rawValue?.(this) ?? true;
	},
}));

const pinned = new WeakSet();

export function pinAppendOnlyHistory(settings) {
	if (typeof settings?.writeValue !== "function") return false;
	if (pinned.has(settings)) return true;
	try {
		for (const setting of historySettings) {
			settings.writeValue(setting, false, "override");
		}
		pinned.add(settings);
		return true;
	} catch {
		return false;
	}
}

const taskStructuredSetting = {
	id: "task.structured",
	segments: ["task", "structured"],
	definition: { id: "task.structured", type: "boolean", default: false, pathScoped: false },
	type: "boolean",
	default: false,
	assertWritable() {},
	get(settings) {
		return settings.rawValue?.(this) ?? false;
	},
};

export function pinTaskStructured(settings, enabled = true) {
	if (typeof settings?.writeValue !== "function") return false;
	try {
		settings.writeValue(taskStructuredSetting, Boolean(enabled), "override");
		return true;
	} catch {
		return false;
	}
}

const UNEXPECTED_STOP_VALUES = new Set(["none", "mechanical", "smart"]);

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

const unexpectedStopPinned = new WeakMap();

export function pinUnexpectedStopDetection(settings, suppressed) {
	if (typeof settings?.writeValue !== "function") return false;
	const state = unexpectedStopPinned.get(settings);
	try {
		if (suppressed === true) {
			if (state?.pinned === true) return true;
			const raw =
				typeof settings.rawValue === "function"
					? settings.rawValue(unexpectedStopSetting)
					: undefined;
			const original =
				typeof raw === "string" && UNEXPECTED_STOP_VALUES.has(raw) ? raw : "mechanical";
			settings.writeValue(unexpectedStopSetting, "none", "override");
			unexpectedStopPinned.set(settings, { original, pinned: true });
			return true;
		}
		if (state?.pinned !== true) return true;
		settings.writeValue(unexpectedStopSetting, state.original, "override");
		unexpectedStopPinned.set(settings, { original: state.original, pinned: false });
		return true;
	} catch {
		return false;
	}
}

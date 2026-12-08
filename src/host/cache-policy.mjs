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

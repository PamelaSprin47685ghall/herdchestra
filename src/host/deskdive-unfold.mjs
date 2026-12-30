// Robust, idempotent runtime monkey-patch keeping DeskDive MCP tools top-level
// (exempt from oh-my-pi bash tool-command folding) without modifying oh-my-pi source.

const DESKDIVE_PREFIX = "mcp__deskdive_";
const PATCHED_TOOLS = new WeakSet();

export function isDeskDiveToolName(name) {
	return typeof name === "string" && name.startsWith(DESKDIVE_PREFIX);
}

function pinToolEssential(tool) {
	if (!tool || typeof tool !== "object") return false;
	if (tool.loadMode === "essential") {
		PATCHED_TOOLS.add(tool);
		return false;
	}
	if (PATCHED_TOOLS.has(tool) && tool.loadMode === "essential") return false;
	try {
		const desc = Object.getOwnPropertyDescriptor(tool, "loadMode");
		if (!desc || desc.writable) {
			tool.loadMode = "essential";
			PATCHED_TOOLS.add(tool);
			return true;
		}
		if (desc.configurable) {
			Object.defineProperty(tool, "loadMode", {
				value: "essential",
				writable: true,
				enumerable: desc.enumerable ?? true,
				configurable: true,
			});
			PATCHED_TOOLS.add(tool);
			return true;
		}
	} catch {}
	// Fallback: prototype-level getter/setter may reject direct write; shadow when possible.
	try {
		Object.defineProperty(tool, "loadMode", {
			value: "essential",
			writable: true,
			enumerable: true,
			configurable: true,
		});
		PATCHED_TOOLS.add(tool);
		return true;
	} catch {
		return false;
	}
}

function collectToolMaps(session) {
	const maps = new Set();
	const candidates = [
		session?.toolRegistry,
		session?._toolRegistry,
		session?.toolCommands?.tools,
		session?.agent?.toolRegistry,
	];
	for (const c of candidates) {
		if (c && typeof c.get === "function" && typeof c.entries === "function") {
			maps.add(c);
		}
	}
	return maps;
}

export function unfoldDeskDiveTools(session) {
	let changed = 0;
	try {
		if (!session || typeof session !== "object") return 0;
		for (const map of collectToolMaps(session)) {
			for (const [name, tool] of map.entries()) {
				if (!isDeskDiveToolName(name)) continue;
				if (pinToolEssential(tool)) changed += 1;
			}
		}
		const mountedNames = session?.toolCommands?.mountedNames;
		if (mountedNames && typeof mountedNames.delete === "function") {
			for (const name of [...mountedNames]) {
				if (isDeskDiveToolName(name)) {
					mountedNames.delete(name);
					changed += 1;
				}
			}
		}
		if (changed > 0) {
			if (typeof session.refreshToolList === "function") {
				try { session.refreshToolList(); } catch {}
			} else if (typeof session.commitWireTools === "function") {
				try { session.commitWireTools(); } catch {}
			}
		}
	} catch {}
	return changed;
}

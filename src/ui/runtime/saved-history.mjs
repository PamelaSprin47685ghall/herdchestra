import { savedSelection } from "../domain/saved-selection.mjs";
// Runs in the history/search worker. Paths come exclusively from the manager's
// authenticated catalog. Retain no transcript after projecting the requested page.
import { isSubagentSession } from "../../shared/session-kind.mjs";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { createUiBridgeStation } from "../station/bridge-station.mjs";
import { readEntries } from "./global-search-index.mjs";

function readBranch(session) {
	const entries = new Map();
	let leaf = null;
	let savedDirectories;
	for (const path of [...(session.previousPaths ?? []), session.path]) {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = fstatSync(fd);
			if (!info.isFile()) throw new Error("invalid session file");
			let header = false;
			readEntries(fd, info.size, 0, line => {
				if (!line.trim()) return;
				const entry = JSON.parse(line);
				if (entry.type === "session") {
					if (header || entry.id !== session.id || isSubagentSession(entry)) throw new Error("unexpected session");
					header = true;
					const paths = entry.additionalDirectories;
					savedDirectories = Array.isArray(paths) && paths.every(path => typeof path === "string" && path.startsWith("/"))
						? [...new Set(paths.filter(path => path !== session.cwd))] : undefined;
					return;
				}
				if (!header || typeof entry.id !== "string" || !entry.id || entries.has(entry.id)) return;
				entries.set(entry.id, { entry, parent: entry.parentId === undefined ? leaf : entry.parentId });
				leaf = entry.id;
			});
			if (!header || fstatSync(fd).mtimeMs !== info.mtimeMs) throw new Error("session changed");
		} finally {
			closeSync(fd);
		}
	}
	const branch = [];
	while (leaf && entries.has(leaf)) {
		const { entry, parent } = entries.get(leaf);
		entries.delete(leaf);
		branch.push(entry);
		leaf = parent;
	}
	return { branch: branch.reverse(), savedDirectories };
}

export function savedHistory(session, page) {
	const { id, cwd, title } = session;
	const { branch, savedDirectories } = readBranch(session);
	const { model, thinkingLevel } = savedSelection(branch);
	let snapshot;
	const view = createUiBridgeStation({ capabilities: {
		dispatch(event) {
			if (event.type === "snapshot") snapshot = event.payload;
		},
	} });
	view.onSessionHydrate({ id, cwd, title, model }, branch);
	if (page) return view.historyPage(page);
	// A saved level is a display value, never a list of supported options.
	const meta = { ...snapshot.meta, ...(savedDirectories && { savedDirectories }), model: model ?? null, thinkingLevel, thinkingLevels: [] };
	return { type: "snapshot", ...snapshot, meta, thinkingLevel, thinkingLevels: [], readOnlyHistory: true };
}

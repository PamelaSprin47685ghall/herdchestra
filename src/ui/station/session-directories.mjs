export function sameDirectories(a, b) {
	return Array.isArray(a) && a.length === b.length && b.every((path, index) => path === a[index]);
}

// One station per live OMP runtime. OMP owns the authoritative list and persistence.
export function createSessionDirectoryStation() {
	let changing = false;
	return {
		plan(command, state) {
			if (!state || command.targetSessionId !== state.id) return { error: "selection_superseded" };
			if (changing) return { error: "directories_busy" };
			const { action, expected, index, directory } = command;
			const { paths, cwd } = state;
			if (action === "list") return { list: true };
			if (!state.editable) return { error: "directories_unavailable" };
			if (!state.idle) return { error: "directories_busy" };
			if (!sameDirectories(expected, paths)) return { error: "directories_stale" };
			const adding = action === "add";
			if (!adding && (action !== "remove" || !Number.isInteger(index) || index < 0 || index >= paths.length)) {
				return { error: "directories_stale" };
			}
			const path = adding ? directory?.path : paths[index];
			if (!path || path === cwd || (adding && paths.includes(path))) return { error: "directory_duplicate" };
			changing = true;
			return { adding, path, after: adding ? [...paths, path] : paths.filter(item => item !== path) };
		},
		finish() { changing = false; },
	};
}

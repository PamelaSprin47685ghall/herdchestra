// Directory selections are short-lived capabilities, scoped to one browser.
// Browsing lets the user confirm a directory. Only explicit opening authorizes launch.
export function createDirectoryStation(now = Date.now) {
	const selections = new Map();
	const launches = new Map();
	let active = 0;
	function remember(table, key, entry) {
		table.delete(key);
		if (table.size >= 512) table.delete(table.keys().next().value);
		table.set(key, { ...entry, until: now() + 10 * 60_000 });
	}
	return {
		admit() {
			if (active >= 4) return false;
			active++;
			return true;
		},
		finish() { active--; },
		offer(owner, key, cwd, identity) {
			remember(selections, key, { owner, cwd, identity });
		},
		selection(owner, key) {
			const selected = selections.get(key);
			return selected && selected.owner === owner && selected.until > now() ? selected : undefined;
		},
		authorize(owner, cwd, identity) {
			remember(launches, JSON.stringify([owner, cwd]), { identity });
		},
		authorizedIdentity(owner, cwd) {
			const grant = launches.get(JSON.stringify([owner, cwd]));
			return grant && grant.until > now() ? grant.identity : undefined;
		},
	};
}

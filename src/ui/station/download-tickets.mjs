// A native download cannot set the API request header. Keep the approved
// selection on the manager, keyed by a one-use ID and the paired browser.
export function createDownloadTickets(now = Date.now) {
	const pending = new Map();
	function expire() {
		const time = now();
		for (const [id, item] of pending) if (item.expires <= time) pending.delete(id);
	}
	return {
		expire,
		issue(id, owner, plan) {
			expire();
			if (!owner || pending.size >= 32 || pending.has(id)) return false;
			pending.set(id, { owner, plan, expires: now() + 60_000 });
			return true;
		},
		take(id, owner) {
			const ticket = pending.get(id);
			if (!ticket || ticket.owner !== owner) return null;
			pending.delete(id);
			return ticket.expires > now() ? ticket.plan : null;
		},
	};
}

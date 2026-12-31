export function trashIdle(snapshot) {
	return Boolean(snapshot && !snapshot.meta?.busy && !snapshot.streaming &&
		!snapshot.queue?.steering?.length && !snapshot.queue?.followUp?.length &&
		!snapshot.pendingInteractions?.length &&
		!snapshot.subagents?.some(item => item.status === "running" || item.status === "pending"));
}

export function validTrashCommand(command, item, now) {
	const { sessionId: id, action, token } = command;
	if (typeof id !== "string" || !id || id.length > 512 || id !== id.trim() || /[\\/\0]/u.test(id)) return false;
	if (action === "delete") return !item && command.confirmed === true;
	if (!item || token !== item.token) return false;
	return (action === "restore" && item.expiresAt > now) || (action === "purge" && command.confirmed === true);
}

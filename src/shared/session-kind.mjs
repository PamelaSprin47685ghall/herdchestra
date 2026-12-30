// OMP forks reference their source too, but are independent conversations.
export function isSubagentSession(header) {
	return Boolean(header?.parentSession && header.forkTrigger !== "fork");
}

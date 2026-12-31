// A handle names one pending native user message, for the lifetime of this OMP.
// An edit replaces that object: stale editors and retries cannot target its successor.
const lanes = { steering: "peekSteeringQueue", followUp: "peekFollowUpQueue" };
function plainText(message) {
	if (message?.role !== "user" || (message.attribution && message.attribution !== "user")) return;
	if (Object.keys(message).some(key => !["role", "content", "timestamp", "attribution"].includes(key))) return;
	const content = message.content;
	if (Array.isArray(content) && content.length === 1 && content[0]?.type === "text" &&
		Object.keys(content[0]).every(key => key === "type" || key === "text") && typeof content[0].text === "string") return content[0].text;
}

export function bindNativeQueue(session, publish) {
	if (!session?.subscribe || !session.getQueuedMessages) return;
	const ids = new WeakMap();
	const agent = session.agent;
	function read() {
		const view = session.getQueuedMessages();
		const itemIds = {};
		const pending = new Map();
		for (const [lane, peek] of Object.entries(lanes)) {
			const texts = view[lane];
			const refs = agent?.[peek]?.();
			const keys = Array(texts.length).fill(null);
			itemIds[lane] = keys;
			if (!Array.isArray(refs) || !refs.length || !session.withdrawQueuedMessage || !agent.replaceQueue) continue;
			const offset = texts.length - refs.length;
			// OMP prefixes already-delivering items. Only expose handles when the
			// entire pending suffix can be attributed to actual plain user objects.
			if (offset < 0 || refs.some((ref, i) => plainText(ref)?.trim() !== texts[offset + i])) continue;
			refs.forEach((ref, index) => {
				let key = ids.get(ref);
				if (!key) { key = crypto.randomUUID(); ids.set(ref, key); }
				keys[offset + index] = key;
				pending.set(key, { ref, refs, index, lane });
			});
		}
		return { queue: { steering: [...view.steering], followUp: [...view.followUp], itemIds }, pending };
	}
	const refresh = () => publish(read().queue);
	const dispose = session.subscribe(event => { if (event.type === "queue_update") refresh(); });
	refresh();
	function change({ itemId, action, text }) {
		const item = read().pending.get(itemId);
		if (!item) return { ok: false, code: "queue_changed" };
		if (action === "withdraw") {
			if (!session.withdrawQueuedMessage(item.ref)) return { ok: false, code: "queue_changed" };
		} else if (action === "edit" && typeof text === "string" && text.trim() && text.length <= 64000) {
			const next = [...item.refs];
			next[item.index] = { ...item.ref, content: [{ type: "text", text }] };
			agent.replaceQueue(item.lane, next);
		} else return { ok: false, code: "invalid_payload" };
		// Identical text may have been re-saved; native text events coalesce.
		refresh();
		return { ok: true };
	}
	return { session, dispose, change };
}

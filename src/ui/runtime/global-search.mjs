// The browser supplies filters, never session paths. Only the authenticated
// manager knows which local sessions are addressable.
export function createGlobalSearch(station, listSessions) {
	let worker;
	let next = 0;
	let closed = false;
	const pending = new Map();
	function stop() {
		worker?.terminate();
		worker = undefined;
		for (const finish of pending.values()) finish(null);
	}
	function run(sessions, options, signal) {
		if (closed || signal.aborted || pending.size >= 16) return null;
		if (!worker) {
			worker = new Worker(new URL("./global-search-worker.mjs", import.meta.url));
			worker.onmessage = ({ data }) => pending.get(data.id)?.(data.result);
			worker.onerror = stop;
		}
		const id = ++next;
		const cancel = new Int32Array(new SharedArrayBuffer(4));
		return new Promise(resolve => {
			const abort = () => { Atomics.store(cancel, 0, 1); finish(null); };
			const finish = result => {
				pending.delete(id);
				signal.removeEventListener("abort", abort);
				resolve(result);
			};
			pending.set(id, finish);
			signal.addEventListener("abort", abort, { once: true });
			try { worker.postMessage({ id, sessions, options, cancel }); }
			catch { finish(null); }
		});
	}
	async function handle(request) {
		const reply = (status, body = {}) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
		if (request.method !== "POST") return reply(405);
		const input = await request.json().catch(() => null);
		if (!input || typeof input.query !== "string" || !input.query.trim() ||
			input.query.length > 512 || input.query.includes("\0")) return reply(400);
		const { cwd = "", role = "all", extras = false, limit = 30 } = input;
		if (typeof cwd !== "string" || cwd.length > 4096 || !["all", "user", "assistant"].includes(role) ||
			typeof extras !== "boolean" || !Number.isSafeInteger(limit) || limit < 1 || limit > 500) return reply(400);
		const sessions = new Map();
		for (const item of await listSessions?.(station.catalogOptions()) ?? []) {
			const { id, cwd, path, previousPaths, modified } = item;
			sessions.set(id, { id, cwd, path, previousPaths, modified: +new Date(modified) || 0 });
		}
		for (const { instanceId, session } of station.list()) {
			if (!session?.id) continue;
			const snapshot = station.agentById(instanceId)?.snapshot;
			const saved = sessions.get(session.id);
			const live = snapshot?.session?.id === session.id && Array.isArray(snapshot.messages)
				? snapshot.messages.filter(m => !m.streaming) : [];
			sessions.set(session.id, { ...saved, id: session.id, cwd: session.cwd || saved?.cwd, live,
				modified: +new Date(session.modified) || saved?.modified || 0 });
		}
		for (const id of sessions.keys()) if (station.unavailable?.(id)) sessions.delete(id);
		const result = await run([...sessions.values()], { query: input.query.trim(), cwd, role, extras, limit }, request.signal);
		if (result?.hits) {
			const visible = result.hits.filter(hit => !station.unavailable?.(hit.sessionId));
			result.total -= result.hits.length - visible.length;
			result.hits = visible;
		}
		return result ? reply(200, result) : reply(503);
	}
	async function readSaved(id, page) {
		const sessions = await listSessions?.(station.catalogOptions());
		const session = sessions?.find(item => item.id === id);
		if (!session?.path || station.unavailable?.(id)) return null;
		return run([session], { saved: true, page }, AbortSignal.timeout(20000));
	}
	return { handle, readSaved, invalidate(id) { worker?.postMessage({ forget: id }); }, close() { closed = true; stop(); } };
}

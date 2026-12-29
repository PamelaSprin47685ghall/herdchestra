export type HighlightResult = string | string[] | null;
export type HighlightRequest = { id: number; code: string; lang: string; bands: boolean };
type Job = { request: HighlightRequest; accept: ((result: HighlightResult) => void) | null };

// One lazy worker per tab. Keep the queue here so scrolling past a block can
// remove its job before either copying the source or parsing a grammar.
let worker: Worker | null = null;
let nextId = 0;
let current: Job | undefined;
let timer: number | undefined;
const queue = new Set<Job>();

function complete(result: HighlightResult) {
	window.clearTimeout(timer);
	const finished = current;
	current = undefined;
	finished?.accept?.(result);
	dispatch();
}

function unavailable() {
	worker?.terminate();
	worker = null;
	window.clearTimeout(timer);
	current?.accept?.(null);
	current = undefined;
	for (const job of queue) job.accept?.(null);
	queue.clear();
}

function dispatch() {
	if (current || !queue.size) return;
	current = queue.values().next().value!;
	queue.delete(current);
	try {
		if (!worker) {
			const src = typeof document !== "undefined" && document.querySelector<HTMLMetaElement>('meta[name="highlight-worker"]')?.content;
			const instance = new Worker(src || "/dist/highlight-worker.js", { type: "module", name: "code-highlight" });
			worker = instance;
			instance.onmessage = ({ data }) => {
				if (instance === worker && current?.request.id === data.id) complete(data.result);
			};
			instance.onerror = instance.onmessageerror = () => {
				if (instance === worker) unavailable();
			};
		}
		worker.postMessage(current.request);
		timer = window.setTimeout(unavailable, 15000);
	} catch {
		unavailable();
	}
}

export function requestHighlight(code: string, lang: string, bands: boolean, accept: (result: HighlightResult) => void) {
	const job: Job = { request: { id: ++nextId, code, lang, bands }, accept };
	queue.add(job);
	dispatch();
	return () => {
		job.accept = null;
		queue.delete(job);
	};
}

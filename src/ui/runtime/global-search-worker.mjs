import { savedHistory } from "./saved-history.mjs";
import { createGlobalIndex } from "./global-search-index.mjs";

const index = createGlobalIndex();
self.onmessage = ({ data: { id, sessions, options, cancel, forget } }) => {
	try {
		if (forget) return index.forget(forget);
		const result = options.saved
			? savedHistory(sessions[0], options.page)
			: index.search(sessions, options, () => Atomics.load(cancel, 0));
		self.postMessage({ id, result });
	} catch {
		self.postMessage({ id, failed: true });
	}
};

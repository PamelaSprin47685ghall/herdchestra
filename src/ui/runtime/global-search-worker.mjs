import { createGlobalIndex } from "./global-search-index.mjs";

const index = createGlobalIndex();
self.onmessage = ({ data: { id, sessions, options, cancel } }) => {
	try {
		const result = index.search(sessions, options, () => Atomics.load(cancel, 0));
		self.postMessage({ id, result });
	} catch {
		self.postMessage({ id, failed: true });
	}
};

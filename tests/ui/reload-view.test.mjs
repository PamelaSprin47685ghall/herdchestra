import { expect, test } from "bun:test";
import { readReloadView, saveReloadView } from "../../web/src/lib/reload-view";

test("only a reload of the same conversation restores this tab's unsynced draft", () => {
	const originals = new Map(["location", "performance", "sessionStorage"].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	const data = new Map();
	let type = "reload";
	const location = { href: "https://example.test/" };
	const storage = {
		getItem: key => data.get(key), setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key),
	};
	try {
		for (const [key, value] of Object.entries({
			location, performance: { getEntriesByType: () => [{ type }] }, sessionStorage: storage,
		})) Object.defineProperty(globalThis, key, { configurable: true, value });
		const view = { id: "one", draft: { text: "unsent", base: "previous" } };
		saveReloadView(view);
		expect(readReloadView()).toEqual(view);
		location.href += "?session=two";
		expect(readReloadView()).toBeNull();
		location.href = "https://example.test/?session=one";
		type = "navigate";
		expect(readReloadView()).toBeNull();
		type = "reload";
		expect(readReloadView()).toEqual(view);
		saveReloadView(null);
		expect(data.size).toBe(0);
		storage.getItem = () => { throw new Error("storage blocked"); };
		expect(readReloadView()).toBeNull();
	} finally {
		for (const [key, descriptor] of originals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else delete globalThis[key];
		}
	}
});

// Only for older managers that cannot issue a browser session. Opt-in, origin
// scoped and time limited. This protects against plaintext storage, NOT scripts
// executing on this origin. Do not copy the manager token to localStorage.
const DB = "herd.omp-ui.legacy";
const SLOT = "login";
type Entry = { key: CryptoKey; iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer; expires: number };

async function store(operation: "get" | "delete" | "put", entry?: Entry): Promise<Entry | undefined> {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const open = indexedDB.open(DB, 1);
		open.onupgradeneeded = () => open.result.createObjectStore(SLOT);
		open.onerror = () => reject(open.error);
		open.onsuccess = () => resolve(open.result);
	});
	try {
		return await new Promise<Entry | undefined>((resolve, reject) => {
			const tx = db.transaction(SLOT, operation === "get" ? "readonly" : "readwrite");
			const records = tx.objectStore(SLOT);
			const request = operation === "put" ? records.put(entry, SLOT) : records[operation](SLOT);
			tx.oncomplete = () => resolve(operation === "get" ? request.result : undefined);
			tx.onabort = () => reject(tx.error);
		});
	} finally {
		db.close();
	}
}

export async function rememberLegacy(token: string) {
	const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token));
	await store("put", { key, iv, data, expires: Date.now() + 30 * 86400000 });
}

export async function readLegacy() {
	const entry = await store("get");
	if (!entry) return null;
	if (entry.expires <= Date.now()) {
		await forgetLegacy();
		return null;
	}
	const bytes = await crypto.subtle.decrypt({ name: "AES-GCM", iv: entry.iv }, entry.key, entry.data);
	return new TextDecoder().decode(bytes);
}

export function forgetLegacy() {
	return store("delete");
}

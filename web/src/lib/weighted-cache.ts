// Retain recent items under both a count and a weight limit. Oversize items
// are still usable by the caller without evicting the entire working set.
export class WeightedCache<K, V> {
	private readonly entries = new Map<K, { value: V; weight: number }>();
	private weight = 0;

	constructor(private readonly limit: number, private readonly budget: number) {}

	get(key: K): V | undefined {
		const entry = this.entries.get(key);
		if (!entry) return;
		this.entries.delete(key);
		this.entries.set(key, entry);
		return entry.value;
	}

	find(matches: (value: V) => boolean): V | undefined {
		for (const [key, entry] of this.entries) if (matches(entry.value)) return this.get(key);
	}

	set(key: K, value: V, weight: number) {
		const old = this.entries.get(key);
		if (old) {
			this.weight -= old.weight;
			this.entries.delete(key);
		}
		if (weight > this.budget) return;
		this.entries.set(key, { value, weight });
		this.weight += weight;
		while (this.entries.size > this.limit || this.weight > this.budget) {
			const oldest = this.entries.entries().next().value!;
			this.weight -= oldest[1].weight;
			this.entries.delete(oldest[0]);
		}
	}
}

// Approximate retained payload. Include nested tool data, images and AST
// nodes, counting shared objects once. Avoid allocating a serialized copy.
export function payloadWeight(value: unknown): number {
	const seen = new WeakSet<object>();
	const stack = [value];
	let bytes = 0;
	while (stack.length) {
		const current = stack.pop();
		if (current === null || typeof current !== "object") {
			bytes += typeof current === "string" ? current.length * 2 : 8;
		} else if (!seen.has(current)) {
			seen.add(current);
			bytes += 64;
			for (const child of Object.values(current)) {
				bytes += 8;
				stack.push(child);
			}
		}
	}
	return bytes;
}

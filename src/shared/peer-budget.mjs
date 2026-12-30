// Use canonical socket addresses, not proxy headers. Group IPv6 by /64,
// including compressed addresses, and normalize dual-stack IPv4 peers.
function peer(address) {
	if (address.startsWith("::ffff:") && address.includes(".")) return address.slice(7);
	if (!address.includes(":")) return address;
	const [head, tail] = address.split("::");
	const left = head ? head.split(":") : [];
	const right = tail ? tail.split(":") : [];
	return [...left, ...Array(8 - left.length - right.length).fill("0"), ...right].slice(0, 4).join(":");
}

// A charge returns 0 if admitted, otherwise the time until both limits clear.
// Check-only calls cannot reset other attempts or spend the remaining budget.
export function createBudget(limit, windowMs, clock = Date.now) {
	if (![limit, windowMs].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error("Invalid rate limit");
	const buckets = new Map();
	let global = { until: 0, count: 0 };
	return function charge(address, spend = true) {
		const now = clock();
		if (global.until <= now) global = { until: now + windowMs, count: 0 };
		const key = peer(address);
		for (const [source, bucket] of buckets) {
			if (bucket.until > now) break;
			buckets.delete(source);
		}
		const bucket = buckets.get(key) ?? { until: now + windowMs, count: 0 };
		const until = Math.max(global.count >= limit * 100 ? global.until : 0, bucket.count >= limit ? bucket.until : 0);
		if (until) return until - now;
		if (spend) {
			global.count++;
			bucket.count++;
			buckets.set(key, bucket);
		}
		return 0;
	};
}

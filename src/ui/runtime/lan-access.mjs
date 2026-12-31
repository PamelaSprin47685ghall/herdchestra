import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { directRequest } from "./browser-auth.mjs";

// IPv4-mapped IPv6 addresses must not match an IPv4 private range.
const privateV4 = new BlockList();
privateV4.addSubnet("10.0.0.0", 8);
privateV4.addSubnet("172.16.0.0", 12);
privateV4.addSubnet("192.168.0.0", 16);
const uniqueLocalV6 = new BlockList();
uniqueLocalV6.addSubnet("fc00::", 7, "ipv6");

function privateAddress(address) {
	switch (isIP(address)) {
		case 4: return privateV4.check(address);
		case 6: return uniqueLocalV6.check(address, "ipv6");
		default: return false;
	}
}

export function selectLanInterfaces(records) {
	const addresses = new Map();
	for (const entries of Object.values(records)) {
		for (const { internal, address, cidr } of entries ?? []) {
			if (internal || !cidr || !privateAddress(address)) continue;
			addresses.set(address, { address, cidr });
		}
	}
	return [...addresses.values()];
}

function listen({ address, cidr }, port, listeners, handle) {
	const family = isIP(address) === 6 ? "ipv6" : "ipv4";
	const network = new BlockList();
	const prefix = Number(cidr.split("/")[1]);
	if (!Number.isInteger(prefix) || prefix <= 0) return;
	network.addSubnet(address, prefix, family);
	return Bun.serve({
		hostname: address, port,
		fetch(request, server) {
			const url = new URL(request.url);
			if (url.origin !== server.url.origin) return new Response(null, { status: 421 });
			const peer = server.requestIP(request)?.address;
			if (!peer || !network.check(peer, family) || !directRequest(request, url, server)) {
				return new Response(null, { status: 403 });
			}
			return handle(request, server, { address: peer });
		},
	});
}

// Own one listener per address, never a wildcard. Keep the manager's loopback
// endpoint independent of Wi-Fi changes and individual bind failures.
export function createLanAccess({
	interfaces = () => selectLanInterfaces(networkInterfaces()),
	refreshMs = 10_000,
	enabled: initialEnabled = true,
} = {}) {
	const listeners = new Map();
	const subscribers = new Set();
	let enabled = Boolean(initialEnabled);
	let bound = null;
	let timer;

	function urls() {
		return Array.from(listeners.values(), ({ server }) => server.url.origin);
	}

	function notify() {
		const current = { enabled, urls: urls() };
		for (const fn of subscribers) {
			try { fn(current); } catch { /* Listener errors must not break LAN state. */ }
		}
	}

	function stopListeners() {
		clearInterval(timer);
		timer = undefined;
		const stopped = Array.from(listeners.values(), ({ server }) => server.stop(true));
		listeners.clear();
		return Promise.all(stopped);
	}

	function refresh() {
		if (!enabled || !bound) return;
		const { port, handle } = bound;
		const next = new Map();
		try {
			for (const iface of interfaces()) next.set(iface.address, iface);
		} catch {
			next.clear();
		}
		let changed = false;
		for (const [address, { cidr, server }] of listeners) {
			if (next.get(address)?.cidr === cidr) continue;
			listeners.delete(address);
			void server.stop(true);
			changed = true;
		}
		for (const [address, iface] of next) {
			if (listeners.has(address)) continue;
			try {
				const server = listen(iface, port, listeners, handle);
				if (server) {
					listeners.set(address, { cidr: iface.cidr, server });
					changed = true;
				}
			} catch {
				// The address can disappear or the port may be in use. Retry next refresh.
			}
		}
		if (changed) notify();
	}

	function bind(port, handle) {
		clearInterval(timer);
		bound = { port, handle };
		if (enabled) {
			refresh();
			timer = setInterval(refresh, refreshMs);
			timer.unref();
		}
	}

	function setEnabled(next) {
		const value = Boolean(next);
		if (value === enabled) return { enabled, urls: urls() };
		enabled = value;
		if (enabled && bound) {
			refresh();
			timer = setInterval(refresh, refreshMs);
			timer.unref();
		} else {
			void stopListeners();
		}
		notify();
		return { enabled, urls: urls() };
	}

	function close() {
		bound = null;
		return stopListeners();
	}

	return {
		bind,
		close,
		setEnabled,
		isEnabled: () => enabled,
		state: () => ({ enabled, urls: urls() }),
		subscribe(listener) {
			subscribers.add(listener);
			return () => { subscribers.delete(listener); };
		},
		snapshot: urls,
	};
}

import { expect, test } from "bun:test";
import { createConnection } from "node:net";
import { createLanAccess, selectLanInterfaces } from "../../src/ui/runtime/lan-access.mjs";

const iface = (address, bits = 8) => ({ address, cidr: `${address}/${bits}` });
const first = iface("127.0.0.2");
const second = iface("127.0.0.3");
const main = () => Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("main") });
const get = (url, headers) => fetch(url, { headers, keepalive: false, signal: AbortSignal.timeout(1500) });
const report = (request, server, source) => Response.json(source);

test("LAN discovery selects only usable RFC1918 and ULA interfaces", () => {
	const accepted = [iface("10.4.0.8"), iface("172.16.0.1", 16), iface("172.31.6.1", 20),
		iface("192.168.3.8", 24), iface("fc00:12::4", 64), iface("fdff:abcd::1", 64)];
	const rejected = [iface("172.15.0.2"), iface("172.32.0.2"), iface("192.169.2.3"), iface("100.64.1.1"),
		first, iface("0.0.0.0"), iface("169.254.1.1", 16), iface("::1", 128), iface("fe80::4", 64),
		iface("2001:db8::1", 64), iface("::ffff:10.0.1.2", 120), { ...iface("10.11.0.1"), internal: true },
		{ address: "192.168.0.2", cidr: null }];
	expect(selectLanInterfaces({ lan: accepted, alias: [accepted[0]], others: rejected })).toEqual(accepted);
});

function from(port, localAddress) {
	return new Promise((resolve, reject) => {
		const socket = createConnection({ port, host: first.address, localAddress });
		socket.setTimeout(1500, () => socket.destroy(new Error("request timed out")));
		socket.on("error", reject);
		let raw = "";
		socket.on("data", chunk => { raw += chunk; });
		socket.on("end", () => resolve(raw));
		socket.write(`GET / HTTP/1.1\r\nHost: ${first.address}:${port}\r\nConnection: close\r\n\r\n`);
	});
}

test("same port, distinct listeners: authority, forwarding and actual peer determine the LAN role", async () => {
	const loopback = main();
	const lan = createLanAccess({ interfaces: () => [first, second] });
	try {
		lan.bind(loopback.port, report);
		const url = `http://${first.address}:${loopback.port}`;
		expect(lan.snapshot()).toEqual([url, `http://${second.address}:${loopback.port}`]);
		expect(await (await get(loopback.url)).text()).toBe("main");
		expect(await (await get(url, { origin: url })).json()).toEqual({ local: false, address: "127.0.0.1" });
		for (const addr of [first.address, second.address, "127.0.0.4"]) {
			const raw = await from(loopback.port, addr);
			expect(raw).toContain(JSON.stringify({ local: addr !== "127.0.0.4", address: addr }));
		}
		for (const headers of [{ host: `localhost:${loopback.port}` }, { host: `${second.address}:${loopback.port}` },
			{ host: first.address }, { origin: loopback.url.origin }, { "sec-fetch-site": "cross-site" },
			{ forwarded: "for=127.0.0.2" }, { "x-forwarded-for": first.address }, { "x-real-ip": first.address }]) {
			expect([403, 421], JSON.stringify(headers)).toContain((await get(url, headers)).status);
		}
	} finally {
		await lan.close();
		await loopback.stop(true);
	}
});

async function until(predicate) {
	const end = Date.now() + 1800;
	while (!await predicate()) {
		if (Date.now() > end) throw new Error("LAN refresh did not settle");
		await Bun.sleep(10);
	}
}

test("address changes retry occupied ports, retire departed interfaces and enforce the new subnet", async () => {
	const loopback = main();
	const occupied = Bun.serve({ hostname: second.address, port: loopback.port, fetch: () => new Response("unrelated") });
	let addresses = [first, second];
	const lan = createLanAccess({ interfaces: () => addresses, refreshMs: 20 });
	const one = `http://${first.address}:${loopback.port}`;
	const two = `http://${second.address}:${loopback.port}`;
	try {
		lan.bind(loopback.port, report);
		expect(lan.snapshot()).toEqual([one]);
		expect(await (await get(two)).text()).toBe("unrelated");
		await occupied.stop(true);
		await until(() => lan.snapshot().includes(two));
		addresses = [iface(first.address, 31)];
		await until(() => !lan.snapshot().includes(two) && lan.snapshot().includes(one));
		await expect(get(two)).rejects.toThrow();
		expect((await get(one)).status).toBe(403);
		expect(await from(loopback.port, second.address)).toContain(JSON.stringify({ local: false, address: second.address }));
		addresses = [];
		await until(() => !lan.snapshot().length);
		await expect(get(one)).rejects.toThrow();
		addresses = [first];
		await until(() => lan.snapshot().includes(one));
		expect((await get(one)).status).toBe(200);
		await lan.close();
		expect(lan.snapshot()).toEqual([]);
		await expect(get(one)).rejects.toThrow();
		expect(await (await get(loopback.url)).text()).toBe("main");
	} finally {
		await lan.close();
		await occupied.stop(true);
		await loopback.stop(true);
	}
});

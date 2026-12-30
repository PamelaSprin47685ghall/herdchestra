import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openNetworkHistory } from "../../src/ui/runtime/network-history.mjs";
import { createNetworkProbes } from "../../src/ui/runtime/network-probes.mjs";
import { io } from "socket.io-client";
import { createManagerServer } from "../../src/ui/runtime/server.mjs";

const day = 86400000;
const options = { managerUrl: "http://localhost:12345", hosts: "a.example,b.example" };
function setup() {
	const directory = mkdtempSync(join(tmpdir(), "hc-net-"));
	let time = 20000 * day;
	const open = () => openNetworkHistory({ directory, now: () => time, ...options });
	let history = open();
	return {
		get db() { return history; },
		advance(ms) { time += ms; },
		reopen() { history.close(); history = open(); },
		close() { history.close(); rmSync(directory, { recursive: true, force: true }); },
	};
}

test("monitoring is opt-in and only classifies exact configured hosts", () => {
	expect(openNetworkHistory({})).toBeNull();
	expect(() => openNetworkHistory({ hosts: "a,A" })).toThrow();
	const f = setup();
	try {
		expect(f.db.route("a.example")).toBe("A");
		expect(f.db.route("b.example")).toBe("B");
		expect(f.db.route("aa.example")).toBeNull();
		expect(f.db.route("127.0.0.1:37422")).toBeNull();
		expect(f.db.read("forever")).toBeNull();
		expect(f.db.read("24h").lines[1]).toMatchObject({ samples: 0, latency: null, jitter: null, last: null });
	} finally { f.close(); }
});

test("rolling periods count boundary minutes once and lifetime survives cleanup and restart", () => {
	const f = setup();
	try {
		f.db.record("A", { latency: 100 });
		f.db.record("A", { latency: 200, delta: 100 });
		f.db.record("A", { timeout: true });
		f.db.record("B", { drop: true });
		f.advance(day - 60000);
		f.db.record("A", { latency: 300 });
		expect(f.db.read("24h").lines[0].buckets[0]).toBe(150);
		f.advance(60000);
		const line = period => f.db.read(period).lines[0];
		expect(line("24h").samples).toBe(1);
		expect(line("7d")).toMatchObject({ samples: 3, latency: 200, jitter: 100, timeouts: 1 });
		f.advance(6 * day);
		expect(line("7d").samples).toBe(1);
		expect(line("30d").samples).toBe(3);
		f.advance(23 * day);
		expect(line("30d").samples).toBe(1);
		f.advance(day);
		f.reopen();
		expect(line("30d").samples).toBe(0);
		expect(line("all")).toMatchObject({ samples: 3, latency: 200, jitter: 100, timeouts: 1, buckets: [] });
		expect(f.db.read("all").lines[1]).toMatchObject({ drops: 1, latency: null });
		f.db.record("A", { latency: 0, delta: 0 });
		f.reopen();
		expect(line("all")).toMatchObject({ samples: 4, latency: 150, jitter: 50 });
	} finally { f.close(); }
});

function fakeClock() {
	let time = 0;
	const tasks = new Map();
	return {
		clock: () => time,
		schedule(fn, ms) { tasks.set(fn, time + ms); return fn; },
		cancel(fn) { tasks.delete(fn); },
		tick(ms) {
			const end = time + ms;
			for (;;) {
				const next = [...tasks.entries()].filter(([, t]) => t <= end).sort((a, b) => a[1] - b[1])[0];
				if (!next) break;
				const [fn, at] = next;
				tasks.delete(fn);
				time = at;
				fn();
			}
			time = end;
		},
		size: () => tasks.size,
	};
}

test("probes ignore unsolicited timing, hidden tabs, duplicate replies and deliberate closes", () => {
	const f = setup();
	const clock = fakeClock();
	const sent = [];
	const monitor = createNetworkProbes(f.db, (_, frame) => sent.push(frame), () => {}, clock);
	const ws = { data: { sessionHost: "a.example" } };
	const visible = value => monitor.handle(ws, { type: "network.visibility", visible: value });
	const pong = seq => monitor.handle(ws, { type: "network.pong", latency: 9999, route: "B", seq });
	const read = () => f.db.read("24h").lines[0];
	try {
		monitor.open(ws);
		expect(sent).toEqual([{ type: "network.ready" }]);
		visible(true);
		visible(true);
		expect(sent).toHaveLength(2);
		clock.tick(120);
		pong(0);
		pong(1);
		pong(1);
		clock.tick(30030);
		pong(2);
		expect(read()).toMatchObject({ samples: 2, latency: 135, jitter: 30, timeouts: 0 });
		clock.tick(38000);
		pong(3);
		expect(read().timeouts).toBe(1);
		clock.tick(22000);
		pong(4);
		expect(read().jitter).toBe(30);
		clock.tick(30000);
		visible(false);
		clock.tick(30000);
		expect(clock.size()).toBe(0);
		expect(read().timeouts).toBe(1);
		monitor.close(ws, 1006);
		for (const code of [1000, 1001, 1008, 4401, 1006]) {
			monitor.open(ws);
			visible(true);
			monitor.close(ws, code);
			monitor.close(ws, code);
		}
		expect(read().drops).toBe(1);
		expect(f.db.read("all").lines[1].last).toBeNull();
		monitor.open(ws);
		visible(true);
		monitor.dispose();
		expect(clock.size()).toBe(0);
	} finally { f.close(); }
});

test("network history requires authenticated GET and cannot be changed through query parameters", async () => {
	const f = setup();
	const token = crypto.randomUUID();
	const manager = await createManagerServer({ preferredPort: 0, token, networkHistory: f.db, idleTimeoutMs: null });
	try {
		const url = manager.url + "/api/network-history";
		const headers = { Authorization: "Bearer " + token };
		expect((await fetch(url)).status).toBe(401);
		expect((await fetch(url + "?token=" + token)).status).toBe(401);
		expect((await fetch(url, { method: "POST", headers })).status).toBe(405);
		expect((await fetch(url + "?period=bad", { headers })).status).toBe(400);
		const response = await fetch(url + "?period=30d", { headers });
		expect(response.headers.get("cache-control")).toContain("no-store");
		expect((await response.json()).lines[0].samples).toBe(0);
	} finally { await manager.close(); f.close(); }
});

test("the manager probes a visible authenticated browser and records its actual host, never the submitted route", async () => {
	const f = setup();
	const token = crypto.randomUUID();
	let actual;
	const manager = await createManagerServer({
		preferredPort: 0, token, idleTimeoutMs: null,
		networkHistory: { ...f.db, route(host) { actual = host; return "B"; } },
	});
	const ws = io(manager.url, {
		transports: ["polling"], upgrade: false, reconnection: false, forceNew: true,
		extraHeaders: { Authorization: "Bearer " + token, Origin: manager.url },
	});
	try {
		const received = await new Promise((resolve, reject) => {
			ws.on("connect_error", reject);
			ws.on("message", raw => {
				const frame = JSON.parse(raw);
				if (frame.type === "network.ready") ws.send(JSON.stringify({ type: "network.visibility", visible: true }));
				if (frame.type === "network.probe") {
					ws.send(JSON.stringify({ type: "network.pong", seq: frame.seq, route: "A", latency: 100000 }), () => ws.close());
				}
			});
			ws.on("disconnect", () => resolve(f.db.read("all").lines));
		});
		expect(actual).toBe(new URL(manager.url).host);
		expect(received[0].samples).toBe(0);
		expect(received[1]).toMatchObject({ samples: 1, drops: 0, jitter: null });
		expect(received[1].latency).toBeLessThan(8000);
	} finally { ws.close(); await manager.close(); f.close(); }
});

test("adding C preserves A/B database keys and isolates rolling windows and lifetime counters", () => {
	const directory = mkdtempSync(join(tmpdir(), "hc-three-"));
	let now = day * 20000;
	const open = hosts => openNetworkHistory({ ...options, directory, hosts, now: () => now });
	let db = open(options.hosts);
	try {
		db.record("A", { latency: 100 });
		db.record("B", { drop: true });
		expect(db.route("c.example")).toBeNull();
		expect(db.read("24h").lines).toHaveLength(2);
		db.close();
		const three = options.hosts + ",c.example";
		expect(() => open(options.hosts + ",A.example")).toThrow();
		expect(() => open(three + ",d.example")).toThrow();
		db = open(three);
		expect(db.route("c.example")).toBe("C");
		expect(db.route("c.example.evil")).toBeNull();
		expect(db.read("all").lines[2].last).toBeNull();
		db.record(db.route("c.example"), { latency: 340, delta: 70 });
		db.record("C", { timeout: true });
		for (const period of ["24h", "7d", "30d", "all"]) {
			const [a, b, c] = db.read(period).lines;
			expect(a).toMatchObject({ route: "A", latency: 100, samples: 1 });
			expect(b).toMatchObject({ route: "B", drops: 1, samples: 0 });
			expect(c).toMatchObject({ route: "C", host: "c.example", latency: 340, jitter: 70, timeouts: 1, drops: 0 });
		}
		now += 31 * day;
		db.close();
		db = open(three);
		expect(db.read("30d").lines[2].last).toBeNull();
		expect(db.read("all").lines[2].samples).toBe(1);
	} finally {
		db?.close();
		rmSync(directory, { recursive: true, force: true });
	}
});

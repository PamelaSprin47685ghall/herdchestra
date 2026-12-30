import { expect, test } from "bun:test";
import {
	diagnosticHost, isPinAddress, measureHealth, parseNetworkResult, summarizeNetwork, trackSocketConnections,
} from "../../web/src/lib/network-diagnostics.ts";

test("PIN link guidance only applies to HTTPS with a nine-digit first label", () => {
	for (const [url, expected] of [
		["https://012345678.herd.kw92.cyou/?session=test", true],
		["https://123456789.example.org:444", true],
		["http://123456789.example.org", false],
		["https://local.123456789.example.org", false],
		["https://1234567890.example.org", false],
		["https://127.0.0.1:37421/?session=123456789", false],
	]) expect(isPinAddress(new URL(url))).toBe(expected);
});

test("diagnostics keep the site but omit the access PIN", () => {
	expect(diagnosticHost("012345678.herd.kw92.cyou")).toBe("***.herd.kw92.cyou");
	expect(diagnosticHost("123456789.example.org:443")).toBe("***.example.org:443");
	expect(diagnosticHost("127.0.0.1:37421")).toBe("127.0.0.1:37421");
});

test("latency ignores failed requests and only compares consecutive successes", () => {
	expect(summarizeNetwork([20, 50, null, 150, 130])).toEqual({ average: 88, jitter: 25, slowest: 150, failed: 1 });
	expect(summarizeNetwork([null, null])).toEqual({ average: null, jitter: null, slowest: null, failed: 2 });
	expect(summarizeNetwork([0])).toEqual({ average: 0, jitter: null, slowest: 0, failed: 0 });
});

test("only complete measurements are restored", () => {
	const result = { at: Date.now(), samples: [null, 20, 50, 100, 123, 226, 234, 321, 450, 30] };
	expect(parseNetworkResult(JSON.stringify(result))).toEqual(result);
	for (const invalid of [null, "x", "{}", JSON.stringify({ ...result, samples: [] }),
		JSON.stringify({ ...result, samples: Array(10).fill(-1) })]) {
		expect(parseNetworkResult(invalid)).toBeNull();
	}
});

test("socket stats exclude initial connection and expire reconnects after one hour", () => {
	const stats = trackSocketConnections();
	expect(stats.read(0)).toEqual({ handshake: null, reconnects: 0 });
	stats.opened(22.5, 10);
	expect(stats.read(20)).toEqual({ handshake: 23, reconnects: 0 });
	stats.opened(60, 200);
	stats.opened(90, 400);
	expect(stats.read(500)).toEqual({ handshake: 90, reconnects: 2 });
	expect(stats.read(3600200).reconnects).toBe(1);
	expect(stats.read(3600400).reconnects).toBe(0);
});

test("probes use unique local URLs and only count fresh manager responses", async () => {
	const calls = [];
	const signal = new AbortController().signal;
	const valid = { ok: true, service: "herd-omp-ui-manager" };
	const request = async (url, options) => {
		calls.push({ url, options });
		return Response.json(valid);
	};
	expect(await measureHealth(signal, request)).toBeGreaterThanOrEqual(0);
	expect(await measureHealth(signal, request)).toBeGreaterThanOrEqual(0);
	expect(calls[0].url).toMatch(/^\/api\/health\?probe=.+/);
	expect(calls[0].url).not.toBe(calls[1].url);
	expect(calls[0].options.cache).toBe("no-store");
	expect(calls[0].options.redirect).toBe("error");
	for (const response of [new Response("<html>login</html>"), Response.json({ ok: true }),
		Response.json(valid, { status: 502 }), Response.json(valid, { headers: { "cf-cache-status": "HIT" } })]) {
		expect(await measureHealth(signal, async () => response)).toBeNull();
	}
});

test("stopping a test cancels in-flight requests and prevents new ones", async () => {
	const controller = new AbortController();
	let runs = 0;
	const request = (_, { signal }) => new Promise((resolve, reject) => {
		runs++;
		signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
	});
	const pending = measureHealth(controller.signal, request);
	controller.abort();
	expect(await pending).toBeNull();
	expect(await measureHealth(controller.signal, request)).toBeNull();
	expect(runs).toBe(1);
});

import { expect, test } from "bun:test";
import { createManagerPolling } from "../../src/ui/runtime/manager-polling.mjs";

test("only negotiated browser GET packets are compressed, never handshakes or agent frames", async () => {
	const body = "合成消息".repeat(4000);
	const polling = createManagerPolling({ open(peer) { peer.send(body); }, close() {} });
	async function poll(kind, encoding) {
		const url = new URL("http://localhost/socket.io/?transport=polling&EIO=4");
		const request = (method = "GET") => polling.handle(new Request(url, {
			headers: { "accept-encoding": encoding }, method, body: method === "POST" ? "40" : undefined,
		}), { timeout() {} }, url, kind);
		const handshake = await request();
		expect(handshake.headers.has("content-encoding")).toBe(false);
		const { sid, upgrades } = JSON.parse((await handshake.text()).slice(1));
		expect(upgrades).toEqual([]);
		url.searchParams.set("sid", sid);
		expect(await (await request("POST")).text()).toBe("ok");
		expect((await (await request()).text()).startsWith("40")).toBe(true);
		const response = await request();
		expect(response.headers.get("cache-control")).toBe("private, no-store");
		const compressed = response.headers.get("content-encoding") === "gzip";
		const bytes = await response.bytes();
		expect(new TextDecoder().decode(compressed ? Bun.gunzipSync(bytes) : bytes).includes(body)).toBe(true);
		return compressed;
	}
	try {
		expect(await poll("browser", "br, gzip;q=0.7")).toBe(true);
		expect(await poll("browser", "gzip;q=0, *")).toBe(false);
		expect(await poll("agent", "gzip")).toBe(false);
	} finally {
		await polling.close();
	}
});

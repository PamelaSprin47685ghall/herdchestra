import { strict as assert } from "node:assert";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { connect, createServer as tcpServer } from "node:net";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import { bridge, decodeVideo, encodeVideo, VIDEO_TYPE } from "../../src/cloud/video.mjs";

function transform(stream, ...chunks) {
	return buffer(Readable.from(chunks).pipe(stream));
}

const input = Buffer.from(Array.from({ length: 182 * 19 + 1 }, (_, i) => i % 256));

test("TS prologue, private data stream, counters and arbitrary segmentation", async () => {
	const body = await transform(encodeVideo(), input);
	assert.equal(body.length, 22 * 188);
	assert.equal(body.subarray(0, 21).toString("hex"), "474000100000b00d0001c100000001e100e8f95e7d");
	assert.equal(body.subarray(188, 210).toString("hex"), "474100100002b0120001c10000e101f00006e101f000");
	for (let i = 0; i < 20; i++) {
		const offset = (2 + i) * 188;
		assert.equal(body.readUInt32BE(offset), 0x47010110 | (i & 15));
		assert.equal(body.readUInt16BE(offset + 4), i === 19 ? 1 : 182);
	}
	const stuffing = Buffer.alloc(188, 255);
	stuffing.writeUInt32BE(0x471fff10);
	const wire = Buffer.concat([stuffing, body.subarray(0, 564), stuffing, body.subarray(564)]);
	for (const n of [1, 2, 187, 188, 189, 511, wire.length]) {
		const parts = [];
		for (let i = 0; i < wire.length; i += n) parts.push(wire.subarray(i, i + n));
		assert.deepEqual(await transform(decodeVideo(), ...parts), input);
	}
	assert.deepEqual(await transform(decodeVideo(), await transform(encodeVideo())), Buffer.alloc(0));
});

test("no truncated, malformed or discontinuous TS stream is delivered as a clean FIN", async () => {
	const wire = await transform(encodeVideo(), input);
	for (const n of [0, 1, 188, 375, wire.length - 1]) {
		await assert.rejects(transform(decodeVideo(), wire.subarray(0, n)), /Truncated TS/);
	}
	for (const [pos, value, reason] of [[0, 0, /header/], [20, 0, /tables/], [188, 0, /header/],
		[376 + 4, 1, /length/], [376 + 5, 183, /length/], [564 + 3, 0x10, /sequence/]]) {
		const broken = Buffer.from(wire);
		broken[pos] = value;
		await assert.rejects(transform(decodeVideo(), broken), reason);
	}
});

async function listen(t, server) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	return { host: "127.0.0.1", port: server.address().port };
}

async function pair(t) {
	const server = tcpServer({ allowHalfOpen: true });
	const address = await listen(t, server);
	const accepted = once(server, "connection");
	const user = connect({ ...address, allowHalfOpen: true });
	const [transport] = await accepted;
	t.after(() => { user.destroy(); transport.destroy(); });
	return { user, transport };
}

async function link(t) {
	const phone = await pair(t);
	const origin = await pair(t);
	const headers = { "Content-Type": VIDEO_TYPE, "Transfer-Encoding": "chunked" };
	const relay = createServer((req, res) => {
		res.writeHead(200, headers);
		res.flushHeaders();
		bridge(phone.transport, req, res);
	});
	const address = await listen(t, relay);
	const upload = request({ ...address, method: "POST", headers });
	t.after(() => upload.destroy());
	upload.flushHeaders();
	const [response] = await once(upload, "response");
	bridge(origin.transport, response, upload);
	return { phone: phone.user, origin: origin.user, upload };
}

for (const first of ["phone", "origin"]) {
	test(`HTTP duplex: ${first} can finish sending before the reply`, { timeout: 5000 }, async t => {
		const { phone, origin } = await link(t);
		const [source, sink] = first === "phone" ? [phone, origin] : [origin, phone];
		const data = Buffer.alloc(4 * 1024 * 1024, 127);
		const reply = buffer(source);
		source.end(data);
		// The default stream iterator destroys both halves when it reaches EOF.
		const received = [];
		sink.on("data", chunk => received.push(chunk));
		await once(sink, "end");
		assert.ok(Buffer.concat(received).equals(data));
		sink.end(input);
		assert.ok((await reply).equals(input));
	});
}

test("HTTP interruption closes both TCP transports", { timeout: 3000 }, async t => {
	const { phone, origin, upload } = await link(t);
	const closed = Promise.all([phone, origin].map(socket => once(socket, "end")));
	phone.resume();
	origin.resume();
	upload.destroy();
	await closed;
});

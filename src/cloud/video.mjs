import { pipeline, Transform } from "node:stream";

// HTTP owns chunk framing. The body in each direction is one independent
// MPEG transport stream carrying opaque bytes, not a series of HTTP messages.
export const VIDEO_TYPE = "video/mp2t";
const SIZE = 188;
const DATA = 0x101;
const PAYLOAD = SIZE - 4 - 2;

// One program with a private-data elementary stream. PSI sections use the
// non-reflected MPEG-2 CRC, including the table id through the final descriptor.
function table(pid, section) {
	const packet = Buffer.alloc(SIZE, 0xff);
	packet[0] = 0x47;
	packet.writeUInt16BE(pid | 0x4000, 1);
	packet[3] = 0x10;
	packet[4] = 0;
	packet.set(section, 5);
	let crc = -1;
	for (const byte of section) {
		crc ^= byte << 24;
		for (let i = 0; i < 8; i++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
	}
	packet.writeUInt32BE(crc >>> 0, 5 + section.length);
	return packet;
}

const pat = table(0, Buffer.from("00b00d0001c100000001e100", "hex"));
const pmt = table(0x100, Buffer.from("02b0120001c10000e101f00006e101f000", "hex"));

export function encodeVideo() {
	let sequence = 0;
	return new Transform({
		construct(done) {
			// Write the tables before the first byte of TCP payload: a peer may
			// be waiting for our HTTP body before it sends its own first byte.
			this.push(Buffer.concat([pat, pmt]));
			done();
		},
		transform(bytes, _, done) {
			const packets = Buffer.allocUnsafe(Math.ceil(bytes.length / PAYLOAD) * SIZE);
			for (let pos = 0, i = 0; pos < bytes.length; pos += PAYLOAD, i += SIZE) {
				const n = Math.min(PAYLOAD, bytes.length - pos);
				packets[i] = 0x47;
				packets.writeUInt16BE(DATA, i + 1);
				packets[i + 3] = 0x10 | sequence;
				sequence = (sequence + 1) & 15;
				packets.writeUInt16BE(n, i + 4);
				bytes.copy(packets, i + 6, pos, pos + n);
				if (n < PAYLOAD) packets.fill(0xff, i + 6 + n, i + SIZE);
			}
			done(null, packets);
		},
	});
}

export function decodeVideo() {
	const partial = Buffer.allocUnsafe(SIZE);
	let held = 0;
	let expected = pat;
	let sequence = 0;
	return new Transform({
		transform(bytes, _, done) {
			const count = Math.floor((held + bytes.length) / SIZE);
			const output = Buffer.allocUnsafe(count * PAYLOAD);
			let written = 0;
			let offset = 0;
			for (let i = 0; i < count; i++) {
				let packet;
				if (held) {
					offset = SIZE - held;
					bytes.copy(partial, held, 0, offset);
					packet = partial;
					held = 0;
				} else {
					packet = bytes.subarray(offset, offset + SIZE);
					offset += SIZE;
				}
				if (packet[0] !== 0x47 || packet[1] & 0x80) return done(new Error("Invalid TS header"));
				const pid = packet.readUInt16BE(1) & 0x1fff;
				if (pid === 0x1fff) continue;
				if (expected) {
					if (!expected.equals(packet)) return done(new Error("Invalid TS program tables"));
					expected = expected === pat ? pmt : null;
					continue;
				}
				if (pid !== DATA || packet[3] !== (0x10 | sequence)) return done(new Error("Invalid TS data sequence"));
				sequence = (sequence + 1) & 15;
				const n = packet.readUInt16BE(4);
				if (n > PAYLOAD) return done(new Error("Invalid TS payload length"));
				written += packet.copy(output, written, 6, 6 + n);
			}
			if (offset < bytes.length) held += bytes.copy(partial, held, offset);
			done(null, written ? output.subarray(0, written) : undefined);
		},
		flush(done) {
			done(held || expected ? new Error("Truncated TS stream") : null);
		},
	});
}

export function bridge(socket, incoming, outgoing, inspect) {
	// FIN in one direction does not preclude a reply in the other direction.
	socket.allowHalfOpen = true;
	function finish(error) {
		if (!error) return;
		socket.destroy();
		incoming.destroy();
		outgoing.destroy();
	}
	pipeline(socket, encodeVideo(), outgoing, finish);
	const decoder = decodeVideo();
	if (inspect) pipeline(incoming, decoder, inspect, socket, finish);
	else pipeline(incoming, decoder, socket, finish);
}

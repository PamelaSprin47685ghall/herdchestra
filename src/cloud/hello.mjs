// Inspect only the unencrypted ClientHello. Return all bytes, including any
// bytes after the handshake in the same record, to the original TCP stream.
const MAX_HELLO = 64 * 1024;

export function serverName(hello) {
	let offset = 4 + 2 + 32; // handshake header, version, random
	function vector(width, end) {
		const size = hello.readUIntBE(offset, width);
		offset += width;
		if (offset + size > end) throw new RangeError("Short TLS vector");
		const start = offset;
		offset += size;
		return start;
	}
	vector(1, hello.length); // session ID
	vector(2, hello.length); // cipher suites
	vector(1, hello.length); // compression methods
	const extensions = vector(2, hello.length);
	if (offset !== hello.length) return null;
	offset = extensions;
	let name = null;
	while (offset < hello.length) {
		const kind = hello.readUInt16BE(offset);
		offset += 2;
		const start = vector(2, hello.length);
		if (kind !== 0) continue;
		if (name !== null) return null;
		const end = offset;
		offset = start;
		const names = vector(2, end);
		if (offset !== end || hello[names] !== 0) return null;
		offset = names + 1;
		const host = vector(2, end);
		if (offset !== end || end - host > 253) return null;
		name = hello.toString("latin1", host, end).toLowerCase();
	}
	return name;
}

// A TCP read can split either a TLS record header or the handshake itself.
export function inspectHello(socket, route) {
	const records = [];
	const fragments = [];
	let size = 0;
	let required = 0;
	let length = 0;
	function read() {
		let host, clientHello;
		try {
			while (!socket.destroyed) {
				if (!length) {
					const header = socket.read(5);
					if (!header) return;
					length = header.readUInt16BE(3);
					if (header[0] !== 22 || header[1] !== 3 || !length || length > 16384 ||
						size + length > MAX_HELLO || fragments.length >= 64) return socket.destroy();
					records.push(header);
				}
				const fragment = socket.read(length);
				if (!fragment) return;
				records.push(fragment);
				fragments.push(fragment);
				size += length;
				length = 0;
				if (size < 4) continue;
				if (!required) {
					const first = fragment.length === size ? fragment : Buffer.concat(fragments);
					if (first[0] !== 1) return socket.destroy();
					required = 4 + first.readUIntBE(1, 3);
					if (required > MAX_HELLO) return socket.destroy();
				}
				if (size < required) continue;
				const hello = fragments.length === 1 ? fragment : Buffer.concat(fragments);
				clientHello = hello.subarray(0, required);
				host = serverName(clientHello);
				break;
			}
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
		}
		socket.off("readable", read);
		if (!host) return socket.destroy();
		socket.unshift(Buffer.concat(records));
		route(host, clientHello);
	}
	socket.on("readable", read);
}

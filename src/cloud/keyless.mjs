import { X509Certificate, verify } from "node:crypto";
import { connect } from "node:net";
import { duplexPair } from "node:stream";
import { TLSSession, TLSSocket } from "lemon-tls";

if (!TLSSession.supportsExternalSigner) throw new Error("Missing lemon-tls external signer patch");

// The TLS engine owns the handshake and traffic keys. The only parameter sent
// to the relay is its single-use connection id, never a caller-chosen digest.
export function keylessEndpoint({ hostname, cert, targetPort, signal, control }) {
	const chain = cert.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)?.map(pem => new X509Certificate(pem));
	const leaf = chain?.[0];
	if (!leaf || leaf.checkHost(hostname, { subject: "never" }) !== hostname.replace(/^\d{9}\./, "*.") ||
		leaf.publicKey.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
		Date.now() < Date.parse(leaf.validFrom) || Date.now() >= Date.parse(leaf.validTo)) {
		throw new Error("Invalid cloud certificate");
	}
	const certificateChain = chain.map(item => ({ cert: item.raw }));
	return function accept(id) {
		const [transport, carrier] = duplexPair();
		const phone = new TLSSocket(transport, {
			isServer: true, minVersion: "TLSv1.3", maxVersion: "TLSv1.3",
			allowedCipherSuites: [0x1301], groups: [29, 23], signatureAlgorithms: [0x0403],
			ALPNProtocols: ["http/1.1"], handshakeTimeout: 10000, maxHandshakeSize: 65536,
			sessionTickets: false, certificateCompression: false, recordSizeLimit: false,
			SNICallback(name, callback) {
				if (name === hostname && !signal.aborted) callback(null, { certificateChain });
				else callback(new Error("Unexpected server name"));
			},
			externalSigner: {
				publicKey: leaf.publicKey,
				async sign(scheme, message) {
					if (scheme !== 0x0403 || signal.aborted || transport.destroyed || !control.connected) {
						throw new Error("Inactive TLS handshake");
					}
					const reply = await control.timeout(5000).emitWithAck("sign", { id });
					const signature = Buffer.from(reply.signature, "base64");
					if (signal.aborted || transport.destroyed || !verify("sha256", message, leaf.publicKey, signature)) {
						throw new Error("Invalid TLS signature");
					}
					return signature;
				},
			},
		});
		// duplexPair propagates FIN, not destroy(). Tie abnormal closes together.
		carrier.once("close", () => transport.destroy());
		transport.once("close", () => { if (!transport.readableEnded) carrier.destroy(); });
		phone.on("error", () => carrier.destroy());
		phone.once("secure", () => {
			if (signal.aborted || carrier.destroyed) return phone.destroy();
			const app = connect({ host: "127.0.0.1", port: targetPort });
			app.once("error", () => phone.destroy());
			phone.once("close", () => app.destroy());
			phone.pipe(app).pipe(phone);
		});
		return carrier;
	};
}

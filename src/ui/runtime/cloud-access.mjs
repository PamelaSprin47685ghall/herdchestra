import { createCloudStation } from "../station/cloud-station.mjs";
import { cloudTicket } from "../tickets/cloud-tickets.mjs";
import { matchesOrigin } from "./browser-auth.mjs";

export function createCloudAccess({ env = process.env, secret } = {}) {
	const station = createCloudStation();
	let launch;
	function setEnabled(enabled) {
		return station.onToggle(enabled, launch);
	}
	return {
		bind(handle, sessions) {
			launch = signal => cloudTicket({ station, signal, env, secret, handle, sessions });
		},
		setEnabled,
		subscribe: station.subscribe,
		snapshot: station.snapshot,
		close: station.close,
		async handle(request, { sessionId, bearer, phonePairing, lanDetails, lanToggle }) {
			const headers = { "cache-control": "private, no-store" };
			const reply = state => Response.json({
				...state, lan: lanDetails?.(), canPair: Boolean(phonePairing), fixed: Boolean(phonePairing?.fixed),
				...(state.state === "online" && phonePairing?.phoneInvitation()),
			}, { headers });
			const origin = request.headers.get("origin");
			if ((!bearer && !sessionId) || (origin && !matchesOrigin(origin, new URL(request.url)))) {
				return new Response(null, { status: 403, headers });
			}
			if (request.method === "GET") return reply(station.snapshot());
			if (request.method !== "POST") return new Response(null, { status: 405, headers });
			if (!origin && !bearer) return new Response(null, { status: 403, headers });
			if (request.headers.get("content-type")?.split(";")[0] !== "application/json" ||
				Number(request.headers.get("content-length")) > 1024) return new Response(null, { status: 400, headers });
			const body = await request.json().catch(() => null);
			if (typeof body?.renew === "string") {
				const current = station.snapshot();
				if (current.state === "online" && current.url === body.renew) phonePairing?.issuePhonePin();
				return reply(current);
			}
			if (typeof body?.lanEnabled === "boolean") {
				lanToggle?.setEnabled?.(body.lanEnabled);
				if (!body.lanEnabled) phonePairing?.closeLan?.();
				if (typeof body?.enabled !== "boolean") return reply(station.snapshot());
			}
			if (typeof body?.enabled !== "boolean") return new Response(null, { status: 400, headers });
			if (body.enabled && station.snapshot().enabled) phonePairing?.issuePhonePin();
			return reply(setEnabled(body.enabled));
		},
	};
}

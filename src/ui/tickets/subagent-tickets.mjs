// Host tickets for the subagent conversation view: open a live subagent
// transcript (subscribing to its AgentSession events), send the operator's
// message to the subagent, and abort its running turn.
//
// The tickets own every await boundary; BridgeStation stays synchronous and
// receives committed state through its onSubagent* methods.

import { readSubagentTranscript } from "../runtime/subagent-reader.mjs";
import { decodeAttachments, decodeText } from "./attachments.mjs";

const MAX_SUBAGENT_SUBSCRIPTIONS = 16;

function normalizeId(value) {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeMode(value) {
	return value === "interrupt" || value === "followUp" || value === "steer" || value === "aside" ? value : "default";
}

export function createSubagentTickets({ hub, station, diagnostics, fileForSubagent } = {}) {
	const fail = (domain, error) => {
		diagnostics?.record?.(domain, error);
		return { ok: false, code: "failed" };
	};
	// Insertion order is recency: re-subscribing an id moves it to the end.
	const subscriptions = new Map();

	function unsubscribe(id) {
		const entry = subscriptions.get(id);
		if (!entry) return;
		subscriptions.delete(id);
		try {
			entry.unsubscribe?.();
		} catch {
			// Unsubscribe is best-effort.
		}
	}

	function trimSubscriptions() {
		while (subscriptions.size > MAX_SUBAGENT_SUBSCRIPTIONS) {
			const oldest = subscriptions.keys().next().value;
			if (oldest === undefined) break;
			unsubscribe(oldest);
		}
	}

	function subscribe(id, session) {
		const existing = subscriptions.get(id);
		if (existing && existing.session === session && existing.unsubscribe) {
			// Keep recently opened ids at the young end.
			subscriptions.delete(id);
			subscriptions.set(id, existing);
			return existing.unsubscribe;
		}
		if (existing) unsubscribe(id);
		const unsubscribeFn = hub?.subscribe?.(session, (event) => {
			try {
				station?.onSubagentAgentEvent?.(id, event);
			} catch (error) {
				diagnostics?.record?.("subagent-event", error);
			}
		});
		if (typeof unsubscribeFn === "function") {
			subscriptions.set(id, { session, unsubscribe: unsubscribeFn });
			trimSubscriptions();
		}
		return unsubscribeFn;
	}

	return {
		resetSubagentSubscriptions() {
			for (const id of [...subscriptions.keys()]) unsubscribe(id);
		},

		async openSubagentTicket(payload = {}) {
			const id = normalizeId(payload?.subagentId);
			if (!id) return { ok: false, code: "subagent_not_found" };
			try {
				const live = await hub?.ensureSession?.(id);
				if (live?.ok && live.session) {
					subscribe(id, live.session);
					const seeded = hub.seed(live.session);
					station?.onSubagentSnapshot?.(id, seeded);
					return { ok: true };
				}
				const file =
					// Only trusted host-side paths (the registry ref or the station's
					// discovered subagent record); the browser never names a file.
					hub?.fileOf?.(live?.ref) ?? fileForSubagent?.(id) ?? null;
				if (file) {
					const result = await readSubagentTranscript(file, { allowedFiles: [file] });
					if (result?.ok) {
						station?.onSubagentSnapshot?.(id, {
							messages: result.messages,
							streaming: null,
							busy: false,
						});
						return { ok: true };
					}
				}
				return { ok: false, code: live?.code ?? "subagent_unavailable" };
			} catch (error) {
				return fail("open-subagent", error);
			}
		},

		async submitSubagentTicket(payload = {}) {
			const id = normalizeId(payload?.subagentId);
			if (!id) return { ok: false, code: "subagent_not_found" };
			try {
				const checked = decodeAttachments(payload?.attachments ?? []);
				if (!checked.ok) return checked;
				const decoded = checked.decoded;
				const baseText = typeof payload?.text === "string" ? payload.text : "";
				const textParts = [
					baseText,
					...decoded
						.filter((item) => item.mimeType.startsWith("text/"))
						.map((item) => decodeText(item.bytes)),
				].filter(Boolean);
				const images = decoded
					.filter((item) => item.mimeType.startsWith("image/"))
					.map((item) => ({
						type: "image",
						mimeType: item.mimeType,
						data: item.data,
					}));
				if (textParts.length === 0 && images.length === 0) {
					return { ok: false, code: "invalid_payload" };
				}
				const live = await hub?.ensureSession?.(id);
				if (!live?.ok || !live.session) {
					return { ok: false, code: live?.code ?? "subagent_not_found" };
				}
				const result = await hub.prompt(
					live.session,
					textParts.join("\n\n"),
					normalizeMode(payload?.mode),
					images,
				);
				if (!result?.ok) return result ?? { ok: false, code: "subagent_send_failed" };
				// A parked/idle subagent starts a fresh turn: keep the view live.
				subscribe(id, live.session);
				return { ok: true };
			} catch (error) {
				return fail("submit-subagent", error);
			}
		},

		async abortSubagentTicket(payload = {}) {
			const id = normalizeId(payload?.subagentId);
			if (!id) return { ok: false, code: "subagent_not_found" };
			try {
				// Never revive a parked subagent just to abort it.
				const session = await hub?.sessionOf?.(id);
				if (!session) return { ok: true };
				const result = await hub.abort(session);
				return result?.ok === false ? result : { ok: true };
			} catch (error) {
				return fail("abort-subagent", error);
			}
		},
	};
}

// Fail-closed client command parsing and server frame vocabulary.
// Pure synchronous domain module: zero I/O, zero async/await.

const REQUIRED = {
	"composer.draft": ["text"],
	"composer.submit": ["text"],
	"session.abort": [],
	"session.set_model": ["provider", "modelId"],
	"session.set_thinking": ["level"],
	"session.set_mode": ["mode", "action"],
	"interaction.respond": ["requestId"],
	"manager.history": ["before"],
	"surface.event": ["ev", "sf", "id"],
	"surface.keys": ["data"],
};

export function parseClientCommand(raw) {
	let value;
	try {
		value = typeof raw === "string" ? JSON.parse(raw) : raw;
	} catch {
		return { ok: false, code: "invalid_json" };
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { ok: false, code: "invalid_payload" };
	}
	const type = value.type;
	if (typeof type !== "string" || !Object.prototype.hasOwnProperty.call(REQUIRED, type)) {
		return { ok: false, code: "unknown_type" };
	}
	for (const field of REQUIRED[type]) {
		const missing =
			value[field] === undefined ||
			value[field] === null ||
			(value[field] === "" &&
				!(
					field === "text" &&
					(type === "composer.draft" ||
						(type === "composer.submit" &&
							Array.isArray(value.attachments) &&
							value.attachments.length > 0))
				));
		if (missing) {
			return { ok: false, code: "invalid_payload" };
		}
	}
	const { type: _type, ...payload } = value;
	return { ok: true, type, payload };
}

export const DRAFT_FRAME = "draft.sync";

/**
 * Authoritative broadcast frame vocabulary. The architecture ratchet verifies
 * that every name here has a matching handler in the browser store/reducers.
 */
export const SERVER_FRAMES = new Set([
	"snapshot",
	"transcript.delta",
	"todo.update",
	"usage.update",
	"meta.update",
	DRAFT_FRAME,
	"completion.state",
	"interaction.open",
	"interaction.close",
	"interaction.error",
	"toast",
	"widget.update",
	"surface.frame",
	"session.switched",
	"subagent.update",
	"artifact.update",
	"telemetry.update",
]);

export function toServerFrame(event) {
	if (event.type === "interaction.open") {
		const { id, requestId, kind, payload } = event.payload ?? {};
		return { type: event.type, request: { id: id ?? requestId, kind, payload } };
	}
	const payload = event.payload ?? {};
	if (event.type === "transcript.delta") {
		return { ...payload, type: event.type, kind: payload.type ?? payload.kind };
	}
	return { ...payload, type: event.type };
}

// Fail-closed client command parsing and server frame vocabulary.
// Pure synchronous domain module: zero I/O, zero async/await.

const REQUIRED = {
	"composer.predict": ["targetSessionId", "replyId"],
	"composer.draft": ["text"],
	"composer.submit": ["text"],
	"subagent.open": ["subagentId"],
	"subagent.submit": ["subagentId", "text"],
	"subagent.abort": ["subagentId"],
	"session.abort": [],
	"session.queue_change": ["targetSessionId", "itemId", "action"],
	"session.set_model": ["provider", "modelId"],
	"session.set_thinking": ["level"],
	"session.set_mode": ["mode", "action"],
	"interaction.respond": ["requestId"],
	"manager.history": ["before"],
	"surface.event": ["ev", "sf", "id"],
	"surface.keys": ["data"],
};

// Keep the enumerable wire shape `{ ok, code }` stable for existing consumers,
// while exposing readable diagnostics on direct property access.
function parseFailure(code, message, field = null) {
	const failure = { ok: false, code };
	Object.defineProperties(failure, {
		message: { value: message, enumerable: false },
		field: { value: field, enumerable: false },
	});
	return failure;
}

export function parseClientCommand(raw) {
	let value;
	try {
		value = typeof raw === "string" ? JSON.parse(raw) : raw;
	} catch {
		return parseFailure("invalid_json", "请求不是合法的 JSON。");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return parseFailure("invalid_payload", "请求体必须是 JSON 对象。");
	}
	const type = value.type;
	if (typeof type !== "string" || !Object.prototype.hasOwnProperty.call(REQUIRED, type)) {
		return parseFailure("unknown_type", "不支持的命令类型。", "type");
	}
	for (const field of REQUIRED[type]) {
		const missing =
			value[field] === undefined ||
			value[field] === null ||
			(value[field] === "" &&
				!(
					field === "text" &&
					(type === "composer.draft" ||
						((type === "composer.submit" || type === "subagent.submit") &&
							Array.isArray(value.attachments) &&
							value.attachments.length > 0))
				));
		if (missing) {
			return parseFailure("invalid_payload", `请求缺少有效的必填字段 "${field}"。`, field);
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
	"subagent.snapshot",
	"subagent.delta",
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

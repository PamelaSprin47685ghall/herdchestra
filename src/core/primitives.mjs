// Shared pure value primitives: shape checks, JSON coercion, and structured errors.

export function isPlainObject(value) {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	if (proto === null) return true;
	return Object.getPrototypeOf(proto) === null;
}

export function isLocalPlainObject(value) {
	if (typeof value !== "object" || value === null) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function isNonEmptyString(value) {
	return typeof value === "string" && value.trim() !== "";
}

export function coerceComplex(value) {
	if (typeof value !== "string") return value;
	const text = value.trim();
	if (text === "" || (text[0] !== "{" && text[0] !== "[")) return value;
	try {
		const parsed = JSON.parse(text);
		return parsed !== null && typeof parsed === "object" ? parsed : value;
	} catch {
		return value;
	}
}

export function failure(code, reason, details) {
	const out = { ok: false, code, reason };
	if (details !== undefined) out.details = details;
	return out;
}

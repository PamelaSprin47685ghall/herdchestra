// Hash-only capture and prefix comparison of prepared provider request frames.

import { createHash } from "node:crypto";

const FIELDS = Object.freeze(["namespace", "tools", "system", "messages", "cacheSettings"]);
const HASH = /^[a-f0-9]{64}$/;

function isObject(value) {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function unavailable(field, reason) {
	return Object.freeze({ status: "unavailable", field, reason });
}

function digest(value) {
	const text = JSON.stringify(value);
	if (typeof text !== "string") {
		throw new TypeError(`Value has no JSON form: JSON.stringify returned ${typeof text} for a ${typeof value} value.`);
	}
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function captureRequestFrame(input) {
	if (!isObject(input)) return unavailable("request", "INVALID_PROJECTION");

	const values = {};
	for (const field of FIELDS) {
		try {
			if (!Object.hasOwn(input, field)) return unavailable(field, "MISSING_FIELD");
			values[field] = input[field];
		} catch {
			return unavailable(field, "READ_FAILED");
		}
	}
	if (!isObject(values.namespace)) return unavailable("namespace", "INVALID_NAMESPACE");
	if (!Array.isArray(values.tools)) return unavailable("tools", "INVALID_TOOLS");
	if (!Array.isArray(values.messages)) return unavailable("messages", "INVALID_MESSAGES");

	const hashes = {};
	for (const field of ["namespace", "tools", "system", "cacheSettings"]) {
		try {
			hashes[field] = digest(values[field]);
		} catch {
			return unavailable(field, "SERIALIZE_FAILED");
		}
	}

	const messages = [];
	for (let index = 0; index < values.messages.length; index += 1) {
		try {
			messages.push(digest(values.messages[index]));
		} catch {
			return unavailable("messages", `SERIALIZE_FAILED_AT_${index}`);
		}
	}

	return Object.freeze({
		status: "ready",
		hashes: Object.freeze(hashes),
		messages: Object.freeze(messages),
	});
}

function validFrame(frame) {
	try {
		if (frame?.status !== "ready" || !isObject(frame.hashes)) return false;
		if (!Array.isArray(frame.messages)) return false;
		for (const field of ["namespace", "tools", "system", "cacheSettings"]) {
			if (typeof frame.hashes[field] !== "string" || !HASH.test(frame.hashes[field])) return false;
		}
		for (const value of frame.messages) {
			if (typeof value !== "string" || !HASH.test(value)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function compareRequestFrames(before, after) {
	if (!validFrame(before)) return unavailable("before", "FRAME_UNAVAILABLE");
	if (!validFrame(after)) return unavailable("after", "FRAME_UNAVAILABLE");

	const changedFields = [];
	for (const field of ["namespace", "tools", "system", "cacheSettings"]) {
		if (before.hashes[field] !== after.hashes[field]) changedFields.push(field);
	}

	let commonMessages = 0;
	const limit = Math.min(before.messages.length, after.messages.length);
	while (commonMessages < limit && before.messages[commonMessages] === after.messages[commonMessages]) {
		commonMessages += 1;
	}
	const equalMessages =
		commonMessages === before.messages.length && commonMessages === after.messages.length;
	if (!equalMessages) changedFields.push("messages");

	return Object.freeze({
		status: "compared",
		changedFields: Object.freeze(changedFields),
		namespaceMatches: before.hashes.namespace === after.hashes.namespace,
		headMatches:
			before.hashes.tools === after.hashes.tools &&
			before.hashes.system === after.hashes.system,
		settingsMatch: before.hashes.cacheSettings === after.hashes.cacheSettings,
		messages: Object.freeze({
			commonMessages,
			beforeMessages: before.messages.length,
			afterMessages: after.messages.length,
			previousIsPrefix: commonMessages === before.messages.length,
			equal: equalMessages,
		}),
	});
}

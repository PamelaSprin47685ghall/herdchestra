// Wire tool declaration parity across parent and child sessions for prompt-cache hits.
// V9 rewrite of v8's qa-cache-prefix.mjs: role-neutral naming and zero dependency on
// v8's tool-window.mjs framework.

import { isDeepStrictEqual } from "node:util";
import { getProcessRegistry } from "./process-registry.mjs";

const SUPPORTED_APIS = new Set([
	"openai-completions",
	"anthropic-messages",
	"openai-responses",
	"openai-codex-responses",
]);

function parentFrames() {
	return getProcessRegistry().wireParentFrames;
}

function childFrames() {
	return getProcessRegistry().wireChildFrames;
}

function hasPayloadMessages(payload, api) {
	if (api === "openai-responses" || api === "openai-codex-responses") {
		return Array.isArray(payload?.input) || typeof payload?.input === "string";
	}
	return Array.isArray(payload?.messages);
}

function wireToolName(tool) {
	if (!tool || typeof tool !== "object") return null;
	const fn = tool.function && typeof tool.function === "object" ? tool.function : null;
	if (typeof fn?.name === "string") return fn.name;
	return typeof tool.name === "string" ? tool.name : null;
}

export function wireRouteKey(payload, model) {
	const api = model?.api;
	if (
		!SUPPORTED_APIS.has(api) ||
		!hasPayloadMessages(payload, api) ||
		typeof payload?.model !== "string"
	) {
		return null;
	}
	return JSON.stringify([
		api,
		model.provider ?? null,
		model.id ?? null,
		model.baseUrl ?? null,
		payload.model,
		payload.prompt_cache_key ?? null,
	]);
}

export function observeParentWireTools(session, payload, model) {
	if (!session || typeof session !== "object") return;
	const key = wireRouteKey(payload, model);
	if (!key || !Array.isArray(payload?.tools)) return;
	const names = new Set();
	for (const tool of payload.tools) {
		const name = wireToolName(tool);
		if (name) names.add(name);
	}
	if (!names.has("task") || !names.has("yield")) return;
	parentFrames().set(session, { key, tools: structuredClone(payload.tools) });
}

export function parentWireToolPrefix(parent) {
	return parent && typeof parent === "object" ? (parentFrames().get(parent) ?? null) : null;
}

export function pinChildWireTools(session, frame) {
	if (session && typeof session === "object" && frame) {
		childFrames().set(session, frame);
	}
}

export function applyChildWireTools(session, payload, model) {
	const frame = session && typeof session === "object" ? childFrames().get(session) : null;
	if (!frame || wireRouteKey(payload, model) !== frame.key) return undefined;
	// Cache invariance derives the child's wire tool roster solely from the parent frame.
	// Missing, extra, or differing local tools are overwritten instead of exempted or skipped.
	const frameClone = structuredClone(frame.tools);
	if (isDeepStrictEqual(payload.tools, frameClone)) return undefined;
	return { ...payload, tools: frameClone };
}

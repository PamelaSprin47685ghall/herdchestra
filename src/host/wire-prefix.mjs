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

function inspectWireTool(tool) {
	if (!tool || typeof tool !== "object") return null;
	const fn = tool.function && typeof tool.function === "object" ? tool.function : null;
	const name = typeof fn?.name === "string" ? fn.name : typeof tool.name === "string" ? tool.name : null;
	if (!name) return null;
	const parameters = fn?.parameters ?? tool.parameters ?? tool.input_schema ?? null;
	const strict = fn?.strict ?? tool.strict ?? null;
	return {
		name,
		contract: { name, parameters, strict },
	};
}

export function wireRouteKey(payload, model) {
	const api = model?.api;
	if (
		!SUPPORTED_APIS.has(api) ||
		!Array.isArray(payload?.tools) ||
		!hasPayloadMessages(payload, api) ||
		typeof payload.model !== "string"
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
		payload.session_id ?? null,
	]);
}

function indexTools(tools) {
	const map = new Map();
	for (const tool of tools) {
		const info = inspectWireTool(tool);
		if (!info || map.has(info.name)) return null;
		map.set(info.name, { raw: tool, contract: info.contract });
	}
	return map;
}

export function observeParentWireTools(session, payload, model) {
	if (!session || typeof session !== "object") return;
	const key = wireRouteKey(payload, model);
	const tools = key ? indexTools(payload.tools) : null;
	if (!tools?.has("task") || !tools.has("yield")) return;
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
	const worker = indexTools(payload.tools);
	if (!worker) return undefined;
	for (const parentRaw of frame.tools) {
		const parentInfo = inspectWireTool(parentRaw);
		if (!parentInfo) return undefined;
		const local = worker.get(parentInfo.name);
		if (!local && (parentInfo.name === "goal" || parentInfo.name === "todo")) continue;
		if (!local || !isDeepStrictEqual(parentInfo.contract, local.contract)) return undefined;
		worker.delete(parentInfo.name);
	}
	if (worker.size > 0) return undefined;
	const frameClone = structuredClone(frame.tools);
	if (isDeepStrictEqual(payload.tools, frameClone)) return undefined;
	return { ...payload, tools: frameClone };
}

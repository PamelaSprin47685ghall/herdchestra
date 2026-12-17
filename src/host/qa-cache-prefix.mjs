// Preserve exact owner wire tool declarations across OpenAI Completions,
// Anthropic Messages, and OpenAI / Codex Responses on matching QA sub-sessions
// for prompt-cache parity without sharing execution authority.

import { isDeepStrictEqual } from "node:util";
import {
	inspectWireTool,
	REMOVED_WIRE_TOOL_NAMES,
	withoutRemovedWireTools,
} from "../core/domain/tool-window.mjs";

const SUPPORTED_APIS = new Set([
	"openai-completions",
	"anthropic-messages",
	"openai-responses",
	"openai-codex-responses",
]);

const ownerFrames = new WeakMap();
const qaFrames = new WeakMap();

function hasPayloadMessages(payload, api) {
	if (api === "openai-responses" || api === "openai-codex-responses") {
		return Array.isArray(payload?.input) || typeof payload?.input === "string";
	}
	return Array.isArray(payload?.messages);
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
		if (info && REMOVED_WIRE_TOOL_NAMES.has(info.name)) continue;
		if (!info || map.has(info.name)) return null;
		map.set(info.name, { raw: tool, contract: info.contract });
	}
	return map;
}

export function observeStewardToolPrefix(session, payload, model) {
	if (!session || typeof session !== "object") return;
	const key = wireRouteKey(payload, model);
	const tools = key ? indexTools(payload.tools) : null;
	if (!tools?.has("task") || !tools.has("yield")) return;
	ownerFrames.set(session, { key, tools: structuredClone(withoutRemovedWireTools(payload.tools)) });
}

export function stewardToolPrefix(owner) {
	return owner && typeof owner === "object" ? (ownerFrames.get(owner) ?? null) : null;
}

export function pinQaToolPrefix(session, frame) {
	if (session && typeof session === "object" && frame) {
		qaFrames.set(session, frame);
	}
}

export function applyQaToolPrefix(session, payload, model) {
	const frame = session && typeof session === "object" ? qaFrames.get(session) : null;
	if (!frame || wireRouteKey(payload, model) !== frame.key) return undefined;
	const worker = indexTools(payload.tools);
	if (!worker) return undefined;
	const frameTools = withoutRemovedWireTools(frame.tools);
	for (const parentRaw of frameTools) {
		const parentInfo = inspectWireTool(parentRaw);
		if (!parentInfo) return undefined;
		const local = worker.get(parentInfo.name);
		if (!local && parentInfo.name === "goal") continue;
		if (!local || !isDeepStrictEqual(parentInfo.contract, local.contract)) return undefined;
		worker.delete(parentInfo.name);
	}
	if (worker.size > 0) return undefined;
	const frameClone = structuredClone(frameTools);
	if (JSON.stringify(payload.tools) === JSON.stringify(frameClone)) return undefined;
	return { ...payload, tools: frameClone };
}

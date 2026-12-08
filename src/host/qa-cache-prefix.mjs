// Preserve the exact owner OpenAI-completions wire tool declarations on matching QA
// sub-sessions for prompt-cache parity without sharing execution authority.

import { isDeepStrictEqual } from "node:util";

const ownerFrames = new WeakMap();
const qaFrames = new WeakMap();

function routeKey(payload, model) {
	if (
		model?.api !== "openai-completions" ||
		!Array.isArray(payload?.tools) ||
		!Array.isArray(payload.messages) ||
		typeof payload.model !== "string"
	) {
		return null;
	}
	return JSON.stringify([
		model.provider,
		model.id,
		model.baseUrl,
		payload.model,
		payload.prompt_cache_key ?? null,
		payload.session_id ?? null,
	]);
}

function indexTools(tools) {
	const map = new Map();
	for (const tool of tools) {
		const name = tool?.function?.name;
		if (tool?.type !== "function" || typeof name !== "string" || map.has(name)) return null;
		map.set(name, tool);
	}
	return map;
}

function sameContract(owner, worker) {
	const ownerFn = { ...owner.function };
	const workerFn = { ...worker.function };
	delete ownerFn.description;
	delete workerFn.description;
	return isDeepStrictEqual(
		{ ...owner, function: ownerFn },
		{ ...worker, function: workerFn },
	);
}

export function observeStewardToolPrefix(session, payload, model) {
	if (!session || typeof session !== "object") return;
	const key = routeKey(payload, model);
	const tools = key ? indexTools(payload.tools) : null;
	if (!tools?.has("todo") || !tools.has("break")) return;
	ownerFrames.set(session, { key, tools: structuredClone(payload.tools) });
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
	if (!frame || routeKey(payload, model) !== frame.key) return undefined;
	const worker = indexTools(payload.tools);
	if (!worker) return undefined;
	for (const parent of frame.tools) {
		const name = parent.function.name;
		const local = worker.get(name);
		if (!local && name === "goal") continue;
		if (!local || !sameContract(parent, local)) return undefined;
		worker.delete(name);
	}
	if (worker.size > 0) return undefined;
	if (JSON.stringify(payload.tools) === JSON.stringify(frame.tools)) return undefined;
	return { ...payload, tools: structuredClone(frame.tools) };
}

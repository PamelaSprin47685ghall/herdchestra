import { isAbsolute } from "node:path";
import { generateOnce, offerPath, readOffer } from "./history-prediction-cache.mjs";
import { generatedOffer, HISTORY_PURPOSE, predictionPlan } from "../domain/history-prediction.mjs";
import { predictionEfforts } from "../domain/prediction-effort.mjs";
import { predictionContext } from "../domain/prediction-context.mjs";
import { availableModels } from "../runtime/model-catalog.mjs";

// Backfills have their own deadline, independent of OMP's native predictions.
const HISTORY_PREDICTION_TIMEOUT_MS = 30_000;

// OMP's extension loader resolves this literal against its bundled pi-ai.
// A detached completion never inherits the agent prompt, tools or transcript.
async function loadCompletion() {
	const { streamSimple } = await import("@oh-my-pi/pi-ai");
	return boundedCompletion(streamSimple);
}

// Some transports omit maxTokens. Stop receiving verbose replies even there.
// This limits streamed text, not unreported reasoning or provider-side billing.
export function boundedCompletion(streamSimple) {
	return async (model, context, options) => {
		const controller = new AbortController();
		const signal = AbortSignal.any([options.signal, controller.signal]);
		const stream = streamSimple(model, context, { ...options, signal });
		let bytes = 0;
		for await (const event of stream) {
			if (event.type !== "text_delta" && event.type !== "thinking_delta") continue;
			bytes += Buffer.byteLength(event.delta);
			if (bytes > 400 && !controller.signal.aborted) controller.abort();
		}
		const result = await stream.result();
		return signal.aborted ? { ...result, stopReason: "aborted" } : result;
	};
}

function recordUsage(manager, owner, model, message, text) {
	if (!message?.usage) return;
	try {
		manager.appendModelUsage?.({
			purpose: HISTORY_PURPOSE, api: model.api, model: model.id, provider: model.provider,
			usage: message.usage, stopReason: text === false && message.stopReason === "stop" ? "error" : message.stopReason,
			duration: message.duration,
			...(text !== false && { completion: text ? { offered: true, reply: text } : { offered: false } }),
		}, owner);
	} catch {
		// An optional journal must not prevent the durable once-only cache write.
	}
}

function setting(settings, name, type) {
	const id = "composer." + name;
	return settings.rawValue({ id, segments: id.split("."), type, definition: { id, type, pathScoped: false } });
}

export function createHistoryPredictionTicket({ ctx, capture, current, load = loadCompletion }) {
	return async ({ sessionId, replyId, predictionModel, predictionEffort = "auto", signal }) => {
		const manager = ctx.sessionManager;
		const file = manager.getSessionFile();
		const active = () => {
			const { mode, composer } = capture() ?? {};
			return !signal.aborted && current() && manager.getSessionId() === sessionId &&
				manager.getSessionFile() === file && ctx.isIdle() && !ctx.hasPendingMessages?.() &&
				!mode?.focusedAgentId && !mode?.viewSession?.isCompacting &&
				composer?.text?.() === "" && !composer.completing?.() &&
				mode?.settings?.rawValue && setting(mode.settings, "predictions", "boolean") !== false;
		};
		if (!file || !isAbsolute(file) || !file.endsWith(".jsonl") || !active()) return;
		const plan = () => predictionPlan(manager.getBranch(), manager.getEntries(), replyId);
		const choice = plan();
		if (!choice?.generate && !choice?.cached) return choice;
		const path = offerPath(file, sessionId, replyId);
		const cached = choice.text ?? await readOffer(path);
		const eligible = () => {
			if (!active()) return false;
			const latest = plan();
			return latest?.generate || latest?.cached;
		};
		if (!eligible()) return;
		if (cached) return { text: cached };
		if (!predictionModel || predictionModel === "off") return;
		const follow = predictionModel === "session";
		const sessionModel = () => capture()?.mode?.viewSession?.model ?? ctx.model ?? ctx.models?.current?.();
		const model = follow ? sessionModel() : availableModels(ctx).find(m => m.provider + "/" + m.id === predictionModel);
		if (!model?.provider || !model.id) return;
		const stillSelected = () => {
			if (!follow) return true;
			const live = sessionModel();
			return live?.provider === model.provider && live.id === model.id;
		};
		const effort = !follow && predictionEfforts(model).includes(predictionEffort) ? predictionEffort : undefined;
		const context = predictionContext(manager.getBranch());
		if (!context) return;
		const complete = await load();
		if (!eligible() || !stillSelected() || typeof complete !== "function") return;
		const scope = { model, effort, systemPrompt: context.systemPrompt };
		const text = await generateOnce(path, scope, async () => {
			if (!eligible() || !stillSelected()) return false;
			const owner = { sessionId, parentId: manager.getLeafId() };
			const message = await complete(model, context, {
				apiKey: ctx.modelRegistry.resolver(model, sessionId),
				// disableReasoning alone still allows OMP to probe an unfamiliar model.
				...(effort ? { reasoning: effort } : { forceReasoningOff: true }),
				maxTokens: 100,
				signal: AbortSignal.any([signal, AbortSignal.timeout(HISTORY_PREDICTION_TIMEOUT_MS)]),
			});
			const reply = message.content?.filter(part => part.type === "text").map(part => part.text).join("");
			const hint = generatedOffer(message.stopReason, reply);
			recordUsage(manager, owner, model, message, hint);
			return hint;
		});
		if (eligible() && stillSelected()) return { text };
	};
}

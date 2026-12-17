// No-network in-process provider fixture for the real-omp offline smoke.
//
// Every case first puts Herdchestra in charge (a same-session sync task
// exited by a local yield, or a real async dispatch), then drives only the
// public task/yield/wait/bash surface. Model calls and the host's own
// tool_execution_end / agent_end events share one sequenced trace, so the
// runner judges termination from executed results — a sole wait has no
// following model call whose context could carry its tool result. Trace
// appends are deliberately uncaught: a broken trace must fail the smoke.

import { appendFileSync } from "node:fs";

const CASE = process.env.HERD_OFFLINE_CASE || "sync";
const TRACE = process.env.HERD_OFFLINE_TRACE || "";

let seq = 0;
const counters = new Map();

function record(row) {
	if (!TRACE) return 0;
	seq += 1;
	const assigned = { seq, ...row };
	appendFileSync(TRACE, `${JSON.stringify(assigned)}\n`);
	return seq;
}

function nextIndex(actor) {
	const value = (counters.get(actor) ?? 0) + 1;
	counters.set(actor, value);
	return value;
}

function blocksOf(message) {
	return Array.isArray(message?.content) ? message.content : [];
}

function textOf(message) {
	if (!message || typeof message !== "object") return "";
	if (typeof message.content === "string") return message.content;
	return blocksOf(message)
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n");
}

function resultSummary(result) {
	if (!result || typeof result !== "object") return { text: "", details: null };
	const text = Array.isArray(result.content)
		? result.content
				.filter((block) => block?.type === "text" && typeof block.text === "string")
				.map((block) => block.text)
				.join("\n")
		: typeof result.content === "string"
			? result.content
			: "";
	return { text: text.slice(0, 600), details: result.details ?? null };
}

// Compact per-message shape of one model context, enough for the runner to
// slice the transplanted record out of the parent's wake context.
function contextEntries(messages) {
	return (messages ?? []).map((message) => ({
		role: message?.role ?? null,
		herdSkill: message?.herdSkill === true,
		text: textOf(message).slice(0, 500),
		calls: blocksOf(message)
			.filter((block) => block?.type === "toolCall")
			.map((block) => ({
				id: block.id ?? null,
				name: block.name ?? null,
				argsText: JSON.stringify(block.arguments ?? {}).slice(0, 500),
			})),
		result:
			message?.role === "toolResult"
				? { id: message.toolCallId ?? null, name: message.toolName ?? null }
				: null,
	}));
}

const SYNC_TASK = {
	name: "task",
	args: {
		context: "Offline same-session sync smoke.",
		mode: "sync",
		tasks: [
			{
				agent: "devops",
				name: "OfflineSync",
				task: "SYNC_ENGAGE_TASK: make no edits; this role is yielded next.",
				solutionSpace: "same-session continuation after yield",
				mode: "sync",
			},
		],
	},
};

const SYNC_YIELD = {
	name: "yield",
	args: { data: { marker: "SYNC_YIELD_OK" }, error: null, key: "offline-smoke", relax: "1. task, FULL" },
};

function decideMain(index, { hasWake }) {
	if (CASE === "nested-dry") {
		if (index === 1) {
			return {
				name: "task",
				args: {
					context: "Offline nested-task and transplant-DRY smoke.",
					tasks: [
						{
							agent: "qa",
							name: "OfflineWorker",
							task:
								"OFFLINE_WORKER_TASK: run one bash marker, try one nested task dispatch (it must be rejected), then yield.",
							solutionSpace: "single-level dispatch only; transplant contains no yield call/result",
						},
					],
				},
			};
		}
		if (index === 2) return { name: "wait", args: {} };
		if (index === 3) {
			return hasWake
				? { name: "bash", args: { command: "printf 'PARENT_AFTER_WAKE_OK'" } }
				: { text: "WAIT_DID_NOT_END" };
		}
		return { text: "PARENT_NESTED_DRY_COMPLETED" };
	}

	// wait-sole / wait-multi / sync all engage Herdchestra the same way.
	if (index === 1) return SYNC_TASK;
	if (index === 2) return SYNC_YIELD;
	if (CASE === "sync") {
		if (index === 3) return { name: "bash", args: { command: "printf 'SYNC_CONTINUED_OK'" } };
		return { text: "SYNC_COMPLETED" };
	}
	if (index === 3) {
		return CASE === "wait-multi"
			? [
					{ name: "wait", args: {} },
					{ name: "bash", args: { command: "printf 'MULTI_BASH_OK'" } },
				]
			: { name: "wait", args: {} };
	}
	return { text: CASE === "wait-multi" ? "MULTI_WAIT_COMPLETED" : "WAIT_CONTINUED_UNEXPECTED" };
}

function decideWorker(index) {
	if (index === 1) return { name: "bash", args: { command: "printf 'WORKER_BASH_MARKER'" } };
	if (index === 2) {
		return {
			name: "task",
			args: {
				context: "Nested dispatch attempt from inside a worker.",
				tasks: [
					{
						agent: "devops",
						name: "Grandchild",
						task: "GRANDCHILD_SHOULD_NOT_RUN",
						solutionSpace: "must be rejected: multi-level task is forbidden",
					},
				],
			},
		};
	}
	if (index === 3) {
		return {
			name: "yield",
			args: {
				data: { marker: "DRY_PAYLOAD_MARKER", from: "offline-worker" },
				error: null,
				key: "offline-smoke",
				relax: "1. bash, FULL\n2. task, FULL",
			},
		};
	}
	return { text: "WORKER_UNEXPECTED_AFTER_YIELD" };
}

export default function activate(pi) {
	pi.on("session_start", async (_event, ctx) => {
		const model = ctx.modelRegistry.find("steward-fixture", "herd-offline");
		if (model) await pi.setModel(model);
		record({ kind: "startup", api: model?.api ?? null, case: CASE });
	});

	// Executed-tool evidence from the host itself, for main and workers alike.
	for (const eventName of ["tool_execution_start", "tool_execution_end"]) {
		pi.on(eventName, (event, ctx) => {
			const summary = resultSummary(event?.result);
			record({
				kind: "event",
				eventType: eventName,
				actorId: ctx?.agent?.id ?? ctx?.agentId ?? null,
				actorKind: ctx?.agent?.kind ?? null,
				toolName: event?.toolName ?? event?.name ?? null,
				toolCallId: event?.toolCallId ?? event?.id ?? null,
				isError: event?.isError === true || event?.result?.isError === true,
				resultText: summary.text,
				details: summary.details,
			});
		});
	}
	pi.on("agent_end", (event, ctx) => {
		record({
			kind: "event",
			eventType: "agent_end",
			actorId: ctx?.agent?.id ?? ctx?.agentId ?? null,
			actorKind: ctx?.agent?.kind ?? null,
			willContinue: event?.willContinue ?? null,
			awaitingAsyncWork: event?.awaitingAsyncWork ?? null,
			messageCount: Array.isArray(event?.messages) ? event.messages.length : null,
		});
	});

	pi.registerProvider("steward-fixture", {
		baseUrl: "http://127.0.0.1:1",
		apiKey: "fixture-not-a-credential",
		api: "herd-offline-stream",
		models: [
			{
				id: "herd-offline",
				name: "Herdchestra offline fixture",
				reasoning: false,
				input: ["text"],
				contextWindow: 100000,
				maxTokens: 4096,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
		streamSimple(model, context) {
			const messages = Array.isArray(context?.messages) ? context.messages : [];
			const serialized = JSON.stringify(messages);
			const allText = messages.map(textOf).join("\n");
			const scopeId = allText.match(/You are now in the scope ([^,\n]+),/)?.[1]?.trim() || null;
			const sideChannel =
				/<title-request>|<composer-prediction>|Ephemeral side-channel turn/.test(allText);

			let actorKind = sideChannel ? "side" : scopeId ? "worker" : "main";
			if (scopeId && (scopeId.includes(".") || /grandchild/i.test(scopeId))) actorKind = "grandchild";

			const hasWake =
				actorKind === "main" &&
				(/Structured yield/.test(allText) || serialized.includes("DRY_PAYLOAD_MARKER"));
			const index = sideChannel ? 0 : nextIndex(actorKind);

			let decision;
			if (actorKind === "side") {
				decision = { text: "side-channel" };
			} else if (actorKind === "grandchild") {
				decision = {
					name: "yield",
					args: {
						data: { marker: "GRANDCHILD_STARTED" },
						error: null,
						key: "offline-smoke",
						relax: "1. bash, FULL",
					},
				};
			} else if (actorKind === "worker") {
				decision = decideWorker(index);
			} else {
				decision = decideMain(index, { hasWake });
			}
			const toolList = Array.isArray(decision) ? decision : decision.name ? [decision] : [];
			const toolContents = toolList.map((tool, toolIndex) => ({
				type: "toolCall",
				id: `offline-${CASE}-${actorKind}-${index}-${toolIndex}`,
				name: tool.name,
				arguments: tool.args ?? {},
			}));
			const text = toolList.length ? null : decision.text;

			record({
				kind: "model",
				case: CASE,
				actorKind,
				scopeId,
				sideChannel,
				hasWake,
				index,
				tools: (context?.tools ?? []).map((tool) => tool.name),
				nextNames: toolList.map((tool) => tool.name),
				nextArgs: toolList.map((tool) => tool.args ?? {}),
				nextToolCalls: toolContents.map((tool) => ({ id: tool.id, name: tool.name })),
				nextText: text,
				syncReceipt:
					/stewardMode:\s*sync/.test(allText) && /mode:\s*DEVOPS/.test(allText),
				contextEntries: actorKind === "main" ? contextEntries(messages) : undefined,
				dryMarkerCount: serialized.split("DRY_PAYLOAD_MARKER").length - 1,
			});

			const content = toolList.length
				? toolContents
				: [{ type: "text", text: text ?? "offline fixture" }];
			const message = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 100,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 120,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				stopReason: toolList.length ? "toolUse" : "stop",
				timestamp: Date.now(),
			};

			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "start", partial: { ...message, content: [] } };
					if (toolList.length) {
						for (let i = 0; i < toolContents.length; i += 1) {
							yield { type: "toolcall_end", contentIndex: i, toolCall: toolContents[i], partial: message };
						}
					} else {
						yield { type: "text_end", contentIndex: 0, content: content[0].text, partial: message };
					}
					yield { type: "done", reason: message.stopReason, message };
				},
				result: () => Promise.resolve(message),
			};
		},
	});
}

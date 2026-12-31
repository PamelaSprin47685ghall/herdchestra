import { compactModels } from "../../src/ui/domain/snapshot.mjs";
import { predictionContext } from "../../src/ui/domain/prediction-context.mjs";
import { expect, spyOn, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { historyAnchor, predictionPlan, HISTORY_PURPOSE } from "../../src/ui/domain/history-prediction.mjs";
import { REPLY_TIMING } from "../../src/ui/domain/reply-timing.mjs";
import { generateOnce, offerPath, readOffer } from "../../src/ui/tickets/history-prediction-cache.mjs";
import { boundedCompletion, createHistoryPredictionTicket } from "../../src/ui/tickets/history-prediction.mjs";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";

const reply = { id: "a", type: "message", message: { timestamp: 123, role: "assistant", content: "Done", stopReason: "stop" } };
const timing = { id: "b", parentId: "a", type: "custom", customType: REPLY_TIMING,
	data: { role: "assistant", timestamp: 123, outcome: "completed" } };
const offer = { id: "c", type: "model_usage", purpose: "composer-prediction", stopReason: "stop",
	parentId: "a", completion: { offered: true, reply: "下一步呢？" } };
const spec = { predictionModel: "p/group/light", sessionId: "session", replyId: "a", signal: new AbortController().signal };

test("restore a native offer on the branch or its exact reply timing sibling, never an unrelated leaf", () => {
	const sibling = { ...offer, activeLeafId: "b" };
	const branch = [reply, timing, { type: "custom", customType: "session_exit" }];
	expect(predictionPlan(branch, [sibling], "a")).toEqual({ text: "下一步呢？" });
	expect(predictionPlan(branch, [offer], "a")).toEqual({ generate: true });
	expect(predictionPlan(branch, [{ ...sibling, parentId: "other" }], "a")).toEqual({ generate: true });
	expect(predictionPlan([reply, offer], [], "a")).toEqual({ text: "下一步呢？" });
	expect(predictionPlan([reply, offer, { ...offer, completion: { offered: false, reply: "ignored" } }], [], "a")).toEqual({ text: null });
	expect(predictionPlan([reply, { ...offer, stopReason: "aborted" }], [], "a")).toEqual({ generate: true });
	expect(predictionPlan([...branch, { ...reply, id: "d" }], [sibling], "a")).toBeUndefined();
});

test("do not backfill before a successful final reply or across a new turn or compaction", () => {
	for (const last of [{ type: "compaction" }, { type: "branch_summary" }, { type: "reset_boundary" },
		{ type: "message", message: { role: "user" } }, { ...reply, message: { ...reply.message, stopReason: "error" } }]) {
		expect(historyAnchor([reply, last])).toBeUndefined();
	}
});

function user(content) {
	return { type: "message", message: { role: "user", content } };
}

async function fixture(fn) {
	const dir = await mkdtemp(join(tmpdir(), "herd-predict-"));
	const branch = [user("question"), reply];
	const ctx = {
		model: { id: "chat" }, isIdle: () => true,
		modelRegistry: { getAvailable: () => [{ id: "group/light", provider: "p" }], resolver: () => undefined },
		sessionManager: { getSessionId: () => "session", getSessionFile: () => join(dir, "chat.jsonl"),
			getLeafId: () => reply.id, getBranch: () => branch, getEntries: () => branch },
	};
	const view = { composer: { text: () => "" }, mode: { settings: { rawValue: () => undefined } } };
	const ticket = () => createHistoryPredictionTicket({ ctx, load: async () => ctx.complete, capture: () => view, current: () => true });
	try {
		await fn({ ticket, ctx, branch, view });
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

test("two openers, repeated visits and restart spend once per reply, including negative outcomes", async () => {
	for (const text of ["“看看测试”", "NO_PREDICTION", "/command", "multi\nline", "failed"]) {
		await fixture(async ({ ticket, ctx, branch }) => {
			let calls = 0;
			ctx.complete = async (model, context, opts) => {
				calls++;
				expect(model.id).toBe("group/light");
				expect(opts.maxTokens).toBe(100);
				expect(opts.forceReasoningOff).toBe(true);
				expect(context.tools).toBeUndefined();
				if (text === "failed") throw new Error("offline");
				return { stopReason: "stop", content: [{ type: "text", text }] };
			};
			await Promise.allSettled([ticket()(spec), ticket()(spec)]);
			const expected = text.startsWith("“") ? "看看测试" : null;
			expect((await ticket()(spec)).text).toBe(expected);
			branch.push({ ...offer, purpose: HISTORY_PURPOSE, completion: {} });
			expect((await ticket()(spec)).text).toBe(expected);
			expect(calls).toBe(1);
			branch.push(user("next question"), { ...reply, id: "next" });
			await ticket()({ ...spec, replyId: "next" }).catch(() => {});
			expect(calls).toBe(2);
		});
	}
});

test("backfills honor configured deadlines, default to 15s and stop on caller cancellation", async () => {
	for (const [source, configured, expected] of [["deadline", 45000, 45000], ["caller", 3000, 3000], ["deadline", undefined, 15000]]) {
		await fixture(async ({ ticket, ctx, view }) => {
			const deadline = new AbortController();
			const caller = new AbortController();
			const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
			try {
				view.mode.settings.rawValue = ({ id }) => id === "composer.predictionTimeoutMs" ? configured : true;
				let signal;
				ctx.complete = async (_, __, options) => {
					signal = options.signal;
					expect(signal.aborted).toBe(false);
					(source === "deadline" ? deadline : caller).abort();
					return { stopReason: "aborted" };
				};
				const result = await ticket()({ ...spec, signal: caller.signal });
				expect(timeout).toHaveBeenCalledWith(expected);
				expect(signal.aborted).toBe(true);
				expect(result?.text).toBeFalsy();
			} finally {
				timeout.mockRestore();
			}
		});
	}
});

test("respect OMP settings, terminal drafts, queue and stale branches before and after I/O", () => fixture(async ({ ticket, ctx, view, branch }) => {
	let calls = 0;
	ctx.complete = async () => {
		calls++;
		branch.push({ ...reply, id: "other" });
		return { stopReason: "stop", content: [{ type: "text", text: "stale" }] };
	};
	view.mode.settings.rawValue = () => false;
	await ticket()(spec);
	view.mode.settings.rawValue = () => undefined;
	view.composer.text = () => "draft";
	await ticket()(spec);
	view.composer.text = () => "";
	ctx.hasPendingMessages = () => true;
	await ticket()(spec);
	ctx.hasPendingMessages = () => false;
	expect(calls).toBe(0);
	expect(await ticket()(spec)).toBeUndefined();
	expect(calls).toBe(1);
}));

test("only the hydrated reply is eligible, coalescing tabs and retiring late work on native hints, new runs or switches", () => {
	const events = [];
	const station = createUiBridgeStation({ capabilities: { dispatch: event => {
		if (event.type === "historyPrediction") events.push(event);
	} } });
	const ask = (replyId = "a") => station.onClientCommand("browser", { type: "composer.predict", targetSessionId: "session", replyId });
	for (const reason of ["native", "run", "switch"]) {
		station.onSessionHydrate({ id: "session", file: "a.jsonl" }, [reply]);
		ask("wrong");
		station.onTuiDraftChanged({ text: "draft" });
		ask();
		station.onTuiDraftChanged({ text: "" });
		expect(events).toHaveLength(0);
		ask();
		ask();
		expect(events).toHaveLength(1);
		const event = events.pop();
		if (reason === "run") station.onAgentEvent({ type: "agent_start" });
		if (reason === "switch") station.onSessionSwitch({ sessionManager: { getSessionId: () => "other" } });
		if (reason === "native") station.onTuiPredictionChanged("native");
		expect(event.payload.signal.aborted).toBe(true);
		station.reconcileTicketResult(event, { text: "stale" });
		expect(station.snapshot().meta.composerPrediction).not.toBe("stale");
		station.onSessionSwitch({ sessionManager: { getSessionId: () => "other" } });
	}
});

test("only three user and final-answer pairs reach the detached request", () => {
	const answer = content => ({ ...reply, message: { ...reply.message, content } });
	const ctx = predictionContext([
		user("old"), answer("old"), user("one"), answer("a"), user("two"), answer("b"),
		user([{ type: "text", text: "three" }, { type: "image", data: "not sent" }]),
		{ type: "message", message: { role: "developer", content: "private" } },
		answer("intermediate"), { type: "message", message: { role: "toolResult", content: "tool output" } },
		{ type: "message", message: { role: "user", attribution: "agent", content: "hidden" } },
		answer([{ type: "thinking", thinking: "private" }, { type: "text", text: "c" }]),
	]);
	expect(ctx.messages).toHaveLength(1);
	expect(JSON.parse(ctx.messages[0].content)).toEqual([
		{ user: "one", assistant: "a" }, { user: "two", assistant: "b" }, { user: "three", assistant: "c" },
	]);
	expect(predictionContext([user("one"), { type: "compaction" }, reply])).toBeUndefined();
	expect(predictionContext([user([{ type: "image", data: "ignored" }]), reply])).toBeUndefined();
});

test("bound both text fields including prompt, escaping, and emoji, preserving the end of long replies", () => {
	for (const char of ["汉", "a", "😀", "\u0001", '"', "\\"]) {
		const long = "head" + char.repeat(8000) + "tail";
		const ctx = predictionContext([user(long), { ...reply, message: { ...reply.message, content: long } }]);
		const input = ctx.messages[0].content;
		expect(Buffer.byteLength(ctx.systemPrompt[0]) + Buffer.byteLength(input)).toBeLessThanOrEqual(1850);
		const [pair] = JSON.parse(input);
		for (const side of [pair.user, pair.assistant]) {
			expect(side.startsWith("head")).toBe(true);
			expect(side.endsWith("tail")).toBe(true);
			expect(side.isWellFormed()).toBe(true);
		}
	}
});

test("off and missing models cost nothing and do not consume the attempt; switching never repays a cached reply", () => fixture(async ({ ticket, ctx }) => {
	const usages = [];
	ctx.sessionManager.appendModelUsage = (record, owner) => usages.push({ record, owner });
	ctx.runEphemeralTurn = () => { throw new Error("full history forbidden"); };
	ctx.complete = async model => ({
		usage: { input: 42, output: 5 }, stopReason: "stop", content: [{ type: "text", text: model.id + " hint" }],
	});
	for (const predictionModel of ["off", "missing/group/light", "p/light"]) {
		expect(await ticket()({ ...spec, predictionModel })).toBeUndefined();
	}
	expect(usages).toHaveLength(0);
	expect((await ticket()(spec)).text).toBe("group/light hint");
	ctx.modelRegistry.getAvailable = () => [{ provider: "p", id: "another" }];
	expect((await ticket()({ ...spec, predictionModel: "p/another" })).text).toBe("group/light hint");
	expect(usages).toHaveLength(1);
	expect(usages[0].record).toMatchObject({ purpose: HISTORY_PURPOSE, provider: "p", model: "group/light", usage: { input: 42 } });
	expect(usages[0].owner).toEqual({ sessionId: "session", parentId: "a" });
}));

test("follow the live OMP model on each reply without depending on a preset provider", () => fixture(async ({ ticket, ctx, view, branch }) => {
	const seen = [];
	ctx.complete = async (model, context, options) => {
		seen.push([model.id, options.forceReasoningOff]);
		return { stopReason: "stop", content: [{ type: "text", text: "Continue" }] };
	};
	const follow = { ...spec, predictionModel: "session" };
	expect(await ticket()(follow)).toBeUndefined();
	view.mode.viewSession = { model: { provider: "other", id: "alpha" } };
	await ticket()(follow);
	await ticket()(follow);
	branch.push(user("next"), { ...reply, id: "b" });
	view.mode.viewSession.model = { provider: "other", id: "beta" };
	await ticket()({ ...follow, replyId: "b" });
	expect(seen).toEqual([["alpha", true], ["beta", true]]);
}));

test("skip probes for auto and unsupported efforts, preserving explicit supported efforts", async () => {
	for (const level of ["auto", "low", "max"]) {
		await fixture(async ({ ticket, ctx }) => {
			ctx.modelRegistry.getAvailable = () => [{ provider: "p", id: "group/light", thinking: { efforts: ["low", "high"] } }];
			let options;
			ctx.complete = async (_, __, opts) => {
				options = opts;
				return { stopReason: "stop", content: [] };
			};
			await ticket()({ ...spec, predictionEffort: level });
			expect(options.reasoning).toBe(level === "low" ? "low" : undefined);
			expect(options.forceReasoningOff).toBe(level === "low" ? undefined : true);
			expect(options.disableReasoning).toBeUndefined();
		});
	}
});

test("preserve only supported prediction efforts through repeated snapshot projection", () => {
	const raw = { provider: "p", id: "model", thinking: { efforts: ["low", "high", "high", "unknown"] } };
	const projected = compactModels([raw]);
	expect(projected).toEqual([{ provider: "p", id: "model", predictionEfforts: ["low", "high"] }]);
	expect(compactModels(projected)).toEqual(projected);
	expect(compactModels([{ ...raw, reasoning: false }])).toEqual([{ provider: "p", id: "model" }]);
});

test("abort excessive streaming even when the provider omits token limits and reports success", async () => {
	for (const size of [20, 201]) {
		const complete = boundedCompletion((model, context, { signal }) => ({
			async *[Symbol.asyncIterator]() {
				yield { type: "thinking_delta", delta: "思".repeat(67) };
				yield { type: "text_delta", delta: "x".repeat(size) };
			},
			result() {
				expect(signal.aborted).toBe(size === 201);
				return { stopReason: "stop", usage: { output: 5 } };
			},
		}));
		const result = await complete({}, {}, { signal: new AbortController().signal });
		expect(result.stopReason).toBe(size === 201 ? "aborted" : "stop");
		expect(result.usage.output).toBe(5);
	}
});

test("old null or interrupted backfills get a new attempt even with a negative journal entry", async () => {
	for (const legacy of ["null", ""]) {
		await fixture(async ({ ticket, ctx, branch }) => {
			const file = offerPath(ctx.sessionManager.getSessionFile(), "session", "a");
			await writeFile(file, legacy);
			branch.push({ ...offer, purpose: HISTORY_PURPOSE, completion: { offered: false } });
			let calls = 0;
			ctx.complete = async () => {
				calls++;
				return { stopReason: "stop", content: [{ type: "text", text: "再来一段" }] };
			};
			await Promise.all([ticket()(spec), ticket()(spec)]);
			expect((await ticket()({ ...spec, predictionModel: "off" })).text).toBe("再来一段");
			expect(calls).toBe(1);
		});
	}
});

test("legacy positive results are restored without model access, including when backfill is off", () => fixture(async ({ ticket, ctx }) => {
	await writeFile(offerPath(ctx.sessionManager.getSessionFile(), "session", "a"), JSON.stringify("Continue"));
	expect(await ticket()({ ...spec, predictionModel: "off" })).toEqual({ text: "Continue" });
}));

test("declines are specific to provider, model, effective effort and prompt, even after switching back", () => fixture(async ({ ctx }) => {
	const path = offerPath(ctx.sessionManager.getSessionFile(), "session", "a");
	const scope = { model: { provider: "p", id: "a" }, systemPrompt: ["v1"] };
	let calls = 0;
	const run = async () => { calls++; return null; };
	for (const variant of [scope, { ...scope, model: { provider: "q", id: "a" } },
		{ ...scope, model: { provider: "p", id: "b" } }, { ...scope, effort: "low" }, { ...scope, systemPrompt: ["v2"] }]) {
		await Promise.all([generateOnce(path, variant, run), generateOnce(path, variant, run)]);
		await generateOnce(path, scope, run);
	}
	expect(calls).toBe(5);
}));

test("a declined journal does not block switching to a newly configured model", () => fixture(async ({ ticket, ctx, branch }) => {
	let calls = 0;
	ctx.modelRegistry.getAvailable = () => [{ provider: "p", id: "group/light" }, { provider: "p", id: "another" }];
	ctx.complete = async model => {
		calls++;
		return { stopReason: "stop", content: [{ type: "text", text: model.id === "another" ? "下一步" : "NO_PREDICTION" }] };
	};
	expect((await ticket()(spec)).text).toBeNull();
	branch.push({ ...offer, purpose: HISTORY_PURPOSE, completion: { offered: false } });
	expect((await ticket()(spec)).text).toBeNull();
	expect((await ticket()({ ...spec, predictionModel: "p/another" })).text).toBe("下一步");
	expect((await ticket()(spec)).text).toBe("下一步");
	expect(calls).toBe(2);
}));

test("failed or interrupted requests retry only once on a later visit after five minutes", async () => {
	for (const reason of ["error", "throw", "aborted"]) {
		await fixture(async ({ ctx, ticket }) => {
			let calls = 0;
			ctx.complete = async () => {
				calls++;
				if (reason === "throw") throw Error("failed");
				return { stopReason: reason, content: [] };
			};
			const reopen = () => ticket()(spec).catch(() => {});
			const dir = join(ctx.sessionManager.getSessionFile(), "..");
			const age = async seconds => {
				for (const name of await readdir(dir)) {
					const time = Date.now() / 1000 - seconds;
					await utimes(join(dir, name), time, time);
				}
			};
			await reopen();
			await age(200);
			await reopen();
			expect(calls).toBe(1);
			await age(310);
			await Promise.all([reopen(), reopen()]);
			expect(calls).toBe(2);
			await age(1000);
			await reopen();
			expect(calls).toBe(2);
		});
	}
});

const licenseError = "⚠️ You do not have a valid license of this product. Please contact your administrator to request a license. (#3501)";
const historyUsage = text => ({ ...offer, purpose: HISTORY_PURPOSE, completion: { offered: true, reply: text } });
const completion = text => ({ stopReason: "stop", content: [{ type: "text", text }], usage: { output: 3 } });
const cachePath = ctx => offerPath(ctx.sessionManager.getSessionFile(), "session", "a");

async function ageClaims(path) {
	const dir = join(path, "..");
	for (const name of await readdir(dir)) await utimes(join(dir, name), 1, 1);
}

test("provider diagnostics with a successful stop are failures, never offers or declines", async () => {
	for (const text of [licenseError, "“API Error: 401 Unauthorized”", "HTTP 502 Bad Gateway", "429 Too Many Requests",
		'{"error":{"message":"Invalid key"}}', "无法连接模型服务，请检查网络或稍后重试。", "授权失败：已过期"]) {
		await fixture(async ({ ticket, ctx, branch }) => {
			const path = cachePath(ctx);
			const journal = [];
			ctx.sessionManager.appendModelUsage = row => { journal.push(row); branch.push({ type: "model_usage", ...row }); };
			ctx.complete = async () => completion(text);
			expect(await ticket()(spec)).toEqual({ text: null });
			expect(journal).toHaveLength(1);
			expect(journal[0].usage.output).toBe(3);
			expect(journal[0].stopReason).toBe("error");
			expect(journal[0].completion).toBeUndefined();
			expect(await readOffer(path)).toBeNull();
			const names = await readdir(join(path, ".."));
			expect(names).toHaveLength(1);
			expect(await readFile(join(path, "..", names[0]), "utf8")).toBe("false");
			expect(await ticket()(spec)).toEqual({ text: null });
			expect(journal).toHaveLength(1);
			await ageClaims(path);
			await Promise.all([ticket()(spec), ticket()(spec)]);
			await ageClaims(path);
			expect(await ticket()(spec)).toEqual({ text: null });
			expect(journal).toHaveLength(2);
		});
	}
});

test("recover stale diagnostics from the journal, disk or both once, then reuse across models", async () => {
	for (const source of ["journal", "disk", "both"]) {
		await fixture(async ({ ticket, ctx, branch }) => {
			const path = cachePath(ctx);
			if (source !== "disk") branch.push(historyUsage(licenseError));
			if (source !== "journal") await writeFile(path, JSON.stringify(licenseError));
			expect(await readOffer(path)).toBeNull();
			expect(await ticket()({ ...spec, predictionModel: "off" })).toBeUndefined();
			let calls = 0;
			const valid = "帮我排查一下 502 Bad Gateway";
			ctx.complete = async () => { calls++; return completion(valid); };
			await Promise.all([ticket()(spec), ticket()(spec)]);
			expect(await readOffer(path)).toBe(valid);
			expect(await ticket()({ ...spec, predictionModel: "unavailable" })).toEqual({ text: valid });
			expect(calls).toBe(1);
		});
	}
});

test("a diagnostic cannot be published or reused by a concurrent claim; a delayed retry can replace it", () => fixture(async ({ ctx }) => {
	const path = cachePath(ctx);
	const config = { model: { provider: "p", id: "a" }, systemPrompt: ["prompt"] };
	await writeFile(path, JSON.stringify(licenseError));
	let calls = 0;
	const run = async () => { calls++; return "API Error: no permission"; };
	expect(await Promise.all([generateOnce(path, config, run), generateOnce(path, config, run)])).toEqual([null, null]);
	expect(calls).toBe(1);
	expect(await readOffer(path)).toBeNull();
	await ageClaims(path);
	expect(await generateOnce(path, config, async () => "继续")).toBe("继续");
	expect(await readOffer(path)).toBe("继续");
}));

test("an explicit or empty decline survives restarts and backoff even with a stale error on disk", async () => {
	for (const text of ["NO_PREDICTION", ""]) {
		await fixture(async ({ ctx, branch, ticket }) => {
			const path = cachePath(ctx);
			branch.push(historyUsage(licenseError));
			await writeFile(path, JSON.stringify(licenseError));
			let calls = 0;
			ctx.sessionManager.appendModelUsage = row => branch.push({ type: "model_usage", ...row });
			ctx.complete = async () => { calls++; return completion(text); };
			expect(await ticket()(spec)).toEqual({ text: null });
			expect(branch.at(-1).completion).toEqual({ offered: false });
			await ageClaims(path);
			expect(await ticket()(spec)).toEqual({ text: null });
			expect(calls).toBe(1);
		});
	}
});

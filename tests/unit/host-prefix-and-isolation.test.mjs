import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pinAppendOnlyHistory } from "../../src/host/cache-policy.mjs";
import {
	capturePrefixPointer,
	createPrefixMaterializer,
	readPrefixSliceFromDisk,
} from "../../src/host/prefix-store.mjs";
import {
	applyQaToolPrefix,
	observeStewardToolPrefix,
	pinQaToolPrefix,
	stewardToolPrefix,
} from "../../src/host/qa-cache-prefix.mjs";
import { installReceiptCommit, splitCommittedAndPending } from "../../src/host/receipt-commit.mjs";
import { serializeWrite } from "../../src/host/write-serialization.mjs";

const tempDirs = [];

function makeTempDir() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herdchestra-prefix-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
	}
});

function appendJsonl(file, entry) {
	fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, "utf8");
}

describe("prefix-store lazy disk pointer & isolation", () => {
	test("reads strictly [0, byteOffset) from parent JSONL even after parent appends new lines", () => {
		const dir = makeTempDir();
		const sessionFile = path.join(dir, "main.jsonl");

		appendJsonl(sessionFile, { type: "session", version: 3, id: "s1", cwd: dir });
		appendJsonl(sessionFile, {
			type: "message",
			id: "m1",
			parentId: null,
			message: { role: "user", content: [{ type: "text", text: "PARENT-MSG-1" }], timestamp: 100 },
		});
		appendJsonl(sessionFile, {
			type: "message",
			id: "m2",
			parentId: "m1",
			message: { role: "assistant", content: [{ type: "text", text: "PARENT-MSG-2" }], timestamp: 101 },
		});

		let flushed = false;
		const manager = {
			flushSync: () => {
				flushed = true;
			},
			getSessionFile: () => sessionFile,
			getLeafId: () => "m2",
		};

		const pointer = capturePrefixPointer(manager, null, new Set(["park-99"]));
		expect(flushed).toBe(true);
		expect(pointer.kind).toBe("disk");
		expect(pointer.leafId).toBe("m2");
		expect(pointer.byteOffset).toBe(fs.statSync(sessionFile).size);

		// Parent continues writing DEVOPS receipts and private work after the fork point.
		appendJsonl(sessionFile, {
			type: "message",
			id: "m3",
			parentId: "m2",
			message: { role: "user", content: [{ type: "text", text: "POST-FORK-PARENT-ONLY" }], timestamp: 200 },
		});
		appendJsonl(sessionFile, {
			type: "message",
			id: "m4",
			parentId: "m3",
			message: { role: "assistant", content: [{ type: "text", text: "POST-FORK-SECRET" }], timestamp: 201 },
		});

		const sliceText = readPrefixSliceFromDisk(pointer.sessionFile, pointer.byteOffset);
		expect(sliceText).toContain("PARENT-MSG-2");
		expect(sliceText).not.toContain("POST-FORK-PARENT-ONLY");
		expect(sliceText).not.toContain("POST-FORK-SECRET");

		const materializer = createPrefixMaterializer();
		const first = materializer.materialize(pointer);
		const second = materializer.materialize(pointer);
		expect(first).toBe(second); // WeakMap cache returns identical frozen reference.
		expect(first).toHaveLength(2);
		expect(first[0].content[0].text).toBe("PARENT-MSG-1");
		expect(first[1].content[0].text).toBe("PARENT-MSG-2");
	});

	test("follows parentId chain for branched JSONL, tolerates truncated trailing lines, and strips parked goal calls", () => {
		const dir = makeTempDir();
		const sessionFile = path.join(dir, "branched.jsonl");

		appendJsonl(sessionFile, { type: "session", version: 3, id: "s2", cwd: dir });
		appendJsonl(sessionFile, {
			type: "message",
			id: "root",
			parentId: null,
			message: { role: "user", content: [{ type: "text", text: "root" }], timestamp: 1 },
		});
		appendJsonl(sessionFile, {
			type: "message",
			id: "branch-a",
			parentId: "root",
			message: { role: "assistant", content: [{ type: "text", text: "side-branch" }], timestamp: 2 },
		});
		appendJsonl(sessionFile, {
			type: "message",
			id: "branch-b",
			parentId: "root",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "main-branch" },
					{ type: "toolCall", id: "park-1", name: "goal", arguments: { op: "complete" } },
				],
				timestamp: 3,
			},
		});
		appendJsonl(sessionFile, {
			type: "message",
			id: "park-res",
			parentId: "branch-b",
			message: { role: "toolResult", toolCallId: "park-1", details: { stewardPark: true }, content: [] },
		});
		// Simulate an incomplete trailing write right at the boundary.
		fs.appendFileSync(sessionFile, '{"type":"message","id":"corrupt', "utf8");

		const pointer = capturePrefixPointer(
			{
				getSessionFile: () => sessionFile,
				getLeafId: () => "park-res",
			},
			null,
			new Set(["park-1"]),
		);
		const messages = createPrefixMaterializer().materialize(pointer);
		expect(messages).toHaveLength(2);
		expect(messages[0].content[0].text).toBe("root");
		expect(messages[1].content).toEqual([{ type: "text", text: "main-branch" }]);
	});

	test("falls back to MemoryPrefixPointer when running with --no-session", () => {
		const live = [{ role: "user", content: [{ type: "text", text: "in-memory-msg" }] }];
		const pointer = capturePrefixPointer({ getSessionFile: () => null }, live);
		expect(pointer.kind).toBe("memory");
		const materialized = createPrefixMaterializer().materialize(pointer);
		expect(materialized).toHaveLength(1);
		expect(materialized[0].content[0].text).toBe("in-memory-msg");
	});
});

describe("receipt-commit ordering & fork-point cleanliness", () => {
	test("captures pending QA prefix pointer BEFORE appending the parent's new DEVOPS receipt", async () => {
		const dir = makeTempDir();
		const sessionFile = path.join(dir, "order.jsonl");
		const m1 = { role: "user", content: [{ type: "text", text: "hello" }], timestamp: 10 };
		appendJsonl(sessionFile, { type: "session", version: 3, id: "s3", cwd: dir });
		appendJsonl(sessionFile, { type: "message", id: "e1", parentId: null, message: m1 });

		const liveMessages = [m1];
		let leafId = "e1";
		const manager = {
			flushSync: () => {},
			getSessionFile: () => sessionFile,
			getLeafId: () => leafId,
			appendMessage: (msg) => {
				leafId = "e-devops-receipt";
				appendJsonl(sessionFile, { type: "message", id: leafId, parentId: "e1", message: msg });
			},
		};

		let hookFn = null;
		const session = {
			sessionManager: manager,
			agent: {
				id: "Main",
				state: { messages: liveMessages },
				addBeforeModelCallHook: (fn) => {
					hookFn = fn;
					return () => {};
				},
			},
		};

		let capturedPointer = null;
		let pending = true;
		const station = {
			hasPendingPrefixCaptures: () => pending,
			parkedGoalIds: new Set(),
			capturePendingPrefixes: (fn) => {
				capturedPointer = fn();
				pending = false;
			},
			prepareReceipt: () => ({
				role: "user",
				content: [{ type: "text", text: "PARENT-ONLY-DEVOPS-RECEIPT" }],
				herdSkill: true,
				capSig: "DEVOPS|1",
				timestamp: 20,
			}),
		};

		installReceiptCommit(session, {
			station,
			ctx: { session, sessionManager: manager, agent: { id: "Main" } },
			capturePointer: (_ctx, prefix, parked) => capturePrefixPointer(manager, prefix, parked),
		});

		const pendingUser = { role: "user", content: [{ type: "text", text: "turn-input" }], timestamp: 30 };
		const modelContext = { messages: [m1, pendingUser] };
		await hookFn(undefined, modelContext);

		// Parent context got the DEVOPS receipt inserted BEFORE pendingUser.
		expect(modelContext.messages.map((m) => m.content[0].text)).toEqual([
			"hello",
			"PARENT-ONLY-DEVOPS-RECEIPT",
			"turn-input",
		]);
		// Crucially, the QA disk pointer was captured BEFORE the DEVOPS receipt was appended!
		expect(capturedPointer.kind).toBe("disk");
		const qaSlice = createPrefixMaterializer().materialize(capturedPointer);
		expect(qaSlice.map((m) => m.content[0].text)).toEqual(["hello"]);
	});

	test("defers receipt commit when an assistant tool frame is still in flight", () => {
		const m1 = { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 };
		const assistant = {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "tc1", name: "read", arguments: {} }],
			timestamp: 2,
		};
		const split = splitCommittedAndPending([m1, assistant], [m1]);
		expect(split.frameInFlight).toBe(true);
	});
});

describe("write-serialization, qa-cache-prefix, and cache-policy", () => {
	test("serializes concurrent writes to the same file while allowing different files in parallel", async () => {
		const events = [];
		const sameFileA = serializeWrite("write", { path: "same.txt" }, "/repo", async () => {
			events.push("a:start");
			await new Promise((r) => setTimeout(r, 25));
			events.push("a:end");
			return "A";
		});
		const sameFileB = serializeWrite("edit", { path: "./same.txt" }, "/repo", async () => {
			events.push("b:start");
			events.push("b:end");
			return "B";
		});
		expect(await Promise.all([sameFileA, sameFileB])).toEqual(["A", "B"]);
		expect(events).toEqual(["a:start", "a:end", "b:start", "b:end"]);
	});

	test("pins matching OpenAI-completions tool definitions onto QA sub-session without leaking across routes", () => {
		const owner = {};
		const qa = {};
		const model = { api: "openai-completions", provider: "p", id: "m", baseUrl: "http://127.0.0.1" };
		const parentTools = [
			{ type: "function", function: { name: "todo", description: "parent todo", parameters: { type: "object" } } },
			{ type: "function", function: { name: "break", description: "parent break", parameters: { type: "object" } } },
			{ type: "function", function: { name: "goal", description: "parent goal", parameters: { type: "object" } } },
		];
		observeStewardToolPrefix(owner, { model: "m", messages: [], tools: parentTools }, model);
		pinQaToolPrefix(qa, stewardToolPrefix(owner));

		const childPayload = {
			model: "m",
			messages: [],
			tools: [
				{ type: "function", function: { name: "break", description: "child break", parameters: { type: "object" } } },
				{ type: "function", function: { name: "todo", description: "child todo", parameters: { type: "object" } } },
			],
		};
		const rewritten = applyQaToolPrefix(qa, childPayload, model);
		expect(rewritten.tools).toEqual(parentTools);

		// Different model route is untouched.
		expect(applyQaToolPrefix(qa, { ...childPayload, model: "other" }, model)).toBeUndefined();
	});

	test("pins append-only history overrides on settings once", () => {
		const applied = [];
		const settings = {
			writeValue: (setting, value, scope) => applied.push([setting.id, value, scope]),
		};
		expect(pinAppendOnlyHistory(settings)).toBe(true);
		expect(pinAppendOnlyHistory(settings)).toBe(true);
		expect(applied).toEqual([
			["compaction.supersedeReads", false, "override"],
			["compaction.dropUseless", false, "override"],
		]);
	});
});

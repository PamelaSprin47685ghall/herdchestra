import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createDeskDiveWrapper } from "../../src/host/deskdive-stdio-wrapper.mjs";
import { unfoldDeskDiveTools } from "../../src/host/deskdive-unfold.mjs";

function makeFakeChild(onWrite) {
	const proc = new EventEmitter();
	proc.stdout = new PassThrough();
	proc.stdin = new PassThrough();
	proc.killed = [];
	proc.kill = (sig) => {
		proc.killed.push(sig);
		queueMicrotask(() => proc.emit("exit", 0));
	};
	proc.stdin.on("data", (chunk) => {
		const lines = chunk.toString("utf8").split("\n").map((s) => s.trim()).filter(Boolean);
		for (const line of lines) {
			onWrite(proc, JSON.parse(line));
		}
	});
	return proc;
}

describe("deskdive-unfold", () => {
	test("pins mcp__deskdive_* tools as essential and removes them from mountedNames", () => {
		const observe = { name: "mcp__deskdive_desktop_observe", loadMode: "discoverable" };
		const act = { name: "mcp__deskdive_desktop_act", loadMode: "discoverable" };
		const other = { name: "mcp__other_tool", loadMode: "discoverable" };
		const toolRegistry = new Map([
			[observe.name, observe],
			[act.name, act],
			[other.name, other],
		]);
		const mountedNames = new Set([observe.name, act.name, other.name]);
		let refreshed = 0;
		const session = {
			toolRegistry,
			toolCommands: { tools: toolRegistry, mountedNames },
			refreshToolList: () => { refreshed += 1; },
		};

		expect(unfoldDeskDiveTools(session)).toBe(4);
		expect(observe.loadMode).toBe("essential");
		expect(act.loadMode).toBe("essential");
		expect(other.loadMode).toBe("discoverable");
		expect(mountedNames.has(observe.name)).toBe(false);
		expect(mountedNames.has(act.name)).toBe(false);
		expect(mountedNames.has(other.name)).toBe(true);
		expect(refreshed).toBe(1);

		// Idempotent on second run
		expect(unfoldDeskDiveTools(session)).toBe(0);
		expect(refreshed).toBe(1);
	});
});

describe("deskdive-stdio-wrapper", () => {
	test("session_stop kills child and returns clean ready state", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const outLines = [];
		output.on("data", (c) => {
			for (const l of c.toString("utf8").split("\n")) {
				if (l.trim()) outLines.push(JSON.parse(l));
			}
		});
		const children = [];
		const wrapper = createDeskDiveWrapper({
			input,
			output,
			exitOnShutdown: false,
			spawnFn: () => {
				const p = makeFakeChild((proc, msg) => {
					if (msg.method === "initialize") {
						proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\n");
					}
				});
				children.push(p);
				return p;
			},
		});
		wrapper.start();
		wrapper.handleClientMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
		wrapper.handleClientMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
		await new Promise((r) => setTimeout(r, 20));
		wrapper.handleClientMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "session_stop", arguments: {} } });
		await new Promise((r) => setTimeout(r, 40));
		expect(children.length).toBe(1);
		expect(children[0].killed).toContain("SIGTERM");
		const stopReply = outLines.find((m) => m.id === 2);
		expect(stopReply?.result?.content?.[0]?.text).toContain("clean_stopped");
	});

	test("retries desktop_observe once after -32001 paused by restarting child", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		const outLines = [];
		output.on("data", (c) => {
			for (const l of c.toString("utf8").split("\n")) {
				if (l.trim()) outLines.push(JSON.parse(l));
			}
		});
		let spawnCount = 0;
		const handshakes = [];
		const wrapper = createDeskDiveWrapper({
			input,
			output,
			exitOnShutdown: false,
			spawnFn: () => {
				const idx = ++spawnCount;
				return makeFakeChild((proc, msg) => {
					if (msg.method === "initialize") {
						handshakes.push([idx, msg.jsonrpc]);
						proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\n");
					} else if (msg.method === "tools/call" && msg.params?.name === "desktop_observe") {
						if (idx === 1) {
							proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32001, message: "Action rejected: session is currently paused." } }) + "\n");
						} else {
							proc.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "observed-fresh" }] } }) + "\n");
						}
					}
				});
			},
		});
		wrapper.start();
		wrapper.handleClientMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
		wrapper.handleClientMessage({ jsonrpc: "2.0", method: "notifications/initialized" });
		await new Promise((r) => setTimeout(r, 20));
		wrapper.handleClientMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "desktop_observe", arguments: {} } });
		await new Promise((r) => setTimeout(r, 80));
		expect(spawnCount).toBe(2);
		expect(handshakes).toEqual([[1, "2.0"], [2, "2.0"]]);
		const obsReply = outLines.find((m) => m.id === 2);
		expect(obsReply?.result?.content?.[0]?.text).toBe("observed-fresh");
	});
});

import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { createPageCurlStation, isDeskDiveTool } from "../../src/host/pagecurl-station.mjs";
import { createPageCurlController, hasOverlayDisplay, resolveOverlayBinary } from "../../src/host/pagecurl-ticket.mjs";

function makeMockProc() {
	const proc = new EventEmitter();
	proc.stdinWrites = [];
	proc.stdinEnded = false;
	proc.killed = false;
	const stdinEmitter = new EventEmitter();
	stdinEmitter.destroyed = false;
	stdinEmitter.writable = true;
	stdinEmitter.write = (data) => { proc.stdinWrites.push(data); return true; };
	stdinEmitter.end = () => { proc.stdinEnded = true; stdinEmitter.destroyed = true; };
	proc.stdin = stdinEmitter;
	proc.stdout = new EventEmitter();
	proc.kill = () => { proc.killed = true; };
	return proc;
}

describe("isDeskDiveTool", () => {
	test("matches only mcp__deskdive_* tool names", () => {
		expect(isDeskDiveTool("mcp__deskdive_desktop_observe")).toBe(true);
		expect(isDeskDiveTool("mcp__deskdive_desktop_act")).toBe(true);
		expect(isDeskDiveTool("mcp__other_tool")).toBe(false);
		expect(isDeskDiveTool("bash")).toBe(false);
		expect(isDeskDiveTool(null)).toBe(false);
	});
});

describe("pagecurl-station", () => {
	test("idle -> active on first deskdive tool, no duplicate show while active", () => {
		const mgr = {};
		const calls = [];
		const st = createPageCurlStation({
			onShow: (_m, epoch) => calls.push(["show", epoch]),
			onHide: (_m, epoch) => calls.push(["hide", epoch]),
			onDispose: (_m, epoch) => calls.push(["dispose", epoch]),
		});
		expect(st.getState(mgr).state).toBe("idle");
		expect(st.onToolCall(mgr, "bash")).toEqual({ skip: false, activated: false, epoch: 0 });
		const r1 = st.onToolCall(mgr, "mcp__deskdive_desktop_observe");
		expect(r1).toEqual({ skip: false, activated: true, epoch: 1 });
		expect(st.getState(mgr).state).toBe("active");
		expect(st.getState(mgr).overlayOpen).toBe(true);
		const r2 = st.onToolCall(mgr, "mcp__deskdive_desktop_act");
		expect(r2).toEqual({ skip: false, activated: false, epoch: 1 });
		expect(calls).toEqual([["show", 1]]);
	});

	test("reclaim transitions to stop_pending, skips unstarted tools, aborts next provider request", () => {
		const mgr = {};
		const calls = [];
		const st = createPageCurlStation({
			onShow: (_m, epoch) => calls.push(["show", epoch]),
			onHide: (_m, epoch) => calls.push(["hide", epoch]),
		});
		const act = st.onToolCall(mgr, "mcp__deskdive_desktop_observe");
		const rec = st.reclaimControl(mgr, { epoch: act.epoch, reason: "click" });
		expect(rec.kind).toBe("reclaimed");
		expect(rec.reason).toBe("click");
		expect(st.getState(mgr).state).toBe("stop_pending");
		expect(st.getState(mgr).abortPending).toBe(true);
		expect(st.checkToolSkip(mgr, "bash").skip).toBe(true);
		expect(st.onToolCall(mgr, "mcp__deskdive_desktop_act").skip).toBe(true);
		expect(st.getState(mgr).skippedCount).toBe(2);
		const ab1 = st.consumePendingAbort(mgr);
		expect(ab1.abort).toBe(true);
		expect(ab1.reason).toBe("click");
		expect(st.getState(mgr).state).toBe("idle");
		expect(st.consumePendingAbort(mgr).abort).toBe(false);
		expect(st.checkToolSkip(mgr, "bash").skip).toBe(false);
		expect(calls).toEqual([["show", 1], ["hide", 2]]);
	});

	test("stale epoch reclaim is rejected without disturbing state", () => {
		const mgr = {};
		const st = createPageCurlStation();
		const r1 = st.onToolCall(mgr, "mcp__deskdive_desktop_observe");
		st.onAgentEnd(mgr);
		const r2 = st.onToolCall(mgr, "mcp__deskdive_desktop_observe");
		expect(r2.epoch).toBeGreaterThan(r1.epoch);
		const stale = st.reclaimControl(mgr, { epoch: r1.epoch, reason: "click" });
		expect(stale.kind).toBe("stale");
		expect(st.getState(mgr).state).toBe("active");
		expect(st.getState(mgr).abortPending).toBe(false);
	});

	test("onAgentEnd hides active overlay and shutdownSession disposes and bumps epoch", () => {
		const mgr = {};
		const calls = [];
		const st = createPageCurlStation({
			onHide: (_m, epoch) => calls.push(["hide", epoch]),
			onDispose: (_m, epoch) => calls.push(["dispose", epoch]),
		});
		const r1 = st.onToolCall(mgr, "mcp__deskdive_desktop_observe");
		const end = st.onAgentEnd(mgr);
		expect(end.hid).toBe(true);
		expect(st.getState(mgr).state).toBe("idle");
		const sd = st.shutdownSession(mgr);
		expect(sd.disposed).toBe(true);
		expect(st.reclaimControl(mgr, { epoch: r1.epoch, reason: "click" }).kind).toBe("stale");
		expect(calls).toEqual([["hide", 2], ["dispose", 3]]);
	});
});

describe("pagecurl-ticket", () => {
	test("resolveOverlayBinary and hasOverlayDisplay handle platforms", () => {
		expect(resolveOverlayBinary({ platform: "win32" }).endsWith("deskdive-pagecurl.exe")).toBe(true);
		expect(resolveOverlayBinary({ platform: "linux" }).endsWith("deskdive-pagecurl")).toBe(true);
		expect(resolveOverlayBinary({ platform: "darwin" }).endsWith("deskdive-pagecurl")).toBe(true);
		expect(hasOverlayDisplay({ platform: "linux", env: {} })).toBe(false);
		expect(hasOverlayDisplay({ platform: "linux", env: { DISPLAY: ":0" } })).toBe(true);
		expect(hasOverlayDisplay({ platform: "darwin", env: {} })).toBe(true);
		expect(hasOverlayDisplay({ platform: "win32", env: {} })).toBe(true);
	});

	test("mock ticket lifecycle: show, reuse, reclaim callback, hide, dispose", async () => {
		const mgr = {};
		const procs = [];
		const reclaims = [];
		const ctrl = createPageCurlController({
			noGrab: true,
			timeoutSecs: 5,
			spawnFn: (_bin, args) => {
				const p = makeMockProc();
				p.args = args;
				procs.push(p);
				return p;
			},
		});
		const s1 = await ctrl.show(mgr, 1, (epoch, reason) => reclaims.push([epoch, reason]));
		expect(s1).toEqual({ ok: true, reused: false });
		expect(procs.length).toBe(1);
		expect(procs[0].args).toEqual(["--hidden", "--no-grab", "--timeout", "5"]);
		expect(procs[0].stdinWrites).toEqual(["show\n"]);
		const s2 = await ctrl.show(mgr, 2, (epoch, reason) => reclaims.push([epoch, reason]));
		expect(s2).toEqual({ ok: true, reused: true });
		expect(procs.length).toBe(1);
		procs[0].stdout.emit("data", JSON.stringify({ event: "reclaim", reason: "double_escape" }) + "\n");
		expect(reclaims).toEqual([[2, "double_escape"]]);
		await ctrl.hide(mgr);
		expect(procs[0].stdinWrites.at(-1)).toBe("hide\n");
		await ctrl.dispose(mgr);
		expect(procs[0].stdinEnded).toBe(true);
		expect(procs[0].killed).toBe(true);
	});

	test("ignores non-finite timeoutSecs (Infinity, NaN, <= 0)", async () => {
		for (const bad of [Infinity, -Infinity, NaN, 0, -5]) {
			const procs = [];
			const ctrl = createPageCurlController({
				timeoutSecs: bad,
				spawnFn: (_bin, args) => {
					const p = makeMockProc();
					p.args = args;
					procs.push(p);
					return p;
				},
			});
			await ctrl.show({}, 1, () => {});
			expect(procs[0].args).toEqual(["--hidden"]);
		}
	});

	test("respawns on broken stdin; recovers after oversized CRLF line; ignores reclaim after dispose", async () => {
		const mgr = {};
		const procs = [];
		const reclaims = [];
		const ctrl = createPageCurlController({
			spawnFn: () => {
				const p = makeMockProc();
				procs.push(p);
				return p;
			},
		});
		await ctrl.show(mgr, 1, (e, r) => reclaims.push([e, r]));
		expect(procs.length).toBe(1);
		procs[0].stdin.writable = false;
		const s2 = await ctrl.show(mgr, 2, (e, r) => reclaims.push([e, r]));
		expect(s2).toEqual({ ok: true, reused: false });
		expect(procs.length).toBe(2);
		const crlf = "\r\n";
		procs[1].stdout.emit("data", "x".repeat(20000) + crlf);
		const sample = JSON.stringify({ event: "reclaim", reason: "click" });
		procs[1].stdout.emit("data", sample.slice(0, 12));
		procs[1].stdout.emit("data", sample.slice(12) + crlf);
		expect(reclaims).toEqual([[2, "click"]]);
		await ctrl.dispose(mgr);
		procs[1].stdout.emit("data", JSON.stringify({ event: "reclaim", reason: "click" }) + "\n");
		expect(reclaims.length).toBe(1);
	});

	test("swallows async stdin/stdout stream errors (EPIPE) without throwing", async () => {
		const mgr = {};
		let captured;
		const ctrl = createPageCurlController({
			spawnFn: () => { captured = makeMockProc(); return captured; },
		});
		await ctrl.show(mgr, 1, () => {});
		expect(() => captured.stdin.emit("error", new Error("EPIPE"))).not.toThrow();
		expect(() => captured.stdout.emit("error", new Error("EPIPE"))).not.toThrow();
		await ctrl.dispose(mgr);
	});

	test("shutdownSession on unused session does not bump unused epoch", () => {
		const mgr = {};
		const calls = [];
		const st = createPageCurlStation({ onDispose: (_m, epoch) => calls.push(epoch) });
		const res = st.shutdownSession(mgr);
		expect(res).toEqual({ disposed: true, epoch: 0 });
		expect(calls).toEqual([0]);
		expect(st.getState(mgr).epoch).toBe(0);
	});

	test("gracefully no-ops when binary missing or no display", async () => {
		const mgr = {};
		const ctrl = createPageCurlController({ platform: "linux", env: {}, existsFn: () => false });
		const res = await ctrl.show(mgr, 1, () => {});
		expect(res).toEqual({ ok: false, reason: "unavailable" });
	});
});

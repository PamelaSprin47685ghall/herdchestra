import { describe, expect, test } from "bun:test";
import { z } from "zod";
import { HERD_WIRE_WHITELIST, HERD_PRIVILEGED_TOOLS, HERD_EDIT_TOOLS, filterWireToolsForHerd } from "../../src/core/herd-mode.mjs";
import { MESSAGE_AGENT_TOOL_NAME, KILL_PROC_TOOL_NAME, NOTE_TOOL_NAME, validateMessageAgentCall, validateKillProcCall, validateNoteCall } from "../../src/core/agent-proc-tools.mjs";
import { activateHerd } from "../../src/host/activate.mjs";
import { createTreeRegistry } from "../../src/host/shared-ledger.mjs";
import { createScopeStation } from "../../src/host/scope-station.mjs";
import { createHindsightStation } from "../../src/host/hindsight-station.mjs";
import { hindsightSchema } from "../../src/core/ledger.mjs";

const NUL = String.fromCharCode(0);
const US = String.fromCharCode(0x1f);
const DEL = String.fromCharCode(0x7f);
const TAB = String.fromCharCode(9);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);

const mkMgr = (id, f = null) => {
  const b = [];
  return { getSessionId: () => id, getSessionFile: () => f, getHeader: () => ({}), getBranch: () => b, appendCustomEntry: (t, d) => b.push({ type: "custom", customType: t, data: d }) };
};
const mkPi = () => {
  const h = new Map(), t = new Map(), c = new Map();
  const zod = {
    ...z,
    object: (...a) => {
      const att = (s) => {
        if (typeof s.toJsonSchema !== "function") s.toJsonSchema = () => ({ type: "object", properties: { op: { type: "string" }, axes: { type: "object" } }, required: ["op", "axes"] });
        if (typeof s.strict === "function") { const o = s.strict.bind(s); s.strict = () => att(o()); }
        return s;
      };
      return att(z.object(...a));
    },
  };
  return { zod, handlers: h, tools: t, commands: c, on: (n, f) => h.set(n, [...(h.get(n) ?? []), f]), registerTool: (x) => t.set(x.name, x), registerCommand: (n, d) => c.set(n, d), async emit(n, e, x) { let r; for (const f of h.get(n) ?? []) r = await f(e, x); return r; } };
};

describe("validateMessageAgentCall matrix", () => {
  const cases = [
    ["allow worker-1", { target: "worker-1", content: "hi" }, true, "agent://worker-1", "hi"],
    ["allow sub_s1", { target: "sub_s1", content: "ok" }, true, "agent://sub_s1", "ok"],
    ["allow all", { target: "all", content: "sync" }, true, "agent://all", "sync"],
    ["allow pid", { target: "1234", content: "ping" }, true, "agent://1234", "ping"],
    ["allow pid/sub-s2", { target: "1234/sub-s2", content: "msg" }, true, "agent://1234/sub-s2", "msg"],
    ["allow empty content string", { target: "worker-1", content: "" }, true, "agent://worker-1", ""],
    ["reject empty target", { target: "", content: "hi" }, false],
    ["reject missing target", { content: "hi" }, false],
    ["reject non-string target", { target: 42, content: "hi" }, false],
    ["reject space", { target: "a b", content: "hi" }, false],
    ["reject tab", { target: "a" + TAB + "b", content: "hi" }, false],
    ["reject lf", { target: "a" + LF, content: "hi" }, false],
    ["reject cr", { target: "a" + CR, content: "hi" }, false],
    ["reject ..", { target: "../x", content: "hi" }, false],
    ["reject nested ..", { target: "123/../w1", content: "hi" }, false],
    ["reject NUL", { target: "w" + NUL + "1", content: "hi" }, false],
    ["reject US", { target: "w" + US + "1", content: "hi" }, false],
    ["reject DEL", { target: "w" + DEL + "1", content: "hi" }, false],
    ["reject query ?", { target: "w1?x=1", content: "hi" }, false],
    ["reject hash #", { target: "w1#frag", content: "hi" }, false],
    ["reject ://", { target: "agent://w1", content: "hi" }, false],
    ["reject /model", { target: "w1/model", content: "m1" }, false],
    ["reject /effort", { target: "w1/effort", content: "high" }, false],
    ["reject missing content", { target: "w1" }, false],
    ["reject null content", { target: "w1", content: null }, false],
    ["reject numeric content", { target: "w1", content: 7 }, false],
    ["reject null args", null, false],
    ["reject array args", ["w1", "hi"], false],
  ];
  for (const [label, input, ok, uri, content] of cases) {
    test(label, () => {
      const r = validateMessageAgentCall(input);
      expect(r.ok).toBe(ok);
      if (ok) { expect(r.uri).toBe(uri); expect(r.content).toBe(content); }
      else { expect(typeof r.reason).toBe("string"); }
    });
  }
});

describe("validateKillProcCall matrix", () => {
  const cases = [
    ["allow job-1", { id: "job-1" }, true, "proc://job-1/kill"],
    ["allow sub_s1", { id: "sub_s1" }, true, "proc://sub_s1/kill"],
    ["ignores extra content and outputs empty string", { id: "job-1", content: "ignored" }, true, "proc://job-1/kill"],
    ["reject empty id", { id: "" }, false],
    ["reject missing id", {}, false],
    ["reject non-string id", { id: 99 }, false],
    ["reject space", { id: "j 1" }, false],
    ["reject tab", { id: "j" + TAB + "1" }, false],
    ["reject lf", { id: "j" + LF }, false],
    ["reject ..", { id: ".." }, false],
    ["reject nested ..", { id: "a..b" }, false],
    ["reject slash", { id: "a/b" }, false],
    ["reject NUL", { id: "j" + NUL + "1" }, false],
    ["reject US", { id: "j" + US + "1" }, false],
    ["reject DEL", { id: "j" + DEL + "1" }, false],
    ["reject query ?", { id: "j1?x=1" }, false],
    ["reject hash #", { id: "j1#f" }, false],
    ["reject ://", { id: "proc://j1" }, false],
    ["reject null args", null, false],
  ];
  for (const [label, input, ok, uri] of cases) {
    test(label, () => {
      const r = validateKillProcCall(input);
      expect(r.ok).toBe(ok);
      if (ok) { expect(r.uri).toBe(uri); expect(r.content).toBe(""); }
      else { expect(typeof r.reason).toBe("string"); }
    });
  }
});

describe("validateNoteCall matrix", () => {
  const cases = [
    ["allow plan", { slug: "plan", content: "draft" }, true, "local://plan.md", "draft"],
    ["allow scratch-1", { slug: "scratch-1", content: "notes" }, true, "local://scratch-1.md", "notes"],
    ["allow my_note.md", { slug: "my_note.md", content: "body" }, true, "local://my_note.md", "body"],
    ["allow note.MD", { slug: "note.MD", content: "upper" }, true, "local://note.MD", "upper"],
    ["allow empty content", { slug: "plan", content: "" }, true, "local://plan.md", ""],
    ["reject empty slug", { slug: "", content: "x" }, false],
    ["reject missing slug", { content: "x" }, false],
    ["reject non-string slug", { slug: 42, content: "x" }, false],
    ["reject bare .md", { slug: ".md", content: "x" }, false],
    ["reject bare .MD", { slug: ".MD", content: "x" }, false],
    ["reject 123.log", { slug: "123.log", content: "x" }, false],
    ["reject SPILL.LOG", { slug: "SPILL.LOG", content: "x" }, false],
    ["reject space", { slug: "a b", content: "x" }, false],
    ["reject tab", { slug: "a" + TAB + "b", content: "x" }, false],
    ["reject lf", { slug: "a" + LF, content: "x" }, false],
    ["reject cr", { slug: "a" + CR, content: "x" }, false],
    ["reject ..", { slug: "..", content: "x" }, false],
    ["reject nested ..", { slug: "a..b", content: "x" }, false],
    ["reject slash", { slug: "a/b", content: "x" }, false],
    ["reject NUL", { slug: "n" + NUL + "1", content: "x" }, false],
    ["reject US", { slug: "n" + US + "1", content: "x" }, false],
    ["reject DEL", { slug: "n" + DEL + "1", content: "x" }, false],
    ["reject query ?", { slug: "n1?x=1", content: "x" }, false],
    ["reject hash #", { slug: "n1#f", content: "x" }, false],
    ["reject ://", { slug: "local://n1", content: "x" }, false],
    ["reject missing content", { slug: "plan" }, false],
    ["reject null content", { slug: "plan", content: null }, false],
    ["reject numeric content", { slug: "plan", content: 7 }, false],
    ["reject null args", null, false],
    ["reject array args", ["plan", "x"], false],
  ];
  for (const [label, input, ok, uri, content] of cases) {
    test(label, () => {
      const r = validateNoteCall(input);
      expect(r.ok).toBe(ok);
      if (ok) { expect(r.uri).toBe(uri); expect(r.content).toBe(content); }
      else { expect(typeof r.reason).toBe("string"); }
    });
  }
});

describe("herd-mode whitelist for message_agent, kill_proc, and note", () => {
  test("membership and filterWireToolsForHerd", () => {
    expect(MESSAGE_AGENT_TOOL_NAME).toBe("message_agent");
    expect(KILL_PROC_TOOL_NAME).toBe("kill_proc");
    expect(NOTE_TOOL_NAME).toBe("note");
    expect(HERD_WIRE_WHITELIST.has("message_agent")).toBe(true);
    expect(HERD_WIRE_WHITELIST.has("kill_proc")).toBe(true);
    expect(HERD_WIRE_WHITELIST.has("note")).toBe(true);
    expect(HERD_WIRE_WHITELIST.has("meta_op")).toBe(false);
    expect(HERD_PRIVILEGED_TOOLS.has("message_agent")).toBe(false);
    expect(HERD_PRIVILEGED_TOOLS.has("kill_proc")).toBe(false);
    expect(HERD_PRIVILEGED_TOOLS.has("note")).toBe(false);
    expect(HERD_EDIT_TOOLS.has("message_agent")).toBe(false);
    expect(HERD_EDIT_TOOLS.has("kill_proc")).toBe(false);
    expect(HERD_EDIT_TOOLS.has("note")).toBe(false);
    const filtered = filterWireToolsForHerd([
      { function: { name: "read" } },
      { function: { name: "write" } },
      { function: { name: "message_agent" } },
      { function: { name: "kill_proc" } },
      { function: { name: "note" } },
    ]);
    expect(filtered.map((t) => t.function.name)).toEqual(["read", "message_agent", "kill_proc", "note"]);
  });
});

describe("activateHerd message_agent, kill_proc, and note integration", () => {
  const mkWrite = (calls) => ({
    name: "write",
    parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    async execute(id, args) { calls.push({ id, args }); return { content: [{ type: "text", text: "ok:" + args.path }] }; },
  });

  test("MAIN calls message_agent, kill_proc, and note under vibe while direct write is blocked", async () => {
    const pi = mkPi();
    activateHerd(pi, { status: false });
    const msg = pi.tools.get("message_agent");
    const kill = pi.tools.get("kill_proc");
    const note = pi.tools.get("note");
    expect(msg?.loadMode).toBe("essential");
    expect(kill?.loadMode).toBe("essential");
    expect(note?.loadMode).toBe("essential");
    expect(typeof msg?.approval).toBe("function");
    expect(msg.approval({ target: "worker-1", content: "hi" })).toEqual({ tier: "write", policy: "allow" });
    expect(typeof kill?.approval).toBe("function");
    expect(kill.approval({ id: "job-7" })).toEqual({ tier: "write", policy: "allow" });
    expect(typeof note?.approval).toBe("function");
    expect(note.approval({ slug: "plan", content: "draft" })).toEqual({ tier: "write", policy: "allow" });
    expect(pi.tools.has("meta_op")).toBe(false);
    const calls = [], wt = mkWrite(calls), mgr = mkMgr("main", "/tmp/ap-m.jsonl"), sess = { agent: { state: { tools: [wt] } }, cwd: "/tmp" };
    await pi.commands.get("herd").handler("vibe on", { session: sess, sessionManager: mgr });
    await pi.emit("session_start", {}, { session: sess, sessionManager: mgr });
    expect((await pi.emit("tool_call", { toolName: "write", toolCallId: "w0", args: { path: "agent://w1", content: "hi" } }, { session: sess, sessionManager: mgr }))?.block).toBe(true);
    expect((await wt.execute("w1", { path: "agent://w1", content: "hi" }, null, null, { session: sess, sessionManager: mgr })).isError).toBe(true);
    expect((await pi.emit("tool_call", { toolName: "message_agent", toolCallId: "m0", args: { target: "w1", content: "hi" } }, { session: sess, sessionManager: mgr }))?.block).not.toBe(true);
    expect((await pi.emit("tool_call", { toolName: "kill_proc", toolCallId: "k0", args: { id: "j7" } }, { session: sess, sessionManager: mgr }))?.block).not.toBe(true);
    expect((await pi.emit("tool_call", { toolName: "note", toolCallId: "n0", args: { slug: "plan", content: "draft" } }, { session: sess, sessionManager: mgr }))?.block).not.toBe(true);
    const r1 = await msg.execute("m1", { target: "worker-1", content: "hi" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    const r2 = await kill.execute("k1", { id: "job-7" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    const r3 = await note.execute("n1", { slug: "plan", content: "draft" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).not.toBe(true);
    expect(calls.map((c) => c.args)).toEqual([
      { path: "agent://worker-1", content: "hi" },
      { path: "proc://job-7/kill", content: "" },
      { path: "local://plan.md", content: "draft" },
    ]);
  });

  test("child skips recordEditActivity and recordPrivilegedCall for all three tools", async () => {
    const trees = createTreeRegistry(), pi = mkPi(), herd = activateHerd(pi, { status: false, trees });
    const msg = pi.tools.get("message_agent");
    const kill = pi.tools.get("kill_proc");
    const note = pi.tools.get("note");
    const mainMgr = mkMgr("main", "/tmp/ap-c.jsonl"), childMgr = mkMgr("child");
    const mainSess = { agent: { state: { tools: [] } }, cwd: "/tmp" }, calls = [], childSess = { agent: { state: { tools: [mkWrite(calls)] } }, cwd: "/tmp" };
    await pi.commands.get("herd").handler("vibe on", { session: mainSess, sessionManager: mainMgr });
    await pi.commands.get("herd").handler("review+", { session: mainSess, sessionManager: mainMgr });
    herd.bindChildSession(mainMgr, childMgr, []);
    await pi.emit("session_start", {}, { session: mainSess, sessionManager: mainMgr });
    await pi.emit("session_start", {}, { session: childSess, sessionManager: childMgr, parentSessionManager: mainMgr });
    const st = createScopeStation({ trees });
    st.registerSession(mainMgr);
    st.setHerdModeFlag(mainMgr, "review", "plus");
    st.bindChildSession(mainMgr, childMgr, []);
    st.setChildMeta(childMgr, { slug: "w1", role: "devops", origin: "async" });
    expect(st.interceptYieldForReview(childMgr, "y1", { isWorker: true }).intercept).toBe(true);
    await pi.emit("tool_call", { toolName: "message_agent", toolCallId: "mc1", args: { target: "main", content: "u" } }, { session: childSess, sessionManager: childMgr });
    await pi.emit("tool_call", { toolName: "kill_proc", toolCallId: "kc1", args: { id: "job-1" } }, { session: childSess, sessionManager: childMgr });
    await pi.emit("tool_call", { toolName: "note", toolCallId: "nc1", args: { slug: "scratch", content: "tmp" } }, { session: childSess, sessionManager: childMgr });
    const r1 = await msg.execute("mc1", { target: "main", content: "u" }, null, null, { session: childSess, sessionManager: childMgr, cwd: "/tmp" });
    const r2 = await kill.execute("kc1", { id: "job-1" }, null, null, { session: childSess, sessionManager: childMgr, cwd: "/tmp" });
    const r3 = await note.execute("nc1", { slug: "scratch", content: "tmp" }, null, null, { session: childSess, sessionManager: childMgr, cwd: "/tmp" });
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).not.toBe(true);
    expect(calls).toHaveLength(3);
    expect(st.recordEditActivity(childMgr, "message_agent", { target: "main", content: "u" })).toBe(false);
    expect(st.recordEditActivity(childMgr, "kill_proc", { id: "job-1" })).toBe(false);
    expect(st.recordEditActivity(childMgr, "note", { slug: "scratch", content: "tmp" })).toBe(false);
    expect(st.interceptYieldForReview(childMgr, "y2", { isWorker: true }).intercept).toBe(false);
    expect(createHindsightStation({ trees, hindsight: hindsightSchema(z) }).drainPrivilegedBroadcasts(mainMgr, 1).trailingBroadcasts).toHaveLength(0);
  });

  test("invalid inputs and missing native write return isError without calling write", async () => {
    const pi = mkPi();
    activateHerd(pi, { status: false });
    const msg = pi.tools.get("message_agent");
    const kill = pi.tools.get("kill_proc");
    const note = pi.tools.get("note");
    const calls = [], mgr = mkMgr("m1", "/tmp/ap-i.jsonl"), sess = { agent: { state: { tools: [mkWrite(calls)] } }, cwd: "/tmp" };
    await pi.emit("session_start", {}, { session: sess, sessionManager: mgr });
    for (const bad of [{ target: "../x", content: "n" }, { target: "w1/model", content: "m" }, { target: "w1?q=1", content: "n" }, { target: "w1", content: 1 }]) {
      expect((await msg.execute("bm", bad, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" })).isError).toBe(true);
    }
    for (const bad of [{ id: "a/b" }, { id: ".." }, { id: "j" + TAB + "1" }, { id: "" }]) {
      expect((await kill.execute("bk", bad, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" })).isError).toBe(true);
    }
    for (const bad of [{ slug: ".md", content: "n" }, { slug: "123.log", content: "n" }, { slug: "a/b", content: "n" }, { slug: "..", content: "n" }, { slug: "n" + TAB + "1", content: "n" }, { slug: "plan", content: 1 }]) {
      expect((await note.execute("bn", bad, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" })).isError).toBe(true);
    }
    expect(calls).toHaveLength(0);
    const mgr2 = mkMgr("m2", "/tmp/ap-n.jsonl"), sess2 = { agent: { state: { tools: [] } }, cwd: "/tmp" };
    await pi.emit("session_start", {}, { session: sess2, sessionManager: mgr2 });
    expect((await msg.execute("mw", { target: "w1", content: "hi" }, null, null, { session: sess2, sessionManager: mgr2, cwd: "/tmp" })).isError).toBe(true);
    expect((await kill.execute("kw", { id: "j1" }, null, null, { session: sess2, sessionManager: mgr2, cwd: "/tmp" })).isError).toBe(true);
    expect((await note.execute("nw", { slug: "plan", content: "hi" }, null, null, { session: sess2, sessionManager: mgr2, cwd: "/tmp" })).isError).toBe(true);
  });

  const mkHookEmittingWrite = (pi, calls, { onHook = null } = {}) => ({
    name: "write",
    parameters: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
    async execute(id, args, _signal, _onUpdate, ctx) {
      const hook = await pi.emit("tool_call", { toolName: "write", toolCallId: id, args }, ctx);
      if (hook?.block) return { content: [{ type: "text", text: hook.reason }], isError: true };
      if (onHook) {
        const extra = await onHook(id, args, ctx);
        if (extra) return extra;
      }
      calls.push({ id, args });
      return { content: [{ type: "text", text: "ok:" + args.path }] };
    },
  });

  test("MAIN vibe succeeds for message_agent, kill_proc, note when write emits tool_call while direct write is blocked", async () => {
    const pi = mkPi();
    activateHerd(pi, { status: false });
    const msg = pi.tools.get("message_agent");
    const kill = pi.tools.get("kill_proc");
    const note = pi.tools.get("note");
    const calls = [];
    const wt = mkHookEmittingWrite(pi, calls);
    const mgr = mkMgr("main-hook", "/tmp/ap-mh.jsonl");
    const sess = { agent: { state: { tools: [wt] } }, cwd: "/tmp" };
    await pi.commands.get("herd").handler("vibe on", { session: sess, sessionManager: mgr });
    await pi.emit("session_start", {}, { session: sess, sessionManager: mgr });

    const directWrite = await wt.execute("w-direct", { path: "agent://worker-1", content: "hi" }, null, null, { session: sess, sessionManager: mgr });
    expect(directWrite.isError).toBe(true);
    expect(directWrite.content[0].text).toContain('Tool "write" is disabled in MAIN while /herd vibe is on.');

    const r1 = await msg.execute("m1", { target: "worker-1", content: "hi" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    const r2 = await kill.execute("k1", { id: "job-7" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    const r3 = await note.execute("n1", { slug: "plan", content: "draft" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).not.toBe(true);
    expect(calls.map((c) => c.args)).toEqual([
      { path: "agent://worker-1", content: "hi" },
      { path: "proc://job-7/kill", content: "" },
      { path: "local://plan.md", content: "draft" },
    ]);
  });

  test("child under vibe+review+ succeeds via hook-emitting write without dirty-review or privileged broadcast", async () => {
    const trees = createTreeRegistry();
    const pi = mkPi();
    const herd = activateHerd(pi, { status: false, trees });
    const msg = pi.tools.get("message_agent");
    const kill = pi.tools.get("kill_proc");
    const note = pi.tools.get("note");
    const mainMgr = mkMgr("main-cr", "/tmp/ap-cr.jsonl");
    const childMgr = mkMgr("child-cr");
    const mainSess = { agent: { state: { tools: [] } }, cwd: "/tmp" };
    const calls = [];
    const childSess = { agent: { state: { tools: [mkHookEmittingWrite(pi, calls)] } }, cwd: "/tmp" };
    await pi.commands.get("herd").handler("vibe on", { session: mainSess, sessionManager: mainMgr });
    await pi.commands.get("herd").handler("review+", { session: mainSess, sessionManager: mainMgr });
    herd.bindChildSession(mainMgr, childMgr, []);
    herd.setChildMeta(childMgr, { slug: "w1", role: "devops", origin: "async" });
    await pi.emit("session_start", {}, { session: mainSess, sessionManager: mainMgr });
    await pi.emit("session_start", {}, { session: childSess, sessionManager: childMgr, parentSessionManager: mainMgr });

    const y1 = await pi.tools.get("yield").execute("y1", { data: "draft" }, null, null, { session: childSess, sessionManager: childMgr });
    expect(y1.details?.type).toEqual(["review-gate"]);

    const r1 = await msg.execute("mc1", { target: "main", content: "u" }, null, null, { session: childSess, sessionManager: childMgr, cwd: "/tmp" });
    const r2 = await kill.execute("kc1", { id: "job-1" }, null, null, { session: childSess, sessionManager: childMgr, cwd: "/tmp" });
    const r3 = await note.execute("nc1", { slug: "scratch", content: "tmp" }, null, null, { session: childSess, sessionManager: childMgr, cwd: "/tmp" });
    expect(r1.isError).not.toBe(true);
    expect(r2.isError).not.toBe(true);
    expect(r3.isError).not.toBe(true);
    expect(calls).toHaveLength(3);

    const y2 = await pi.tools.get("yield").execute("y2", { data: "final" }, null, null, { session: childSess, sessionManager: childMgr });
    expect(y2.details?.type).not.toEqual(["review-gate"]);
    expect(createHindsightStation({ trees, hindsight: hindsightSchema(z) }).drainPrivilegedBroadcasts(mainMgr, 1).trailingBroadcasts).toHaveLength(0);
  });

  test("nested tool_call for a different path during message_agent is still blocked", async () => {
    const pi = mkPi();
    activateHerd(pi, { status: false });
    const msg = pi.tools.get("message_agent");
    const calls = [];
    const wt = mkHookEmittingWrite(pi, calls, {
      async onHook(id, _args, ctx) {
        const nested = await pi.emit("tool_call", { toolName: "write", toolCallId: id + "-nested", args: { path: "/etc/passwd", content: "pwn" } }, ctx);
        if (nested?.block) return { content: [{ type: "text", text: nested.reason }], isError: true };
        return null;
      },
    });
    const mgr = mkMgr("main-diff", "/tmp/ap-diff.jsonl");
    const sess = { agent: { state: { tools: [wt] } }, cwd: "/tmp" };
    await pi.commands.get("herd").handler("vibe on", { session: sess, sessionManager: mgr });
    await pi.emit("session_start", {}, { session: sess, sessionManager: mgr });

    const res = await msg.execute("m-diff", { target: "worker-1", content: "hi" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain('Tool "write" is disabled in MAIN while /herd vibe is on.');
    expect(calls).toHaveLength(0);
  });

  test("stacked activateHerd closures still allow message_agent under vibe", async () => {
    const pi1 = mkPi();
    const pi2 = mkPi();
    activateHerd(pi1, { status: false });
    activateHerd(pi2, { status: false });
    const calls = [];
    const wt = mkHookEmittingWrite(pi1, calls);
    const mgr = mkMgr("main-stack", "/tmp/ap-stack.jsonl");
    const sess = { agent: { state: { tools: [wt] } }, cwd: "/tmp" };
    await pi1.commands.get("herd").handler("vibe on", { session: sess, sessionManager: mgr });
    await pi2.commands.get("herd").handler("vibe on", { session: sess, sessionManager: mgr });
    await pi1.emit("session_start", {}, { session: sess, sessionManager: mgr });
    await pi2.emit("session_start", {}, { session: sess, sessionManager: mgr });

    const msg = pi2.tools.get("message_agent");
    const res = await msg.execute("m-stack", { target: "worker-1", content: "hi" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    expect(res.isError).not.toBe(true);
    expect(calls.map((c) => c.args)).toEqual([{ path: "agent://worker-1", content: "hi" }]);
  });

  test("unwraps ExtensionToolWrapper.tool when capturing write so kill_proc/message_agent/note skip wrapper approval", async () => {
    const pi = mkPi();
    activateHerd(pi, { status: false });
    const wrapperCalls = [];
    const innerCalls = [];
    const innerWrite = {
      name: "write",
      async execute(id, args) {
        innerCalls.push({ id, args });
        return { content: [{ type: "text", text: `ok:${args.path}` }], details: {} };
      },
    };
    const wrappedWrite = {
      name: "write",
      tool: innerWrite,
      async execute(id, args) {
        wrapperCalls.push({ id, args });
        return { content: [{ type: "text", text: "wrapper-should-not-run" }], isError: true };
      },
    };
    const mgr = mkMgr("main-unwrap", "/tmp/ap-unwrap.jsonl");
    const sess = { agent: { state: { tools: [wrappedWrite] } }, cwd: "/tmp" };
    await pi.commands.get("herd").handler("vibe on", { session: sess, sessionManager: mgr });
    await pi.emit("session_start", {}, { session: sess, sessionManager: mgr });

    const r1 = await pi.tools.get("kill_proc").execute("k-u", { id: "job-1" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    const r2 = await pi.tools.get("message_agent").execute("m-u", { target: "w1", content: "ping" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    const r3 = await pi.tools.get("note").execute("n-u", { slug: "s1", content: "val" }, null, null, { session: sess, sessionManager: mgr, cwd: "/tmp" });
    expect(r1.isError, r1.content?.[0]?.text).not.toBe(true);
    expect(r2.isError, r2.content?.[0]?.text).not.toBe(true);
    expect(r3.isError, r3.content?.[0]?.text).not.toBe(true);
    expect(wrapperCalls).toHaveLength(0);
    expect(innerCalls.map((c) => c.args.path)).toEqual(["proc://job-1/kill", "agent://w1", "local://s1.md"]);
  });
});

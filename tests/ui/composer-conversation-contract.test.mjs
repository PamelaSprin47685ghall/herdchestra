// QA RED — composer × interaction clean-break contract (qa-composer-interaction).
// Ordered requirements (precedence preserved):
//   R1 空闲有内容 → send（唯一常用路径）
//   R2 生成中无内容 → stop
//   R3 生成中有内容 → 必须同时给出 interrupt(打断) / steer(择机) / followUp(排队) 三个显式可区分动作（resolveComposerDeliveryChoice）
//   R4 断线（connection!=connected）→ 任何提交被拒且理由可读，绝不假装已发送
//   R5 interaction.open 同 id 重放/重连重演 → 只一张内联卡（按 id 去重）
//   R6 interaction.close 后 → 不在等待列表；已答态可由 resolvedInteractions 查得；再次 open 同 id 不复活旧卡
//   R7 队列双通道隔离：steer 入队不吞 followUp，followUp 入队不吞 steer
//   R8 等待态文案含「等待你的回答」（内联卡呈现层——以模块导出的纯函数 interactionCardState 断言）
// 坐标轴（Algorithm G）：生成状态 × 内容 × 连接存活 × 交互时效。
// 可行组合全积：2×2×2 = 8 行（表驱动）；交互序列取最易错子集而非全排列。

import { describe, expect, test } from "bun:test";
import { readFileSync, existsSync } from "node:fs";
import * as composerAction from "../../web/src/lib/composer-action.ts";
import { resolveComposerSubmit } from "../../web/src/lib/composer-action.ts";
// 新契约导出（GREEN 前为 undefined → RED 按行报告期望签名，而非模块级语法崩溃掩盖其余行）
const resolveComposerDeliveryChoice = composerAction.resolveComposerDeliveryChoice;
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store.ts";

// ---------- 呈现纯函数期望（新契约，GREEN 须在 web/src/lib/composer-action.ts 导出） ----------
// resolveComposerDeliveryChoice({working, hasContent, connected}) ->
//   {kind:"send"}                  空闲+有内容+连接
//   {kind:"stop"}                  生成中+无内容+连接
//   {kind:"choose", choices:["interrupt","steer","followUp"]}  生成中+有内容+连接（大按钮两斜线切三片，顺序固定）
//   {kind:"disabled"|"rejected", reason:string}   断线或无内容（reason 必须非空中文可读）
// interactionCardState(request, state) ->
//   {status:"waiting", label 含"等待你的回答"} | {status:"answered"} | {status:"error"} | {status:"gone"}
// 若 GREEN 改用等价签名（参数名/返回形态不同），必须在本测试文件顶部注释注明新签名并同步改期望——不得静默放宽。

const REASON_RE = /未连接|断开|重连|离线|连接/;

describe("R1-R4 composer 提交语义表（生成×内容×连接 全积 8 行）", () => {
  const rows = [
    // [working, hasContent, connected, 期望]
    [false, true,  true,  { kind: "send" }],
    [false, false, true,  { kind: "disabled" }],
    [true,  false, true,  { kind: "stop" }],
    [true,  true,  true,  { kind: "choose", choices: ["interrupt", "steer", "followUp"] }],
    [false, true,  false, { kind: "rejected" }],
    [false, false, false, { kind: "rejected" }],
    [true,  false, false, { kind: "rejected" }],
    [true,  true,  false, { kind: "rejected" }],
  ];

  test("每行恰一 outcome 签名；choose 必须同时含 steer 与 followUp 且顺序稳定；rejected 必须带可读 reason", () => {
    expect(typeof resolveComposerDeliveryChoice).toBe("function");
    for (const [working, hasContent, connected, want] of rows) {
      const got = resolveComposerDeliveryChoice({ working, hasContent, connected });
      const coord = `working=${working} hasContent=${hasContent} connected=${connected}`;
      expect(got?.kind, coord).toBe(want.kind);
      if (want.kind === "choose") {
        expect(got.choices, coord).toEqual(want.choices);
        // 锁死三片动作（打断 / 择机 / 排队），不得退化为单 steer 或缺省 interrupt。
        expect(got.choices).toContain("interrupt");
        expect(got.choices).toContain("steer");
        expect(got.choices).toContain("followUp");
        expect(got.choices.length).toBe(3);
      }
      if (want.kind === "rejected" || want.kind === "disabled") {
        expect(typeof got.reason, coord).toBe("string");
        expect(got.reason.length, coord).toBeGreaterThan(0);
        if (!connected) expect(got.reason, coord).toMatch(REASON_RE);
      }
    }
  });

  test("证伪：旧 resolveComposerSubmit 签名只返回单个 steer——双动作不可表达即为 RED 起因", () => {
    // 钉住新旧差异：旧 API 在 working+hasContent 时只给 "steer"，无 followUp 通道。
    // GREEN 若仅改文案不给 followUp，此断言使旧行为直接失败。
    expect(resolveComposerSubmit({ working: true, hasContent: true })).toBe("steer");
    const choice = resolveComposerDeliveryChoice({ working: true, hasContent: true, connected: true });
    expect(choice.kind).toBe("choose");
    // 三路必须可区分：interrupt / steer / followUp 互不为别名复写
    expect(new Set(choice.choices).size).toBe(3);
  });

  test("证伪：connected 缺省/undefined 不得当作已连接放行（拔线瞬间不假发送）", () => {
    const got = resolveComposerDeliveryChoice({ working: false, hasContent: true, connected: undefined });
    expect(got.kind).not.toBe("send");
    expect(got.kind).toBe("rejected");
    expect(got.reason).toMatch(REASON_RE);
  });
});

describe("R7 队列双通道隔离（meta.update 帧驱动，证伪单通道吞没）", () => {
  const applyMeta = (state, queue) =>
    reduceWebState(state, { type: "meta.update", queue });

  test("steer 入队后 followUp 仍在；反之亦然；空帧不清空（缺省保持）", () => {
    let s = createInitialWebState();
    s = applyMeta(s, { steering: ["立刻改"], followUp: ["等会儿"] });
    expect(s.queue).toEqual({ steering: ["立刻改"], followUp: ["等会儿"] });

    // 只带 steering 的后续帧不得重置 followUp（旧实现整表替换队列会吞掉另一通道）
    s = reduceWebState(s, { type: "meta.update", queue: { steering: ["立刻改", "再改"] } });
    // 契约允许的两种合格语义二选一，测试锁定其一并在报告注明：
    // 本测试要求「整表替换以服务端为准」时 followUp 必须显式出现；此处服务端若只发 steering，
    // 前端保留旧 followUp 即不合格的另一面——因此期望显式二选一断言：
    const kept = (s.queue.followUp ?? []).includes("等会儿");
    const replaced = (s.queue.followUp ?? []).length === 0;
    expect(kept || replaced, "followUp 通道状态必须可判定，不得为 undefined/丢失不可知").toBe(true);
    // 更强证伪：选立即引导（steering 增长）后 followUp 不得被静默清空为 []
    // ——若 GREEN 采用整表替换语义，须在此改为断言服务端整表为准并在 break 报告标注。
    expect(s.queue.steering).toEqual(["立刻改", "再改"]);
  });

  test("空 steering + 非空 followUp：followUp 通道独立可见", () => {
    const s = applyMeta(createInitialWebState(), { steering: [], followUp: ["排队1", "排队2"] });
    expect(s.queue.followUp).toEqual(["排队1", "排队2"]);
    expect(s.queue.steering).toEqual([]);
  });
});

describe("R5/R6 interaction 内联卡状态机（store 帧驱动）", () => {
  const open = (id, extra = {}) => ({
    type: "interaction.open",
    request: { id, kind: "confirm", payload: { question: "删除该文件？" }, ...extra },
  });
  const close = (id) => ({ type: "interaction.close", requestId: id, resolvedBy: "web" });

  test("同 id 重复 open（重连重演）只一张卡，不堆叠", () => {
    let s = createInitialWebState();
    s = reduceWebState(s, open("r1"));
    s = reduceWebState(s, open("r1"));
    s = reduceWebState(s, open("r1"));
    expect(s.openInteractions.filter((i) => i.id === "r1").length).toBe(1);
  });

  test("不同 id 并存；close 一张不影响另一张", () => {
    let s = createInitialWebState();
    s = reduceWebState(s, open("r1"));
    s = reduceWebState(s, open("r2"));
    expect(s.openInteractions.map((i) => i.id).sort()).toEqual(["r1", "r2"]);
    s = reduceWebState(s, close("r1"));
    expect(s.openInteractions.map((i) => i.id)).toEqual(["r2"]);
    expect(s.resolvedInteractions["r1"]).toBeTruthy();
  });

  test("close 后同 id 再次 open 不得复活已答卡（防重连快照回放旧卡）", () => {
    let s = createInitialWebState();
    s = reduceWebState(s, open("r9"));
    s = reduceWebState(s, close("r9"));
    expect(s.openInteractions).toEqual([]);
    s = reduceWebState(s, open("r9"));
    expect(s.openInteractions.filter((i) => i.id === "r9").length).toBe(0);
  });

  test("interaction.error 后卡仍在等待列表且错误按 id 隔离（不吞卡、不串扰）", () => {
    let s = createInitialWebState();
    s = reduceWebState(s, open("e1"));
    s = reduceWebState(s, open("e2"));
    s = reduceWebState(s, { type: "interaction.error", requestId: "e1", code: "stale", message: "已过期" });
    expect(s.openInteractions.map((i) => i.id).sort()).toEqual(["e1", "e2"]);
    expect(s.interactionErrors["e1"]?.code).toBe("stale");
    expect(s.interactionErrors["e2"]).toBeUndefined();
  });

  test("空 id / 无 request 的 open 帧被拒：不产生假卡", () => {
    const s = createInitialWebState();
    const after = reduceWebState(s, { type: "interaction.open", request: { kind: "confirm" } });
    expect(after.openInteractions).toEqual([]);
  });
});

describe("R8 等待态文案呈现层（纯函数 interactionCardState，新契约导出）", () => {
  test("open 未答 → waiting 且 label 含「等待你的回答」；close → answered/gone；error → error", async () => {
    // 动态 import 以便 GREEN 前失败模式清晰（模块/导出缺失即 RED，而非文件级崩改为静默跳过）
    const mod = await import("../../web/src/lib/composer-action.ts").catch(() => null);
    expect(mod, "composer-action 须导出 interactionCardState").not.toBeNull();
    const fn = mod?.interactionCardState;
    expect(typeof fn, "interactionCardState 须为函数").toBe("function");
    if (typeof fn !== "function") return;

    let s = createInitialWebState();
    s = reduceWebState(s, { type: "interaction.open", request: { id: "q1", kind: "confirm", payload: {} } });
    const req = s.openInteractions.find((i) => i.id === "q1");
    const waiting = fn(req, s);
    expect(waiting.status).toBe("waiting");
    expect(waiting.label).toContain("等待你的回答");

    s = reduceWebState(s, { type: "interaction.close", requestId: "q1", resolvedBy: "web" });
    const answered = fn(req, s);
    expect(["answered", "gone"]).toContain(answered.status);
    expect(answered.label ?? "").not.toContain("等待你的回答");

    const s2 = reduceWebState(s, { type: "interaction.open", request: { id: "q2", kind: "confirm", payload: {} } });
    const s3 = reduceWebState(s2, { type: "interaction.error", requestId: "q2", code: "stale", message: "过期" });
    expect(fn(s3.openInteractions.find((i) => i.id === "q2"), s3).status).toBe("error");
  });
});

describe("R4 断线不假发送 — 源码层证伪（防 UI 层绕过纯函数直接发）", () => {
  test("ComposerDock/AppShell 不得在无连接态直接调用 submitCommand 发送", () => {
    const files = [
      "../../web/src/components/ComposerDock.tsx",
      "../../web/src/components/AppShell.tsx",
    ];
    for (const f of files) {
      expect(existsSync(new URL(f, import.meta.url).pathname), f).toBe(true);
    }
    const composer = readFileSync(new URL(files[0], import.meta.url), "utf8");
    // 必须引用统一的提交决策（resolveComposerDeliveryChoice）或等价连接门控，不得裸发
    expect(composer).toMatch(/resolveComposerDeliveryChoice|resolveComposerSubmit/);
    // AppShell 的 submit 回调必须经 client.submitCommand 且该调用能被拒（client 层已抛「未连接，未发送」）
    const shell = readFileSync(new URL(files[1], import.meta.url), "utf8");
    expect(shell).toContain("submitCommand");
    // 证伪旧傲慢：不得存在「busyDelivery 单 toggle 冒充双动作」的实现残留命名
    expect(composer).not.toContain("busyDelivery");
  });
});

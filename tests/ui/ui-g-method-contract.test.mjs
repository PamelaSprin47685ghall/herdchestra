// QA RED — Algorithm G 碰撞维度契约（qa-uialgorithmgqa）。
// 有序需求（保持先后次序）：
//   R1 连接五态不得坍缩：connecting 绝不报红、绝不谎称「已断开」；connected 无提示；offline 报红且明示未发送
//   R2 提交回执三态须分清：未发送可重试（not_sent）≠ 结果未知须先核对（unconfirmed）≠ 明确拒绝（rejected），且不裸露内部码
//   R3 忙碌占位符须与三片按钮（打断/择机/排队）对齐，不出现过时称呼；不支持附件时不宣称支持粘贴/拖放
//   R4 会话归属隔离：当前会话的告警态不得染到非当前行，行内不得出现英文 "live"；模式徽标不泄漏裸状态枚举
//   R5 检查目标须命中：点名路径未命中时不许静默回退到首项冒充；点名子代理须被面板选中记录
//   R6 内部术语不出门：TUI 镜像、双端先答者胜、审批缓存等词不得残留在用户可见组件源码
// 坐标轴（Algorithm G）：Connection(5) × 提交回执(3) × 生成状态(2) × 附件能力(2) × 会话归属(2) × 目标命中(3)。
// 约束：unauthorized 不进 Composer（只验提示/色调）；无独立快照的非当前会话不得借当前会话状态。
// 签名容忍：GREEN 若用等价调用形态（位置参数 vs 对象参数、kind vs category），下方探针接受等价形态，
// 但可观测断言（色调、分类、文案、选中目标）不放宽；探针选定形态后行为必须五态自洽。

import { describe, expect, test, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import * as composerAction from "../../web/src/lib/composer-action.ts";
import * as changesLib from "../../web/src/lib/changes.ts";
import { resolveComposerTone } from "../../web/src/lib/botanical-tone.ts";

let shellView = {};
beforeAll(async () => {
	try {
		shellView = await import("../../web/src/lib/shell-view.ts");
	} catch {
		shellView = {};
	}
});

// ---------- 形态探针工具 ----------

function emptyish(v) {
	return v === null || v === undefined || v === "";
}

function asText(v) {
	if (typeof v === "string") return v;
	if (v && typeof v === "object") {
		for (const k of ["message", "reason", "text", "label", "title", "notice"]) {
			if (typeof v[k] === "string" && v[k] !== "") return v[k];
		}
	}
	return "";
}

function pickForm(fn, cases, builders, checker) {
	let first = null;
	for (const build of builders) {
		const results = cases.map((c) => {
			try {
				return fn(...build(c));
			} catch {
				return undefined;
			}
		});
		if (first === null) first = results;
		if (checker(results)) return results;
	}
	return first;
}

const CONNECTIONS = ["connecting", "connected", "reconnecting", "offline", "unauthorized"];

// ---------- R1 连接五态 × 提示 ----------

describe("R1 describeConnectionNotice 五态", () => {
	const fn = composerAction.describeConnectionNotice;
	const builders = [
		(st) => [st],
		(st) => [{ connection: st, connected: st === "connected" }],
		(st) => [{ state: st, connected: st === "connected" }],
	];
	const results = pickForm(fn, CONNECTIONS, builders, (rs) => {
		const m = Object.fromEntries(CONNECTIONS.map((s, i) => [s, rs[i]]));
		return (
			emptyish(m.connected) &&
			!asText(m.connecting).includes("已断开") &&
			/未发送|没有发送|无法发送|发送失败/.test(asText(m.offline))
		);
	});
	const by = Object.fromEntries(CONNECTIONS.map((s, i) => [s, results[i]]));

	test("导出存在", () => {
		expect(typeof fn).toBe("function");
	});
	test("connected 返回 null（无提示）", () => {
		expect(emptyish(by.connected)).toBe(true);
	});
	test("connecting 绝不谎称已断开", () => {
		expect(asText(by.connecting)).not.toContain("已断开");
	});
	test("offline 明示消息未发送", () => {
		expect(asText(by.offline)).toMatch(/未发送|没有发送|无法发送|发送失败/);
	});
	test("reconnecting 提示重连中", () => {
		expect(asText(by.reconnecting)).toMatch(/重连|重试|恢复/);
	});
	test("unauthorized 提示授权/登录问题", () => {
		expect(asText(by.unauthorized)).toMatch(/授权|登录|权限/);
	});
});

describe("R1 resolveComposerTone 五态", () => {
	const builders = [
		(st) => [
			{
				connection: st,
				connected: st === "connected",
				disabled: false,
				busy: false,
				hasPendingInteraction: false,
				hasQueue: false,
				hasError: false,
			},
		],
		(st) => [st],
	];
	const results = pickForm(resolveComposerTone, CONNECTIONS, builders, (rs) => {
		const m = Object.fromEntries(CONNECTIONS.map((s, i) => [s, rs[i]]));
		return m.connecting !== "red" && m.reconnecting !== "red" && m.offline === "red" && m.connected !== "red";
	});
	const by = Object.fromEntries(CONNECTIONS.map((s, i) => [s, results[i]]));

	test("connecting 绝不报红", () => {
		expect(by.connecting).not.toBe("red");
	});
	test("reconnecting 绝不报红", () => {
		expect(by.reconnecting).not.toBe("red");
	});
	test("connected 不报红", () => {
		expect(by.connected).not.toBe("red");
	});
	test("offline 报红", () => {
		expect(by.offline).toBe("red");
	});
});

// ---------- R2 提交回执三态 ----------

describe("R2 describeSubmitError 分类", () => {
	const fn = composerAction.describeSubmitError;
	const builders = [
		(raw) => [raw],
		(raw) => [{ code: raw, message: raw }],
		(raw) => [{ message: raw }],
		(raw) => [{ error: raw }],
	];
	function categoryOf(res) {
		const raw =
			res && typeof res === "object"
				? String(res.kind ?? res.category ?? res.status ?? res.type ?? "")
				: "";
		const c = raw.toLowerCase().replace(/-/g, "_");
		if (/(unsent|not_sent|notsent|未发送)/.test(c)) return "not_sent";
		if (/(unconfirm|unknown|结果未知)/.test(c)) return "unconfirmed";
		if (c !== "") return "rejected";
		// 无结构化分类时从文案推断
		const t = asText(res);
		if (/结果未知|须先核对|请先核对|无法确认/.test(t)) return "unconfirmed";
		if (/未发送|没有发送|未送出/.test(t)) return "not_sent";
		return "";
	}
	const cases = [
		["submission_unconfirmed", "unconfirmed"],
		["连接断开，提交结果未知", "unconfirmed"],
		["提交超时，结果未知", "unconfirmed"],
		["未连接，未发送", "not_sent"],
		["服务器拒绝了这次提交", "rejected"],
	];
	const results = pickForm(fn, cases.map((c) => c[0]), builders, (rs) =>
		cases.every((c, i) => categoryOf(rs[i]) === c[1]),
	);
	const byRaw = Object.fromEntries(cases.map((c, i) => [c[0], results[i]]));

	test("导出存在", () => {
		expect(typeof fn).toBe("function");
	});
	for (const [raw, expected] of cases) {
		test(`「${raw}」→ ${expected}`, () => {
			expect(categoryOf(byRaw[raw])).toBe(expected);
		});
	}
	test("结果未知文案提示先核对且不裸露 submission_unconfirmed", () => {
		const t = asText(byRaw["submission_unconfirmed"]);
		expect(t).toMatch(/核对|确认|未知/);
		expect(t).not.toContain("submission_unconfirmed");
	});
	test("未发送文案明示未发送", () => {
		expect(asText(byRaw["未连接，未发送"])).toMatch(/未发送|没有发送|未送出/);
	});
	test("拒绝文案含中文可读信息", () => {
		expect(asText(byRaw["服务器拒绝了这次提交"])).toMatch(/[一-鿿]/);
	});
});

// ---------- R3 忙碌占位符 × 附件能力 ----------

describe("R3 resolveComposerPlaceholder", () => {
	const fn = composerAction.resolveComposerPlaceholder;
	const superset = (inp) => ({
		working: inp.working,
		busy: inp.working,
		isWorking: inp.working,
		running: inp.working,
		canAttachments: inp.canAttachments,
		connection: inp.connection,
		connected: inp.connection === "connected",
	});
	const cases = [
		{ working: true, canAttachments: true, connection: "connected" },
		{ working: true, canAttachments: false, connection: "connected" },
		{ working: false, canAttachments: true, connection: "connected" },
		{ working: false, canAttachments: false, connection: "connected" },
		{ working: false, canAttachments: true, connection: "connecting" },
	];
	const builders = [
		(inp) => [superset(inp)],
		(inp) => [inp.working, inp.canAttachments, inp.connection],
		(inp) => [{ ...inp, connected: inp.connection === "connected" }],
	];
	const results = pickForm(fn, cases, builders, (rs) => {
		const busy = asText(rs[0]);
		const idleNoAttach = asText(rs[3]);
		return (
			busy.includes("打断") &&
			busy.includes("择机") &&
			busy.includes("排队") &&
			!busy.includes("立即引导") &&
			!/支持粘贴|可粘贴|拖放文件/.test(idleNoAttach)
		);
	});
	const textAt = (i) => asText(results[i]);

	test("导出存在", () => {
		expect(typeof fn).toBe("function");
	});
	test("忙碌占位符对应打断/择机/排队三片", () => {
		const t = textAt(0);
		expect(t).toContain("打断");
		expect(t).toContain("择机");
		expect(t).toContain("排队");
	});
	test("忙碌占位符不出现「立即引导」", () => {
		expect(textAt(0)).not.toContain("立即引导");
		expect(textAt(1)).not.toContain("立即引导");
	});
	test("不支持附件时不宣称支持粘贴/拖放", () => {
		expect(textAt(3)).not.toMatch(/支持粘贴|可粘贴|拖放文件/);
		expect(textAt(1)).not.toMatch(/支持粘贴|可粘贴|拖放文件/);
	});
	test("空闲支持附件时可提示粘贴/拖放", () => {
		expect(textAt(2)).toMatch(/粘贴|附件|拖放|拖拽/);
	});
});

// ---------- R4 外壳与侧栏归属隔离 ----------

describe("R4 shell-view 侧栏行归属隔离", () => {
	function probe() {
		const fn = shellView.resolveSidebarRowState;
		if (typeof fn !== "function") return { inactive: undefined, active: undefined };
		const builders = [
			(warn, isActive) => [
				{
					isActive,
					isLive: true,
					isStarting: false,
					connection: "connected",
					hasPendingInteraction: warn,
					hasError: warn,
					hasFailedSubagent: warn,
					activeHasPendingInteraction: warn,
					activeHasError: warn,
					activeHasFailedSubagent: warn,
					pendingInteraction: warn,
					failedSubagent: warn,
				},
			],
			(warn, isActive) => [
				{ isActive, isLive: true, isStarting: false },
				{
					hasPendingInteraction: warn,
					hasError: warn,
					hasFailedSubagent: warn,
					activeHasPendingInteraction: warn,
					activeHasError: warn,
					activeHasFailedSubagent: warn,
				},
			],
		];
		const callPair = (build) => {
			const run = (isActive) => {
				try {
					return fn(...build(true, isActive));
				} catch {
					return undefined;
				}
			};
			return { inactive: run(false), active: run(true) };
		};
		const toneOf = (res) =>
			res && typeof res === "object"
				? String(res.tone ?? res.statusTone ?? res.color ?? res.status ?? "")
				: "";
		const labelOf = (res) => asText(res);
		for (const build of builders) {
			const pair = callPair(build);
			const inactiveWarns =
				!["orange", "red"].includes(toneOf(pair.inactive)) &&
				!/(等待你的回答|子代理失败|提交失败)/.test(labelOf(pair.inactive));
			const activeWarns =
				["orange", "red"].includes(toneOf(pair.active)) || /等待|失败|错误/.test(labelOf(pair.active));
			if (inactiveWarns && activeWarns) return pair;
		}
		return callPair(builders[0]);
	}

	test("导出存在", () => {
		expect(typeof shellView.resolveSidebarRowState).toBe("function");
	});
	test("非当前会话不继承当前会话的等待/失败/错误告警", () => {
		const { inactive } = probe();
		const tone =
			inactive && typeof inactive === "object"
				? String(inactive.tone ?? inactive.statusTone ?? inactive.color ?? inactive.status ?? "")
				: "";
		if (tone !== "") expect(["orange", "red"]).not.toContain(tone);
		expect(asText(inactive)).not.toMatch(/等待你的回答|子代理失败|提交失败/);
	});
	test("当前会话告警态与非当前行可区分（对照组）", () => {
		const { inactive, active } = probe();
		const toneOf = (r) =>
			r && typeof r === "object" ? String(r.tone ?? r.statusTone ?? r.color ?? r.status ?? "") : "";
		const activeWarns =
			["orange", "red"].includes(toneOf(active)) || /等待|失败|错误/.test(asText(active));
		const inactiveWarns =
			["orange", "red"].includes(toneOf(inactive)) || /等待你的回答|子代理失败/.test(asText(inactive));
		expect(activeWarns).toBe(true);
		expect(inactiveWarns).toBe(false);
	});
	test("行状态绝不输出英文 live", () => {
		const { inactive, active } = probe();
		for (const res of [inactive, active]) {
			expect(JSON.stringify(res ?? "")).not.toMatch(/(^|[^A-Za-z])live([^A-Za-z]|$)/);
		}
	});
});

describe("R4 formatModeBadge 不泄漏裸枚举", () => {
	const rawEnum = /(^|[^A-Za-z])(active|paused|inactive|running|completed|pending|failed)([^A-Za-z]|$)/i;
	function probeBadge(mode, status) {
		const fn = shellView.formatModeBadge;
		if (typeof fn !== "function") return undefined;
		const builders = [
			() => [mode, status],
			() => [{ mode, status }],
			() => [{ kind: mode, status }],
			() => [{ mode, state: status }],
		];
		for (const b of builders) {
			try {
				const r = fn(...b());
				if (!emptyish(asText(r)) || emptyish(r)) {
					if (status === "active" && !emptyish(asText(r))) return r;
					if (status !== "active") return r;
				}
				if (status === "active" && !emptyish(r) && typeof r !== "object") return r;
			} catch {
				// 试下一种形态
			}
		}
		try {
			return fn(mode, status);
		} catch {
			return undefined;
		}
	}

	test("导出存在", () => {
		expect(typeof shellView.formatModeBadge).toBe("function");
	});
	for (const mode of ["goal", "loop", "plan"]) {
		test(`${mode} active 显示徽标且无裸枚举`, () => {
			const t = asText(probeBadge(mode, "active"));
			expect(t).not.toBe("");
			expect(t).not.toMatch(rawEnum);
		});
		test(`${mode} paused 无裸枚举泄漏`, () => {
			const r = probeBadge(mode, "paused");
			expect(asText(r)).not.toMatch(rawEnum);
		});
		test(`${mode} inactive 不显示裸枚举`, () => {
			const r = probeBadge(mode, "inactive");
			expect(asText(r)).not.toMatch(rawEnum);
		});
	}
});

describe("R4 formatContextTooltip", () => {
	const fullUsage = {
		percent: 42,
		tokens: 42000,
		input: 12000,
		output: 3000,
		cacheRead: 2000,
		cacheWrite: 1000,
		contextWindow: 128000,
		cost: 0.42,
	};
	function probeTooltip(usage) {
		const fn = shellView.formatContextTooltip;
		if (typeof fn !== "function") return undefined;
		for (const args of [[usage], [{ usage }]]) {
			try {
				const r = fn(...args);
				if (usage === null && (emptyish(r) || !emptyish(asText(r)))) return r;
				if (usage !== null && !emptyish(asText(r))) return r;
			} catch {
				// 试下一种形态
			}
		}
		try {
			return fn(usage);
		} catch {
			return undefined;
		}
	}

	test("导出存在", () => {
		expect(typeof shellView.formatContextTooltip).toBe("function");
	});
	test("null 用量不伪造 0%", () => {
		const r = probeTooltip(null);
		const t = asText(r);
		expect(t).not.toContain("0%");
		if (!emptyish(r)) expect(t).toMatch(/暂无|暂未|未知|不可用|暂不可用|—|--/);
	});
	test("完整分项用量展示百分比与分项", () => {
		const t = asText(probeTooltip(fullUsage));
		expect(t).toContain("42%");
		expect(t.length).toBeGreaterThan("上下文已用 42%".length);
		expect(t).toMatch(/输入|input/i);
		expect(t).toMatch(/输出|output/i);
		expect(t).toMatch(/缓存|cache/i);
		expect(t).toMatch(/窗口|上限|window|128,000/i);
	});
});

describe("R4 describeClientError", () => {
	function probe(code) {
		const fn = shellView.describeClientError;
		if (typeof fn !== "function") return undefined;
		for (const args of [[code], [{ code }], [{ code, message: code }]]) {
			try {
				const r = fn(...args);
				if (!emptyish(asText(r))) return r;
			} catch {
				// 试下一种形态
			}
		}
		try {
			return fn(code);
		} catch {
			return undefined;
		}
	}

	test("导出存在", () => {
		expect(typeof shellView.describeClientError).toBe("function");
	});
	test("已知错误码返回中文可读说明而非裸码", () => {
		const t = asText(probe("selection_superseded"));
		expect(t).not.toBe("");
		expect(t).not.toBe("selection_superseded");
		expect(t).toMatch(/[一-鿿]/);
	});
});

// ---------- R5 改动面板目标选择 ----------

describe("R5 resolveArtifactSelection", () => {
	const fn = changesLib.resolveArtifactSelection;
	const changed = [
		{ path: "a.ts", kind: "edit" },
		{ path: "b.ts", kind: "edit" },
	];
	const builders = [
		(sel) => [changed, sel],
		(sel) => [{ artifacts: changed, selectedPath: sel }],
		(sel) => [{ changed, selectedPath: sel }],
		(sel) => [changed, { selectedPath: sel }],
	];
	function unpack(res) {
		if (res && typeof res === "object" && !Array.isArray(res)) {
			const item = res.artifact ?? res.selected ?? res.item ?? res.value ?? null;
			const missing = res.missingRequestedPath ?? res.missing ?? res.notFound ?? undefined;
			return { item, missing };
		}
		return { item: res ?? null, missing: undefined };
	}
	const pick = pickForm(
		fn,
		["b.ts", "missing.ts", null],
		builders,
		(rs) => {
			const hit = unpack(rs[0]);
			const miss = unpack(rs[1]);
			const none = unpack(rs[2]);
			return (
				hit.item?.path === "b.ts" &&
				(miss.item == null || miss.missing === true) &&
				miss.item?.path !== "a.ts" &&
				none.item?.path === "a.ts"
			);
		},
	);
	const hit = unpack(pick[0]);
	const miss = unpack(pick[1]);
	const none = unpack(pick[2]);

	test("导出存在", () => {
		expect(typeof fn).toBe("function");
	});
	test("点名命中返回该文件", () => {
		expect(hit.item?.path).toBe("b.ts");
	});
	test("点名未命中报错位而非回退首项", () => {
		expect(miss.item?.path).not.toBe("a.ts");
		expect(miss.item == null || miss.missing === true).toBe(true);
	});
	test("未点名时返回首个改动", () => {
		expect(none.item?.path).toBe("a.ts");
	});
});

describe("R5 openChangesSubagent", () => {
	const fn = changesLib.openChangesSubagent;
	function call(state, id) {
		if (typeof fn !== "function") return undefined;
		for (const args of [[state, id], [state, { subagentId: id }], [{ ...state }, id]]) {
			try {
				const r = fn(...args);
				if (r && typeof r === "object" && (r.selectedSubagentId === id || r.open === true)) return r;
			} catch {
				// 试下一种形态
			}
		}
		try {
			return fn(state, id);
		} catch {
			return undefined;
		}
	}

	test("导出存在", () => {
		expect(typeof fn).toBe("function");
	});
	test("打开面板并记录选中子代理，保留已选路径", () => {
		const start = { open: false, selectedPath: "a.ts", selectedSubagentId: null };
		const out = call(start, "qa-alpha");
		expect(out?.open).toBe(true);
		expect(out?.selectedSubagentId).toBe("qa-alpha");
		expect(out?.selectedPath).toBe("a.ts");
	});
	test("已打开时再次点名子代理保持打开", () => {
		const start = { open: true, selectedPath: "a.ts", selectedSubagentId: "qa-old" };
		const out = call(start, "qa-beta");
		expect(out?.open).toBe(true);
		expect(out?.selectedSubagentId).toBe("qa-beta");
	});
});

// ---------- R6 去内部术语源码契约 ----------

describe("R6 组件源码不残留内部术语", () => {
	const files = {
		"ComposerDock.tsx": "../../web/src/components/ComposerDock.tsx",
		"overlays.tsx": "../../web/src/components/composer/overlays.tsx",
		"form-dialog.tsx": "../../web/src/components/interaction/form-dialog.tsx",
		"typed-dialogs.tsx": "../../web/src/components/interaction/typed-dialogs.tsx",
		"TerminalView.tsx": "../../web/src/components/tool/TerminalView.tsx",
	};
	const banned = [
		"TUI 状态镜像",
		"TUI 与 Web 先答者胜",
		"写入 Herdchestra 的审批缓存",
		"立即引导",
	];
	for (const [name, rel] of Object.entries(files)) {
		test(`${name} 不含内部术语`, () => {
			const src = readFileSync(new URL(rel, import.meta.url), "utf8");
			for (const phrase of banned) {
				expect(src, `${name} 仍含「${phrase}」`).not.toContain(phrase);
			}
		});
	}
});

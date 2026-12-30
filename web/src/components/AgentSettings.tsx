import { useState } from "react";
import { ChevronDown, RotateCcwIcon } from "lucide-react";
import { labels, type Draft, type Role, type Values } from "../lib/runtime-settings";

type Props = { draft: Draft; global: boolean; change: (patch: Partial<Values>) => void };
const descriptions = new Map([
	["task", "通用任务"], ["scout", "探索与搜索"], ["reviewer", "代码审查"],
	["security-reviewer", "安全审查"], ["sonic", "快速任务"], ["init", "项目初始化"],
]);
const show = (role?: Role | null) => Array.isArray(role) ? role.join(" → ") : role;

function ModelChoice({ title, value, fallback, options, select, reset, missing, source }: {
	title: string; value?: Role | null; fallback: string; options: Map<string, string>;
	select: (key: string | null) => void; reset: string; missing?: boolean; source: string;
}) {
	const [query, search] = useState("");
	const [open, expand] = useState(false);
	const matches = Array.from(options.keys()).filter(key => key.toLowerCase().includes(query.trim().toLowerCase()));
	function choose(key: string | null) {
		select(key);
		expand(false);
		search("");
	}
	return <div className="runtime-row agent-model">
		<div className="runtime-label"><strong>{title}</strong>
			{value != null && <button type="button" aria-label={title + "恢复" + reset} onClick={() => choose(null)}><RotateCcwIcon size={15}/></button>}
		</div>
		<button type="button" className="agent-model-trigger" aria-label={title + "模型选择"} aria-expanded={open}
			disabled={missing} onClick={() => { expand(!open); search(""); }}>
			<span className="truncate">{show(value) ?? reset}</span><ChevronDown size={16}/>
		</button>
		{open && <div className="agent-options">
			<input type="search" placeholder="搜索提供商或模型" aria-label={"搜索 " + title} value={query}
				onChange={e => search(e.target.value)} onKeyDown={e => {
					if (e.key === "Escape") { e.stopPropagation(); expand(false); }
				}} />
			<div>
				<button type="button" aria-pressed={value == null} onClick={() => choose(null)}>{reset}</button>
				{matches.map(key => <button type="button" key={key} aria-pressed={key === value} onClick={() => choose(key)}>{key}</button>)}
				{!matches.length && <p>没有匹配的可用模型</p>}
			</div>
		</div>}
		<p>{missing ? "当前未发现此代理，可清除已有配置" : value == null ? fallback : source + " · " + show(value)}</p>
	</div>;
}

type Limit = "concurrency" | "depth" | "runtime" | "budget";
const hints = {
	depth: "从当前会话向下计数。设为 0 会禁用子代理。",
	runtime: "每个子代理的最长运行时间，0 表示不限制。",
	budget: "每个子代理的请求次数，0 表示关闭预算。部分代理另有上限。",
	concurrency: "按会话限制子代理并发。1 表示串行，0 表示不限制。",
};
function format(field: Limit, n: number) {
	if (field === "runtime") return n ? n / 60000 + " 分钟" : "不限制";
	if (field === "budget") return n ? n + " 次" : "关闭";
	return field === "concurrency" && !n ? "不限制" : String(n);
}
function LimitInput({ field, draft, change, global }: Props & { field: Limit }) {
	const inherited = draft.inherited[field]!;
	const value = draft.values[field];
	const scale = field === "runtime" ? 60000 : 1;
	const reset = global ? "内置默认" : "继承全局";
	const set = (next: number | null) => change(field === "concurrency"
		? { concurrency: next, parallelLimit: next === 1 ? ((value ?? inherited) === 1 ? draft.values.parallelLimit : value ?? inherited) : null }
		: { [field]: next });
	return <div className="runtime-row">
		<div className="runtime-label"><strong>{labels[field]}</strong>
			{value !== null && <button type="button" aria-label={labels[field] + "恢复" + reset} onClick={() => set(null)}><RotateCcwIcon size={15}/></button>}
		</div>
		<div className="agent-limit">
			<input type="number" inputMode="numeric" min={0} max={Math.floor(2147483647 / scale)}
				aria-label={labels[field]} placeholder={String(inherited / scale)} value={value === null ? "" : value / scale}
				onChange={e => {
					const n = e.target.valueAsNumber;
					if (!e.target.value) set(null);
					else if (e.target.validity.valid && Number.isInteger(n)) set(n * scale);
				}}/>
			{field === "runtime" ? "分钟" : field === "budget" ? "次" : null}
		</div>
		{field === "concurrency" && <div className="agent-presets">
			{[2, 4, 8, 16, 32, 64, 0].map(n => <button key={n} type="button" aria-pressed={(value ?? inherited) === n}
				onClick={() => set(n)}>{n || "不限"}</button>)}
		</div>}
		<p>{value === null ? reset : global ? "全局指定" : "项目覆盖"} · {format(field, value ?? inherited)}。{hints[field]}</p>
	</div>;
}

export function AgentSettings(props: Props & { options: Map<string, string> }) {
	const { draft, global, options, change } = props;
	const { values, inherited, agents } = draft;
	const reset = global ? "内置默认" : "继承全局";
	const own = values.agentModels ?? {};
	const parent = inherited.agentModels ?? {};
	const names = new Set([...agents.map(a => a.name), ...Object.keys(own), ...Object.keys(parent)]);
	const limit = values.concurrency ?? inherited.concurrency!;
	const parallel = limit !== 1;
	const task = values.taskModel ?? inherited.taskModel;
	const source = global ? "全局指定" : "项目覆盖";
	const taskSource = values.taskModel != null ? source : "全局默认";
	return <>
		<ModelChoice source={source} title={labels.taskModel} value={values.taskModel} reset={reset} options={options}
			fallback={inherited.taskModel ? "全局默认 · " + show(inherited.taskModel) : "由 OMP 解析 @task"}
			select={taskModel => change({ taskModel })}/>
		<p className="agent-help">默认模型用于 @task 角色。单独指定可覆盖代理自身的模型规则。实际调用时，OMP 会根据可用性解析模型。</p>
		<div className="runtime-row">
			<strong>允许并发执行</strong>
			<div className="runtime-choice" role="group" aria-label="允许并发执行">
				<button type="button" aria-pressed={values.concurrency === null} onClick={() => change({ concurrency: null, parallelLimit: null })}>{reset}</button>
				<button type="button" aria-pressed={values.concurrency !== null && parallel} onClick={() => change({
					concurrency: parallel ? limit : values.parallelLimit ?? (inherited.concurrency !== 1 ? inherited.concurrency : inherited.parallelLimit),
					parallelLimit: null,
				})}>开启</button>
				<button type="button" aria-pressed={values.concurrency === 1} onClick={() => change({
					concurrency: 1, parallelLimit: parallel ? limit : values.parallelLimit,
				})}>关闭</button>
			</div>
			<p>{parallel ? "允许并行 · " + format("concurrency", limit) : "串行执行 · 同时最多运行 1 个子代理"}</p>
		</div>
		<LimitInput {...props} field="concurrency" />
		<details className="agent-advanced">
			<summary>高级设置 · 嵌套、超时与预算</summary>
			<LimitInput {...props} field="depth" />
			<LimitInput {...props} field="runtime" />
			<LimitInput {...props} field="budget" />
		</details>
		<div className="runtime-label agent-heading"><strong>{labels.agentModels}</strong>
			<button disabled={!Object.keys(own).length} type="button" aria-label="恢复所有代理模型" onClick={() => change({ agentModels: null })}><RotateCcwIcon size={15}/></button>
		</div>
		{!agents.length && <p className="agent-help">当前宿主未返回可用代理。请确认 OMP 版本或重新打开设置。</p>}
		{Array.from(names, name => {
			const agent = agents.find(a => a.name === name);
			const description = descriptions.get(name);
			const fallback = parent[name] ? "全局指定 · " + show(parent[name]) :
				agent?.models[0] === "@task" && task ? taskSource + " · " + show(task) :
				"OMP · " + (show(agent?.models) || "跟随主代理");
			return <ModelChoice source={source} key={name} title={name + (description ? " · " + description : "")}
				value={own[name]} options={options} reset={reset} fallback={fallback} missing={!agent}
				select={value => {
					const next = { ...own };
					if (value === null) delete next[name];
					else next[name] = value;
					change({ agentModels: Object.keys(next).length ? next : null });
				}}/>;
		})}
	</>;
}

export function StartupMode({ draft, global, change }: Props) {
	const mode = ({ plan, vibe }: Values) => plan ? "Plan" : vibe ? "Vibe" : "常规";
	const inherit = draft.values.plan === null && draft.values.vibe === null;
	return <div className="runtime-row">
		<strong>新对话默认模式</strong>
		<select aria-label="新对话默认模式" value={inherit ? "" : mode(draft.values)}
			onChange={e => {
				const next = e.target.value;
				change({ plan: next ? next === "Plan" : null, vibe: next ? next === "Vibe" : null });
			}}>
			<option value="">{global ? "内置默认" : "继承全局"}</option>
			<option>常规</option><option>Plan</option><option>Vibe</option>
		</select>
		<p>{global || draft.global?.plan == null && draft.global?.vibe == null ? "内置默认" : "全局默认"} · {mode(draft.inherited)}</p>
		<p>Plan 先生成计划，确认后执行。进入 Plan 时保留 OMP 选择的计划模型。Vibe 仅在工作台新建对话时自动进入。可从输入栏的「＋」菜单切换，已有对话保持原模式。</p>
	</div>;
}

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { FolderIcon, Globe, Loader2Icon, RotateCcwIcon } from "lucide-react";
import { AgentSettings, StartupMode } from "./AgentSettings";
import { toast } from "sonner";
import type { BridgeClient } from "../protocol/client";
import type { ModelRef } from "../protocol/types";
import {
	afterGlobalSave, displayValue, edits, labels, levels, parseDraft, sections,
	type Draft, type Field, type Scope, type Values,
} from "../lib/runtime-settings";

function failure(error: unknown) {
	switch (error instanceof Error ? error.message : "") {
		case "session_changed": return "会话或工作目录已改变，请重新打开设置。";
		case "settings_changed": return "配置已被其他操作修改。请重新读取后再编辑。";
		case "invalid_setting": return "设置值无效，请检查模型和数值范围。";
		case "complex_yaml": return "配置格式需要手动编辑，原文件已保留。";
		case "not_project": return "请在独立的项目目录启动 OMP。";
		case "unknown_profile": return "无法确认当前 OMP 配置目录，已暂停写入。";
		case "global_config_error": return "无法读写全局配置，请检查文件格式和目录权限。";
		case "project_config_error": return "无法读写 .omp/config.yml，请检查文件格式和目录权限。";
		case "unknown_type": case "unsupported": return "当前 OMP 进程不支持分层设置，请更新插件并重新启动。";
		default: return "无法确认设置，请检查连接后重新读取。";
	}
}

function ModelControl({ draft, global, options, change }: {
	draft: Draft; global: boolean; options: Map<string, string>; change: (model: string | null) => void;
}) {
	const value = draft.values.model;
	const strategy = value ?? draft.inherited.model;
	const ownHistory = !global && value === "last";
	const last = ownHistory ? draft.recent?.project : draft.recent?.global;
	const supported = draft.recent !== undefined;
	return <>
		<select aria-label={labels.model} value={value ?? (global && supported ? "last" : "")}
			onChange={event => change(event.target.value || null)}>
			{!global && <option value="">继承全局默认值</option>}
			{global && !supported && <option value="">内置默认</option>}
			{supported && <>
				<option value="last">{global ? "使用上次对话的模型" : "使用本项目上次对话的模型"}</option>
				<option value="omp">使用 OMP 默认模型</option>
			</>}
			{value && value !== "last" && value !== "omp" && !options.has(value) &&
				<option value={value}>{value}（当前配置）</option>}
			{options.size > 0 && <optgroup label="固定模型">
				{Array.from(options.keys(), key => <option key={key} value={key}>{key}</option>)}
			</optgroup>}
		</select>
		{!global && <p>{value === null ? "继承自全局" : "全局默认"} · {displayValue("model", draft.inherited.model)}</p>}
		{strategy === "last" && <p>{ownHistory ? "本项目最近使用" : "跨项目最近使用"} · {last ??
			(draft.recent === null ? "暂时无法读取，沿用 OMP 启动模型" : "暂无记录，沿用 OMP 启动模型")}</p>}
		{strategy === "omp" && <p>保留 OMP 启动时选中的模型。</p>}
		{!supported && <p>请更新当前 OMP 会话的工作台插件，以使用最近模型。</p>}
	</>;
}

function FieldControl({ field, value, options, reset, change }: {
	field: Field; value: Values[Field]; options?: Map<string, string>; reset: string;
	change: (value: Values[Field]) => void;
}) {
	if (!options) return <div className="runtime-choice" role="group" aria-label={labels[field]}>
		{([null, true, false] as const).map((next, index) =>
			<button key={index} type="button" aria-pressed={value === next} onClick={() => change(next)}>
				{[reset, "开启", "关闭"][index]}
			</button>)}
	</div>;
	return <select aria-label={labels[field]} value={String(value ?? "")}
		onChange={e => change(!e.target.value ? null : field === "retries" ? Number(e.target.value) : e.target.value)}>
		<option value="">{reset}</option>
		{value !== null && !options.has(String(value)) && <option value={String(value)}>{String(value)}（当前配置）</option>}
		{Array.from(options, ([key, title]) => <option key={key} value={key}>{title}</option>)}
	</select>;
}

export type ProjectProps = {
	connected: boolean;
	client: BridgeClient;
	directory: string | null;
	sessionId?: string;
	models: ModelRef[];
	onClose: () => void;
};

type ProjectPage = keyof typeof sections;
const review = new Map([["off", "关闭"], ["on", "Review"], ["plus", "Review+"], ["plusplus", "Review++"]]);
const retries = new Map(Array.from({ length: 20 }, (_, i) => [String(i + 1), (i + 1) + " 次"]));

export function ProjectSettings({ client, directory, sessionId, models, onClose, connected, page, scope, saving, setSaving }: ProjectProps & {
	page: ProjectPage | null;
	scope: Scope;
	saving: boolean;
	setSaving: (saving: boolean) => void;
}) {
	const [drafts, setDrafts] = useState<Partial<Record<Scope, Draft>>>({});
	const [errors, setErrors] = useState<Partial<Record<Scope, string>>>({});
	const activeForm = useRef(true);
	useLayoutEffect(() => {
		activeForm.current = true;
		return () => {
			activeForm.current = false;
			setSaving(false);
		};
	}, [setSaving]);

	const draft = drafts[scope];
	const error = errors[scope];
	const visible = page !== null;
	useEffect(() => {
		if (!visible || !connected || !directory || !sessionId || draft || error) return;
		let active = true;
		async function read() {
			try {
				const result = parseDraft(scope, await client.projectSettings({ directory, sessionId, scope, includeAgents: true }));
				if (active) setDrafts(previous => ({ ...previous, [scope]: result }));
			} catch (reason) {
				if (active) setErrors(previous => ({ ...previous, [scope]: failure(reason) }));
			}
		}
		void read();
		return () => { active = false; };
	}, [client, connected, directory, sessionId, visible, scope, draft, error]);

	if (!page) return null;
	if (!connected || !sessionId || !directory) return <p className="settings-note">请先连接一个正在运行的 OMP 会话，再编辑运行设置。</p>;
	const global = scope === "global";
	const title = global ? "全局默认值" : "项目设置";
	const Icon = global ? Globe : FolderIcon;
	const reset = global ? "内置默认" : "继承全局";
	const patch = draft ? edits(draft) : {};
	const count = Object.keys(patch).length;
	const other = drafts[global ? "project" : "global"];
	const otherDirty = other && Object.keys(edits(other)).length > 0;
	const options: Record<"model" | "thinking" | "retries", Map<string, string>> = {
		thinking: levels, retries,
		model: new Map(models.filter(m => m.provider && m.id).map(m => {
			const key = m.provider + "/" + m.id;
			return [key, key];
		})),
	};

	function change(changes: Partial<Values>) {
		if (!draft || saving) return;
		setDrafts({ ...drafts, [scope]: { ...draft, values: { ...draft.values, ...changes } } });
	}
	async function save() {
		if (!draft || saving || !count) return;
		setSaving(true);
		try {
			const result = parseDraft(scope, await client.projectSettings({
				sessionId, directory, scope, includeAgents: true, version: draft.version, parentVersion: draft.parentVersion, patch,
			}));
			if (!activeForm.current) return;
			setDrafts(previous => global
				? { global: result, project: afterGlobalSave(previous.project, draft, result) }
				: { ...previous, project: result });
			toast.success(title + "已保存", { duration: 2000, position: "top-center" });
		} catch (reason) {
			if (activeForm.current) setErrors(previous => ({ ...previous, [scope]: failure(reason) }));
		} finally {
			if (activeForm.current) setSaving(false);
		}
	}

	return <>
		<div className="settings-note runtime-location">
			<Icon size={15} /><strong>{title}</strong>
			{draft && <><span>{draft.host}</span><small>{global ? draft.file : directory}</small></>}
		</div>
		<div className="runtime-list min-h-0 flex-1 overflow-y-auto overscroll-contain" key={scope + page}>
			{!draft && !error && <p role="status" className="flex items-center gap-2"><Loader2Icon className="size-4 animate-spin" />正在读取设置…</p>}
			{draft && <fieldset disabled={saving || !!error}>
				{page === "agents" ? <AgentSettings draft={draft} global={global} options={options.model} change={change} /> :
				page === "modes" ? <StartupMode draft={draft} global={global} change={change} /> :
				sections[page].map(field => {
					const value = draft.values[field];
					const inherited = draft.inherited[field];
					const source = draft.global?.[field] != null ? "全局默认" : "内置默认";
					return <div key={field} className="runtime-row" data-field={field}>
						<div className="runtime-label">
							<strong>{labels[field]}</strong>
							{value !== null && <>
								{!global && <span>项目覆盖</span>}
								<button type="button" aria-label={labels[field] + "恢复" + reset} onClick={() => change({ [field]: null })}>
									<RotateCcwIcon size={15} />
								</button>
							</>}
						</div>
						{field === "model"
							? <ModelControl draft={draft} global={global} options={options.model} change={model => change({ model })} />
							: <>
								<FieldControl field={field} reset={reset} value={value}
									options={field === "thinking" || field === "retries" ? options[field] : field === "review" ? review : undefined}
									change={next => change({ [field]: next })} />
								<p>{value === null && !global ? "继承自" : ""}{source} · {displayValue(field, inherited)}</p>
							</>}
						{field === "herdchestra" && <p>{(value ?? inherited)
							? "启动时启用已安装的 Herdchestra 主插件。"
							: "使用原版 OMP 的工具和提示词，独立加载的 /web 工作台仍可用。"}</p>}
						{field === "herdVibe" && <p>主代理负责协调，将执行工作交给子代理。与输入栏的 OMP Vibe 模式独立。</p>}
						{field === "review" && <p>Review 要求提交前审查，Review+ 在修改后再次审查。</p>}
						{field === "herdchestra" && !(value ?? inherited) && <p>以下编排偏好将在重新启用插件后生效。</p>}
						{field === "retries" && !(draft.values.retry ?? draft.inherited.retry) && <p>开启自动重试后使用此次数。</p>}
					</div>;
				})}
				<button type="button" className="runtime-reset" disabled={!sections[page].some(key => draft.values[key] !== null)}
					onClick={() => change(Object.fromEntries(sections[page].map(key => [key, null])))}>
					<RotateCcwIcon size={14} />{global ? "恢复本页内置默认" : "本页全部恢复继承"}
				</button>
			</fieldset>}
		</div>
		<footer className="runtime-footer">
			{error ? <div role="alert">{error} <button type="button" className="underline" onClick={() => {
				setDrafts({ ...drafts, [scope]: undefined });
				setErrors({ ...errors, [scope]: undefined });
			}}>{count ? "放弃本组修改并重新读取" : "重新读取"}</button></div> :
				<p>{global ? "影响当前 OMP 配置下未单独覆盖的所有项目。" : "仅影响当前工作目录。"}新启动的 OMP 使用已保存的设置。</p>}
			{otherDirty && <p>{global ? "项目设置" : "全局默认值"}还有未保存的修改。</p>}
			<div>
				<button type="button" disabled={saving} onClick={onClose}>关闭</button>
				<button type="button" disabled={!count || saving || !!error} onClick={save}>
					{saving ? "保存中…" : "保存" + title + (count ? " (" + count + ")" : "")}
				</button>
			</div>
		</footer>
	</>;
}

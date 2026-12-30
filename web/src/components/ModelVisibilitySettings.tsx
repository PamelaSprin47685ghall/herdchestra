import { useEffect, useRef, useState } from "react";
import { ChevronRight, Search } from "lucide-react";
import { toast } from "sonner";
import { groupModelsByProvider, modelNickname } from "../lib/model-display";
import { changeModelSelection, selectedModelKeys, type ModelVisibility } from "../lib/model-visibility";
import { selectModelKey } from "../protocol/selectors";
import type { ProjectProps } from "./ProjectSettings";

type Props = Pick<ProjectProps, "client" | "connected" | "models"> & {
	visibility?: ModelVisibility;
	refresh?: () => void;
	saving: boolean;
	setSaving: (saving: boolean) => void;
};

export function ModelVisibilitySettings({ visibility, models, refresh, client, connected, saving, setSaving }: Props) {
	const [draft, setDraft] = useState<ModelVisibility>();
	const list = useRef<HTMLDivElement>(null);
	const [query, setQuery] = useState("");
	const [browseCollapsed, setBrowseCollapsed] = useState(() => new Set<string>());
	const [searchCollapsed, setSearchCollapsed] = useState(() => new Set<string>());
	const [selectedView, setOnlySelected] = useState(false);
	const [error, setError] = useState("");
	useEffect(() => { if (connected) refresh?.(); }, [connected, refresh]);

	if (!visibility) return <p className="settings-note" role="status">尚未收到服务器的模型设置，请检查连接或刷新页面。</p>;
	const current = draft ?? visibility;
	const stale = current.revision !== visibility.revision;
	const catalog = new Map(models.filter(m => m.provider && m.id).map(m => [selectModelKey(m), m]));
	const fixed = current.predictionModel?.includes("/");
	const declared = catalog.get(current.predictionModel ?? "")?.predictionEfforts;
	const efforts = Array.isArray(declared) ? declared.filter(level => typeof level === "string") : [];
	const selected = selectedModelKeys(current.keys, catalog.keys());
	const onlySelected = selectedView && selected.size > 0;
	const needle = query.trim().toLowerCase();
	const collapsed = needle ? searchCollapsed : browseCollapsed;
	const matches = (key: string, label = "") => (!onlySelected || selected.has(key)) &&
		(key + " " + label).toLowerCase().includes(needle);
	const missing = [...selected].filter(key => !catalog.has(key) && matches(key));
	// Search and "only selected" filter rows, never the scope of a provider checkbox.
	const groups = groupModelsByProvider([...catalog.values()], null).map(group => ({
		provider: group.provider,
		keys: group.models.map(selectModelKey),
		rows: group.models.filter(model => matches(selectModelKey(model), modelNickname(model))),
	})).filter(group => group.rows.length);

	const allCollapsed = groups.length > 0 && groups.every(group => collapsed.has(group.provider));

	function fold(providers: string[], close: boolean) {
		const next = new Set(collapsed);
		for (const provider of providers) {
			if (close) next.add(provider);
			else next.delete(provider);
		}
		if (needle) setSearchCollapsed(next);
		else setBrowseCollapsed(next);
	}
	function change(keys: string[] | null) {
		setError("");
		setDraft({ ...current, keys });
		if (!keys?.length) setOnlySelected(false);
	}
	function toggle(keys: Iterable<string>, checked: boolean) {
		change(changeModelSelection(selected, keys, checked ? "select" : "clear"));
	}
	function row(key: string, label: string) {
		return <label key={key}>
			<input type="checkbox" checked={selected.has(key)} onChange={event => toggle([key], event.target.checked)} />
			<span>{label}<small>{key}</small></span>
		</label>;
	}
	async function save() {
		if (!draft || saving || stale || !connected || draft.keys?.length === 0) return;
		setSaving(true);
		try {
			await client.saveModelVisibility(draft.revision, draft.keys, draft.predictionModel, draft.predictionEffort);
			setDraft(undefined);
			setError("");
			toast.success("模型设置已同步", { duration: 2000 });
		} catch {
			setError("未能确认保存结果，请检查连接并核对服务器设置。");
		} finally {
			setSaving(false);
		}
	}

	return <>
		<p className="settings-note">切换菜单、命令补全和默认模型列表只显示勾选的模型。保存后同步到所有终端。</p>
		<div className="model-filter">
			<label><Search size={16} /><input type="search" aria-label="搜索模型" placeholder="搜索模型名称、ID 或提供商"
				value={query} onChange={event => {
					setQuery(event.target.value);
					setSearchCollapsed(new Set());
				}} /></label>
			<div>
				<button type="button" aria-pressed={onlySelected} disabled={!selected.size}
					onClick={() => setOnlySelected(!onlySelected)}>仅看已选 ({selected.size})</button>
				<button type="button" disabled={!groups.length} onClick={() => {
					list.current?.scrollTo(0, 0);
					fold(groups.map(g => g.provider), !allCollapsed);
				}}>
					{allCollapsed ? "全部展开" : "全部折叠"}
				</button>
				<button type="button" disabled={saving || stale || current.keys === null}
					title="显示全部模型，包括之后新增的模型" onClick={() => change(null)}>全选</button>
				<button type="button" disabled={saving || stale || !catalog.size} title="反选当前会话的全部可用模型"
					onClick={() => change(changeModelSelection(selected, catalog.keys(), "invert"))}>反选</button>
			</div>
		</div>
		<div ref={list} className="runtime-list model-catalog min-h-0 flex-1 overflow-y-auto overscroll-contain">
			{current.predictionModel && <div className="runtime-row" data-field="model">
				<strong>历史对话建议模型</strong>
				<select aria-label="历史对话建议模型" value={current.predictionModel} disabled={!connected || stale || saving}
					onChange={event => {
						setError("");
						setDraft({ ...current, predictionModel: event.target.value, predictionEffort: "auto" });
					}}>
					<option value="session">跟随 OMP 当前对话模型</option>
					<option value="off">关闭历史建议补生成</option>
					{fixed && !catalog.has(current.predictionModel) &&
						<option value={current.predictionModel} disabled>{current.predictionModel}（当前不可用）</option>}
					{[...catalog].map(([key, model]) =>
						<option key={key} value={key}>{modelNickname(model)} · {model.provider}</option>)}
				</select>
				{fixed && (efforts.length > 0 || (current.predictionEffort && current.predictionEffort !== "auto")) && <>
					<strong>推理强度</strong>
					<select aria-label="历史对话建议推理强度" value={current.predictionEffort ?? "auto"}
						disabled={!connected || stale || saving}
						onChange={event => setDraft({ ...current, predictionEffort: event.target.value })}>
						<option value="auto">自动（尽量降低）</option>
						{current.predictionEffort && current.predictionEffort !== "auto" && !efforts.includes(current.predictionEffort) &&
							<option value={current.predictionEffort} disabled>{current.predictionEffort}（不可用，暂用自动）</option>}
						{efforts.map(level => <option key={level} value={level}>{level}</option>)}
					</select>
				</>}
				<p>{current.predictionModel === "off" ? "仅显示已有建议。" :
					"仅补生成缺失的建议，最多发送最近三轮问答的文字摘录。默认尽量降低推理强度。"}
					已有缓存和 OMP 原生建议不受影响。</p>
			</div>}
			<fieldset disabled={saving || stale} aria-label="选择显示的模型">
				{groups.map(({ provider, keys, rows }) => {
					const count = keys.filter(key => selected.has(key)).length;
					const open = !collapsed.has(provider);
					return <div key={provider}>
						<h3>
							<button type="button" aria-expanded={open} onClick={event => {
								// Keep a sticky heading in view when its long list disappears.
								const group = event.currentTarget.closest("div");
								if (open && group && list.current && group.getBoundingClientRect().top < list.current.getBoundingClientRect().top) {
									group.scrollIntoView({ block: "start" });
								}
								fold([provider], open);
							}}>
								<ChevronRight size={16} aria-hidden="true" />
								{provider}
							</button>
							<label>
								<small>{count} / {keys.length}</small>
								<input type="checkbox" aria-label={"全选 " + provider + " 的模型"}
									ref={input => { if (input) input.indeterminate = count > 0 && count < keys.length; }}
									checked={count === keys.length} onChange={event => toggle(keys, event.target.checked)} />
							</label>
						</h3>
						{open && rows.map(model => row(selectModelKey(model), modelNickname(model)))}
					</div>;
				})}
				{missing.length > 0 && <div><h3>当前会话不可用</h3>{missing.map(key => row(key, "已保留"))}</div>}
				{!groups.length && !missing.length && <p className="text-muted-foreground py-4">
					{catalog.size || needle ? "没有匹配的模型" : "请打开一个运行中的对话，获取可用模型。"}
				</p>}
			</fieldset>
		</div>
		<footer className="runtime-footer">
			{stale && !saving ? <p role="alert">其他终端已更新设置，请放弃修改后重新选择。</p> :
				!connected ? <p role="alert">等待重新连接服务器…</p> :
				error ? <p role="alert">{error}</p> :
				<p role="status">{current.keys === null ? "显示全部模型，包括之后新增的模型。" :
					selected.size ? "仅显示所选的 " + selected.size + " 个模型。当前对话的模型保持不变。" :
					"请至少勾选一个模型，再保存。"}</p>}
			<div>
				<button type="button" disabled={!draft || saving} onClick={() => {
					setDraft(undefined); setOnlySelected(false); setError("");
				}}>放弃修改</button>
				<button type="button" onClick={save} disabled={!draft || saving || !connected || stale || draft.keys?.length === 0}>
					{saving ? "保存中…" : "保存到服务器"}
				</button>
			</div>
		</footer>
	</>;
}

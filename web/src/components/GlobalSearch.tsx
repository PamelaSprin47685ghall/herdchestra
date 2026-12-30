import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ArrowLeftIcon, HistoryIcon, MessageSquareIcon, SearchIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { defaults, globalSearchKey, matchingSessions, searchMessages, type MessageResult, type Results, type SearchFilters, type SearchVisit } from "../lib/global-search";
import { dirLabel } from "../lib/session-list";
import type { SessionSummary } from "../protocol/types";

type Props = {
	token: string | null;
	sessions: SessionSummary[];
	archived: string[];
	current: string | undefined;
	cwd: string | null;
	opening: string | null;
	refresh: () => void;
	onChoose: (id: string) => void;
	onShow: () => void;
};

export function useGlobalSearch(props: Props) {
	const { current, opening, refresh, onShow } = props;
	const [open, setOpen] = useState(false);
	const lastFocus = useRef<HTMLElement | null>(null);
	const [generation, setGeneration] = useState(0);
	const [visit, setVisit] = useState<SearchVisit>();
	const [recent, setRecent] = useState<string[]>([]);
	const positions = useRef(new Map<string, number>());
	const remember = useCallback((id: string, turn: number) => {
		if (turn) positions.current.set(id, turn);
		else positions.current.delete(id);
	}, []);
	useEffect(() => {
		if (!current || opening !== null) return;
		setRecent(prior => [current, ...prior.filter(id => id !== current)].slice(0, 100));
	}, [current, opening]);
	useEffect(() => {
		if (visit && opening === null && visit.id !== current) setVisit(undefined);
	}, [visit, current, opening]);
	const show = useCallback(() => {
		lastFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
		onShow();
		refresh();
		if (!visit) setGeneration(n => n + 1);
		setOpen(true);
	}, [onShow, refresh, visit]);
	useEffect(() => {
		function keydown(event: KeyboardEvent) {
			if (!globalSearchKey(event)) return;
			if (!open && document.querySelector('[role="alertdialog"], [role="dialog"][data-state="open"], [role="menu"]')) return;
			event.preventDefault();
			event.stopPropagation();
			if (!open && !event.repeat) show();
		}
		window.addEventListener("keydown", keydown, true);
		return () => window.removeEventListener("keydown", keydown, true);
	}, [open, show]);
	const active = visit && visit.id === current && opening === null ? visit : undefined;
	const dialog = generation > 0 && <SearchDialog key={generation} {...props} recent={recent}
		open={open} close={() => {
			setOpen(false);
			requestAnimationFrame(() => lastFocus.current?.focus({ preventScroll: true }));
		}} choose={(id, query, target) => {
			setVisit({ id, query, target, turn: !target && id !== current ? positions.current.get(id) : undefined });
			setOpen(false);
			props.onChoose(id);
		}} />;
	const back = active && <div className="flex items-center gap-2 px-3 py-1 text-xs text-muted-foreground">
		<button type="button" className="hover:text-foreground flex min-w-0 cursor-pointer items-center gap-1 py-1"
			onClick={event => { lastFocus.current = event.currentTarget; setOpen(true); }}><ArrowLeftIcon className="size-3.5 shrink-0" /><span className="truncate">
				返回搜索结果{active.query && " · " + active.query}</span></button>
		<button type="button" className="hover:text-foreground cursor-pointer p-1" onClick={() => setVisit(undefined)} aria-label="隐藏返回搜索结果">
			<XIcon className="size-3.5" /></button>
	</div>;
	return { show, dialog, visit: active, remember, back, open };
}

function Highlight({ value, query }: { value: string; query: string }) {
	const at = query ? value.toLowerCase().indexOf(query.toLowerCase()) : -1;
	if (at < 0) return <>{value}</>;
	return <>{value.slice(0, at)}<mark>{value.slice(at, at + query.length)}</mark>{value.slice(at + query.length)}</>;
}

type Row = { key: string; session: SessionSummary; message?: MessageResult };
const roles: Record<string, string> = { user: "你", assistant: "助手", tool: "工具", thinking: "思考" };

function SearchDialog({ open, close, choose, token, sessions, archived, recent, cwd }: Props & {
	open: boolean;
	recent: string[];
	close: () => void;
	choose: (id: string, query: string, target?: MessageResult) => void;
}) {
	const [value, setValue] = useState("");
	const [composing, setComposing] = useState(false);
	const [filters, setFilters] = useState(defaults);
	const [showFilters, setShowFilters] = useState(false);
	const [queued, setQueued] = useState(false);
	const [selected, setSelected] = useState("");
	const [more, setMore] = useState(0);
	const [limit, setLimit] = useState(30);
	const [retry, setRetry] = useState(0);
	const [result, setResult] = useState<Results>();
	const [error, setError] = useState("");
	const [fetching, setFetching] = useState(false);
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const scrollTop = useRef(0);
	const query = composing ? "" : value.trim();
	const filtered = Boolean(filters.cwd || filters.extras || filters.role !== "all");
	const catalog = useMemo(() => new Map(open ? sessions.map(item => [item.id, item]) : []), [open, sessions]);
	const folders = useMemo(() => open ? [...new Set(sessions.flatMap(s => s.cwd ? [s.cwd] : []))].sort() : [], [open, sessions]);
	const titles = useMemo(() => open ? matchingSessions(sessions, query, filters.cwd, recent) : [], [open, sessions, query, filters.cwd, recent]);
	const visible = (query ? 5 : 20) + more;
	const rows: Row[] = titles.slice(0, visible).map(session => ({ key: "s" + session.id, session }));
	const split = rows.length;
	for (const message of open ? result?.hits ?? [] : []) {
		const session = catalog.get(message.sessionId);
		if (session) rows.push({ key: "m" + session.id, session, message });
	}
	const index = Math.max(0, rows.findIndex(row => row.key === selected));
	function reset(next: SearchFilters) {
		setFilters(next);
		setQueued(false);
		setResult(undefined);
		setError("");
		setSelected("");
		setMore(0);
		setLimit(30);
		scrollTop.current = 0;
		if (list.current) list.current.scrollTop = 0;
	}
	useEffect(() => {
		if (!query || !open) return;
		setFetching(true);
		const controller = new AbortController();
		const timer = window.setTimeout(() => {
			void searchMessages(token, query, filters, limit, controller.signal).then(data => {
				if (!controller.signal.aborted) { setResult(data); setError(""); }
			}, reason => { if (!controller.signal.aborted) setError(reason.message); }).finally(() => {
				if (!controller.signal.aborted) setFetching(false);
			});
		}, 200);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [open, token, query, filters, limit, retry]);
	useLayoutEffect(() => {
		if (open && list.current) list.current.scrollTop = scrollTop.current;
	}, [open]);
	function select(row: Row) {
		scrollTop.current = list.current?.scrollTop ?? 0;
		setSelected(row.key);
		choose(row.session.id, query, row.message);
	}
	useEffect(() => {
		if (!queued) return;
		if (open && !result && !error) return;
		setQueued(false);
		if (open && result && rows.length) select(rows[index]);
	}, [queued, open, result, error, rows, index]);
	function renderRow(row: Row, i: number) {
		const { session, message } = row;
		const folder = session.cwd ?? "";
		const Icon = query ? MessageSquareIcon : HistoryIcon;
		return <button type="button" role="option" id={"gs-" + i} key={row.key} aria-selected={index === i}
			onClick={() => select(row)} tabIndex={-1} className="gs-row">
			<Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
			<span className="min-w-0 flex-1">
				<span className="flex items-center gap-2">
					<span className="flex-1 truncate font-medium"><Highlight value={session.title || "未命名会话"} query={query} /></span>
					{archived.includes(session.id) && <span className="text-muted-foreground text-xs">已归档</span>}
					<span title={folder} className="max-w-[36%] truncate text-xs text-muted-foreground">
						<Highlight value={query && folder.toLowerCase().includes(query.toLowerCase()) ? folder : dirLabel(folder)} query={query} />
					</span>
				</span>
				{message && <span className="mt-1 block text-xs leading-5 text-muted-foreground">
					<span className="line-clamp-2 break-all">{roles[message.kind]} · {message.hit.prefix}<mark>{message.hit.match}</mark>{message.hit.suffix}</span>
					{message.count > 1 && <span>共 {message.count} 处匹配</span>}
				</span>}
			</span>
		</button>;
	}
	if (!open) return null;
	return <Dialog.Root open={open} onOpenChange={next => { if (!next) close(); }}>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-50 bg-black/35" />
			<Dialog.Content className="global-search" onOpenAutoFocus={e => {
				e.preventDefault();
				input.current?.focus({ preventScroll: true });
				input.current?.select();
				if (list.current) list.current.scrollTop = scrollTop.current;
			}} onEscapeKeyDown={e => { if (e.isComposing || composing) e.preventDefault(); }}>
				<Dialog.Title className="sr-only">全局搜索</Dialog.Title>
				<Dialog.Description className="sr-only">搜索所有对话和消息，使用上下箭头选择，回车打开。</Dialog.Description>
				<div className="flex items-center gap-2 border-b px-4 py-3">
					<SearchIcon className="size-5 shrink-0 text-muted-foreground" />
					<input ref={input} role="combobox" placeholder="搜索对话和消息…" aria-label="搜索对话和消息" autoComplete="off"
						aria-controls="global-results" aria-expanded="true" aria-activedescendant={rows.length ? "gs-" + index : undefined}
						maxLength={512} value={value} className="min-w-0 flex-1 bg-transparent text-base outline-none"
						onChange={e => { setValue(e.target.value); reset(filters); }}
						onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
						onKeyDown={e => {
							if (composing || e.nativeEvent.isComposing || e.keyCode === 229) return;
							if (!rows.length) {
								if (e.key === "Enter" && query && !result && !error) setQueued(true);
								return;
							}
							if (e.key === "Enter") { e.preventDefault(); select(rows[index]); return; }
							if (!["ArrowUp", "ArrowDown"].includes(e.key)) return;
							e.preventDefault();
							const i = (index + (e.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length;
							setSelected(rows[i].key);
							document.getElementById("gs-" + i)?.scrollIntoView({ block: "nearest" });
						}} />
					<button type="button" aria-label="筛选搜索结果" aria-expanded={showFilters} data-active={filtered || showFilters}
						onClick={() => setShowFilters(!showFilters)}><SlidersHorizontalIcon className="size-4" /></button>
					<button type="button" aria-label="关闭全局搜索" onClick={close}><XIcon className="size-4" /></button>
				</div>
				{showFilters && <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2 text-xs">
					<select aria-label="搜索目录" value={filters.cwd} onChange={e => reset({ ...filters, cwd: e.target.value })}>
						<option value="">全部目录</option>
						{folders.map(path => <option key={path} value={path}>{path === cwd ? "当前目录 · " : ""}{path}</option>)}
					</select>
					<select aria-label="消息范围" value={filters.role} onChange={e => reset({ ...filters, role: e.target.value })}>
						<option value="all">提问与回复</option><option value="user">仅提问</option><option value="assistant">仅回复</option>
					</select>
					<label className="flex items-center gap-1"><input type="checkbox" checked={filters.extras}
						onChange={e => reset({ ...filters, extras: e.target.checked })} />含工具输出和思考过程</label>
					{filtered && <button onClick={() => reset(defaults)}>重置</button>}
				</div>}
				<div ref={list} role="listbox" id="global-results" aria-label="搜索结果" className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">
					{split > 0 && <h3>{query ? "对话" : "最近访问"}</h3>}
					{rows.slice(0, split).map(renderRow)}
					{titles.length > visible && <button className="gs-more" onClick={() => setMore(m => m + 30)}>查看更多对话</button>}
					{result && rows.length > split && <h3>消息 · {result.total} 个对话</h3>}
					{rows.slice(split).map((row, i) => renderRow(row, i + split))}
					{result && result.total > result.hits.length && (limit < 500 ?
						<button className="gs-more" disabled={fetching} onClick={() => setLimit(n => Math.min(n + 30, 500))}>{fetching ? "加载中…" : "查看更多消息"}</button> :
						<p>请缩小搜索范围以查看更多结果</p>)}
					<div role="status" className="text-muted-foreground px-3 text-xs">
						{error || result?.partial ? <p>{error || "部分历史未能搜索"} <button onClick={() => { setError(""); setRetry(n => n + 1); }}>重试</button></p>
							: query && !result ? <p>正在搜索消息…</p> : !rows.length && <p>{query ? "没有匹配的对话或消息" : "暂无对话"}</p>}
					</div>
				</div>
				<div className="hidden gap-5 border-t px-5 py-3 text-xs text-muted-foreground sm:flex">
					<span>↑ ↓ 选择</span><span>Enter 打开</span><span>Esc 关闭</span>
				</div>
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}

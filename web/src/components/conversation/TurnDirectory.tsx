import * as Dialog from "@radix-ui/react-dialog";
import { ListIcon, SearchIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { SearchHistory } from "../../lib/conversation-search";
import { readDirectoryTitles } from "../../lib/turn-directory";
import { promptTitle, type TurnPage } from "../../lib/turn-pages";

type Entry = { id: string; title: string };
export type DirectoryProps = {
	pages: readonly TurnPage[];
	first: number;
	total: number;
	current: number;
	folded: ReadonlySet<string>;
	request?: SearchHistory;
	select: (id: string) => void;
};

const batch = 40;

export function TurnDirectory({ pages, first, total, current, folded, request, select }: DirectoryProps) {
	const [open, setOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(batch);
	const [revision, setRevision] = useState(0);
	const [error, setError] = useState("");
	const [loading, setLoading] = useState(false);
	const [retry, setRetry] = useState(0);
	const cache = useRef(new Map<number, Entry>());
	const local = useMemo(() => {
		const rows = new Map<number, Entry>();
		if (!open) return rows;
		pages.forEach((page, i) => {
			if (page.user && !page.outline) rows.set(first + i, { id: page.id, title: promptTitle(page.user.message) });
		});
		return rows;
	}, [open, pages, first]);
	const latest = useRef(local);
	useEffect(() => { latest.current = local; }, [local]);
	const needle = query.trim().toLocaleLowerCase();
	const [start, setStart] = useState(1);
	const begin = needle ? 1 : Math.min(start,total);
	const end = needle ? total : Math.min(total, begin + limit - 1);
	useEffect(() => {
		setError("");
		setLoading(false);
		if (!open || !request) return;
		const controller = new AbortController();
		const { signal } = controller;
		async function read(fetchPage: SearchHistory) {
			for (let number = begin; number <= end && !signal.aborted;) {
				if (latest.current.has(number) || cache.current.has(number)) { number++; continue; }
				setLoading(true);
				let count = 1;
				while (count < 200 && number + count <= end && !latest.current.has(number + count) && !cache.current.has(number + count)) count++;
				for await (const entry of readDirectoryTitles(fetchPage, number, count, signal)) {
					cache.current.set(number++, entry);
					setRevision(value => value + 1);
				}
			}
		}
		void read(request).catch(() => { if (!signal.aborted) setError("部分历史标题加载失败"); })
			.finally(() => { if (!signal.aborted) setLoading(false); });
		return () => controller.abort();
	}, [open, request, begin, end, retry]);
	const matches = useMemo(() => {
		const rows = [];
		for (let number = begin; number <= end; number++) {
			const entry = local.get(number) ?? cache.current.get(number);
			if (entry && (!needle || entry.title.toLocaleLowerCase().includes(needle) || String(number) === needle)) rows.push({ ...entry, number });
		}
		return rows;
	}, [begin, end, needle, local, revision]);
	const chosen = useRef<number | null>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const input = useRef<HTMLInputElement>(null);
	return <Dialog.Root open={open} onOpenChange={next => {
		setOpen(next);
		if (next) { chosen.current = null; setQuery(""); setLimit(batch); setStart(Math.max(1, Math.min(current - 8, total - batch + 1))); }
	}}>
		<Dialog.Trigger ref={trigger} type="button" className="fold-action" aria-label="回合目录" title="回合目录"><ListIcon aria-hidden /></Dialog.Trigger>
		<Dialog.Portal>
			<Dialog.Overlay className="fixed inset-0 z-50 bg-black/25" />
			<Dialog.Content className="turn-directory" aria-describedby={undefined} onOpenAutoFocus={event => {
					event.preventDefault();
					input.current?.focus();
				}} onCloseAutoFocus={event => {
					if (chosen.current === null) return;
					event.preventDefault();
					const rail = trigger.current?.parentElement;
					const buttons = Array.from(rail?.querySelectorAll<HTMLButtonElement>("button[data-page-number]") ?? []);
					const button = buttons.findLast(item => Number(item.dataset.pageNumber) <= chosen.current!);
					(button ?? trigger.current)?.focus({ preventScroll: true });
				}}>
				<header className="flex items-center justify-between"><Dialog.Title className="font-semibold">回合目录</Dialog.Title>
					<Dialog.Close className="directory-close" aria-label="关闭回合目录"><XIcon size={17}/></Dialog.Close></header>
				<label className="flex items-center gap-2 rounded-lg border px-3"><SearchIcon size={16}/>
					<input ref={input} aria-label="筛选回合" placeholder="搜索提问或轮次" className="h-11 min-w-0 flex-1 bg-transparent" value={query}
						onChange={e => { setQuery(e.target.value); setLimit(batch); }} /></label>
				<div className="min-h-0 overflow-y-auto overscroll-contain">
					{!needle && begin > 1 && <button className="directory-more" onClick={() => { setLimit(limit + Math.min(batch, begin - 1)); setStart(Math.max(1, begin - batch)); }}>显示更早的轮次</button>}
					{matches.slice(0,limit).map(row => <button key={row.id} className="directory-row" aria-current={row.number === current ? "location" : undefined}
						onClick={() => { chosen.current = row.number; setOpen(false); select(row.id); }}>
						<span className="tabular-nums text-muted-foreground">{row.number}</span><span className="truncate">{row.title}</span>
						{folded.has(row.id) && <small>已折叠</small>}
					</button>)}
					{(needle ? matches.length > limit : end < total) && <button className="directory-more" onClick={() => setLimit(limit + batch)}>显示更多轮次</button>}
					{error ? <button className="directory-more" onClick={() => setRetry(retry + 1)}>{error} · 重试</button> :
						loading ? <p role="status">正在读取历史标题…</p> : !matches.length && <p role="status">没有匹配的回合</p>}
				</div>
			</Dialog.Content>
		</Dialog.Portal>
	</Dialog.Root>;
}

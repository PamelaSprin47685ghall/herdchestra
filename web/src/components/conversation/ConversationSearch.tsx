import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDownIcon, ChevronUpIcon, ListIcon, SearchIcon, XIcon } from "lucide-react";
import { messageMatcher, resultIds, scanHistory, searchOriginals, type SearchHit, type SearchHistory, type SearchTarget } from "../../lib/conversation-search";
import type { WebState } from "../../protocol/types";

const labels: Record<string, string> = {
	user: "你", assistant: "助手", toolResult: "工具结果", tool: "工具", developer: "开发者",
	custom: "消息", system: "系统", bashExecution: "终端", pythonExecution: "Python",
	branchSummary: "分支摘要", compactionSummary: "上下文摘要", fileMention: "文件",
};

export function ConversationSearch({ initialQuery, messages, before, request, paused, target, onTarget, onClose, focusSeq, locating, error }: {
	initialQuery: string;
	messages: WebState["messages"];
	before: string | null;
	request?: SearchHistory;
	paused: boolean;
	target: SearchTarget | null;
	onTarget: (target: SearchTarget | null) => void;
	onClose: () => void;
	focusSeq: number;
	locating: boolean;
	error: string;
}) {
	const input = useRef<HTMLInputElement>(null);
	const [value, setValue] = useState(initialQuery);
	const [composing, setComposing] = useState(false);
	const [expanded, setExpanded] = useState(true);
	const [limit, setLimit] = useState(30);
	const [retry, setRetry] = useState(0);
	const [queuedMove, setQueuedMove] = useState(0);
	const completed = useRef<string | null>(null);
	const checkedIds = useRef<string | null>(null);
	const [originals, setOriginals] = useState(new Map<string, SearchHit | null>());
	const [pending, setPending] = useState<SearchTarget | null>(null);
	// A streaming token changes the messages array. Only a change in the
	// finalized previews should restart the search for hidden text.
	const truncatedIds = useMemo(() => JSON.stringify(messages.filter((m) => m.truncated === true && !m.streaming)
		.map((m) => m.id)), [messages]);
	const [remote, setRemote] = useState<SearchHit[]>([]);
	const [progress, setProgress] = useState<"busy" | "done" | "error">("done");
	const query = composing || !value.trim() ? "" : value;
	const match = useMemo(() => query ? messageMatcher(query) : null, [query]);
	const hits = useMemo(() => {
		const found: SearchHit[] = [];
		if (!match) return found;
		const seen = new Set<string>();
		const paired = resultIds(messages);
		const older = new Map(remote.map((item) => [item.id, item]));
		for (let i = messages.length - 1; i >= 0; i--) {
			const message = messages[i];
			seen.add(message.id);
			const needsOriginal = message.truncated && !message.streaming && request;
			const item = needsOriginal && originals.has(message.id) ? originals.get(message.id) :
				older.get(message.id) ?? (needsOriginal && progress !== "error" ? null : match(message, paired));
			if (item) found.push(item);
		}
		for (const item of remote) {
			if (seen.has(item.id)) continue;
			seen.add(item.id);
			found.push(item);
		}
		return found;
	}, [messages, match, remote, originals, request, progress]);

	useLayoutEffect(() => {
		input.current?.focus({ preventScroll: true });
		input.current?.select();
		setExpanded(!initialQuery || focusSeq > 1);
	}, [focusSeq, initialQuery]);

	// One history request may be active at a time. A jump to a subsequent
	// occurrence takes priority over the background scan.
	useEffect(() => {
		if (!pending || paused || !request) return;
		const controller = new AbortController();
		const { hit, occurrence } = pending;
		setProgress("busy");
		void searchOriginals([hit.id], query, request, controller.signal, occurrence).then((rows) => {
			if (controller.signal.aborted) return;
			const detail = rows.get(hit.id);
			if (!detail) throw new Error("原文已变化");
			onTarget({ hit: detail, occurrence });
			setPending(null);
		}).catch(() => { if (!controller.signal.aborted) setProgress("error"); });
		return () => controller.abort();
	}, [pending, paused, query, request, onTarget, retry]);

	useEffect(() => {
		if (paused || pending) return;
		const ids: string[] = checkedIds.current === truncatedIds ? [] : JSON.parse(truncatedIds);
		const scan = before && completed.current !== before;
		if (!query || (!scan && !ids.length)) { setProgress("done"); return; }
		if (!request) { setProgress("error"); return; }
		const controller = new AbortController();
		const { signal } = controller;
		setProgress("busy");
		const run = async () => {
			let partial = false;
			if (ids.length) {
				try {
					const rows = await searchOriginals(ids, query, request, signal);
					if (!signal.aborted) {
						checkedIds.current = truncatedIds;
						setOriginals(rows);
					}
				} catch { partial = true; }
			}
			if (scan && before && !signal.aborted) {
				let first = true;
				await scanHistory(before, query, request, signal, (batch) => {
					const replace = first;
					first = false;
					setRemote((prior) => replace ? batch : prior.concat(batch));
				});
				if (signal.aborted) return;
				if (first) setRemote([]);
				completed.current = before;
			}
			if (!signal.aborted) setProgress(partial ? "error" : "done");
		};
		const timer = window.setTimeout(() => {
			void run().catch(() => { if (!signal.aborted) setProgress("error"); });
		}, 220);
		return () => { clearTimeout(timer); controller.abort(); };
	}, [query, before, truncatedIds, request, paused, pending, retry]);

	const index = hits.findIndex((item) => item.id === target?.hit.id);
	const total = hits.reduce((sum, item) => sum + item.count, 0);
	const position = index < 0 ? 0 : hits.slice(0, index).reduce((n, item) => n + item.count, 0) + (target?.occurrence ?? 0) + 1;
	const choose = useCallback((hit: SearchHit, occurrence = 0) => {
		setExpanded(false);
		const detail = hit.full && occurrence > 0;
		setPending(detail ? { hit, occurrence } : null);
		if (!detail) onTarget({ hit, occurrence });
		input.current?.focus({ preventScroll: true });
	}, [onTarget]);
	const move = (delta: number) => {
		if (!hits.length) {
			if (progress === "busy") setQueuedMove(delta);
			return;
		}
		const next = (target?.occurrence ?? 0) + delta;
		if (index >= 0 && next >= 0 && next < hits[index].count) return choose(hits[index], next);
		const item = hits[index < 0 ? (delta > 0 ? 0 : hits.length - 1) : (index + delta + hits.length) % hits.length];
		choose(item, delta > 0 ? 0 : item.count - 1);
	};
	// Enter may arrive during the debounce or while an older page is in flight.
	useEffect(() => {
		if (!queuedMove || (!hits.length && progress === "busy")) return;
		setQueuedMove(0);
		const item = queuedMove > 0 ? hits[0] : hits.at(-1);
		if (item) choose(item, queuedMove > 0 ? 0 : item.count - 1);
	}, [queuedMove, hits, progress, choose]);
	const status = locating ? "正在定位历史消息…" : error;
	const hint = status || (progress === "busy" ? "正在搜索历史…" : progress === "error" ?
		"部分历史未能搜索" : query && !hits.length ? "没有找到匹配内容" : "");
	return (
		<div role="search" aria-label="搜索当前对话" className="conversation-search">
			<div className="flex items-center gap-1 px-2 py-1">
				<SearchIcon className="text-muted-foreground size-4 shrink-0" />
				<input ref={input} placeholder="搜索整个对话" aria-label="搜索整个对话" maxLength={512} autoComplete="off"
					className="min-w-0 flex-1 bg-transparent px-1 py-1 text-sm outline-none"
					onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
					value={value} onChange={(event) => {
						completed.current = null;
						checkedIds.current = null;
						setQueuedMove(0);
						setValue(event.target.value);
						setRemote([]);
						setOriginals(new Map());
						setPending(null);
						setExpanded(true);
						setLimit(30);
						onTarget(null);
					}}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing || composing) return;
						if (!["ArrowDown", "ArrowUp", "Enter"].includes(event.key)) return;
						event.preventDefault();
						event.stopPropagation();
						move(event.key === "ArrowUp" || event.shiftKey ? -1 : 1);
					}} />
				<span className="text-muted-foreground whitespace-nowrap text-xs tabular-nums" aria-live="polite">
					{query && (position ? position + "/" + total : total + " 处")}
				</span>
				<button type="button" aria-label="上一处" disabled={!total} onClick={() => move(-1)}><ChevronUpIcon /></button>
				<button type="button" aria-label="下一处" disabled={!total} onClick={() => move(1)}><ChevronDownIcon /></button>
				<button type="button" aria-label="搜索结果列表" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}><ListIcon /></button>
				<button type="button" aria-label="关闭搜索" onClick={onClose}><XIcon /></button>
			</div>
			{hint && <div role="status" className="text-muted-foreground px-3 pb-1 text-xs">
				{hint} {target && error && <button type="button" onClick={() => onTarget({ ...target })}>重试</button>}
				{progress === "error" && !status && <button type="button" onClick={() => setRetry(retry + 1)}>重试</button>}
			</div>}
			{expanded && hits.length > 0 && <div data-slot="find-results" className="clearlooks-frame">
				{hits.slice(0, limit).map((item) => (
					<button type="button" key={item.id} aria-current={target?.hit.id === item.id || undefined}
						onClick={() => choose(item)}>
						<span className="text-muted-foreground text-xs">{labels[item.role] ?? "消息"}{item.excerpt ? " · 原文" : ""}{item.count > 1 ? " · " + item.count + " 处" : ""}</span>
						<span className="line-clamp-2 break-all">{item.prefix.slice(-32)}<mark>{item.match}</mark>{item.suffix.slice(0, 56)}</span>
					</button>
				))}
				{hits.length > limit && <button type="button" onClick={() => setLimit(limit + 30)}>显示更多结果</button>}
			</div>}
		</div>
	);
}

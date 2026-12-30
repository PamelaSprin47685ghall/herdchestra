import { useState } from "react";
import { FileDiffIcon } from "lucide-react";
import type { EditView } from "../../protocol/tool-view";

export function DiffView({
	view,
	embedded = false,
}: {
	view: EditView;
	embedded?: boolean;
}) {
	const [showAll, setShowAll] = useState(false);
	const [expanded, setExpanded] = useState<Record<number, boolean>>({});
	const { lines, added, removed } = view.diff;
	let oldLine = 0;
	let newLine = 0;
	const numbered = lines.map((line) => ({
		...line,
		oldLine: line.kind === "add" ? undefined : ++oldLine,
		newLine: line.kind === "remove" ? undefined : ++newLine,
	}));
	const limit = showAll ? numbered.length : Math.min(500, numbered.length);
	const rows: Array<
		| (typeof numbered)[number]
		| { kind: "fold"; text: string; index: number }
	> = [];
	for (let i = 0; i < limit; ) {
		if (numbered[i].kind === "same") {
			let end = i;
			while (end < limit && numbered[end].kind === "same") end++;
			if (end - i > 8 && !expanded[i]) {
				for (let j = i; j < i + 3; j++) rows.push(numbered[j]);
				rows.push({ kind: "fold", text: `${end - i - 6} 行未变更上下文`, index: i });
				for (let j = end - 3; j < end; j++) rows.push(numbered[j]);
				i = end;
				continue;
			}
		}
		rows.push(numbered[i++]);
	}
	const total = added + removed;
	const lineDigits = String(Math.max(oldLine, newLine, 1)).length;
	const lineNoStyle = { width: `max(2.5rem, calc(${lineDigits}ch + 1rem))` };

	const diffRows = (
		<div data-slot="code-content" className="overflow-x-auto font-mono text-xs leading-relaxed">
			{rows.map((line, i) =>
				line.kind === "fold" ? (
					<button
						type="button"
						key={`fold-${line.index}`}
						className="clearlooks-bar text-muted-foreground hover:text-foreground border-border/60 block w-full border-y px-3 py-1 text-left text-[11px]"
						onClick={() => setExpanded({ ...expanded, [line.index]: true })}
					>
						⋯ 展开 {line.text} ⋯
					</button>
				) : (
					<div
						key={i}
						className="flex min-w-max"
						style={{
							color:
								line.kind === "add"
									? "var(--diff-add-fg)"
									: line.kind === "remove"
										? "var(--diff-del-fg)"
										: undefined,
							background:
								line.kind === "add"
									? "var(--diff-add-bg)"
									: line.kind === "remove"
										? "var(--diff-del-bg)"
										: undefined,
						}}
					>
						<span
							className="text-muted-foreground border-border/40 shrink-0 select-none border-r px-1.5 text-right tabular-nums"
							style={lineNoStyle}
						>
							{line.oldLine ?? ""}
						</span>
						<span
							className="text-muted-foreground border-border/40 shrink-0 select-none border-r px-1.5 text-right tabular-nums"
							style={lineNoStyle}
						>
							{line.newLine ?? ""}
						</span>
						<span className="w-5 shrink-0 select-none text-center font-semibold">
							{line.kind === "add" ? "+" : line.kind === "remove" ? "−" : " "}
						</span>
						<span className="whitespace-pre px-2">{line.text || " "}</span>
					</div>
				),
			)}
			{!lines.length && <p className="text-muted-foreground p-3">没有可显示的差异。</p>}
		</div>
	);

	const footer = (lines.length > 500 || view.diff.truncated) && (
		<div className="clearlooks-bar border-border/70 flex items-center justify-between gap-2 border-t px-3 py-1 text-[11px]">
			{lines.length > 500 ? (
				<button
					type="button"
					className="clearlooks-btn px-2 py-0.5 text-[11px]"
					onClick={() => setShowAll(!showAll)}
				>
					{showAll ? "收起" : `显示全部 ${lines.length} 行`}
				</button>
			) : (
				<span />
			)}
			{view.diff.truncated && (
				<span className="text-muted-foreground">差异过大，按完整删除和新增显示。</span>
			)}
		</div>
	);

	if (embedded) {
		return (
			<section className="overflow-clip">
				{diffRows}
				{footer}
			</section>
		);
	}

	return (
		<section className="clearlooks-subframe overflow-clip">
			<div className="clearlooks-bar clearlooks-code-bar flex flex-wrap items-center gap-2 border-b px-3 py-1.5 text-xs">
				<FileDiffIcon className="size-3.5 shrink-0 opacity-85" />
				<span className="min-w-0 truncate font-mono font-medium">{view.path || "diff"}</span>
				<span className="tool-chip" style={{ color: "var(--diff-add-fg)" }}>
					+{added}
				</span>
				<span className="tool-chip" style={{ color: "var(--diff-del-fg)" }}>
					−{removed}
				</span>
				{total > 0 && (
					<span
						role="img"
						className="clearlooks-progress ml-auto flex h-2 w-20 shrink-0"
						aria-label={`新增 ${added} 行，删除 ${removed} 行`}
					>
						<span aria-hidden="true" style={{ width: `${(added / total) * 100}%`, background: "var(--diff-add-fg)" }} />
						<span aria-hidden="true" style={{ width: `${(removed / total) * 100}%`, background: "var(--diff-del-fg)" }} />
					</span>
				)}
			</div>
			<div className="clearlooks-well">{diffRows}</div>
			{footer}
		</section>
	);
}

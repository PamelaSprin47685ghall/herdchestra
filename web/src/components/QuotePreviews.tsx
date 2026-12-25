import { useId, useState } from "react";
import { ChevronDownIcon, QuoteIcon, XIcon } from "lucide-react";
import type { Excerpt } from "../lib/quote";

export function QuotePreviews({ excerpts, onRemove }: {
	excerpts: readonly Excerpt[];
	onRemove?: (index: number) => void;
}) {
	const [open, setOpen] = useState<number | null>(null);
	const detailId = useId();
	const detail = excerpts.find(item => item.id === open);
	return (
		<div data-slot="quote-previews">
			<div className="quote-strip">
				{excerpts.map(({ id, text }, index) => {
					const expanded = open === id;
					const label = `第 ${index + 1} 段引用`;
					const preview = text.trimStart().slice(0, 160).replace(/\s+/g, " ");
					return (
						<div key={id} className="quote-chip">
							<button type="button" className="quote-toggle" aria-expanded={expanded}
								aria-controls={expanded ? detailId : undefined}
								aria-label={`${expanded ? "收起" : "展开"}${label}，${preview}`}
								onClick={() => setOpen(expanded ? null : id)}>
								<QuoteIcon className="size-3.5 shrink-0" aria-hidden="true" />
								<span className="truncate">{preview}</span>
								<ChevronDownIcon className={`size-3.5 shrink-0 ${expanded ? "rotate-180" : ""}`} aria-hidden="true" />
							</button>
							{onRemove && <button type="button" aria-label={"移除" + label} onClick={() => onRemove(index)}>
								<XIcon className="size-3.5" aria-hidden="true" />
							</button>}
						</div>
					);
				})}
			</div>
			{detail && <blockquote id={detailId} data-quotable={onRemove ? undefined : ""} tabIndex={0}>{detail.text}</blockquote>}
		</div>
	);
}

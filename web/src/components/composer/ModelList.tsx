import { useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, SearchIcon, StarIcon } from "lucide-react";
import { toast } from "sonner";
import { favoriteModels, favoritesKey, matchingModels, pickerRows } from "../../lib/model-picker";
import type { ModelRef } from "../../protocol/types";

function readFavorites() {
	try { return favoriteModels(JSON.parse(localStorage.getItem(favoritesKey) ?? "[]")); }
	catch { return new Set<string>(); }
}

export function ModelList({ models, value, disabled, onPick, mobile }: {
	models: ModelRef[];
	value: string;
	disabled: boolean;
	onPick: (key: string) => void;
	mobile: boolean;
}) {
	const [favorites, setFavorites] = useState(readFavorites);
	const [query, setQuery] = useState("");
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const catalog = useMemo(() => pickerRows(models), [models]);
	const rows = matchingModels(catalog, value, favorites, query);
	useEffect(() => {
		if (!mobile) input.current?.focus();
	}, [mobile]);
	useEffect(() => {
		if (list.current) list.current.scrollTop = 0;
	}, [query, value]);
	function toggle(key: string) {
		const next = new Set(favorites);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		setFavorites(next);
		try { localStorage.setItem(favoritesKey, JSON.stringify([...next])); }
		catch { toast.error("无法保存收藏，仅在当前菜单生效。"); }
	}
	return (
		<div className="model-picker" onKeyDown={event => {
			if (event.key === "Escape") return;
			// Do not let menu typeahead consume the search field or composer shortcuts.
			event.stopPropagation();
			if (disabled || event.nativeEvent.isComposing || event.keyCode === 229) return;
			if (event.key === "Enter" && event.target === input.current) {
				event.preventDefault();
				if (rows.length) onPick(rows[0].key);
			}
			if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
			event.preventDefault();
			const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>("[data-model-option]") ?? []);
			const index = buttons.indexOf(event.target as HTMLButtonElement);
			const next = index < 0 ? (event.key === "ArrowDown" ? 0 : buttons.length - 1)
				: index + (event.key === "ArrowDown" ? 1 : -1);
			(buttons[next] ?? input.current)?.focus();
		}}>
			<label className="text-muted-foreground flex items-center gap-2 border-b px-2 py-1.5">
				<SearchIcon className="size-4 shrink-0" />
				<input ref={input} type="search" placeholder="搜索模型、渠道或 ID" aria-label="搜索模型、渠道或 ID"
					value={query} onChange={event => setQuery(event.target.value)}
					className="text-foreground min-w-0 flex-1 bg-transparent p-1 text-base md:text-sm" />
			</label>
			<div ref={list} className="min-h-0 overflow-y-auto overscroll-contain py-1">
				{!rows.length && <p role="status" className="text-muted-foreground p-3 text-sm">没有匹配的模型</p>}
				{rows.map(({ key, label, route, ambiguous }) => {
					const pinned = favorites.has(key);
					const name = [label, route, ambiguous && key].filter(Boolean).join(" · ");
					return <div key={key} className="flex items-center">
						<button type="button" className="composer-choice min-w-0 flex-1" data-model-option=""
							title={key} aria-description={key} aria-pressed={key === value}
							disabled={disabled} onClick={() => onPick(key)}>
							<span className="min-w-0 flex-1">
								<span className="flex items-center justify-between gap-2">
									<span>{label}</span>
									{route && <span className="text-muted-foreground max-w-[45%] shrink-0 text-right text-xs">{route}</span>}
								</span>
								{ambiguous && <span className="text-muted-foreground block text-xs">{key}</span>}
							</span>
							{key === value && <CheckIcon className="size-4 shrink-0" />}
						</button>
						<button type="button" className="hover:bg-accent text-muted-foreground grid size-9 shrink-0 place-items-center rounded-lg pointer-coarse:size-11"
							aria-label={(pinned ? "取消收藏 " : "收藏 ") + name} title={pinned ? "取消收藏" : "收藏到此浏览器"}
							aria-pressed={pinned} onClick={() => toggle(key)}>
							<StarIcon className={pinned ? "size-4 fill-current text-foreground" : "size-4"} />
						</button>
					</div>;
				})}
			</div>
		</div>
	);
}

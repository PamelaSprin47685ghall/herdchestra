/**
 * 页码轨道的可见窗口：对话很长时，一页一个格子会溢出成一条必须横滚的带子。
 * 这里把中间压成「1 … 21 22 [23] 24 25 … 48」，当前页与左右各 radius 页始终
 * 可见，首尾固定，中间断开的地方各插一个省略号。页数不多时原样返回全部。
 */

export type PagerItem =
	| { kind: "page"; index: number }
	| { kind: "gap"; id: string };

export interface PagerWindowOptions {
	/** 页数不超过它时全部显示，不压缩。 */
	maxPages?: number;
	/** 当前页左右各保留多少页。 */
	radius?: number;
}

export function buildPagerItems(
	total: number,
	active: number,
	options: PagerWindowOptions = {},
): PagerItem[] {
	const safeTotal = Math.max(0, Math.floor(total));
	if (safeTotal === 0) return [];
	const { maxPages = 9, radius = 2 } = options;
	const safeRadius = Math.max(1, Math.floor(radius));
	const current = Math.min(safeTotal - 1, Math.max(0, Math.floor(active)));

	if (safeTotal <= maxPages) {
		return Array.from({ length: safeTotal }, (_, index) => ({ kind: "page" as const, index }));
	}

	const last = safeTotal - 1;
	const start = Math.max(1, current - safeRadius);
	const end = Math.min(last - 1, current + safeRadius);

	const items: PagerItem[] = [{ kind: "page", index: 0 }];
	if (start > 1) items.push({ kind: "gap", id: `gap-head-${start}` });
	for (let index = start; index <= end; index += 1) items.push({ kind: "page", index });
	if (end < last - 1) items.push({ kind: "gap", id: `gap-tail-${end}` });
	items.push({ kind: "page", index: last });
	return items;
}

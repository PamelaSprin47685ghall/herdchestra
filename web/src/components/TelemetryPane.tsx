import {
	ActivityIcon,
	AlertTriangleIcon,
	CheckCircle2Icon,
	CoinsIcon,
	RadioIcon,
	ShieldAlertIcon,
} from "lucide-react";
import { Badge } from "@herd/deer-flow-ui/ui/badge";
import { ScrollArea } from "@herd/deer-flow-ui/ui/scroll-area";
import type {
	ModelLedgerBucket,
	PrefixObservation,
	TelemetryState,
} from "../protocol/types";

function formatCompactTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
	if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
	return String(Math.floor(tokens));
}

function formatUsd(cost: number): string {
	if (!Number.isFinite(cost) || cost <= 0) return "$0.0000";
	if (cost >= 1) return `$${cost.toFixed(3)}`;
	return `$${cost.toFixed(4)}`;
}

function formatPercent(rate: number): string {
	if (!Number.isFinite(rate) || rate <= 0) return "0%";
	return `${Math.round(Math.min(1, rate) * 100)}%`;
}

function classificationStyle(classification: string): {
	label: string;
	tone: string;
	dot: string;
} {
	switch (classification) {
		case "prefix-preserved":
			return {
				label: "前缀命中",
				tone: "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
				dot: "bg-emerald-500",
			};
		case "baseline":
			return {
				label: "首帧基线",
				tone: "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
				dot: "bg-sky-500",
			};
		case "prefix-changed":
			return {
				label: "前缀断流",
				tone: "border-destructive/40 bg-destructive/12 text-destructive",
				dot: "bg-destructive",
			};
		case "settings-changed":
		case "namespace-changed":
		case "partial":
			return {
				label:
					classification === "settings-changed"
						? "参数变更"
						: classification === "namespace-changed"
							? "模型/协议切换"
							: "部分观测",
				tone: "border-amber-500/40 bg-amber-500/12 text-amber-700 dark:text-amber-300",
				dot: "bg-amber-500",
			};
		default:
			return {
				label: classification,
				tone: "border-border bg-muted/60 text-muted-foreground",
				dot: "bg-muted-foreground",
			};
	}
}

function PrefixObservationRow({ entry }: { entry: PrefixObservation }) {
	const style = classificationStyle(entry.classification);
	const modelLabel = entry.modelId
		? entry.provider
			? `${entry.provider}/${entry.modelId}`
			: entry.modelId
		: null;
	return (
		<div className="bg-card/70 space-y-1 rounded-lg border px-2.5 py-2 text-xs">
			<div className="flex items-center gap-1.5">
				<span className={`size-1.5 shrink-0 rounded-full ${style.dot}`} />
				<span className="font-mono text-[11px] font-semibold">#{entry.sequence}</span>
				<Badge variant="outline" className={`h-4 px-1.5 text-[10px] ${style.tone}`}>
					{style.label}
				</Badge>
				<span className="text-muted-foreground truncate font-mono text-[10px]">
					{entry.scopeId}
				</span>
				{entry.messageCount !== null && (
					<span className="text-muted-foreground ml-auto shrink-0 font-mono text-[10px]">
						{entry.messageCount} msgs
					</span>
				)}
			</div>
			<div className="text-muted-foreground flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
				{modelLabel && <span className="truncate">{modelLabel}</span>}
				{entry.format && <span>· {entry.format}</span>}
				{entry.changedFields.length > 0 && (
					<span className="text-amber-700 dark:text-amber-300">
						Δ {entry.changedFields.join(", ")}
					</span>
				)}
				{entry.reason && (
					<span className="text-destructive">({entry.reason})</span>
				)}
			</div>
			{entry.firstDifference && (
				<div className="bg-muted/60 mt-1 space-y-0.5 rounded border px-2 py-1 font-mono text-[10px]">
					<div className="text-muted-foreground">
						首个分歧消息索引: #{entry.firstDifference.index}
					</div>
					{entry.firstDifference.before && (
						<div className="text-destructive truncate">
							− {entry.firstDifference.before}
						</div>
					)}
					{entry.firstDifference.after && (
						<div className="truncate text-emerald-700 dark:text-emerald-300">
							+ {entry.firstDifference.after}
						</div>
					)}
				</div>
			)}
		</div>
	);
}

const LEDGER_ROLE_STYLE: Record<
	ModelLedgerBucket["role"],
	{ label: string; badge: string; bar: string }
> = {
	root: {
		label: "主会话",
		badge: "border-primary/35 bg-primary/10 text-primary",
		bar: "bg-primary",
	},
	steward: {
		label: "Steward",
		badge: "border-amber-500/35 bg-amber-500/12 text-amber-700 dark:text-amber-300",
		bar: "bg-amber-500",
	},
	qa: {
		label: "QA",
		badge: "border-sky-500/35 bg-sky-500/12 text-sky-700 dark:text-sky-300",
		bar: "bg-sky-500",
	},
	devops: {
		label: "DevOps",
		badge: "border-emerald-500/35 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
		bar: "bg-emerald-500",
	},
};

function LedgerBucketRow({
	bucket,
	totalCost,
}: {
	bucket: ModelLedgerBucket;
	totalCost: number;
}) {
	const share = totalCost > 0 ? Math.min(100, Math.round((bucket.cost / totalCost) * 100)) : 0;
	const style = LEDGER_ROLE_STYLE[bucket.role] ?? LEDGER_ROLE_STYLE.root;
	return (
		<div className="bg-card/70 space-y-1.5 rounded-lg border px-2.5 py-2 text-xs">
			<div className="flex items-center gap-1.5">
				<Badge variant="outline" className={`h-4 px-1.5 font-mono text-[10px] ${style.badge}`}>
					{style.label}
				</Badge>
				<span className="min-w-0 flex-1 truncate font-mono text-[11px] font-medium">
					{bucket.provider}/{bucket.modelId}
				</span>
				<span className="shrink-0 font-mono text-[11px] font-semibold tabular-nums">
					{formatUsd(bucket.cost)}
				</span>
			</div>
			<div className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
				<div
					className={`h-full rounded-full ${style.bar}`}
					style={{ width: `${Math.max(share, bucket.cost > 0 ? 4 : 0)}%` }}
				/>
			</div>
			<div className="text-muted-foreground flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10px] tabular-nums">
				<span>in {formatCompactTokens(bucket.input)}</span>
				<span>out {formatCompactTokens(bucket.output)}</span>
				<span>
					cache {formatCompactTokens(bucket.cacheRead)} ({formatPercent(bucket.cacheRate)})
				</span>
				<span className="ml-auto">{bucket.requests} 次请求</span>
			</div>
		</div>
	);
}

export function TelemetryPane({ telemetry }: { telemetry: TelemetryState }) {
	const { prefix, ledger } = telemetry;
	const latest = prefix.latest;
	const latestStyle = latest ? classificationStyle(latest.classification) : null;
	const recentHistory = [...prefix.history].reverse();
	const hasAnyData = Boolean(latest) || ledger.buckets.length > 0 || ledger.total.requests > 0;

	if (!hasAnyData) {
		return (
			<div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
				<RadioIcon className="text-muted-foreground/40 size-9" />
				<p className="text-sm font-medium">实时诊断待命中</p>
				<p className="text-muted-foreground max-w-xs text-xs">
					下一次模型请求发生后，Prefix-Cache 实时雷达与主会话 / 异构 QA 多模型真实总账本将自动汇入此处。
				</p>
			</div>
		);
	}

	return (
		<ScrollArea className="min-h-0 flex-1">
			<div className="space-y-4 p-3">
				<section className="space-y-2">
					<div className="flex items-center gap-1.5">
						<ActivityIcon className="text-brand size-3.5" />
						<h3 className="text-xs font-semibold tracking-tight">Prefix-Cache 实时雷达</h3>
						{latestStyle && (
							<Badge
								variant="outline"
								className={`ml-auto h-5 px-1.5 text-[10px] ${latestStyle.tone}`}
							>
								{latestStyle.label}
							</Badge>
						)}
					</div>

					<div className="grid grid-cols-3 gap-2">
						<div className="bg-card rounded-lg border px-2.5 py-2">
							<div className="text-muted-foreground flex items-center gap-1 text-[10px]">
								<CheckCircle2Icon className="size-3 text-emerald-500" />
								<span>前缀命中</span>
							</div>
							<div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
								{prefix.preservedCount}
							</div>
						</div>
						<div className="bg-card rounded-lg border px-2.5 py-2">
							<div className="text-muted-foreground flex items-center gap-1 text-[10px]">
								<ShieldAlertIcon
									className={`size-3 ${
										prefix.breakCount > 0 ? "text-destructive" : "text-muted-foreground"
									}`}
								/>
								<span>断流次数</span>
							</div>
							<div
								className={`mt-0.5 font-mono text-sm font-semibold tabular-nums ${
									prefix.breakCount > 0 ? "text-destructive" : ""
								}`}
							>
								{prefix.breakCount}
							</div>
						</div>
						<div className="bg-card rounded-lg border px-2.5 py-2">
							<div className="text-muted-foreground flex items-center gap-1 text-[10px]">
								<AlertTriangleIcon className="size-3 text-sky-500" />
								<span>最近观测</span>
							</div>
							<div className="mt-0.5 font-mono text-sm font-semibold tabular-nums">
								{prefix.history.length}
							</div>
						</div>
					</div>

					{recentHistory.length > 0 && (
						<div className="space-y-1.5">
							{recentHistory.map((entry, idx) => (
								<PrefixObservationRow
									key={`${entry.scopeId}-${entry.sequence}-${entry.timestamp}-${idx}`}
									entry={entry}
								/>
							))}
						</div>
					)}
				</section>

				<section className="space-y-2 border-t pt-3">
					<div className="flex items-center gap-1.5">
						<CoinsIcon className="text-brand size-3.5" />
						<h3 className="text-xs font-semibold tracking-tight">多模型真实总账本</h3>
						<span className="ml-auto font-mono text-xs font-semibold tabular-nums">
							{formatUsd(ledger.total.cost)}
						</span>
					</div>

					<div className="bg-card grid grid-cols-3 gap-2 rounded-lg border px-2.5 py-2 font-mono text-[10px] tabular-nums">
						<div>
							<div className="text-muted-foreground">输入 / 输出</div>
							<div className="mt-0.5 text-xs font-medium">
								{formatCompactTokens(ledger.total.input)} /{" "}
								{formatCompactTokens(ledger.total.output)}
							</div>
						</div>
						<div>
							<div className="text-muted-foreground">缓存命中率</div>
							<div className="mt-0.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
								{formatPercent(ledger.total.cacheRate)}
							</div>
						</div>
						<div>
							<div className="text-muted-foreground">总请求</div>
							<div className="mt-0.5 text-xs font-medium">{ledger.total.requests} 次</div>
						</div>
					</div>

					{ledger.buckets.length > 0 && (
						<div className="space-y-1.5">
							{ledger.buckets.map((bucket) => (
								<LedgerBucketRow
									key={bucket.key}
									bucket={bucket}
									totalCost={ledger.total.cost}
								/>
							))}
						</div>
					)}
				</section>
			</div>
		</ScrollArea>
	);
}

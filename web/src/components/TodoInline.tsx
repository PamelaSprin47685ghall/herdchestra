import type { TodoPhase } from "../protocol/types";

/** 对话面内联的当前步骤摘要。只显进行中/待办数，不抢正文。 */
export function TodoInline({ phases }: { phases: readonly TodoPhase[] }) {
	const tasks = phases.flatMap((phase) => phase.tasks);
	if (!tasks.length) return null;
	const done = tasks.filter((t) => t.status === "completed").length;
	const current = tasks.find((t) => t.status === "in_progress");
	return (
		<div className="text-muted-foreground mx-auto flex w-full max-w-[var(--chat-max-w)] items-center gap-2 px-4 pb-1 text-xs" role="status">
			<span className="shrink-0">步骤 {done}/{tasks.length}</span>
			{current && <span className="min-w-0 flex-1 truncate">{current.content ?? current.description ?? "进行中"}</span>}
		</div>
	);
}

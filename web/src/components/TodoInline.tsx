import { ListTodoIcon } from "lucide-react";
import type { TodoPhase } from "../protocol/types";

function formatPoints(value: number): string {
	return Number.isInteger(value) ? value.toFixed(0) : value.toFixed(2);
}

/** 对话面内联的当前步骤摘要。只显进行中/待办数，不抢正文。 */
export function TodoInline({ phases, inline = false }: { phases: readonly TodoPhase[]; inline?: boolean }) {
	const tasks = phases.flatMap((phase) => phase.tasks);
	if (!tasks.length) return null;
	const done = tasks.filter((t) => t.status === "completed").length;
	const current = tasks.find((t) => t.status === "in_progress");
	const budgetHints = tasks
		.filter((t) => typeof t.remaining === "number" && typeof t.budget === "number")
		.map((t) => `${t.todoId ? `${t.todoId} ` : ""}${t.content ?? ""} 预算 ${formatPoints(t.remaining!)}/${formatPoints(t.budget!)}${
			typeof t.overdraft === "number" && t.overdraft > 0 ? ` 透支 ${formatPoints(t.overdraft)}` : ""
		}`);
	return (
		<div
			className={inline ? "ml-auto min-w-0 max-w-[45%] text-xs" : "clearlooks-chrome border-border/80 flex shrink-0 items-center justify-center border-t px-3 py-1 text-xs"}
			title={budgetHints.length ? budgetHints.join("\n") : undefined}
		>
			<div className="flex w-full items-center gap-2">
				<ListTodoIcon className="text-brand size-3.5 shrink-0" />
				<span className="tool-chip shrink-0">
					步骤 {done}/{tasks.length}
				</span>
				{current && (
					<span className="text-muted-foreground min-w-0 flex-1 truncate">
						{current.content ?? current.description ?? "进行中"}
						{typeof current.remaining === "number" && typeof current.budget === "number" && (
							<span className="ml-2 text-[11px]">
								预算 {formatPoints(current.remaining)}/{formatPoints(current.budget)}
								{typeof current.overdraft === "number" && current.overdraft > 0
									? ` · 透支 ${formatPoints(current.overdraft)}`
									: ""}
							</span>
						)}
					</span>
				)}
			</div>
		</div>
	);
}

import type { TurnGroup } from "./build-steps";

export type UserTurnGroup = Extract<TurnGroup, { kind: "user" }>;
export type ProcessingTurnGroup = Extract<TurnGroup, { kind: "processing" }>;
export type ExtraTurnGroup = Exclude<TurnGroup, UserTurnGroup | ProcessingTurnGroup>;

export interface TurnPage {
	/** Stable identifier (user message id, or first group's id when user-less). */
	id: string;
	/** 1-based ordinal in the currently loaded page list. */
	number: number;
	user: UserTurnGroup | null;
	processing: ProcessingTurnGroup | null;
	extras: ExtraTurnGroup[];
	/** True when this page was split by a mid-turn user steer message. */
	isSteer: boolean;
	/** Single-line preview for pager tooltips and accessibility. */
	preview: string;
}

export type PageLayoutMode =
	| "1-pane"
	| "2-pane-steps"
	| "2-pane-steps-collapsed"
	| "2-pane-body"
	| "3-pane-collapsed"
	| "3-pane-expanded";

export interface PageLayout {
	mode: PageLayoutMode;
	panes: 1 | 2 | 3;
}

/**
 * Which of the two lower panes owns the expanded slot in a 3-pane page.
 * `null` when the page is not 3-pane. `steps` = 用户提问 + 正在工作(展开) +
 * 最终输出(合拢); `body` = 用户提问 + 正在工作(合拢) + 最终输出(展开, 默认).
 */
export type ThreePaneFocus = "steps" | "body" | null;

/**
 * Single user-initiated override per page (updated ONLY on explicit user click,
 * never from mount/render effects):
 * - `"steps"`: user expanded steps (in 3-pane this collapses final output)
 * - `"body"`: user expanded final output / collapsed steps in 3-pane
 * - `"steps-closed"`: user collapsed running steps in 2-pane
 * - `null`: automatic default driven by live run state
 */
export type PageUserOverride = "steps" | "body" | "steps-closed" | null;

export interface PagePaneState {
	panes: 1 | 2 | 3;
	mode: PageLayoutMode;
	isThreePane: boolean;
	stepsExpanded: boolean;
	bodyExpanded: boolean;
	focus: ThreePaneFocus;
}

export function computeThreePaneFocus({
	hasSteps,
	hasBody,
	stepsOpen,
}: {
	hasSteps: boolean;
	hasBody: boolean;
	stepsOpen: boolean;
}): ThreePaneFocus {
	if (!hasSteps || !hasBody) return null;
	return stepsOpen ? "steps" : "body";
}

/**
 * Single authoritative pure resolver for vertical 1 / 2 / 3-pane expansion.
 * Eliminates competing React state maps and guarantees that in 3-pane mode
 * exactly one of `{steps, output}` owns the expanded slot while the other sits
 * collapsed as a header bar.
 */
export function resolvePagePaneState({
	hasSteps,
	hasOutput,
	stepRunning,
	override = null,
}: {
	hasSteps: boolean;
	hasOutput: boolean;
	stepRunning: boolean;
	override?: PageUserOverride;
}): PagePaneState {
	if (!hasSteps && !hasOutput) {
		return {
			panes: 1,
			mode: "1-pane",
			isThreePane: false,
			stepsExpanded: false,
			bodyExpanded: false,
			focus: null,
		};
	}
	if (!hasSteps && hasOutput) {
		return {
			panes: 2,
			mode: "2-pane-body",
			isThreePane: false,
			stepsExpanded: false,
			bodyExpanded: true,
			focus: null,
		};
	}
	if (hasSteps && !hasOutput) {
		// 2-pane (用户提问 + 正在工作/已执行): keep the steps well expanded so
		// the 2nd pane fills the viewport cleanly without a 400px blank void
		// unless the user explicitly folded it. Finished state is communicated
		// by the header ("已执行") and calm yellow/red botanical tone.
		const stepsExpanded = override !== "steps-closed" && override !== "body";
		return {
			panes: 2,
			mode: stepsExpanded ? "2-pane-steps" : "2-pane-steps-collapsed",
			isThreePane: false,
			stepsExpanded,
			bodyExpanded: false,
			focus: null,
		};
	}
	// 3-pane: both steps and output exist. Strictly mutually exclusive!
	const stepsExpanded =
		override === "steps"
			? true
			: override === "body" || override === "steps-closed"
				? false
				: stepRunning;
	return {
		panes: 3,
		mode: stepsExpanded ? "3-pane-expanded" : "3-pane-collapsed",
		isThreePane: true,
		stepsExpanded,
		bodyExpanded: !stepsExpanded,
		focus: stepsExpanded ? "steps" : "body",
	};
}

/** Pure transition for manual clicks on the Steps or Final Output header bar. */
export function nextPageOverride({
	target,
	nextOpen,
	hasOutput,
}: {
	target: "steps" | "body";
	nextOpen: boolean;
	hasOutput: boolean;
}): PageUserOverride {
	if (target === "steps") {
		if (hasOutput) return nextOpen ? "steps" : "body";
		return nextOpen ? "steps" : "steps-closed";
	}
	// Clicking Final Output bar in 3-pane toggles mutual focus with Steps.
	return nextOpen ? "body" : "steps";
}

function textPreviewOf(group: TurnGroup | null): string {
	if (!group) return "";
	if (group.kind === "user") {
		const raw =
			group.message.text ??
			(group.message.blocks ?? [])
				.map((block) => (block.type === "text" ? block.text : ""))
				.join(" ");
		return raw.replace(/\s+/g, " ").trim().slice(0, 48);
	}
	if (group.kind === "processing") {
		const body = group.body.replace(/\s+/g, " ").trim();
		if (body) return body.slice(0, 48);
		return group.totalSteps > 0 ? `${group.totalSteps} 个执行步骤` : "处理中";
	}
	if (group.kind === "terminal") {
		return (group.message.command ?? "终端命令").replace(/\s+/g, " ").trim().slice(0, 48);
	}
	return (group.message.summary ?? group.message.text ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
}

function mergeProcessingGroups(
	first: ProcessingTurnGroup,
	second: ProcessingTurnGroup,
): ProcessingTurnGroup {
	const segments = [...first.segments];
	let extraSteps = 0;
	if (first.body.trim()) {
		segments.push({
			id: `${first.id}:body`,
			steps: [
				{
					key: `${first.id}:body`,
					kind: "text",
					text: first.body,
					format: "markdown",
					messageId: first.id,
					streaming: false,
				},
			],
		});
		extraSteps = 1;
	}
	segments.push(...second.segments);
	const merged: ProcessingTurnGroup = {
		kind: "processing",
		id: second.id,
		messages: [...first.messages, ...second.messages],
		segments,
		totalSteps: first.totalSteps + extraSteps + second.totalSteps,
		hasStreamingStep: first.hasStreamingStep || second.hasStreamingStep,
		runningTools: first.runningTools + second.runningTools,
		steps: [],
		body: second.body || first.body,
		streaming: first.streaming || second.streaming,
		bodyFinished: second.body ? second.bodyFinished : first.bodyFinished,
		stepsFinished: first.stepsFinished && second.stepsFinished,
	};
	Object.defineProperty(merged, "steps", {
		get() {
			return segments.flatMap((segment) => segment.steps);
		},
	});
	return merged;
}

/**
 * Pair each real user message (including mid-turn user steer, which breaks into
 * a new page) with its following assistant processing / reply turn as 1 page.
 * Mid-turn extras (fileMention, compaction, terminal runs) never detach the
 * continuing assistant reply into a user-less phantom page.
 */
export function buildTurnPages(groups: Iterable<TurnGroup>): TurnPage[] {
	const pages: TurnPage[] = [];
	let current: Omit<TurnPage, "number" | "preview" | "isSteer"> | null = null;

	const flush = () => {
		if (!current) return;
		const preview =
			textPreviewOf(current.user) ||
			textPreviewOf(current.processing) ||
			textPreviewOf(current.extras[0] ?? null) ||
			`第 ${pages.length + 1} 页`;
		pages.push({
			...current,
			number: pages.length + 1,
			isSteer: current.user?.message.steering === true,
			preview,
		});
		current = null;
	};

	for (const group of groups) {
		if (group.kind === "user") {
			flush();
			current = { id: group.id, user: group, processing: null, extras: [] };
			continue;
		}
		if (group.kind === "processing") {
			if (!current) {
				current = { id: group.id, user: null, processing: group, extras: [] };
			} else if (current.processing !== null) {
				current.processing = mergeProcessingGroups(current.processing, group);
			} else {
				current.processing = group;
			}
			continue;
		}
		if (!current) {
			current = { id: group.id, user: null, processing: null, extras: [group] };
		} else {
			current.extras.push(group);
		}
	}
	flush();
	return pages;
}

/**
 * Resolve which page index is currently displayed.
 * `pinnedId === null` follows the latest page automatically; a pinned id stays
 * anchored to that exact turn even if older history is prepended or new turns arrive.
 */
export function resolveActivePageIndex(
	pages: readonly TurnPage[],
	pinnedId: string | null,
): number {
	if (pages.length === 0) return -1;
	if (pinnedId === null) return pages.length - 1;
	const found = pages.findIndex((page) => page.id === pinnedId);
	return found >= 0 ? found : pages.length - 1;
}

/**
 * Compute the next pinned page id when navigating to `targetIndex`.
 * Landing on the latest page returns `null` to re-enable auto-follow.
 */
export function selectPageTarget(
	pages: readonly TurnPage[],
	targetIndex: number,
): string | null {
	if (pages.length === 0) return null;
	const clamped = Math.max(0, Math.min(pages.length - 1, Math.trunc(targetIndex)));
	return clamped === pages.length - 1 ? null : pages[clamped].id;
}

/**
 * Fixed 1 / 2 / 3-pane vertical allocation inside one non-scrolling page:
 * - 1 栏: 仅用户提问
 * - 2 栏: 用户提问 + 正在工作(展开/合拢)，或无步骤时的 用户提问 + 最终输出
 * - 3 栏(默认): 用户提问 + 正在工作(合拢) + 最终输出(展开)
 * - 3 栏(手动点开正在工作): 用户提问 + 正在工作(展开) + 最终输出(合拢)
 */
export function computePageLayout({
	hasSteps,
	stepsOpen,
	hasBody,
}: {
	hasSteps: boolean;
	stepsOpen: boolean;
	hasBody: boolean;
}): PageLayout {
	if (hasSteps && hasBody) {
		return stepsOpen
			? { mode: "3-pane-expanded", panes: 3 }
			: { mode: "3-pane-collapsed", panes: 3 };
	}
	if (hasSteps) {
		return stepsOpen
			? { mode: "2-pane-steps", panes: 2 }
			: { mode: "2-pane-steps-collapsed", panes: 2 };
	}
	if (hasBody) {
		return { mode: "2-pane-body", panes: 2 };
	}
	return { mode: "1-pane", panes: 1 };
}

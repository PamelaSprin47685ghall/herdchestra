import { buildTurnGroupsResumable, canReuseGroups, type TurnGroup, type TurnGroupCache } from "./build-steps";
import type { WebState } from "../protocol/types";

export type UserTurnGroup = Extract<TurnGroup, { kind: "user" }>;
export type ProcessingTurnGroup = Extract<TurnGroup, { kind: "processing" }>;
export type ExtraTurnGroup = Exclude<TurnGroup, UserTurnGroup | ProcessingTurnGroup>;

export interface TurnPage {
	/** Only metadata was fetched for a folded interval between remote endpoints. */
	outline?: { blocked: boolean; failed: boolean; attachments: boolean };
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

/** An untouched section keeps following its own automatic default. */
export type PageUserOverride = Readonly<{ steps?: boolean; body?: boolean }>;

export function nextPageOverride(
	previous: PageUserOverride | undefined,
	target: keyof PageUserOverride,
	open: boolean,
): PageUserOverride {
	return { ...previous, [target]: open };
}

export interface PagePaneState extends PageLayout {
	stepsExpanded: boolean;
	bodyExpanded: boolean;
}

export function resolvePagePaneState({
	hasSteps,
	hasOutput,
	stepRunning,
	override,
	showAlongside = false,
}: {
	hasSteps: boolean;
	hasOutput: boolean;
	stepRunning: boolean;
	override?: PageUserOverride;
	showAlongside?: boolean;
}): PagePaneState {
	const stepsExpanded = hasSteps && (override?.steps ?? (stepRunning || !hasOutput || showAlongside));
	return {
		...computePageLayout({ hasSteps, stepsOpen: stepsExpanded, hasBody: hasOutput }),
		stepsExpanded,
		bodyExpanded: hasOutput && (override?.body ?? true),
	};
}

export function promptTitle(message: UserTurnGroup["message"]) {
	const text = message.text || message.blocks?.filter(block => block.type === "text").map(block => block.text).join(" ") || "";
	return text.trim().split(/[\r\n]/, 1)[0].trim().slice(0, 160) || (message.blocks?.some(block => block.type === "image") ? "图片提问" : "无文字提问");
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
	return collectPages(groups).pages;
}

interface TurnProjection {
	messages: WebState["messages"];
	cache: TurnGroupCache;
	pages: TurnPage[];
	lastGroupId?: string;
	tailStart: number;
}

// Each real user prompt seals all groups before it. Even if the last page
// has terminal/file extras or multiple processing groups, only that page
// can grow when the message log proves the sealed prefix is unchanged.
export function projectTurns(messages: WebState["messages"], previous: TurnProjection | null): TurnProjection {
	const resume = previous && canReuseGroups(previous, messages) ? previous : null;
	const { groups, cache } = buildTurnGroupsResumable(messages, resume?.cache ?? null);
	const tail = resume ? groups.slice(resume.tailStart) : groups;
	return { messages, cache, lastGroupId: groups.at(-1)?.id, ...collectPages(tail, resume) };
}

function collectPages(groups: Iterable<TurnGroup>, resume?: TurnProjection | null) {
	const pages = resume ? resume.pages.slice(0, -1) : [];
	let tailStart = resume?.tailStart ?? 0;
	let groupIndex = tailStart;
	let current: Omit<TurnPage, "number" | "preview" | "isSteer"> | null = null;

	const flush = () => {
		if (!current) return;
		const preview =
			textPreviewOf(current.user) ||
			textPreviewOf(current.processing) ||
			textPreviewOf(current.extras[0] ?? null) ||
			`第 ${pages.length + 1} 轮`;
		pages.push({
			...current,
			number: pages.length + 1,
			isSteer: current.user?.message.steering === true,
			preview,
		});
		current = null;
	};

	for (const group of groups) {
		const index = groupIndex++;
		if (group.kind === "user") {
			flush();
			tailStart = index;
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
	return { pages, tailStart };
}

/**
 * History can start halfway through a reply. Keep that fragment in the
 * transcript, but count only real prompts, just like history.earlierTurns.
 */
export function turnBookmarks(pages: readonly TurnPage[]): readonly TurnPage[] {
	return pages[0]?.user ? pages : pages.slice(1);
}

/** Reveal only a clipped bookmark, leaving space for its focus ring. */
export function bookmarkScrollLeft(left: number, width: number, start: number, size: number): number {
	const inset = Math.min(8, Math.max(0, (width - size) / 2));
	if (start - inset < left) return Math.max(0, start - inset);
	if (start + size + inset > left + width) return start + size + inset - width;
	return left;
}

/** Last turn whose start has reached the reading line. Avoid measuring every turn on scroll. */
export function turnIndexAt(count: number, line: number, topAt: (index: number) => number): number {
	let lo = 0;
	let hi = count;
	while (lo < hi) {
		const mid = Math.floor((lo + hi) / 2);
		if (topAt(mid) <= line) lo = mid + 1;
		else hi = mid;
	}
	return count === 0 ? -1 : Math.max(0, lo - 1);
}

/**
 * An absent anchor follows live output. A missing turnTop means history
 * merged a leading reply fragment into its prompt. In that case preserve
 * the text below the reader, including the next complete turn.
 */
export function turnScrollTarget(
	contentHeight: number,
	viewportHeight: number,
	anchor: { turnTop?: number; offset: number; fromEnd: number; aligned: boolean } | null,
) {
	const bottom = Math.max(0, contentHeight - viewportHeight);
	if (!anchor) return { top: bottom, space: 0 };
	const start = anchor.turnTop === undefined
		? contentHeight - anchor.fromEnd
		: anchor.turnTop + anchor.offset;
	const top = Math.max(0, anchor.aligned ? start : Math.min(start, bottom));
	const space = anchor.aligned ? Math.max(0, top + viewportHeight - contentHeight) : 0;
	return { top, space };
}

/** Layout tracks section presence and step expansion. The reply has its own data-body-open. */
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

import type { StepEntry, StepSegment, TurnGroup } from "./build-steps";
import type { UiMessage } from "../protocol/types";

export interface ConversationChapter {
	id: string;
	groupId: string;
	index: number;
	title: string;
	stepCount: number;
	hasTools: boolean;
	position: number;
}

const MAX_CHAPTER_TITLE = 48;

function extractUserText(message: UiMessage): string {
	if (typeof message.text === "string" && message.text.trim()) {
		return message.text;
	}
	if (!Array.isArray(message.blocks)) return "";
	return message.blocks
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join(" ");
}

function cleanChapterTitle(raw: string): string {
	const collapsed = raw.replace(/\s+/g, " ").trim();
	if (!collapsed) return "";
	if (collapsed.length <= MAX_CHAPTER_TITLE) return collapsed;
	return `${collapsed.slice(0, MAX_CHAPTER_TITLE - 1).trimEnd()}…`;
}

function processingHasTools(
	steps: readonly StepEntry[] | undefined,
	segments: readonly StepSegment[] | undefined,
): boolean {
	if (steps && steps.some((step: StepEntry) => step.kind === "tool")) {
		return true;
	}
	if (segments) {
		return segments.some((segment: StepSegment) =>
			segment.steps.some((step: StepEntry) => step.kind === "tool"),
		);
	}
	return false;
}

/**
 * Pure projection from TurnGroups (either plain arrays or persistent GroupLog)
 * to navigable conversation chapters, inspired by DeerFlow's conversation outline.
 */
export function buildConversationChapters(
	groups: Iterable<TurnGroup> | null | undefined,
): ConversationChapter[] {
	if (!groups || typeof groups[Symbol.iterator] !== "function") return [];
	const chapters: Array<Omit<ConversationChapter, "position">> = [];

	for (const group of groups) {
		if (group.kind === "user") {
			const title = cleanChapterTitle(extractUserText(group.message));
			if (!title) continue;
			const index = chapters.length + 1;
			chapters.push({
				id: `chapter-${index}-${group.id}`,
				groupId: group.id,
				index,
				title,
				stepCount: 0,
				hasTools: false,
			});
			continue;
		}
		if (group.kind === "processing" && chapters.length > 0) {
			const current = chapters[chapters.length - 1];
			current.stepCount += Math.max(0, group.totalSteps ?? 0);
			if (processingHasTools(group.steps, group.segments)) {
				current.hasTools = true;
			}
		}
	}

	const denom = chapters.length > 1 ? chapters.length - 1 : 1;
	return chapters.map((chapter, idx) => ({
		...chapter,
		position: chapters.length > 1 ? idx / denom : 0,
	}));
}

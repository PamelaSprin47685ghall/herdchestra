declare module "*/src/shared/prediction-diagnostic.mjs" {
	export function isPredictionDiagnostic(value: unknown): boolean;
}

declare module "*/src/shared/tool-view.mjs" {
	export const MAX_OUTPUT: number;
	export const JS_ECHO_PREFIX: string;
	export function stripAnsi(text: string): string;
	export function stripReplEcho(text: string): string;
	export function languageFor(path: string | undefined, extended?: boolean): string;
	export function lineNumber(value: unknown, fallback: number): number | null;
	export function readRange(args: Record<string, unknown>): string;
	export function describeWorkflowCall(
		name: string,
		args: Record<string, unknown>,
		output: string,
	): Record<string, unknown> | null;
}

declare module "*/src/shared/transcript-groups.mjs" {
	export function isRealUser(message: unknown): boolean;
}

// Minimal type stub for optional `ai` types imported by unmodified vendor DeerFlow ai-elements.
declare module "ai" {
	export type FileUIPart = {
		type: "file";
		url: string;
		mediaType?: string;
		filename?: string;
	};
	export type UIMessage = {
		id?: string;
		role: "system" | "user" | "assistant" | "data" | "tool";
		content?: unknown;
		parts?: unknown[];
	};
	export type ChatStatus = "submitted" | "streaming" | "ready" | "error";
}

declare module "*/src/shared/conversation-search.mjs" {
	export interface SearchHit {
		id: string;
		role: string;
		count: number;
		prefix: string;
		match: string;
		suffix: string;
		full?: boolean;
		offset?: number;
		excerpt?: boolean;
	}
	export function literalPattern(query: string): RegExp;
	export function resultIds(messages: Iterable<unknown>): Set<string>;
	export function findMessage(message: unknown, pattern: RegExp, paired?: ReadonlySet<string>): SearchHit | null;
	export function searchPage(page: unknown, query: string): { ok: boolean; hits?: SearchHit[] };
}

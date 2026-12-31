/**
 * Wire contract for Herdchestra Web UI, matching `src/ui/domain/protocol.mjs`.
 * Accepts both flattened `{ type, ...fields }` and enveloped `{ type, payload }`.
 */

import type { MessageLog } from "./message-log";

export type QueueState = { steering: string[]; followUp: string[]; itemIds?: {steering: (string | null)[]; followUp: (string | null)[]} };

export type MessageRole =
	| "user"
	| "assistant"
	| "system"
	| "tool"
	| "toolResult"
	| "custom"
	| "branchSummary"
	| "compactionSummary"
	| "bashExecution"
	| "pythonExecution"
	| "developer"
	| "fileMention";

export type TextBlock = { type: "text"; text: string };
export type ThinkingBlock = { type: "thinking"; text: string };
export type ToolCallBlock = {
	type: "toolCall";
	id: string;
	toolCallId?: string;
	name: string;
	args?: unknown;
	argsText?: string;
	result?: unknown;
	resultText?: string;
	details?: unknown;
	isError?: boolean;
	status?: ToolStatus;
};
export type ToolBlock = {
	type: "tool";
	toolCallId: string;
	name: string;
	status?: ToolStatus;
	args?: unknown;
	result?: unknown;
	details?: unknown;
};
export type ImageBlock = { type: "image"; url?: string; alt?: string };
export type MessageBlock =
	| TextBlock
	| ThinkingBlock
	| ToolCallBlock
	| ToolBlock
	| ImageBlock;

export type UiMessage = {
  truncated?: boolean;
	id: string;
	role: MessageRole;
	replyTiming?: { startedAt: number; endedAt: number; outcome: "completed" | "failed" | "aborted" };
	replyFailure?: "auth" | "network" | "timeout" | "rate_limit" | "failed" | "empty";
	blocks?: MessageBlock[];
	text?: string;
	streaming?: boolean;
	attribution?: string | null;
	synthetic?: boolean;
	steering?: boolean;
	herdSkill?: boolean;
	timestamp?: number;
	toolCallId?: string;
	toolName?: string;
	isError?: boolean;
	details?: unknown;
	command?: string;
	output?: string;
	exitCode?: number;
	code?: string;
	customType?: string;
	excludeFromContext?: boolean;
	path?: string;
	content?: string;
	summary?: string;
};

export type ToolStatus = "running" | "completed" | "failed" | "error";

export type SubagentStatus = "running" | "completed" | "aborted" | "failed";

export type SubagentToolEntry = {
	name: string;
	status: "running" | "completed" | "failed";
};

export type SubagentRun = {
	id: string;
	agent: string;
	model?: string;
	description: string;
	task: string;
	status: SubagentStatus;
	sessionFile?: string;
	currentTool?: string;
	parentToolCallId?: string;
	recentTools?: SubagentToolEntry[];
	toolCount: number;
	tokens: number;
	durationMs: number;
	startedAt: number;
	updatedAt: number;
	detached?: boolean;
};

export type SubagentTranscriptResponse = {
	ok: boolean;
	file: string;
	scopeId: string;
	sessionId?: string;
	cwd?: string | null;
	parentSession?: string | null;
	lazyPrefixInherited: boolean;
	entryCount: number;
	malformedLines?: number;
	truncated: boolean;
	messages: UiMessage[];
};

export type TodoStatus =
	| "pending"
	| "in_progress"
	| "completed"
	| "blocked"
	| "waiting"
	| "abandoned"
	| "skipped";

export type TodoItem = {
	content?: string;
	status?: TodoStatus | string;
	description?: string;
	todoId?: string;
	budget?: number;
	spent?: number;
	remaining?: number;
	overdraft?: number;
};

export type TodoBudgetItem = {
	id?: string;
	phase?: string;
	content?: string;
	status?: string;
	budget?: number;
	spent?: number;
	remaining?: number;
	overdraft?: number;
};

export type TodoPhase = {
	name?: string;
	tasks: TodoItem[];
};

export type SessionSummary = {
	projectId?: string;
	id: string;
	title?: string | null;
	cwd?: string | null;
	path?: string | null;
	modified?: string | null;
	model?: ModelRef | null;
	messageCount?: number;
	subagentCount?: number;
};

export type ModelRef = {
	provider: string;
	id: string;
	name?: string;
	[key: string]: unknown;
};

export type DraftState = {
	rev: number;
	text: string;
	cursor?: number | { line: number; col: number };
	origin?: "tui" | "web";
	images?: unknown[];
	texts?: unknown[];
	composer?: Record<string, unknown>;
};

export type CompletionItem = {
	value: string;
	label: string;
	description?: string;
	hint?: string;
	disabled?: boolean;
};

export type CompletionState = {
	sourceText?: string;
	open: boolean;
	prefix: string;
	items: CompletionItem[];
	selectedIndex: number;
	enterAccepts: boolean;
};

export type InteractionRequest = {
	id: string;
	kind: string;
	payload?: unknown;
};

export type InteractionError = {
	code?: string;
	message?: string;
	errors?: Record<string, string> | null;
};

export type OverlaySummary = {
	id: string;
	kind?: string;
	title?: string;
};

export type SurfaceNode = {
	id: string;
	kind: string;
	text?: string;
	props?: Record<string, unknown>;
	children: SurfaceNode[];
};

export type SurfaceDocument = {
	root: SurfaceNode;
	focus: string | null;
	settled: string[];
	sf: string | null;
	seq: number;
};

export type TspNode = {
	id: string;
	kind: string;
	text?: string;
	props?: Record<string, unknown>;
	parentId?: string | null;
};

export type WidgetEntry = {
	key: string;
	lines: string[];
};

export type UsageState = {
	tokens?:
		| number
		| {
				input?: number;
				output?: number;
				cacheRead?: number;
				cacheWrite?: number;
				total?: number;
		  };
	contextWindow?: number;
	percent?: number;
	cost?: number | { total?: number };
	context?: {
		tokens?: number;
		token_count?: number;
		contextWindow?: number;
		max_context_tokens?: number;
		percent?: number;
	} | null;
	total?: number;
	[key: string]: unknown;
};

export type SessionModeState = {
	plan?: { status?: string; planFilePath?: string };
	vibe?: { status?: string };
	goal?: { status?: string; objective?: string; tokenBudget?: number };
	loop?: { status?: string; [key: string]: unknown };
	[key: string]: unknown;
};

export type MetaState = {
	composerPrediction?: string | null;
	historyReplyId?: string | null;
	readOnlyHistory?: boolean;
	savedDirectories?: string[];
	model?: ModelRef | null;
	thinkingLevel?: string | null;
	thinkingLevels?: string[];
	modes?: SessionModeState | Record<string, unknown> | null;
	busy?: boolean;
	title?: string | null;
	setStatus?: string | null;
	setWorkingMessage?: string | null;
	fence?: Record<string, unknown> | null;
	[key: string]: unknown;
};

export type Notification = {
	id: string;
	level?: string;
	message: string;
};

export type CommandEntry = {
	command: string;
	status: "pending" | "ok" | "error";
	sessionId?: string;
	code?: string;
	message?: string;
	value?: unknown;
};

export type LiveHistory = {
	hasMore: boolean;
	oldestId: string | null;
	earlierTurns?: number;
};

export type LiveSessionState = {
	messages: MessageLog;
	session: SessionSummary | null;
	history?: LiveHistory;
};

export type PrefixDifference = {
	index: number;
	before: string | null;
	after: string | null;
};

export type PrefixObservation = {
	scopeId: string;
	role: string;
	provider: string | null;
	modelId: string | null;
	sequence: number;
	classification: string;
	format: string | null;
	reason: string | null;
	messageCount: number | null;
	changedFields: string[];
	commonMessages: number | null;
	beforeMessages: number | null;
	firstDifference: PrefixDifference | null;
	timestamp: number;
};

export type ModelLedgerTotal = {
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	cost: number;
	cacheRate: number;
	requests: number;
};

export type ModelLedgerBucket = ModelLedgerTotal & {
	key: string;
	role: "root" | "steward" | "qa" | "devops";
	provider: string;
	modelId: string;
};

export type TelemetryState = {
	prefix: {
		latest: PrefixObservation | null;
		history: PrefixObservation[];
		breakCount: number;
		preservedCount: number;
	};
	ledger: {
		updatedAt: number | null;
		total: ModelLedgerTotal;
		buckets: ModelLedgerBucket[];
	};
};

export type WebState = {
	/** Host lifecycle, independent of late transcript rendering events. */
	turnActive?: boolean;
	transcriptSeq: number;
	subagentViews: Record<string, SubagentTranscriptView>;
	streamRev: number;
	streamDirtyFrom: number;
	commands: Record<string, CommandEntry>;
	session: SessionSummary | null;
	liveSession: LiveSessionState;
	messages: MessageLog;
	streaming: boolean;
	todos: TodoItem[];
	todoPhases: TodoPhase[];
	todoBudget: TodoBudgetItem[];
	queue: QueueState;
	models: ModelRef[];
	model: ModelRef | null;
	thinkingLevel: string | null;
	thinkingLevels: string[];
	modes: SessionModeState | Record<string, unknown>;
	meta: MetaState;
	usage: UsageState | null;
	draft: DraftState;
	completion: CompletionState;
	openInteractions: InteractionRequest[];
	resolvedInteractions: Record<string, string>;
	interactionErrors: Record<string, InteractionError>;
	surfaceDoc: Record<string, TspNode>;
	surface: SurfaceDocument;
	overlays: OverlaySummary[];
	hasLiveOverlay: boolean;
	notifications: Notification[];
	fenceStatus: string | null;
	sessions: SessionSummary[];
	subagents: SubagentRun[];
	toolExecutions: Record<string, ToolExecution>;
	widgets: Record<string, string[] | null>;
	telemetry: TelemetryState;
};

export type SubagentTranscriptView = {
	messages: MessageLog;
	streaming: boolean;
	toolExecutions: Record<string, ToolExecution>;
	busy: boolean;
	streamRev: number;
	streamDirtyFrom: number;
	loaded: boolean;
};

export type ToolExecution = {
	/** The model is composing the call; OMP has not started the tool. */
	preparing?: boolean;
	id: string;
	name: string;
	status: ToolStatus;
	toolCallId?: string;
	toolName?: string;
	args?: unknown;
	argsText?: string;
	partialResult?: unknown;
	result?: unknown;
	details?: unknown;
	isError?: boolean;
	messageId?: string;
};

export type ServerFrame = {
	type: string;
	kind?: string;
	seq?: number;
	ts?: number;
	payload?: unknown;
	[key: string]: unknown;
};

export type DisplayGroup = {
	kind: "user" | "processing" | "assistant" | "terminal" | "boundary" | "other";
	id: string;
	messages: UiMessage[];
};

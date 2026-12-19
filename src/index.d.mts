// Public type declarations for the Herdchestra core engine (`src/index.mjs`).

export type Role = "scout" | "qa" | "devops" | "side";

export interface LaunchItem {
  role: Role;
  name: string | null;
  task: string;
}

export interface LaunchSpec {
  scopeId: string;
  role: Role;
  task: string;
  label: string | null;
  birthReceipt: string;
  parentCapKeys: string[];
  workerModel?: string;
  workerThinking?: string | null;
}

export interface YieldPayload {
  data: unknown;
  error: string | null;
}

export interface WorkerOutcome {
  report?: string;
  yieldPayload?: YieldPayload | null;
  failed?: boolean;
  reason?: string | null;
}

export interface WorkerJobHandle {
  jobId: string | null;
  release: () => void;
}

export interface WorkerSubSessionResult {
  ok: boolean;
  session?: unknown;
  workerStation?: unknown;
  reason?: string;
  [key: string]: unknown;
}

export interface HostPorts {
  sharedWorkers?: () => unknown;
  session?: {
    agentIdOf?: (ctx: unknown) => string | null;
    sessionKeyOf?: (ctx: unknown) => unknown;
    isReadOnlySubagent?: (ctx: unknown) => boolean;
    messagesOf?: (ctx: unknown) => unknown[] | null;
    hasWakeSource?: (ctx: unknown) => boolean;
    settingsOf?: (ctx: unknown) => unknown;
    isTaskBatchEnabled?: (ctx: unknown) => boolean;
    pinTaskStructured?: (ctx: unknown, enabled?: boolean) => boolean;
    contextWindowOf?: (ctx: unknown) => number | null;
    usageTokensOf?: (ctx: unknown) => unknown;
    readPersistedState?: (ctx: unknown) => unknown;
    persistState?: (ctx: unknown, snapshot: unknown) => void;
  };
  prefix?: {
    capture?: (
      ctx: unknown,
      liveMessages: unknown[] | null,
      excludeIds: Set<string>,
    ) => unknown;
    materialize?: (pointer: unknown) => unknown[];
  recordForks?: (
    ctx: unknown,
    forks: Array<{ scopeKey: string; role: string; pointer: unknown; task?: string }>,
  ) => boolean;
  markPendingForks?: (
    ctx: unknown,
    scopes: Array<{ scopeKey: string; role: string }>,
  ) => boolean;
  };
  tools?: {
    listSpecs?: (ctx: unknown) => Array<{
      name: string;
      description: string;
      parameters: unknown;
    }>;
    execute?: (...args: unknown[]) => unknown;
  };
  report?: {
    record?: (domain: string, error: unknown, details?: Record<string, unknown>) => void;
  };
}

export interface TicketsPort {
  canSteer?: boolean;
  steer?: (text: string, ctx?: unknown) => boolean | void | Promise<unknown>;
  canPrompt?: boolean;
  prompt?: (text: string) => unknown;
}

export interface EngineToolSpec {
  name: string;
  label: string;
  description: string;
  parameters: unknown;
  loadMode: string;
  execute: (...args: unknown[]) => unknown;
}

export interface Engine {
  station: (ctx?: unknown) => unknown;
  peekStation: (ctx?: unknown) => unknown;
  hasStation: (ctx?: unknown) => boolean;
  resetSession: (ctx?: unknown) => void;
  userAbort: (ctx: unknown, evidence?: unknown) => unknown;
  isReadOnlySubagent: (ctx: unknown) => boolean;
  registerWorker: (scopeId: string, workerStation: unknown) => unknown;
  unregisterWorker: (scopeId: string) => void;
  hydrateWorker: (scopeId: string, options?: Record<string, unknown>) => unknown;
  resolvePrefix: (scopeId: string, pointer: unknown) => boolean;
  rejectPrefix: (scopeId: string, error: unknown) => boolean;
  tools: ReadonlyArray<EngineToolSpec>;
  text: { preload: () => number };
}

export interface CreateEngineOptions {
  host?: HostPorts;
  tickets?: TicketsPort;
  env?: Record<string, string | undefined>;
}

export function createEngine(options?: CreateEngineOptions): Engine;

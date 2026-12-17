import type { SessionSummary } from "../protocol/types";

/**
 * Project grouping for the sidebar and the new-session picker.
 *
 * `cwd` is the only project identity omp records, so it is the group key: two
 * sessions created in the same directory belong to the same project even when
 * their titles have nothing in common.
 */

export const UNASSIGNED_PROJECT = "__unassigned__";
export const UNASSIGNED_LABEL = "未归属项目";

export type ProjectGroup = {
  cwd: string;
  name: string;
  sessions: SessionSummary[];
  /** Sessions with a live instance (or a launch in flight) in this project. */
  liveCount: number;
  /** Newest `modified` in the group, epoch ms; 0 when unknown. */
  latest: number;
};

export type ProjectOption = {
  cwd: string;
  name: string;
  latest: number;
  count: number;
};

/** `/a/b/` and `/a/b` are one project; `/` stays `/`. */
export function normalizeCwd(cwd?: string | null): string {
  const value = typeof cwd === "string" ? cwd.trim() : "";
  if (!value) return "";
  const trimmed = value.replace(/\/+$/, "");
  return trimmed || "/";
}

export function projectName(cwd?: string | null): string {
  const key = normalizeCwd(cwd);
  if (!key) return UNASSIGNED_LABEL;
  if (key === "/") return "/";
  const parts = key.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? key;
}

/**
 * `modified` arrives as epoch milliseconds from the catalog and as an ISO
 * string from the TUI's own session list, so both must resolve. `Date.parse`
 * only understands the string form — it turned every numeric stamp into NaN,
 * which collapsed every order key to "now" and left the list sorted by name.
 */
function modifiedAt(session: SessionSummary): number {
  const value = session.modified;
  if (value === null || value === undefined || value === "") return 0;
  const parsed = new Date(value).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Sort keys, frozen per session id.
 *
 * `modified` is the jsonl file's mtime, and merely *opening* a session appends
 * to that file (measured: +160 bytes on resume, mtime = startup second), so
 * ordering by it lifted the clicked row — and with it the whole project — to
 * the top on every click. Selection must only select, so a session keeps the
 * key it was first seen with.
 *
 * Keys are seeded from `modified`, which keeps the very first paint sorted by
 * recency; a session without a date at all (a launch that the catalog has not
 * indexed yet) is seeded as "now" so it shows up at the top where the user just
 * created it.
 */
export type OrderBook = Map<string, number>;

export function seedOrderBook(
  previous: OrderBook,
  sessions: SessionSummary[],
  now = Date.now(),
): OrderBook {
  const book: OrderBook = new Map();
  for (const session of sessions) {
    if (!session?.id) continue;
    const known = previous.get(session.id);
    book.set(session.id, known ?? (modifiedAt(session) || now));
  }
  return book;
}

function orderKey(session: SessionSummary, book: OrderBook | undefined, now: number): number {
  const known = book?.get(session.id);
  if (typeof known === "number") return known;
  return modifiedAt(session) || now;
}

/**
 * One group per project directory, ordered by recency only — a live instance
 * never moves a project or a row. `order` freezes each row's key (see
 * `seedOrderBook`); without it the keys fall back to `modified`.
 * `pendingCwds` covers a launch that has no catalog session yet: the project
 * must appear (and look busy) while its session is still starting.
 */
export function groupSessionsByProject(
  sessions: SessionSummary[],
  options: {
    liveIds?: string[];
    pendingCwds?: (string | null | undefined)[];
    order?: OrderBook;
    now?: number;
  } = {},
): ProjectGroup[] {
  const live = new Set((options.liveIds ?? []).filter(Boolean));
  const book = options.order;
  const now = options.now ?? Date.now();
  const groups = new Map<string, ProjectGroup>();

  const ensure = (cwd: string): ProjectGroup => {
    const key = normalizeCwd(cwd);
    let group = groups.get(key);
    if (!group) {
      group = {
        cwd: key,
        name: key ? projectName(key) : UNASSIGNED_LABEL,
        sessions: [],
        liveCount: 0,
        latest: 0,
      };
      groups.set(key, group);
    }
    return group;
  };

  const pending: ProjectGroup[] = [];
  for (const cwd of options.pendingCwds ?? []) {
    if (typeof cwd === "string" && normalizeCwd(cwd)) pending.push(ensure(cwd));
  }

  for (const session of sessions) {
    if (!session?.id) continue;
    const group = ensure(session.cwd ?? "");
    group.sessions.push(session);
    group.latest = Math.max(group.latest, orderKey(session, book, now));
    if (live.has(session.id)) group.liveCount += 1;
  }

  for (const group of pending) {
    // A starting instance is live even before its session is indexed, but it
    // must not double count when the catalog already lists that session.
    if (group.liveCount === 0) group.liveCount = 1;
    // A project whose launch is still in flight belongs at the top: the user
    // just asked for it.
    if (group.sessions.length === 0) group.latest = Math.max(group.latest, now);
  }

  for (const group of groups.values()) {
    group.sessions.sort(
      (a, b) =>
        orderKey(b, book, now) - orderKey(a, book, now) ||
        (a.title ?? "").localeCompare(b.title ?? "") ||
        a.id.localeCompare(b.id),
    );
  }

  return [...groups.values()].sort((a, b) => {
    const unassignedA = a.cwd === "" ? 1 : 0;
    const unassignedB = b.cwd === "" ? 1 : 0;
    return (
      unassignedA - unassignedB ||
      b.latest - a.latest ||
      a.name.localeCompare(b.name) ||
      a.cwd.localeCompare(b.cwd)
    );
  });
}

/**
 * Search keeps a group whole when the project itself matches, and trims it to
 * the matching sessions otherwise — so a query never hides the project header
 * that explains why a session is listed.
 */
export function filterProjectGroups(groups: ProjectGroup[], query: string): ProjectGroup[] {
  const q = query.trim().toLowerCase();
  if (!q) return groups;
  const result: ProjectGroup[] = [];
  for (const group of groups) {
    if (`${group.name} ${group.cwd}`.toLowerCase().includes(q)) {
      result.push(group);
      continue;
    }
    const sessions = group.sessions.filter((session) =>
      `${session.title ?? ""} ${session.id} ${session.cwd ?? ""}`.toLowerCase().includes(q),
    );
    if (sessions.length) result.push({ ...group, sessions });
  }
  return result;
}

/** Picker rows: real directories only, most recently used first. */
export function projectOptions(groups: ProjectGroup[]): ProjectOption[] {
  return groups
    .filter((group) => group.cwd !== "")
    .map((group) => ({
      cwd: group.cwd,
      name: group.name,
      latest: group.latest,
      count: group.sessions.length,
    }));
}

type LiveLike = { id?: string | null; title?: string | null; cwd?: string | null } | null | undefined;

/**
 * Catalog sessions plus the live instances', keyed by id.
 *
 * The catalog carries `modified`/`messageCount`; an instance only reports
 * `title` and `cwd`. Taking the instance record wholesale dropped the date
 * ("无日期") and let a null title overwrite a good one, so each field falls back
 * to whichever source has it.
 */
export function mergeInstanceSessions(
  catalog: SessionSummary[],
  instances: { session?: LiveLike }[] = [],
  live?: LiveLike,
): SessionSummary[] {
  const byId = new Map<string, SessionSummary>();
  for (const session of catalog) {
    if (session?.id) byId.set(session.id, session);
  }

  const apply = (entry: LiveLike) => {
    const id = entry?.id;
    if (typeof id !== "string" || !id) return;
    const known = byId.get(id);
    byId.set(id, {
      ...(known ?? { modified: null }),
      id,
      title: entry?.title ?? known?.title ?? null,
      cwd: entry?.cwd ?? known?.cwd ?? null,
    });
  };

  for (const item of instances) apply(item?.session ?? null);
  apply(live ?? null);
  return [...byId.values()];
}

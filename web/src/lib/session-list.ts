import type { Project } from "./project-import";
import type { SessionSummary } from "../protocol/types";

const SESSION_LIST_KEY = "herd.omp-ui.session-list";
export type UnreadMarker = { revision: string; manual: boolean };
export type SessionList = { pinned: string[]; archived: string[]; unread?: ReadonlyMap<string, UnreadMarker> };

// Only the manager supplies unread revisions. Never import them from legacy storage.
export function unreadMarkers(raw: unknown) {
	const markers = new Map<string, UnreadMarker>();
	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (typeof item?.id === "string" && typeof item.revision === "string" && item.revision) {
				markers.set(item.id, { revision: item.revision, manual: item.manual === true });
			}
		}
	}
	return markers;
}
export type Placement = "pinned" | "archived" | "normal";

function cleanIds(items: unknown): string[] {
	if (!Array.isArray(items)) return [];
	return [...new Set(items.filter(id => typeof id === "string" && id.trim() && id.trim() === id))];
}

export function normalizeSessionList(value: { pinned?: unknown; archived?: unknown }): SessionList {
	const pinned = cleanIds(value?.pinned);
	const known = new Set(pinned);
	return { pinned, archived: cleanIds(value?.archived).filter(id => !known.has(id)) };
}

// Only retire local preferences after the manager acknowledges the import.
// A lost reply is safe to retry since the server only fills unknown IDs.
export async function syncSessionList(
	sync: (legacy: SessionList) => Promise<void>,
	storage = () => localStorage,
) {
	let raw: string | null = null;
	let legacy: SessionList = { pinned: [], archived: [] };
	try {
		raw = storage().getItem(SESSION_LIST_KEY);
		if (raw) legacy = normalizeSessionList(JSON.parse(raw));
	} catch {
		// A blocked or malformed local store must not prevent a server read.
		raw = null;
	}
	await sync(legacy);
	try {
		if (raw && storage().getItem(SESSION_LIST_KEY) === raw) storage().removeItem(SESSION_LIST_KEY);
	} catch {
		// Storage may have been disabled during the request.
	}
}

export type StartingSession = { instanceId: string; title?: string | null; cwd?: string | null };
type Folder = { project?: Project; cwd: string; label: string; sessions: SessionSummary[]; starting: StartingSession[] };

export function dirLabel(cwd: string) {
	return cwd.split(/[\\/]/).filter(Boolean).pop() || cwd || "未指定目录";
}

function modified(session: SessionSummary) {
	return Date.parse(session.modified ?? "") || 0;
}

// The selected transcript can still be flushing when the manager reports idle.
export function busySessions(liveIds: string[], busyIds: string[], current: string | null, streaming: boolean) {
	const busy = new Set(busyIds);
	if (current && !liveIds.includes(current) && streaming) busy.add(current);
	return busy;
}

export function folderPreview(sessions: SessionSummary[], busy: Set<string>, active: string | null, unread?: SessionList["unread"]) {
	return sessions.filter((session, index) => index < 5 || session.id === active || busy.has(session.id) || unread?.has(session.id));
}

export function groupSessions(
	sessions: SessionSummary[], list: SessionList, busy: Set<string>, starting: StartingSession[] = [],
	projects: Iterable<string> = [], metadata?: ReadonlyMap<string, Project>,
) {
	const remaining = new Map(sessions.map(session => [session.id, session]));
	const take = (ids: string[]) => {
		const rows: SessionSummary[] = [];
		for (const id of ids) {
			const session = remaining.get(id);
			if (session) {
				rows.push(session);
				remaining.delete(id);
			}
		}
		return rows;
	};
	// Pins are shortcuts. Keep the same row in its chronological project list.
	const pinIds = new Set(list.pinned);
	const pinned = Array.from(pinIds).flatMap(id => remaining.get(id) ?? []);
	// Keep background work visible until it finishes, even when archived.
	const archived = take(list.archived.filter(id => !pinIds.has(id) && !busy.has(id)));
	// Paths with only archived history need labels but must not create phantom folders.
	const projectPaths = Array.from(projects);
	const paths = new Set(projectPaths);
	for (const session of sessions) paths.add(session.cwd ?? "");
	for (const instance of starting) paths.add(instance.cwd ?? "");
	const projectLabels = new Map<string, { name: string; label: string; destination?: string }>();
	const counts = new Map<string, number>();
	for (const cwd of paths) {
		const name = metadata?.get(cwd)?.displayName || dirLabel(cwd);
		projectLabels.set(cwd, { name, label: name });
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	for (const [cwd, project] of projectLabels) {
		if (cwd && (counts.get(project.name) ?? 0) > 1) {
			project.label = metadata?.get(cwd)?.displayName ? project.name + " · " + cwd : cwd;
		}
	}

	// Insertion order follows the newest row, independent of selection.
	const byPath = new Map<string, Folder>();
	function folder(cwd = "") {
		let group = byPath.get(cwd);
		if (!group) {
			const project = metadata?.get(cwd);
			const entry = projectLabels.get(cwd)!;
			// Some history has a label but no corresponding project in the sidebar.
			if (cwd) entry.destination = cwd;
			group = { ...(project && { project }), cwd, label: entry.label, sessions: [], starting: [] };
			byPath.set(cwd, group);
		}
		return group;
	}
	for (const instance of starting) folder(instance.cwd ?? "").starting.push(instance);
	const ordered = Array.from(remaining.values()).sort((a, b) => modified(b) - modified(a) || a.id.localeCompare(b.id));
	for (const session of ordered) folder(session.cwd ?? "").sessions.push(session);
	// Append projects with no visible rows without disturbing activity order.
	for (const cwd of projectPaths) folder(cwd);
	return { pinned, archived, folders: Array.from(byPath.values()), projectLabels };
}

// A bookmark for the same workbench. Never include pairing or login parameters.
export function sessionLink({ origin }: URL, id: string): string {
	return origin + "/?session=" + encodeURIComponent(id);
}

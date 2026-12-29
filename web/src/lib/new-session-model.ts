import type { BridgeClient } from "../protocol/client";
import { isRecord } from "../protocol/guards";
import { normalizeModel, normalizeSession, pickSnapshot } from "../protocol/reducers/normalize";
import { selectModelKey } from "../protocol/selectors";
import type { ServerFrame } from "../protocol/types";

export function modelTarget(frame: ServerFrame, selectedId: string | undefined) {
	const snap = pickSnapshot(frame);
	const session = normalizeSession(snap.session);
	if (!session?.cwd || session.id !== selectedId) return;
	const current = normalizeModel(isRecord(snap.meta) ? snap.meta.model : null) ?? normalizeModel(snap.model) ?? session.model;
	const startupModel = selectModelKey(current ?? null);
	if (!startupModel) return;
	return { sessionId: session.id, directory: session.cwd, startupModel };
}

export type ModelTarget = NonNullable<ReturnType<typeof modelTarget>>;

// Resolve against the destination after the manager confirms the new session.
// OMP has already applied native fixed roles and any explicit launch overrides.
export async function applyNewSessionModel(
	client: Pick<BridgeClient, "projectSettings" | "setSessionModel" | "startVibe">,
	target: ModelTarget,
	current: () => boolean,
) {
	const { sessionId, directory } = target;
	const read = (scope: "global" | "project") => client.projectSettings({ sessionId, directory, scope });
	let settings;
	try {
		settings = await read("project");
	} catch (error) {
		if (!(error instanceof Error && error.message === "not_project")) throw error;
		if (!current()) return;
		settings = await read("global");
	}
	if (!current() || !isRecord(settings) || !isRecord(settings.effective)) return;
	// Plan may have selected a dedicated planning model. Respect that selection.
	if (settings.effective.plan === true) return;
	try {
		if (settings.effective.model === "last") await restoreLastModel(client, target, settings);
	} finally {
		if (current() && settings.effective.vibe === true) await client.startVibe({ sessionId, directory });
	}
}

async function restoreLastModel(client: Pick<BridgeClient, "setSessionModel">, target: ModelTarget, settings: Record<string, unknown>) {
	const { startupModel } = target;
	if (!isRecord(settings.sources) || !isRecord(settings.recent)) throw new Error("recent_model_unavailable");
	const key = settings.sources.model === "project" ? settings.recent.project : settings.recent.global;
	if (typeof key !== "string" || !/^[^/\s]+\/\S+$/.test(key) || key === startupModel) return;
	const slash = key.indexOf("/");
	await client.setSessionModel(key.slice(0, slash), key.slice(slash + 1), target);
}

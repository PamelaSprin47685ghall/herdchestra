// Read-only tree projection of the native, authoritative budgeted todo ledger.
// No parallel plan, inferred budget, changed task IDs or task mutation. Native
// mutations remain init/append/start/done/rm/drop via the existing todo ticket.
import { createHash } from "node:crypto";

const ROOT = "/todo";
const VIEW_PATH = /^\/todo(?:\/[a-z0-9][a-z0-9-]*){0,2}$/;
const ACTIVE = new Set(["pending", "in_progress", "completed"]);
const HISTORICAL = new Set(["abandoned", "removed"]);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function phaseSlug(phase) {
	// Native phases can be arbitrary strings. The suffix is stable when other
	// phases are inserted or removed, and the original phase is always displayed.
	const title = phase.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "") || "phase";
	const digest = createHash("sha256").update(phase, "utf16le").digest("hex").slice(0, 16);
	return `${title}-${digest}`;
}

/** Build only a fresh display object from station.todoBudgetSnapshot(). */
export function projectPlanLedger(snapshot) {
	if (!isObject(snapshot) || !Array.isArray(snapshot.items)) {
		throw new TypeError("Native todo budget snapshot with items is required.");
	}
	const view = { [ROOT]: { text: "Todo" } };
	const phaseNames = new Map();
	const seenIds = new Set();

	for (const item of snapshot.items) {
		if (!isObject(item) || !/^T[1-9][0-9]*$/.test(item.id) || typeof item.phase !== "string"
			|| typeof item.content !== "string" || (!ACTIVE.has(item.status) && !HISTORICAL.has(item.status))) {
			throw new TypeError("Invalid native budgeted todo snapshot entry.");
		}
		if (seenIds.has(item.id)) throw new TypeError("Duplicate native todo ID: " + item.id);
		seenIds.add(item.id);
		// Native rm/drop close a task rather than destroying its history. Do not
		// bring a closed/discarded task back into the actionable work plan.
		if (HISTORICAL.has(item.status)) continue;
		const slug = phaseSlug(item.phase);
		if (phaseNames.has(slug) && phaseNames.get(slug) !== item.phase) {
			throw new Error("Ambiguous native todo phase projection.");
		}
		phaseNames.set(slug, item.phase);
		const path = ROOT + "/" + slug;
		if (!Object.hasOwn(view, path)) view[path] = { text: item.phase };
		const task = { text: item.content, id: item.id, status: item.status };
		for (const key of ["budget", "spent", "remaining", "overdraft"]) {
			if (!Number.isFinite(item[key]) || item[key] < 0) {
				throw new TypeError("Invalid native todo accounting field: " + key);
			}
			task[key] = item[key];
		}
		view[path + "/" + item.id.toLowerCase()] = task;
	}
	if (isObject(snapshot.panhandle) && snapshot.panhandle.count > 0) {
		view[ROOT].panhandle = structuredClone(snapshot.panhandle);
	}
	return view;
}

/** G2-style subtree read. The returned object is not a mutable plan. */
export function getPlanLedger(snapshot, path = ROOT) {
	if (typeof path !== "string" || path.length > 512 || !VIEW_PATH.test(path)) {
		return { ok: false, code: "INVALID_PLAN_PATH", message: "Use /todo, /todo/<phase-slug> or /todo/<phase-slug>/tN from the current view." };
	}
	let view;
	try { view = projectPlanLedger(snapshot); }
	catch (err) {
		return { ok: false, code: "INVALID_PLAN_SNAPSHOT", message: String(err.message ?? err) };
	}
	if (!Object.hasOwn(view, path)) {
		return { ok: false, code: "PLAN_PATH_NOT_FOUND", message: "No such path in the current native todo plan: " + path };
	}
	return {
		ok: true,
		view: Object.fromEntries(Object.entries(view).filter(([key]) => key === path || key.startsWith(path + "/"))),
	};
}

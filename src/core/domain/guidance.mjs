// DRY per-turn pointers to systemPrompt sections, concise worker birth receipts,
// and settled-subscope wake prompt delegation.
//
// Full workflow and role rules live once in `resources/prompts/constitution.md`
// (injected into `systemPrompt`); per-turn receipts only remind and point back
// to the relevant section instead of copying prose.

import { normalizeRole, roleSpec } from "./roles.mjs";
import { formatSubscopeWakePrompt } from "./transplant.mjs";

export const DIRECT_PRODUCT_HINT =
	"Reminder: if the problem looks simpler than the evidence, apply system prompt §Algorithm G and pass the uncovered axes/constraints to QA (without skipping the Golden Workflow).";

const MODE_POINTERS = Object.freeze({
	MAIN:
		"Reminder: follow system prompt §Herdchestra Workflow & §Mode: MAIN (read-only orchestrator; fan out disjoint subagents, park when waiting, verify integration evidence before closing).",
	INVESTIGATE:
		"Reminder: follow system prompt §Mode: SCOUT (read-only; reuse inherited prefix, read edit anchors with ranges/:raw, finish with yield({ data, error, key, relax }) keeping key anchors, dropping noise via none).",
	QA:
		"Reminder: follow system prompt §Mode: QA (adversarial CCT + §Algorithm G axes, assigned test files only; finish with yield({ data, error, key, relax })).",
	DEVOPS:
		"Reminder: follow system prompt §Mode: DEVOPS (reuse inherited prefix, edit assigned disjoint files only, DRY/KISS; finish with yield({ data, error, key, relax })).",
	SIDE:
		"Reminder: follow system prompt §Mode: SIDE (independent side-track work orthogonal to the main thread; reuse inherited prefix, finish with yield({ data, error, key, relax })).",
});

export function stewardReceiptGuide(mode, stewardMode = null) {
	const base =
		typeof mode === "string" && Object.hasOwn(MODE_POINTERS, mode) ? MODE_POINTERS[mode] : "";
	if (base === "") return "";
	if (stewardMode !== "sync") return base;
	return `${base} Sync foreground role in this session (no fork): finish with yield({ data, error, key, relax }) to return to MAIN. Steering—user turns and settled async reports—arrives during sync and does not exit it. Only MAIN dispatches task.`;
}

export function stewardCompactGuide(mode, stewardMode = null) {
	return stewardReceiptGuide(mode, stewardMode);
}

export function syncEntryText(item = {}) {
	const role = item?.role;
	const label = typeof role === "string" && role !== "" ? role : "role";
	const name = typeof item?.name === "string" && item.name.trim() !== "" ? ` (${item.name.trim()})` : "";
	const task = typeof item?.task === "string" && item.task.trim() !== "" ? item.task.trim() : "Continue the requested work.";
	return [
		`Entered sync ${label}${name} in this same session: no fork, no new subagent, and no model switch.`,
		`Task: ${task}`,
		"Steering—user turns and settled async reports—arrives during sync and does not exit it. This role cannot dispatch task. Done? Call `yield({ data, error, key, relax })` to return to MAIN.",
	].join("\n");
}

export function workerBirthReceipt(scopeId, task, role = "qa") {
	const workerRole = normalizeRole(role);
	const spec = roleSpec(workerRole);
	// Receipt modes name the capability mode (INVESTIGATE); the constitution
	// section for scout is §Mode: SCOUT.
	const section = workerRole === "scout" ? "SCOUT" : spec.mode;
	return [
		`You are now in the scope ${scopeId},`,
		`Role: ${spec.label} (${workerRole}). Follow system prompt §Herdchestra Workflow & §Mode: ${section}.`,
		`Task: ${task}`,
		"Finish with `yield({ data, error, key, relax })`: put the handover in the structured payload once—do not repeat it in prose. Your `relax` rules tighten the shared prefix; the transplanted record carries no `yield` call or result.",
		...(workerRole === "scout" ? [DIRECT_PRODUCT_HINT] : []),
	].join("\n");
}

export function qaBirthReceipt(scopeId, task) {
	return workerBirthReceipt(scopeId, task, "qa");
}

export function formatReports(reports, syncRole = null) {
	const role = typeof syncRole === "string" && syncRole.trim() !== "" ? syncRole.trim() : null;
	return formatSubscopeWakePrompt(reports, role);
}

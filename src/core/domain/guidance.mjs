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
		"Reminder: follow system prompt §Mode: SCOUT (read-only; reuse inherited prefix, read edit anchors with ranges/:raw, finish with yield({ data, error, key, relax }) keeping key anchors and dropping noise).",
	QA:
		"Reminder: follow system prompt §Mode: QA (adversarial CCT + §Algorithm G axes, assigned test files only; finish with yield({ data, error, key, relax })).",
	DEVOPS:
		"Reminder: follow system prompt §Mode: DEVOPS (reuse inherited prefix, edit assigned disjoint files only, DRY/KISS; finish with yield({ data, error, key, relax })).",
	SIDE:
		"Reminder: follow system prompt §Mode: SIDE (independent side-track work orthogonal to the main thread; reuse inherited prefix, finish with yield({ data, error, key, relax })).",
});

export function stewardReceiptGuide(mode) {
	return typeof mode === "string" && Object.hasOwn(MODE_POINTERS, mode) ? MODE_POINTERS[mode] : "";
}

export function stewardCompactGuide(mode) {
	return stewardReceiptGuide(mode);
}

export function workerBirthReceipt(scopeId, task, role = "qa") {
	const workerRole = normalizeRole(role);
	const spec = roleSpec(workerRole);
	return [
		`You are now in the scope ${scopeId},`,
		`Role: ${spec.label} (${workerRole}). Follow system prompt §Herdchestra Workflow & §Mode: ${spec.mode}.`,
		`Task: ${task}`,
		"Finish with `yield({ data, error, key, relax })`: your relax rules tighten the shared prefix, your relaxed working record transplants before the final wake prompt, and your structured payload delivers in that prompt.",
		...(workerRole === "scout" ? [DIRECT_PRODUCT_HINT] : []),
	].join("\n");
}

export function qaBirthReceipt(scopeId, task) {
	return workerBirthReceipt(scopeId, task, "qa");
}

export function formatReports(reports) {
	return formatSubscopeWakePrompt(reports);
}

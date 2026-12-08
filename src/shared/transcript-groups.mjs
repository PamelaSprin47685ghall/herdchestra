/**
 * Display-grouping predicates shared by the Node UI bridge
 * (`src/ui/domain/transcript.mjs`) and the browser SPA
 * (`web/src/lib/build-steps.ts`).
 *
 * Pure isomorphic ESM: zero Node built-ins, zero DOM APIs.
 */

export function isRealUser(message) {
	if (message?.role !== "user") return false;
	if (message.herdSkill === true || message.synthetic === true) return false;
	return message.attribution !== "agent";
}

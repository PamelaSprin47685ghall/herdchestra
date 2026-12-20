import { expect, test } from "bun:test";
import { steerNativeAdvice } from "../../src/host/advisor-steer.mjs";
import { setSessionToolDescriptors } from "../../src/host/tool-descriptors.mjs";

test("native admission remains authoritative, live lower severities use asides only, blockers/idle/stops stay native", async () => {
	const native = [], queue = [];
	const session = { agent: { state: { isStreaming: true, messages: [] } }, yieldQueue: { enqueue: (...x) => queue.push(x) } };
	let pending, accepted = true;
	const tool = {
		onAdvice: (...x) => native.push(x),
		flushDeferredNotes() { if (pending) this.onAdvice(pending.note, pending.severity); pending = undefined; },
		async execute(id, args, signal) {
			if (!accepted || signal?.aborted) return { content: [{ type: "text", text: "Rejected" }] };
			if (args.severity === "blocker") this.onAdvice(args.note, args.severity);
			else pending = args;
			return { content: [{ type: "text", text: "Queued for the end of the turn. Do not re-raise." }] };
		},
	};
	const execute = steerNativeAdvice(tool, session, () => "Criticizer");
	await execute("inactive", { note: "inactive", severity: "nit" });
	expect(queue).toEqual([]);
	pending = undefined;
	setSessionToolDescriptors(session, undefined, true);
	for (const severity of ["nit", "concern", "blocker"]) await execute(severity, { note: severity, severity });
	expect(queue.map(([channel, entry]) => [channel, entry.severity])).toEqual([["advisor", "nit"], ["advisor", "concern"]]);
	expect(native).toEqual([["blocker", "blocker"]]);
	accepted = false;
	await execute("deduped", { note: "not admitted" });
	expect(queue).toHaveLength(2);
	accepted = true;
	session.isAborting = true;
	await execute("stopping", { note: "stopping", severity: "concern" });
	tool.flushDeferredNotes();
	expect(queue).toHaveLength(2);
	expect(native.at(-1)).toEqual(["stopping", "concern"]);
});

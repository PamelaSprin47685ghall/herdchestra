import { hasSessionToolDescriptorPolicy } from "./tool-descriptors.mjs";

const DEFERRED = "Queued for the end of the turn. Do not re-raise.";
const pins = new WeakMap();

// Observe the real owning solver, not the advisor's own streaming state.
function canSteer(session) {
	const agent = session?.agent;
	if (!hasSessionToolDescriptorPolicy(session) || !agent?.state?.isStreaming ||
		agent.isAborting || session.isAborting || session.getPlanModeState?.()?.enabled ||
		typeof session.yieldQueue?.enqueue !== "function") return false;
	const tail = agent.state.messages?.findLast?.(m => !(m.role === "custom" && m.customType === "advisor"));
	return !(tail?.role === "assistant" && tail.stopReason === "stop" &&
		tail.content?.some?.(c => c.type === "text" && c.text?.trim()) &&
		!tail.content?.some?.(c => c.type === "toolCall"));
}

// The 19.8 native AdviseTool already owns admission, rank, budget, cancellation
// and dedupe. Leave it intact; accelerate accepted deferred notes without
// resetting its budget and route lower severities into OMP's native aside
// queue (a real in-run steer delivered at safe step boundaries).
export function steerNativeAdvice(tool, session, source) {
	if (pins.has(tool)) return pins.get(tool);
	const descriptor = Object.getOwnPropertyDescriptor(tool, "onAdvice");
	const original = descriptor?.value;
	if (!descriptor?.writable || typeof original !== "function" ||
		typeof tool.flushDeferredNotes !== "function" || typeof tool.execute !== "function") return null;
	tool.onAdvice = function onAdvice(note, severity, ...rest) {
		if (severity !== "blocker" && canSteer(session)) {
			session.yieldQueue.enqueue("advisor", { note, severity, advisor: source() });
			return;
		}
		return Reflect.apply(original, this, [note, severity, ...rest]);
	};
	const execute = tool.execute;
	const wrappedExecute = async (...args) => {
		const result = await Reflect.apply(execute, tool, args);
		if (args[1]?.severity !== "blocker" && !args[2]?.aborted && canSteer(session) &&
			result?.content?.some?.(part => part.type === "text" && part.text === DEFERRED)) {
			tool.flushDeferredNotes();
			return { ...result, content: result.content.map(part => part.text === DEFERRED
				? { ...part, text: "Queued for the next safe model boundary. Do not re-raise." } : part) };
		}
		return result;
	};
	pins.set(tool, wrappedExecute);
	return wrappedExecute;
}

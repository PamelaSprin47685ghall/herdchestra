import { REPLY_TIMING } from "../domain/reply-timing.mjs";

// The hook guard owns error reporting. This entry never enters model context.
export async function saveReplyTiming(ctx, pi, timing) {
	const manager = ctx?.sessionManager;
	if (typeof manager?.appendCustomEntry === "function") {
		await manager.appendCustomEntry(REPLY_TIMING, timing);
	} else {
		await pi.appendEntry?.(REPLY_TIMING, timing);
	}
	return { ok: true };
}

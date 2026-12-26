// Bridge to omp's process-global AgentRegistry / AgentLifecycleManager for
// subagent live sessions. Every host access is guarded: a missing export or a
// session without the expected method degrades to a readable failure code
// instead of throwing into the extension host.

import { transcriptFromAgentMessages, uiMessageFromAgentMessage } from "../domain/transcript.mjs";

function stableId(value) {
	return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

function refFileOf(ref) {
	const direct = stableId(ref?.sessionFile);
	if (direct) return direct;
	const session = ref?.session;
	try {
		return stableId(session?.sessionFile ?? session?.sessionManager?.getSessionFile?.()) ?? null;
	} catch {
		return null;
	}
}

export function seedSubagentTranscript(session) {
	let rawMessages = [];
	try {
		rawMessages = Array.isArray(session?.messages) ? session.messages : [];
	} catch {
		rawMessages = [];
	}
	const messages = transcriptFromAgentMessages(rawMessages);
	let streaming = null;
	let streamMessage = null;
	try {
		streamMessage = session?.agent?.state?.streamMessage ?? null;
	} catch {
		streamMessage = null;
	}
	if (streamMessage && typeof streamMessage === "object") {
		streaming = uiMessageFromAgentMessage(streamMessage, `stream:${messages.length}`, true);
	}
	let busy = Boolean(streaming);
	try {
		busy = busy || session?.isStreaming === true || session?.runStartedAt !== undefined;
	} catch {
		// Keep the streaming-derived answer.
	}
	return { messages, streaming, busy };
}

export function createSubagentHub({ pi, record, loadRoot, loadLifecycle } = {}) {
	let rootPromise = null;
	let lifecyclePromise = null;

	async function rootModule() {
		const injected = pi?.pi ?? null;
		if (injected?.AgentRegistry) return injected;
		if (loadRoot) return await loadRoot();
		if (!rootPromise) {
			rootPromise = import("@oh-my-pi/pi-coding-agent").catch(() => null);
		}
		return await rootPromise;
	}

	async function lifecycleModule() {
		const injected = pi?.pi ?? null;
		if (injected?.AgentLifecycleManager) return injected;
		if (loadLifecycle) return await loadLifecycle();
		if (!lifecyclePromise) {
			lifecyclePromise = import("@oh-my-pi/pi-coding-agent/registry/agent-lifecycle").catch(
				() => null,
			);
		}
		return await lifecyclePromise;
	}

	async function registry() {
		try {
			const mod = await rootModule();
			const ctor = mod?.AgentRegistry;
			if (!ctor) return null;
			return typeof ctor.global === "function" ? ctor.global() : ctor;
		} catch (error) {
			record?.("subagent-registry", error);
			return null;
		}
	}

	async function lifecycleManager() {
		try {
			const mod = await lifecycleModule();
			const ctor = mod?.AgentLifecycleManager;
			if (!ctor) return null;
			return typeof ctor.global === "function" ? ctor.global() : ctor;
		} catch (error) {
			record?.("subagent-lifecycle", error);
			return null;
		}
	}

	async function refOf(id) {
		const reg = await registry();
		if (!reg || typeof reg.get !== "function") return null;
		try {
			return reg.get(id) ?? null;
		} catch {
			return null;
		}
	}

	async function ensureSession(id) {
		const ref = await refOf(id);
		if (!ref) return { ok: false, code: "subagent_not_found", ref: null };
		if (ref.session) return { ok: true, session: ref.session, ref };
		const manager = await lifecycleManager();
		if (typeof manager?.ensureLive !== "function") {
			return { ok: false, code: "subagent_unavailable", ref };
		}
		try {
			const session = await manager.ensureLive(id);
			if (!session) return { ok: false, code: "subagent_unavailable", ref };
			return { ok: true, session, ref };
		} catch (error) {
			record?.("subagent-revive", error);
			return { ok: false, code: "subagent_revive_failed", ref };
		}
	}

	return {
		refOf,

		async sessionOf(id) {
			const ref = await refOf(id);
			return ref?.session ?? null;
		},

		ensureSession,

		fileOf(ref) {
			return refFileOf(ref);
		},

		seed(session) {
			return seedSubagentTranscript(session);
		},

		subscribe(session, listener) {
			if (typeof session?.subscribe !== "function") return null;
			try {
				const unsubscribe = session.subscribe(listener);
				return typeof unsubscribe === "function" ? unsubscribe : null;
			} catch (error) {
				record?.("subagent-subscribe", error);
				return null;
			}
		},

		async prompt(session, text, mode = "default", images = []) {
			if (!session || typeof session.prompt !== "function") {
				return { ok: false, code: "unsupported" };
			}
			try {
				if (mode === "interrupt" && typeof session.abort === "function") {
					await session.abort({ reason: "USER_ABORT" });
				}
				const options = {};
				if (Array.isArray(images) && images.length > 0) options.images = images;
				if (mode === "followUp" || mode === "aside") options.streamingBehavior = mode;
				else if (mode === "steer" || mode === "interrupt" || mode === "default") {
					options.streamingBehavior = "steer";
				}
				const accepted = await session.prompt(text, options);
				if (accepted === false) return { ok: false, code: "subagent_prompt_rejected" };
				return { ok: true };
			} catch (error) {
				record?.("subagent-prompt", error);
				return { ok: false, code: "subagent_send_failed" };
			}
		},

		async abort(session) {
			if (!session || typeof session.abort !== "function") {
				return { ok: true };
			}
			try {
				await session.abort({ reason: "USER_ABORT" });
				return { ok: true };
			} catch (error) {
				record?.("subagent-abort", error);
				return { ok: false, code: "subagent_abort_failed" };
			}
		},
	};
}
